import { NotInstalledError } from "@copilotkit/channels-core";
import type { StateStore } from "@copilotkit/channels-core";
import { WebClient } from "@slack/web-api";
import type { SlackWorkspaceRef } from "./types.js";

export interface SlackInstallation {
  botToken: string;
  botUserId: string;
  botId?: string;
  userToken?: string;
}

export interface SlackAuthorizeSource {
  teamId?: string;
  enterpriseId?: string;
  userId?: string;
  isEnterpriseInstall: boolean;
}

export type SlackAuthorize = (
  source: SlackAuthorizeSource,
) => Promise<SlackInstallation | null>;

export interface WorkspaceIdentity {
  botUserId: string;
  botId?: string;
  installation: SlackInstallation;
}

export interface StreamingHealth {
  nativeOk: boolean;
  taskChunksOk: boolean;
}

const DEFAULT_TTL_MS = 300_000;

const REVOKED_ERRORS = new Set([
  "invalid_auth",
  "token_revoked",
  "account_inactive",
  // Token rotation: the cached access token expired; `authorize` can hand out
  // a refreshed one, so drop the cached installation instead of waiting for TTL.
  "token_expired",
  "not_authed",
]);

/**
 * Safe one-line summary of a Slack/WebClient error for logs: its code, Slack
 * error string and message only. Never log the error object itself: a
 * network-level error carries the HTTP request, whose headers hold the
 * `Authorization: Bearer xoxb-…` token.
 */
export function describeSlackError(err: unknown): string {
  const e = err as {
    code?: unknown;
    data?: { error?: unknown };
    message?: unknown;
  } | null;
  const parts = [e?.code, e?.data?.error, e?.message].filter(
    (p): p is string => typeof p === "string" && p.length > 0,
  );
  return parts.length > 0 ? parts.join(": ") : "unknown error";
}

/** Bolt's resolved installation for an event: the listener's `context`. */
export interface SlackWorkspaceContext {
  teamId?: string;
  enterpriseId?: string;
  isEnterpriseInstall?: boolean;
  botUserId?: string;
  botId?: string;
}

/** Slash-command bodies are form-encoded, so the flag may be the string "true". */
function enterpriseInstallFlag(value: unknown): boolean | undefined {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return undefined;
}

/** The posting workspace a bound action carries (see {@link stampActionId}). */
export interface ActionWorkspace {
  teamId: string;
  enterpriseId?: string;
  isEnterpriseInstall?: boolean;
}

/** Separates a minted action id from the workspace stamped after it. */
const STAMP_SEP = "|";
/** Slack's `action_id` length limit. */
const MAX_ACTION_ID = 255;
/** A Slack team or enterprise id (`T…` / `E…`): uppercase letters and digits. */
const SLACK_ID = /^[A-Z0-9]{1,32}$/;

/**
 * Stamp the posting workspace onto a minted (`ck:`) action id:
 * `<id>|<teamId>|<enterpriseId>|<1 when org-wide>`. Slack echoes a clicked
 * element's `action_id` back verbatim on every surface, including ephemeral
 * messages, whose clicks carry no `message` (so no `message.team`) and name
 * only the clicker's workspace. Minted ids are 25 characters and Slack ids
 * at most a dozen, far inside Slack's 255-character `action_id` limit; an id
 * that would overflow it, is not minted, is already stamped, or a workspace
 * whose ids are not Slack ids is returned unchanged. Element `value`s are not
 * used: select options cap them at 150 characters and most elements
 * (date pickers, user selects) have none.
 */
export function stampActionId(id: string, ws: ActionWorkspace): string {
  if (!id.startsWith("ck:") || id.includes(STAMP_SEP)) return id;
  if (!SLACK_ID.test(ws.teamId)) return id;
  if (ws.enterpriseId !== undefined && !SLACK_ID.test(ws.enterpriseId)) {
    return id;
  }
  const stamped = [
    id,
    ws.teamId,
    ws.enterpriseId ?? "",
    ws.isEnterpriseInstall ? "1" : "",
  ].join(STAMP_SEP);
  return stamped.length <= MAX_ACTION_ID ? stamped : id;
}

/**
 * Split an `action_id` into the minted id the registry knows and the
 * workspace stamped onto it by {@link stampActionId}. Any id that is not a
 * well-formed stamped minted id comes back whole, with no workspace.
 */
export function parseActionId(actionId: string): {
  id: string;
  workspace?: ActionWorkspace;
} {
  if (!actionId.startsWith("ck:")) return { id: actionId };
  const at = actionId.indexOf(STAMP_SEP);
  if (at < 0) return { id: actionId };
  const parts = actionId.slice(at + 1).split(STAMP_SEP);
  const [teamId = "", enterpriseId = "", flag = ""] = parts;
  if (
    parts.length !== 3 ||
    !SLACK_ID.test(teamId) ||
    (enterpriseId !== "" && !SLACK_ID.test(enterpriseId)) ||
    (flag !== "" && flag !== "1")
  ) {
    return { id: actionId };
  }
  return {
    id: actionId.slice(0, at),
    workspace: {
      teamId,
      ...(enterpriseId ? { enterpriseId } : {}),
      ...(flag === "1" ? { isEnterpriseInstall: true } : {}),
    },
  };
}

/**
 * Stamp `ws` onto every minted `action_id` in a rendered Block Kit tree
 * (blocks, accessories, input elements, carousel card actions), in place.
 * Author-chosen ids (raw blocks, the feedback row) are left as they are.
 */
export function stampBlocksWorkspace<T>(blocks: T, ws: ActionWorkspace): T {
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const node = value as Record<string, unknown>;
    for (const [key, child] of Object.entries(node)) {
      if (key === "action_id" && typeof child === "string") {
        node[key] = stampActionId(child, ws);
      } else {
        visit(child);
      }
    }
  };
  visit(blocks);
  return blocks;
}

/**
 * The workspace an interactive payload's surface belongs to: for a click in
 * a modal or App Home, the team the app is installed in
 * (`view.app_installed_team_id`); for a click on a message, the team that
 * posted it (the message's own `team`); for a click on an ephemeral message,
 * which carries no `message`, the posting workspace stamped onto the clicked
 * action's id ({@link stampActionId}). Undefined for any other payload. In a
 * Slack Connect channel a click's `team` / `user.team_id` name the clicking
 * user's workspace, which may not have the app installed and never keyed the
 * conversation the clicked message belongs to; the clicker stays the actor.
 *
 * Why reading the stamp is safe: the request's signature is verified before
 * any of this runs, Slack delivers a `block_actions` payload only to the app
 * that posted the clicked element, and only this adapter's renderer writes
 * minted (`ck:`) ids. The stamp only chooses which installation the
 * developer's own `authorize` is asked for, so it can never yield a token the
 * developer does not hold; a team with no installation drops the click like
 * any other. Where Slack reports the surface's team itself, a stamp naming a
 * different team is ignored. A click still reaches a handler only through its
 * minted id, bound to the conversation it was posted in.
 */
export function interactionSurfaceWorkspace(
  body: unknown,
): ActionWorkspace | undefined {
  const b = (body ?? undefined) as
    | {
        type?: unknown;
        message?: { team?: unknown } | null;
        view?: { app_installed_team_id?: unknown } | null;
        actions?: Array<{ action_id?: unknown } | null> | null;
      }
    | undefined;
  if (b?.type !== "block_actions") return undefined;
  const surfaceTeam =
    nonEmptyTeam(b.view?.app_installed_team_id) ??
    nonEmptyTeam(b.message?.team);
  const actionId = b.actions?.[0]?.action_id;
  const stamped =
    typeof actionId === "string"
      ? parseActionId(actionId).workspace
      : undefined;
  if (
    stamped &&
    (surfaceTeam === undefined || stamped.teamId === surfaceTeam)
  ) {
    return stamped;
  }
  return surfaceTeam !== undefined ? { teamId: surfaceTeam } : undefined;
}

/**
 * What the adapter has learned, from installations `authorize` accepted, about
 * a team's enterprise and org-wide flag; undefined for a team it has not seen.
 */
export type KnownInstallation = (teamId: string) => ActionWorkspace | undefined;

/** Teams remembered by {@link InstallationDirectory}; the oldest go first. */
const MAX_KNOWN_TEAMS = 10_000;
/** Key prefix of a team's installation in the Channel's state store. */
const KV_PREFIX = "slack:installation:";
/** How long a stored team installation lives without being learned again. */
const KV_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** The JSON value stored per team. */
interface StoredInstallation {
  enterpriseId: string;
  isEnterpriseInstall?: boolean;
}

/**
 * Team → installation (enterprise, org-wide flag) for every installation
 * `authorize` accepted with a team and an enterprise: the triple each turn's
 * egress (posts, pickers, modals) used, and the installation an event's own
 * `authorizations[0]` names. Only such a pair says anything about a team: a
 * team accepted without an enterprise (a proactive send by team, which an
 * installation store resolves by team alone), or with an org-wide flag but
 * no enterprise, is the caller's partial address, not the installation, so
 * it is never recorded (it would erase a learned enterprise here and, via
 * the store, on every replica). Such entries in the store are a miss.
 * A click or modal submit names its surface's team but, without a stamp,
 * not that team's enterprise: the payload's enterprise is the clicker's,
 * which in Slack Connect is another org's. This is where the surface team's
 * own enterprise comes from.
 *
 * Kept in memory and, once {@link attach}ed, in the Channel's state store
 * (`kv`, key `slack:installation:<teamId>`, 30-day TTL), so another replica or
 * a restarted process resolves the same surface the same way. The store is
 * read through on a miss ({@link load}). A store failure is logged and
 * treated as a miss: the payload then resolves by team only, as without a
 * store. Forgetting an enterprise deletes the stored entries of the teams
 * this process knows; others expire or are overwritten when learned again.
 */
export class InstallationDirectory {
  private readonly teams = new Map<string, ActionWorkspace>();
  /** When this process last wrote each team to the store. */
  private readonly written = new Map<string, number>();
  private kv?: StateStore["kv"];

  constructor(private readonly nowMs: () => number = Date.now) {}

  /** Back the directory with a Channel's state store (none: memory only). */
  attach(store: StateStore | undefined): void {
    this.kv = store?.kv;
    this.written.clear();
  }

  /**
   * Learns `ws` when it names a team and its enterprise; anything less (no
   * enterprise, with or without an org-wide flag) is ignored, so it never
   * replaces a learned enterprise.
   */
  record(ws: ActionWorkspace): void {
    const { enterpriseId } = ws;
    if (enterpriseId === undefined || !SLACK_ID.test(enterpriseId)) return;
    const entry: ActionWorkspace = {
      teamId: ws.teamId,
      enterpriseId,
      ...(ws.isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
    };
    const previous = this.teams.get(ws.teamId);
    this.remember(entry);
    const writtenAt = this.written.get(ws.teamId);
    const unchanged =
      previous?.enterpriseId === entry.enterpriseId &&
      previous?.isEnterpriseInstall === entry.isEnterpriseInstall;
    if (
      this.kv &&
      (!unchanged ||
        writtenAt === undefined ||
        this.nowMs() - writtenAt > KV_TTL_MS / 2)
    ) {
      this.written.set(ws.teamId, this.nowMs());
      const value: StoredInstallation = {
        enterpriseId,
        ...(entry.isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
      };
      this.guard("write", ws.teamId, () =>
        this.kv!.set(KV_PREFIX + ws.teamId, value, KV_TTL_MS),
      );
    }
  }

  readonly lookup: KnownInstallation = (teamId) => this.teams.get(teamId);

  /**
   * The team's installation from memory, else from the state store (then
   * kept in memory). Never rejects: a store failure is logged and is a miss,
   * and so is a stored value that is not a learned installation (no valid
   * enterprise, a non-boolean flag, not a plain object).
   */
  async load(teamId: string): Promise<ActionWorkspace | undefined> {
    const known = this.teams.get(teamId);
    if (known || !this.kv) return known;
    let stored: unknown;
    try {
      stored = await this.kv.get<StoredInstallation>(KV_PREFIX + teamId);
    } catch (err) {
      logStoreFailure("read", teamId, err);
      return undefined;
    }
    if (typeof stored !== "object" || stored === null) return undefined;
    if (Array.isArray(stored)) return undefined;
    const value = stored as {
      enterpriseId?: unknown;
      isEnterpriseInstall?: unknown;
    };
    const { enterpriseId, isEnterpriseInstall } = value;
    if (typeof enterpriseId !== "string" || !SLACK_ID.test(enterpriseId)) {
      return undefined;
    }
    if (
      isEnterpriseInstall !== undefined &&
      typeof isEnterpriseInstall !== "boolean"
    ) {
      return undefined;
    }
    const entry: ActionWorkspace = {
      teamId,
      enterpriseId,
      ...(isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
    };
    // Loaded, not learned: leave `written` alone so this process refreshes
    // the stored entry the first time it learns the team itself.
    this.remember(entry);
    return entry;
  }

  /** Forgets team `teamId` and every known team of enterprise `enterpriseId`. */
  forget(teamId?: string, enterpriseId?: string): void {
    const gone = new Set<string>(teamId !== undefined ? [teamId] : []);
    for (const [team, ws] of this.teams) {
      if (enterpriseId !== undefined && ws.enterpriseId === enterpriseId) {
        gone.add(team);
      }
    }
    for (const team of gone) {
      this.teams.delete(team);
      this.written.delete(team);
      if (this.kv) {
        this.guard("delete", team, () => this.kv!.delete(KV_PREFIX + team));
      }
    }
  }

  private remember(entry: ActionWorkspace): void {
    this.teams.delete(entry.teamId);
    this.teams.set(entry.teamId, entry);
    if (this.teams.size > MAX_KNOWN_TEAMS) {
      const oldest = this.teams.keys().next().value;
      if (oldest !== undefined) {
        this.teams.delete(oldest);
        this.written.delete(oldest);
      }
    }
  }

  /** Fire-and-forget store write: a failure (sync or async) is only logged. */
  private guard(
    op: "write" | "delete",
    teamId: string,
    fn: () => Promise<void>,
  ): void {
    try {
      fn().catch((err: unknown) => logStoreFailure(op, teamId, err));
    } catch (err) {
      logStoreFailure(op, teamId, err);
    }
  }
}

function logStoreFailure(op: string, teamId: string, err: unknown): void {
  console.warn(
    `[slack-adapter] installation directory ${op} failed for team ${teamId}: ${describeSlackError(err)}`,
  );
}

/**
 * The installation an interactive payload belongs to, as one consistent
 * team / enterprise / org-wide triple; undefined when the payload names no
 * surface (Bolt's source, the clicker's workspace, then stands). The surface
 * is {@link interactionSurfaceWorkspace} for a click, and
 * `view.app_installed_team_id` for a modal submit/close (the team Bolt itself
 * authorizes such a payload for).
 *
 * The surface team replaces the clicker's, so the clicker's enterprise and
 * org-wide flag must not ride along: in a cross-org Slack Connect channel
 * that would pair the posting team with another org's enterprise, a pair
 * that names no installation of the app. The payload alone cannot tell a
 * cross-org clicker from a same-org (Grid) one in another workspace, so the
 * enterprise and flag come from the posting side only, in this order:
 * 1. the action-id stamp, when it has them;
 * 2. `known`: the installation this adapter already used for the surface
 *    team (the turn that posted the message or opened the modal);
 * 3. the clicker, when the surface is the clicker's own team (or, for an
 *    org-wide install, its enterprise), since both then describe the same
 *    installation;
 * 4. otherwise they are omitted and `authorize` resolves by team.
 */
export function postingInstallation(
  body: unknown,
  known?: KnownInstallation,
): ActionWorkspace | undefined {
  const b = (body ?? undefined) as
    | {
        type?: unknown;
        team?: { id?: unknown; enterprise_id?: unknown } | null;
        user?: { team_id?: unknown } | null;
        enterprise?: { id?: unknown } | null;
        is_enterprise_install?: unknown;
        view?: { app_installed_team_id?: unknown } | null;
      }
    | undefined;
  const isView = b?.type === "view_submission" || b?.type === "view_closed";
  const surface = isView
    ? optionalWorkspace(nonEmptyTeam(b?.view?.app_installed_team_id))
    : interactionSurfaceWorkspace(body);
  if (!surface) return undefined;
  if (surface.enterpriseId !== undefined || surface.isEnterpriseInstall) {
    return surface;
  }
  const learned = known?.(surface.teamId);
  if (learned) return { ...learned, teamId: surface.teamId };
  const clickerTeam =
    nonEmptyTeam(b?.team?.id) ?? nonEmptyTeam(b?.user?.team_id);
  const clickerEnterprise =
    nonEmptyTeam(b?.enterprise?.id) ?? nonEmptyTeam(b?.team?.enterprise_id);
  if (
    surface.teamId !== clickerTeam &&
    (clickerEnterprise === undefined || surface.teamId !== clickerEnterprise)
  ) {
    return { teamId: surface.teamId };
  }
  return {
    teamId: surface.teamId,
    ...(clickerEnterprise ? { enterpriseId: clickerEnterprise } : {}),
    ...(enterpriseInstallFlag(b?.is_enterprise_install)
      ? { isEnterpriseInstall: true }
      : {}),
  };
}

function optionalWorkspace(
  teamId: string | undefined,
): ActionWorkspace | undefined {
  return teamId !== undefined ? { teamId } : undefined;
}

function nonEmptyTeam(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/**
 * Workspace of an inbound Slack payload. One rule for every ingress path
 * (messages, mentions, commands, pane events, clicks, reactions, modals):
 * Bolt's resolved installation (`context`) wins, payload fields are fallbacks.
 * A click's or modal's surface ({@link postingInstallation}) wins over both,
 * as one team / enterprise / org-wide triple. In Slack Connect and cross-team
 * Grid channels a payload's `team` / `user.team_id` names the acting user's
 * team, not the installation's, so preferring it would split one channel's
 * turns and clicks across two keys.
 * `known` is the adapter's {@link InstallationDirectory} lookup, used for a
 * click's or modal's surface only.
 * Undefined fields are dropped; `isEnterpriseInstall` is set only when true.
 */
export function resolveWorkspace(
  body: unknown,
  context: SlackWorkspaceContext | undefined,
  known?: KnownInstallation,
): SlackWorkspaceRef {
  const b = (body ?? undefined) as
    | {
        team_id?: string;
        team?: { id?: string; enterprise_id?: string } | null;
        user?: { team_id?: string } | string | null;
        enterprise_id?: string;
        enterprise?: { id?: string } | null;
        authorizations?: Array<{
          team_id?: string | null;
          enterprise_id?: string | null;
        }>;
        is_enterprise_install?: unknown;
        api_app_id?: string;
      }
    | undefined;
  const auth = b?.authorizations?.[0];
  const user = typeof b?.user === "object" ? b.user : undefined;
  // A click / modal surface names the installation as a whole triple; Bolt's
  // context mixes it with the clicker's enterprise and org-wide flag (it
  // copies both from the payload), so the triple wins over context here.
  const posting = postingInstallation(body, known);
  const teamId =
    posting?.teamId ??
    context?.teamId ??
    auth?.team_id ??
    b?.team_id ??
    b?.team?.id ??
    user?.team_id ??
    undefined;
  // Bolt's context pairs its team with its own enterprise (absent outside
  // Grid), taken from the installation's `authorizations` entry. The
  // envelope's and the actor's enterprise may be another org's in Slack
  // Connect, so they are fallbacks only when Bolt resolved no team.
  const enterpriseId = posting
    ? posting.enterpriseId
    : context?.teamId !== undefined
      ? (context.enterpriseId ?? auth?.enterprise_id ?? undefined)
      : (context?.enterpriseId ??
        auth?.enterprise_id ??
        b?.enterprise_id ??
        b?.enterprise?.id ??
        b?.team?.enterprise_id ??
        undefined);
  const isEnterpriseInstall = posting
    ? posting.isEnterpriseInstall
    : (context?.isEnterpriseInstall ??
      enterpriseInstallFlag(b?.is_enterprise_install));
  const ref: SlackWorkspaceRef = {
    teamId,
    enterpriseId,
    ...(isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
    appId: b?.api_app_id,
    botUserId: context?.botUserId,
    botId: context?.botId,
  };
  for (const key of Object.keys(ref) as Array<keyof SlackWorkspaceRef>) {
    if (ref[key] === undefined) delete ref[key];
  }
  return ref;
}

function isRevocation(err: unknown): boolean {
  const code = (err as { data?: { error?: unknown } } | null)?.data?.error;
  return typeof code === "string" && REVOKED_ERRORS.has(code);
}

interface CacheEntry {
  promise: Promise<WorkspaceIdentity>;
  expiresAt: number;
}

/**
 * The org-wide flag `authorize` is asked with for an address: the caller's,
 * else org-wide when only an enterprise is named.
 */
function orgWideFlag(
  teamId: string | undefined,
  enterpriseId: string | undefined,
  isEnterpriseInstall: boolean | undefined,
): boolean {
  return (
    isEnterpriseInstall ?? (teamId === undefined && enterpriseId !== undefined)
  );
}

/**
 * Cache key of one installation lookup: the whole (org-wide flag,
 * enterprise, team) triple `authorize` is asked for, so an entry accepted
 * for one flag never answers a lookup for the other (an org-wide and a
 * per-workspace install of the same team are different installations).
 */
function cacheKey(
  teamId: string | undefined,
  enterpriseId: string | undefined,
  orgWide: boolean,
): string {
  return `${orgWide ? "1" : "0"}:${enterpriseId ?? ""}:${teamId ?? ""}`;
}

function toIdentity(installation: SlackInstallation): WorkspaceIdentity {
  return {
    botUserId: installation.botUserId,
    botId: installation.botId,
    installation,
  };
}

/**
 * Per-workspace bot identity and streaming health. In multi mode identities
 * come from `authorize` (cached for `ttlMs`); in single mode they are read
 * from `single()` on every call.
 */
export class Workspaces {
  private readonly authorize?: SlackAuthorize;
  private readonly single?: () => SlackInstallation;
  private readonly ttlMs: number;
  private readonly nowMs: () => number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly clients = new Map<
    string,
    { token: string; client: WebClient }
  >();
  /**
   * Builds a workspace's client. `teamId` is the workspace's team, set as the
   * client's `teamId` so every call carries `team_id`, which an org-wide
   * (Enterprise Grid) token needs; Bolt does the same for its per-event client.
   */
  private readonly makeClient: (
    token: string,
    teamId: string | undefined,
  ) => WebClient;
  private readonly singleClient?: () => WebClient;
  private readonly directory?: InstallationDirectory;
  private readonly health = new Map<string, StreamingHealth>();
  private readonly sharedHealth: StreamingHealth = {
    nativeOk: true,
    taskChunksOk: true,
  };

  constructor(opts: {
    authorize?: SlackAuthorize;
    single?: () => SlackInstallation;
    ttlMs?: number;
    nowMs?: () => number;
    makeClient?: (token: string, teamId: string | undefined) => WebClient;
    singleClient?: () => WebClient;
    /**
     * Learns every installation `authorize` accepts for a team and its
     * enterprise (see {@link InstallationDirectory.record}).
     */
    directory?: InstallationDirectory;
  }) {
    this.authorize = opts.authorize;
    this.single = opts.single;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.nowMs = opts.nowMs ?? Date.now;
    this.makeClient =
      opts.makeClient ?? ((token, teamId) => new WebClient(token, { teamId }));
    this.singleClient = opts.singleClient;
    this.directory = opts.directory;
  }

  get multi(): boolean {
    return this.authorize !== undefined;
  }

  /**
   * `isEnterpriseInstall` is the event's own flag (org-wide Enterprise Grid
   * install); without it, an enterprise id with no team counts as one.
   */
  identity(
    teamId: string | undefined,
    enterpriseId?: string,
    isEnterpriseInstall?: boolean,
    learn = true,
  ): Promise<WorkspaceIdentity> {
    const authorize = this.authorize;
    if (!authorize) {
      if (!this.single) {
        return Promise.reject(new NotInstalledError("slack"));
      }
      try {
        return Promise.resolve(toIdentity(this.single()));
      } catch (err) {
        return Promise.reject(err);
      }
    }

    const orgWide = orgWideFlag(teamId, enterpriseId, isEnterpriseInstall);
    const key = cacheKey(teamId, enterpriseId, orgWide);
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.nowMs()) return cached.promise;

    const promise = authorize({
      teamId,
      enterpriseId,
      isEnterpriseInstall: orgWide,
    }).then((installation) => {
      if (!installation) throw new NotInstalledError("slack");
      // The installation carries no enterprise: what was accepted is the
      // caller's triple. `record` keeps only a (team, enterprise) pair, so a
      // proactive send by team alone never erases a learned enterprise.
      if (learn && teamId !== undefined) {
        this.directory?.record({
          teamId,
          enterpriseId,
          isEnterpriseInstall: orgWide,
        });
      }
      return toIdentity(installation);
    });
    const entry: CacheEntry = {
      promise,
      expiresAt: this.nowMs() + this.ttlMs,
    };
    this.cache.set(key, entry);
    promise.catch(() => {
      if (this.cache.get(key) === entry) this.cache.delete(key);
    });
    return promise;
  }

  /**
   * The installation a send outside a turn goes through, for an address the
   * caller supplied; rejects as {@link identity} does when none is installed.
   * An address without an enterprise names a team only, but a per-workspace
   * Enterprise Grid install is found by its (enterprise, team) pair. So, in
   * multi mode, the team's learned installation ({@link InstallationDirectory}:
   * memory, then the state store) is asked for first, then with the other
   * org-wide flag (the app may have been reinstalled since), and last the
   * caller's own triple, as without a directory. An enterprise the caller
   * passed wins: the directory is not read. When `authorize` accepts the
   * learned pair only with the other flag, the entry was stale: that
   * accepted triple is recorded, so the entry heals (it is a verified
   * (team, enterprise) pair, never a caller's partial address). An entry
   * accepted as learned is not written again.
   */
  async addressed(
    teamId: string | undefined,
    enterpriseId?: string,
    isEnterpriseInstall?: boolean,
  ): Promise<{
    teamId?: string;
    enterpriseId?: string;
    isEnterpriseInstall?: boolean;
  }> {
    const learned =
      this.authorize && teamId !== undefined && enterpriseId === undefined
        ? await this.directory?.load(teamId)
        : undefined;
    if (learned?.enterpriseId !== undefined) {
      const learnedFlag = learned.isEnterpriseInstall === true;
      const first = isEnterpriseInstall ?? learnedFlag;
      for (const orgWide of [first, !first]) {
        try {
          await this.identity(
            teamId,
            learned.enterpriseId,
            orgWide,
            orgWide !== learnedFlag,
          );
          return {
            teamId,
            enterpriseId: learned.enterpriseId,
            ...(orgWide ? { isEnterpriseInstall: true } : {}),
          };
        } catch (err) {
          if (!(err instanceof NotInstalledError)) throw err;
        }
      }
    }
    await this.identity(teamId, enterpriseId, isEnterpriseInstall);
    return {
      ...(teamId !== undefined ? { teamId } : {}),
      ...(enterpriseId !== undefined ? { enterpriseId } : {}),
      ...(isEnterpriseInstall !== undefined ? { isEnterpriseInstall } : {}),
    };
  }

  /** WebClient for the workspace; in multi mode created once per cached installation. */
  async clientFor(
    teamId: string | undefined,
    enterpriseId?: string,
    isEnterpriseInstall?: boolean,
  ): Promise<WebClient> {
    if (!this.authorize) {
      if (!this.singleClient) throw new NotInstalledError("slack");
      return this.singleClient();
    }
    const { installation } = await this.identity(
      teamId,
      enterpriseId,
      isEnterpriseInstall,
    );
    const key = cacheKey(
      teamId,
      enterpriseId,
      orgWideFlag(teamId, enterpriseId, isEnterpriseInstall),
    );
    const existing = this.clients.get(key);
    if (existing && existing.token === installation.botToken) {
      return existing.client;
    }
    const client = this.makeClient(installation.botToken, teamId);
    this.clients.set(key, { token: installation.botToken, client });
    return client;
  }

  /**
   * Runs `fn` with the workspace client. A revoked-token Slack error evicts
   * the cached installation and client, then is rethrown unchanged.
   */
  async run<T>(
    teamId: string | undefined,
    enterpriseId: string | undefined,
    fn: (client: WebClient) => Promise<T>,
    isEnterpriseInstall?: boolean,
  ): Promise<T> {
    const client = await this.clientFor(
      teamId,
      enterpriseId,
      isEnterpriseInstall,
    );
    try {
      return await fn(client);
    } catch (err) {
      if (this.authorize && isRevocation(err)) {
        const key = cacheKey(
          teamId,
          enterpriseId,
          orgWideFlag(teamId, enterpriseId, isEnterpriseInstall),
        );
        this.cache.delete(key);
        this.clients.delete(key);
      }
      throw err;
    }
  }

  streaming(teamId: string | undefined): StreamingHealth {
    if (!this.multi) return this.sharedHealth;
    const key = teamId ?? "";
    let health = this.health.get(key);
    if (!health) {
      health = { nativeOk: true, taskChunksOk: true };
      this.health.set(key, health);
    }
    return health;
  }

  /**
   * Drops cached installations, clients and streaming health: every entry of
   * team `teamId` (whatever its enterprise) and, when `enterpriseId` is given,
   * every entry of that enterprise (an org-wide install).
   */
  evict(teamId?: string, enterpriseId?: string): void {
    for (const key of [...this.cache.keys(), ...this.clients.keys()]) {
      // `<flag>:<enterprise>:<team>` (see cacheKey); Slack ids hold no ":".
      const [, keyEnterprise, keyTeam = ""] = key.split(":");
      const match =
        (teamId !== undefined && keyTeam === teamId) ||
        (enterpriseId !== undefined && keyEnterprise === enterpriseId);
      if (!match) continue;
      this.cache.delete(key);
      this.clients.delete(key);
      this.health.delete(keyTeam);
    }
    if (teamId !== undefined) this.health.delete(teamId);
    this.directory?.forget(teamId, enterpriseId);
  }
}
