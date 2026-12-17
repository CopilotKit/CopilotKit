import { createHmac } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { LogLevel } from "@slack/bolt";
import { AbstractAgent } from "@ag-ui/client";
import { EMPTY } from "rxjs";
import { MemoryStore, createChannel } from "@copilotkit/channels-core";
import type {
  ConversationAddress,
  IngressSink,
  StateStore,
} from "@copilotkit/channels-core";
import { Actions, Button, Modal, TextInput } from "@copilotkit/channels-ui";
import { slack } from "../adapter.js";
import { parseActionId } from "../workspaces.js";

/**
 * Slack routing matrix: every inbound surface and proactive send, driven
 * through REAL Bolt 4.7.3 with HMAC-signed requests on the adapter's
 * `handler`, against an `authorize` that answers like Bolt's
 * InstallationStore (`@slack/oauth` FileInstallationStore keying):
 * - org-wide install: found by enterprise alone, only when
 *   `isEnterpriseInstall` is true;
 * - per-workspace install: found by `<enterprise>-<team>` on Grid, by
 *   `<team>` outside Grid. A Grid team asked for without its enterprise is
 *   not found.
 *
 * Cast:
 * - T5: the posting workspace (the bot's message, modal, App Home). On Grid
 *   it belongs to E1; "non-Grid" means T5 has no enterprise.
 * - T6: another workspace of E1 (same org, other team).
 * - TX in EX: another org (Slack Connect). EX has the same app installed,
 *   both per workspace and org-wide, so a leak of the clicker's
 *   installation would be accepted and is caught by the source assertions.
 *
 * Directory (what the adapter knows about T5's enterprise before the row's
 * request):
 * - empty: a fresh adapter on an empty MemoryStore (a restart with the
 *   default store, a TTL expiry);
 * - learned: the same adapter that handled the turn;
 * - stale: a fresh adapter whose store holds T5 → {E1, the other org-wide
 *   flag} (the app was reinstalled the other way since);
 * - invalid: a fresh adapter whose store holds a pre-R5-A1 flag-only entry;
 * - replica: a fresh adapter sharing the turn adapter's MemoryStore.
 *
 * Every row asserts: delivered or not; the exact (team, enterprise,
 * isEnterpriseInstall) triples handed to `authorize`, none of them a mixed
 * pair and none with EX unless the row is a documented legacy limitation;
 * the conversation key of the originating turn where there is one; and the
 * installation the delivered event's own egress uses.
 */

class NoopAgent extends AbstractAgent {
  run() {
    return EMPTY;
  }
}

const SECRET = "matrix-signing-secret";
const TURN_KEY = "T5:C1::5.000001";

type Surface =
  | "message click"
  | "ephemeral click"
  | "modal submit"
  | "modal close"
  | "App Home action"
  | "reaction"
  | "mention"
  | "platform event"
  | "proactive send";
type Org = "same team" | "same org, other team" | "cross org" | "non-Grid";
type Install = "per-workspace" | "org-wide";
type Stamp = "stamped" | "unstamped";
type Dir = "empty" | "learned" | "stale" | "invalid" | "replica";

const SURFACES: Surface[] = [
  "message click",
  "ephemeral click",
  "modal submit",
  "modal close",
  "App Home action",
  "reaction",
  "mention",
  "platform event",
  "proactive send",
];
const ORGS: Org[] = [
  "same team",
  "same org, other team",
  "cross org",
  "non-Grid",
];
const INSTALLS: Install[] = ["per-workspace", "org-wide"];
const STAMPS: Stamp[] = ["stamped", "unstamped"];
const DIRS: Dir[] = ["empty", "learned", "stale", "invalid", "replica"];

interface Row {
  surface: Surface;
  org: Org;
  install: Install;
  stamp: Stamp;
  dir: Dir;
}

type Src = {
  teamId?: string;
  enterpriseId?: string;
  isEnterpriseInstall: boolean;
};

const EVENT_SURFACES: Surface[] = ["reaction", "mention", "platform event"];

/**
 * Combinations Slack (or this adapter) cannot produce, with the reason. The
 * first matching rule prunes the row; `prunedByReason` below pins the count.
 */
const PRUNE: Array<{ reason: string; when: (r: Row) => boolean }> = [
  {
    reason: "org-wide installs exist only on Enterprise Grid",
    when: (r) => r.org === "non-Grid" && r.install === "org-wide",
  },
  {
    reason:
      "a stale entry is a stored enterprise with the other org-wide flag; a non-Grid team has neither",
    when: (r) => r.org === "non-Grid" && r.dir === "stale",
  },
  {
    reason:
      "Events API payloads carry no action id or modal envelope: Bolt authorizes them from authorizations[0], there is nothing to stamp",
    when: (r) => EVENT_SURFACES.includes(r.surface) && r.stamp === "stamped",
  },
  {
    reason:
      "the adapter never publishes App Home views, so App Home action ids are never stamped",
    when: (r) => r.surface === "App Home action" && r.stamp === "stamped",
  },
  {
    reason:
      "App Home is the viewer's own workspace's view of the installation: no other team or org posts it",
    when: (r) =>
      r.surface === "App Home action" &&
      (r.org === "same org, other team" || r.org === "cross org"),
  },
  {
    reason:
      "a proactive send has no actor: only the posting workspace (Grid or not) matters",
    when: (r) =>
      r.surface === "proactive send" &&
      (r.org === "same org, other team" || r.org === "cross org"),
  },
];

const pruneReason = (r: Row) => PRUNE.find((p) => p.when(r))?.reason;

const grid = (r: Row) => r.org !== "non-Grid";
const orgWide = (r: Row) => r.install === "org-wide";

/** The posting installation: the only correct answer for every row. */
function posting(r: Row): Src {
  return grid(r)
    ? { teamId: "T5", enterpriseId: "E1", isEnterpriseInstall: orgWide(r) }
    : { teamId: "T5", enterpriseId: undefined, isEnterpriseInstall: false };
}

/** The acting user's side of a payload. */
function actor(r: Row) {
  switch (r.org) {
    case "same team":
      return { user: "U5", team: "T5", enterprise: "E1" as string | undefined };
    case "same org, other team":
      return { user: "U6", team: "T6", enterprise: "E1" };
    case "cross org":
      return { user: "UX", team: "TX", enterprise: "EX" };
    case "non-Grid":
      return { user: "U5", team: "T5", enterprise: undefined };
  }
}

/** Bolt's own source for an interaction (the clicker's side, unchanged). */
function clickerSource(r: Row): Src {
  const a = actor(r);
  return {
    teamId: a.team,
    enterpriseId: a.enterprise,
    isEnterpriseInstall: a.enterprise !== undefined && orgWide(r),
  };
}

interface Expectation {
  outcome: "delivered" | "authorized, not delivered" | "dropped";
  /** authorize calls for the row's request (ingress) or sends (proactive). */
  sources: Src[];
  /** The delivered event's conversation key, when it has one to compare. */
  key?: string;
  /** The installation the delivered event's own egress goes through. */
  egress?: Src;
  /** Documented limitation the row pins (asserted as such, not skipped). */
  limitation?: string;
  /** A NEW defect: the row states the correct behaviour and is `it.fails`. */
  finding?: string;
}

const R5_B1 =
  "R5-B1: cold directory, the surface's enterprise is unknown; another team's unstamped click or modal is asked for the team alone and an InstallationStore drops it";
const R3_A3_LEGACY =
  "R3-A3: an ephemeral message posted before stamping carries no surface at all; Bolt's clicker-side source stands";
const README_ORG_WIDE =
  "README: an org-wide install's proactive address must carry enterpriseId and isEnterpriseInstall";

/** What each row must do (the model, written from the documented rules). */
function expectation(r: Row): Expectation {
  const C = posting(r);
  if (r.surface === "proactive send") {
    // Stamped: the turn's own address. Unstamped: the team alone, completed
    // from the directory (R5-A4) when it knows T5's installation.
    if (r.stamp === "stamped" || !grid(r)) {
      return { outcome: "delivered", sources: [C], egress: C };
    }
    if (r.dir === "stale") {
      // The stored pair is refused, then retried with the other flag.
      return {
        outcome: "delivered",
        sources: [{ ...C, isEnterpriseInstall: !C.isEnterpriseInstall }, C],
        egress: C,
      };
    }
    // An org-wide mention's authorizations name no team, so it teaches
    // nothing: learned and replica are as cold as empty for org-wide.
    const known = (r.dir === "learned" || r.dir === "replica") && !orgWide(r);
    if (known) return { outcome: "delivered", sources: [C], egress: C };
    return {
      outcome: "dropped",
      sources: [
        { teamId: "T5", enterpriseId: undefined, isEnterpriseInstall: false },
      ],
      limitation: orgWide(r)
        ? README_ORG_WIDE
        : "nothing in this process or the store names T5's enterprise; only the caller can",
    };
  }

  if (EVENT_SURFACES.includes(r.surface)) {
    // Events are authorized for the installation authorizations[0] names;
    // an org-wide install's entry has no team, so the team is the workspace
    // the event was received through (context_team_id), never the
    // envelope's team_id when that is another org's (R5-A3, was NF-1).
    return {
      outcome: "delivered",
      sources: [C],
      key: r.surface === "platform event" ? undefined : TURN_KEY,
      egress: C,
    };
  }

  const modal = r.surface === "modal submit" || r.surface === "modal close";
  const keyed =
    r.surface === "message click" ||
    r.surface === "ephemeral click" ||
    (modal && r.stamp === "stamped");
  const ok = (sources: Src[]): Expectation => ({
    outcome:
      r.surface === "App Home action"
        ? "authorized, not delivered"
        : "delivered",
    sources,
    key: keyed ? TURN_KEY : undefined,
    egress: r.surface === "App Home action" ? undefined : C,
  });

  if (r.surface === "ephemeral click" && r.stamp === "unstamped") {
    // No `message`, no stamp: the payload names no surface.
    const src = clickerSource(r);
    if (r.org === "same team" || r.org === "non-Grid") return ok([src]);
    if (r.org === "same org, other team" && !orgWide(r)) {
      return { outcome: "dropped", sources: [src], limitation: R3_A3_LEGACY };
    }
    return {
      outcome: "delivered",
      sources: [src],
      key: `${src.teamId}:C1::5.000001`,
      egress: src,
      limitation: R3_A3_LEGACY,
    };
  }

  // A click's action-id stamp names T5's enterprise (Grid). A modal's
  // envelope is read after authorize, so authorize sees only
  // view.app_installed_team_id: unstamped for this purpose.
  const stampHasEnterprise =
    (r.surface === "message click" || r.surface === "ephemeral click") &&
    r.stamp === "stamped" &&
    grid(r);
  if (stampHasEnterprise) return ok([C]);
  // The clicker is T5 itself: the payload's own enterprise and flag describe
  // T5's installation, so the directory is not consulted (nor its staleness).
  if (r.org === "same team" || r.org === "non-Grid") return ok([C]);
  if (grid(r) && (r.dir === "learned" || r.dir === "replica")) return ok([C]);
  if (grid(r) && r.dir === "stale") {
    // The learned pair is refused, then retried with the other flag.
    return ok([{ ...C, isEnterpriseInstall: !C.isEnterpriseInstall }, C]);
  }
  // Another team, nothing learned: T5's enterprise is unknown.
  return {
    outcome: "dropped",
    sources: [
      { teamId: "T5", enterpriseId: undefined, isEnterpriseInstall: false },
    ],
    limitation: R5_B1,
  };
}

// ---------------------------------------------------------------- harness

function signed(raw: string, contentType: string): Request {
  const ts = Math.floor(Date.now() / 1000);
  const hash = createHmac("sha256", SECRET)
    .update(`v0:${ts}:${raw}`)
    .digest("hex");
  return new Request("https://example.test/slack/events", {
    method: "POST",
    body: raw,
    headers: {
      "content-type": contentType,
      "x-slack-signature": `v0=${hash}`,
      "x-slack-request-timestamp": String(ts),
    },
  });
}
const signedEvent = (p: unknown) =>
  signed(JSON.stringify(p), "application/json");
const signedInteraction = (p: unknown) =>
  signed(
    `payload=${encodeURIComponent(JSON.stringify(p))}`,
    "application/x-www-form-urlencoded",
  );

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

/** Bolt InstallationStore keying (see the file header). */
function installationKey(src: Src): string | undefined {
  if (src.isEnterpriseInstall) return src.enterpriseId;
  if (!src.teamId) return undefined;
  return src.enterpriseId ? `${src.enterpriseId}-${src.teamId}` : src.teamId;
}

function installedKeys(r: Row): Set<string> {
  const own = grid(r) ? (orgWide(r) ? "E1" : "E1-T5") : "T5";
  return new Set([own, "EX-TX", "EX"]);
}

/** Every team's real enterprise: a source pairing anything else is mixed. */
const ENTERPRISE_OF = (r: Row): Record<string, string | undefined> => ({
  T5: grid(r) ? "E1" : undefined,
  T6: "E1",
  TX: "EX",
});

function makeSink() {
  return {
    onTurn: vi.fn(async () => {}),
    onInteraction: vi.fn(async () => {}),
    onWelcome: vi.fn(),
    onCommand: vi.fn(),
    onThreadStarted: vi.fn(async () => {}),
    onReaction: vi.fn(async () => {}),
    onModalSubmit: vi.fn(async () => {}),
    onModalClose: vi.fn(async () => {}),
    onPlatformEvent: vi.fn(async () => {}),
  } satisfies IngressSink;
}

function makeAdapter(r: Row) {
  const keys = installedKeys(r);
  /** authorize calls Bolt made (ingress) and the adapter made (sends). */
  const ingress: Src[] = [];
  const sends: Src[] = [];
  const adapter = slack({
    ingress: "handler",
    signingSecret: SECRET,
    authorize: async (src) => {
      const s: Src = {
        teamId: src.teamId,
        enterpriseId: src.enterpriseId,
        isEnterpriseInstall: src.isEnterpriseInstall,
      };
      // Bolt's authorize (ingress) always passes `userId`; the adapter's
      // send-side lookup never does.
      ("userId" in src ? ingress : sends).push(s);
      const key = installationKey(s);
      if (key === undefined || !keys.has(key)) return null;
      const ours = !key.startsWith("EX");
      return {
        botToken: `xoxb-${key}`,
        botUserId: ours ? "UB" : "UX",
        botId: ours ? "BB" : "BX",
      };
    },
    assistant: false,
    logLevel: LogLevel.ERROR,
  });
  const egress = {
    posts: [] as Array<{ blocks: unknown }>,
    ephemerals: [] as Array<{ blocks: unknown }>,
    views: [] as Array<{ view: { private_metadata?: string } }>,
  };
  const client = {
    chat: {
      postMessage: vi.fn(async (args: { blocks: unknown }) => {
        egress.posts.push(args);
        return { ok: true, ts: `${100 + egress.posts.length}.0001` };
      }),
      postEphemeral: vi.fn(async (args: { blocks: unknown }) => {
        egress.ephemerals.push(args);
        return {
          ok: true,
          message_ts: `${200 + egress.ephemerals.length}.0001`,
        };
      }),
      update: vi.fn().mockResolvedValue({ ok: true }),
    },
    views: {
      open: vi.fn(async (args: { view: { private_metadata?: string } }) => {
        egress.views.push(args);
        return { ok: true };
      }),
    },
    users: { info: vi.fn().mockResolvedValue({ ok: true, user: { id: "U" } }) },
    conversations: {
      replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      open: vi.fn().mockResolvedValue({ ok: true, channel: { id: "D5" } }),
    },
  };
  const internals = adapter as unknown as {
    workspaces: {
      makeClient: unknown;
      cache: Map<string, unknown>;
      clients: Map<string, unknown>;
    };
    store: { client: unknown };
    userCache: Map<string, unknown>;
  };
  internals.workspaces.makeClient = () => client;
  internals.store.client = client;
  /** Forget cached egress identities so the next send asks authorize. */
  const resetEgress = () => {
    internals.workspaces.cache.clear();
    internals.workspaces.clients.clear();
    internals.userCache.clear();
  };
  return { adapter, egress, resetEgress, ingress, sends };
}

/** authorizations[0] and the envelope of an Events API payload. */
function envelope(r: Row, eventId: string, event: Record<string, unknown>) {
  const a = actor(r);
  // The envelope's team_id: the channel's workspace inside one org; the
  // event's origin team in Slack Connect ("When an external member messages
  // you, the event payload will contain a team_id property that indicates
  // the workspace where the message came from", Slack Connect docs). The
  // context_* pair names the receiving side ("The enterprise org through
  // which your app is receiving the event (i.e., where the app is
  // installed)", Events API docs): T5 and its enterprise.
  const envTeam = r.org === "cross org" ? "TX" : "T5";
  const envEnterprise = r.org === "cross org" ? "EX" : posting(r).enterpriseId;
  return {
    type: "event_callback",
    team_id: envTeam,
    ...(envEnterprise ? { enterprise_id: envEnterprise } : {}),
    context_team_id: "T5",
    context_enterprise_id: posting(r).enterpriseId ?? null,
    is_ext_shared_channel: r.org === "cross org",
    api_app_id: "A1",
    event_id: eventId,
    event_time: 1,
    authorizations: [
      {
        is_bot: true,
        user_id: "UB",
        team_id: orgWide(r) ? null : "T5",
        enterprise_id: posting(r).enterpriseId ?? null,
        is_enterprise_install: orgWide(r),
      },
    ],
    event: { ...event, ...(event.user ? { user_team: a.team } : {}) },
  };
}

function turnMention(r: Row, eventId: string) {
  return envelope({ ...r, org: grid(r) ? "same team" : "non-Grid" }, eventId, {
    type: "app_mention",
    channel: "C1",
    user: "U5",
    text: "<@UB> go",
    ts: "5.000001",
  });
}

/** The interaction payload's actor fields, as Slack sends them. */
function clickerFields(r: Row) {
  const a = actor(r);
  const flag = a.enterprise !== undefined && orgWide(r);
  return {
    api_app_id: "A1",
    // An org-wide install's interaction payloads carry `team: null`.
    team: flag
      ? null
      : {
          id: a.team,
          domain: a.team.toLowerCase(),
          ...(a.enterprise ? { enterprise_id: a.enterprise } : {}),
        },
    enterprise: a.enterprise ? { id: a.enterprise, name: a.enterprise } : null,
    is_enterprise_install: flag,
    user: { id: a.user, username: a.user, name: a.user, team_id: a.team },
  };
}

const firstButton = (blocks: unknown) =>
  (blocks as Array<{ elements?: Array<{ action_id: string }> }>).find(
    (b) => b.elements,
  )!.elements![0]!.action_id;

interface Posted {
  turn: { conversationKey: string; replyTarget: Record<string, unknown> };
  messageActionId: string;
  ephemeralActionId: string;
  modalMetadata: string;
  modalCallbackId: string;
}

/** The originating turn and what it posted, on adapter A. */
async function originate(
  r: Row,
  env: ReturnType<typeof makeAdapter>,
  sink: ReturnType<typeof makeSink>,
  tag: string,
): Promise<Posted> {
  const res = await env.adapter.handler!(
    signedEvent(turnMention(r, `Ev-${tag}`)),
  );
  expect(res.status).toBe(200);
  await settle();
  expect(sink.onTurn).toHaveBeenCalledTimes(1);
  const [turn] = sink.onTurn.mock.calls[0] as unknown as [Posted["turn"]];
  expect(turn.conversationKey).toBe(TURN_KEY);
  const picker = [
    Actions({
      children: [Button({ value: "v", onClick: { id: "ck:pick" } as never })],
    }),
  ] as never;
  await env.adapter.post(turn.replyTarget as never, picker);
  await env.adapter.postEphemeral(
    turn.replyTarget as never,
    actor(r).user,
    picker,
    { fallbackToDM: false },
  );
  const opened = await env.adapter.openModal(
    turn.replyTarget as never,
    "trig-m",
    [
      Modal({
        callbackId: "cb",
        title: "Title",
        children: [TextInput({ id: "note", label: "Note" })],
      }),
    ] as never,
  );
  expect(opened).toEqual({ ok: true });
  const view = env.egress.views[0]!.view as {
    private_metadata?: string;
    callback_id?: string;
  };
  return {
    turn,
    messageActionId: firstButton(env.egress.posts[0]!.blocks),
    ephemeralActionId: firstButton(env.egress.ephemerals[0]!.blocks),
    modalMetadata: view.private_metadata ?? "",
    modalCallbackId: view.callback_id ?? "cb",
  };
}

function seededStore(r: Row): MemoryStore {
  const store = new MemoryStore();
  if (r.dir === "stale") {
    void store.kv.set("slack:installation:T5", {
      enterpriseId: "E1",
      ...(!orgWide(r) ? { isEnterpriseInstall: true } : {}),
    });
  }
  if (r.dir === "invalid") {
    void store.kv.set("slack:installation:T5", { isEnterpriseInstall: true });
  }
  return store;
}

/** The row's inbound request. */
function requestFor(r: Row, p: Posted, tag: string): Request {
  const action = (id: string) =>
    r.stamp === "stamped" ? id : parseActionId(id).id;
  switch (r.surface) {
    case "message click":
      return signedInteraction({
        type: "block_actions",
        ...clickerFields(r),
        trigger_id: "trig-c",
        channel: { id: "C1", name: "c1" },
        container: {
          type: "message",
          channel_id: "C1",
          message_ts: "101.0001",
          thread_ts: "5.000001",
          is_ephemeral: false,
        },
        message: {
          type: "message",
          subtype: "bot_message",
          ts: "101.0001",
          thread_ts: "5.000001",
          bot_id: "BB",
          user: "UB",
          team: "T5",
        },
        actions: [
          {
            type: "button",
            action_id: action(p.messageActionId),
            value: "v",
            action_ts: "9.1",
          },
        ],
      });
    case "ephemeral click":
      // Slack sends no `message` for an ephemeral surface.
      return signedInteraction({
        type: "block_actions",
        ...clickerFields(r),
        trigger_id: "trig-e",
        channel: { id: "C1", name: "c1" },
        container: {
          type: "message",
          channel_id: "C1",
          message_ts: "201.0001",
          thread_ts: "5.000001",
          is_ephemeral: true,
        },
        response_url: "https://hooks.slack.test/actions/x",
        actions: [
          {
            type: "button",
            action_id: action(p.ephemeralActionId),
            value: "v",
            action_ts: "9.2",
          },
        ],
      });
    case "modal submit":
    case "modal close":
      return signedInteraction({
        type: r.surface === "modal submit" ? "view_submission" : "view_closed",
        ...clickerFields(r),
        view: {
          id: "V1",
          type: "modal",
          callback_id: p.modalCallbackId,
          team_id: actor(r).team,
          app_installed_team_id: "T5",
          // Unstamped: a modal opened without the adapter's envelope.
          private_metadata: r.stamp === "stamped" ? p.modalMetadata : "",
          notify_on_close: true,
          state: { values: {} },
        },
      });
    case "App Home action":
      return signedInteraction({
        type: "block_actions",
        ...clickerFields(r),
        trigger_id: "trig-h",
        container: { type: "view", view_id: "VH" },
        view: {
          id: "VH",
          type: "home",
          team_id: "T5",
          app_installed_team_id: "T5",
          private_metadata: "",
          state: { values: {} },
        },
        actions: [
          {
            type: "button",
            action_id: "ck:home",
            value: "h",
            action_ts: "9.3",
          },
        ],
      });
    case "reaction":
      return signedEvent(
        envelope(r, `EvR-${tag}`, {
          type: "reaction_added",
          user: actor(r).user,
          reaction: "eyes",
          item: { type: "message", channel: "C1", ts: "5.000001" },
          event_ts: "7.0001",
        }),
      );
    case "mention":
      return signedEvent(
        envelope(r, `EvM-${tag}`, {
          type: "app_mention",
          channel: "C1",
          user: actor(r).user,
          text: "<@UB> again",
          ts: "6.000001",
          thread_ts: "5.000001",
        }),
      );
    case "platform event":
      return signedEvent(
        envelope(r, `EvP-${tag}`, {
          type: "member_joined_channel",
          user: actor(r).user,
          channel: "C1",
          channel_type: "C",
          team: actor(r).team,
        }),
      );
    case "proactive send":
      throw new Error("proactive rows do not use the handler");
  }
}

type Delivered = {
  conversationKey?: string;
  identityContext?: { lookupProfile?: () => Promise<unknown> };
};

/** The sink call the row's surface delivers to, if any. */
function deliveredEvents(
  r: Row,
  sink: ReturnType<typeof makeSink>,
): Delivered[] {
  const calls = {
    "message click": sink.onInteraction,
    "ephemeral click": sink.onInteraction,
    "App Home action": sink.onInteraction,
    "modal submit": sink.onModalSubmit,
    "modal close": sink.onModalClose,
    reaction: sink.onReaction,
    mention: sink.onTurn,
    "platform event": sink.onPlatformEvent,
  }[r.surface as Exclude<Surface, "proactive send">];
  const events = calls.mock.calls.map((c) => (c as unknown[])[0] as Delivered);
  return r.surface === "platform event"
    ? events.filter(
        (e) => (e as { type?: string }).type === "member_joined_channel",
      )
    : events;
}

function assertNoMixedPair(r: Row, sources: Src[], exp: Expectation) {
  const enterpriseOf = ENTERPRISE_OF(r);
  for (const s of sources) {
    if (s.enterpriseId !== undefined && s.teamId !== undefined) {
      expect(enterpriseOf[s.teamId], `mixed pair ${JSON.stringify(s)}`).toBe(
        s.enterpriseId,
      );
    }
    if (!exp.limitation) expect(s.enterpriseId).not.toBe("EX");
  }
}

async function runIngressRow(r: Row, tag: string, exp: Expectation) {
  const store = new MemoryStore();
  const a = makeAdapter(r);
  const sinkA = makeSink();
  await a.adapter.start(sinkA, { stateStore: store });
  const stops = [() => a.adapter.stop()];
  try {
    const posted = await originate(r, a, sinkA, tag);
    await settle();
    let target = a;
    let sink = sinkA;
    if (r.dir !== "learned") {
      target = makeAdapter(r);
      sink = makeSink();
      const stateStore: StateStore =
        r.dir === "replica" ? store : seededStore(r);
      await target.adapter.start(sink, { stateStore });
      stops.push(() => target.adapter.stop());
    }
    vi.clearAllMocks();
    target.ingress.length = 0;
    target.sends.length = 0;
    target.resetEgress();

    const res = await target.adapter.handler!(requestFor(r, posted, tag));
    expect(res.status).toBe(200);
    await settle();

    expect(target.ingress).toEqual(exp.sources);
    assertNoMixedPair(r, [...target.ingress, ...target.sends], exp);
    const events = deliveredEvents(r, sink);
    expect(events).toHaveLength(exp.outcome === "delivered" ? 1 : 0);
    // Sends made while handling (a reaction's thread lookup) use the
    // delivered event's installation.
    for (const s of target.sends) expect(s).toEqual(exp.egress);
    if (exp.outcome !== "delivered") return;
    const [evt] = events;
    if (exp.key !== undefined) expect(evt!.conversationKey).toBe(exp.key);
    if (r.surface === "platform event") {
      const ws = (evt as { workspace: Record<string, unknown> }).workspace;
      expect(ws).toEqual({
        id: exp.egress!.teamId,
        ...(exp.egress!.enterpriseId
          ? { enterpriseId: exp.egress!.enterpriseId }
          : {}),
        ...(exp.egress!.isEnterpriseInstall
          ? { isEnterpriseInstall: true }
          : {}),
      });
      return;
    }
    // The delivered event's own egress (a profile lookup) goes through the
    // installation the row expects.
    target.sends.length = 0;
    target.resetEgress();
    await evt!.identityContext!.lookupProfile!();
    expect(target.sends).toEqual([exp.egress]);
  } finally {
    for (const stop of stops) await stop();
  }
}

/** A Channel around `env`'s adapter; `onMention` records the turn address. */
function channelFor(
  env: ReturnType<typeof makeAdapter>,
  store: StateStore,
  onAddress: (a: ConversationAddress) => void = () => {},
) {
  const channel = createChannel({
    identifyUser: "platform",
    adapters: [env.adapter],
    agent: () => new NoopAgent(),
    store: { adapter: store },
  });
  channel.onMention(async ({ thread }) => {
    if (thread.address) onAddress(thread.address);
  });
  return channel;
}

async function runProactiveRow(r: Row, tag: string, exp: Expectation) {
  const store = new MemoryStore();
  const a = makeAdapter(r);
  let address: ConversationAddress | undefined;
  const channelA = channelFor(a, store, (addr) => {
    address = addr;
  });
  await channelA.ɵruntime.start();
  const stops = [() => channelA.ɵruntime.stop()];
  try {
    await a.adapter.handler!(signedEvent(turnMention(r, `Ev-${tag}`)));
    await settle();
    expect(address).toMatchObject({
      platform: "slack",
      teamId: "T5",
      channel: "C1",
    });
    let channel = channelA;
    let target = a;
    if (r.dir !== "learned") {
      target = makeAdapter(r);
      channel = channelFor(
        target,
        r.dir === "replica" ? store : seededStore(r),
      );
      await channel.ɵruntime.start();
      stops.push(() => channel.ɵruntime.stop());
    }
    target.sends.length = 0;
    target.resetEgress();
    const posts = target.egress.posts.length;

    const C = posting(r);
    const full = r.stamp === "stamped";
    // Stamped: the turn's own address, and an openDirect naming the whole
    // installation. Unstamped: the team alone (the README's example).
    const threadAddress = full
      ? address!
      : ({
          platform: "slack",
          teamId: "T5",
          channel: "C1",
          threadTs: "5.000001",
        } as ConversationAddress);
    let delivered = true;
    try {
      await (await channel.thread(threadAddress)).post("proactive");
      target.resetEgress();
      const dm = await channel.openDirect({
        platform: "slack",
        teamId: "T5",
        userId: "U5",
        ...(full && C.enterpriseId ? { enterpriseId: C.enterpriseId } : {}),
        ...(full && C.isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
      });
      target.resetEgress();
      await (await channel.thread(dm)).post("dm");
    } catch {
      delivered = false;
    }
    await settle();
    expect(delivered).toBe(exp.outcome === "delivered");
    expect(target.sends.length).toBeGreaterThan(0);
    expect([...new Set(target.sends.map((s) => JSON.stringify(s)))]).toEqual(
      exp.sources.map((s) => JSON.stringify(s)),
    );
    assertNoMixedPair(r, target.sends, exp);
    if (delivered) expect(target.egress.posts.length - posts).toBe(2);
  } finally {
    for (const stop of stops) await stop();
  }
}

// ------------------------------------------------------------------ table

const ALL: Row[] = [];
for (const surface of SURFACES)
  for (const org of ORGS)
    for (const install of INSTALLS)
      for (const stamp of STAMPS)
        for (const dir of DIRS) ALL.push({ surface, org, install, stamp, dir });

const RUN = ALL.filter((r) => pruneReason(r) === undefined);

describe("Slack routing matrix (real Bolt 4.7.3, signed requests, InstallationStore-keyed authorize)", () => {
  it("prunes only combinations Slack cannot produce, each with its reason", () => {
    const counts: Record<string, number> = {};
    for (const r of ALL) {
      const reason = pruneReason(r);
      if (reason) counts[reason] = (counts[reason] ?? 0) + 1;
    }
    expect(ALL).toHaveLength(9 * 4 * 2 * 2 * 5);
    expect(counts).toEqual({
      [PRUNE[0]!.reason]: 9 * 2 * 5,
      [PRUNE[1]!.reason]: 9 * 1 * 2,
      [PRUNE[2]!.reason]: 3 * (3 * 2 * 5 + 1 * 4),
      [PRUNE[3]!.reason]: 1 * (3 * 2 * 5 + 1 * 4),
      [PRUNE[4]!.reason]: 2 * 2 * 5,
      [PRUNE[5]!.reason]: 1 * 2 * 2 * 2 * 5,
    });
    expect(RUN.length + Object.values(counts).reduce((a, b) => a + b, 0)).toBe(
      ALL.length,
    );
  });

  for (const r of RUN) {
    const exp = expectation(r);
    const tag = [r.surface, r.org, r.install, r.stamp, r.dir]
      .join("|")
      .replace(/[^A-Za-z0-9|-]/g, "_");
    const label =
      `${r.surface} | ${r.org} | ${r.install} | ${r.stamp} | ${r.dir} → ${exp.outcome}` +
      (exp.limitation ? ` [documented: ${exp.limitation.split(":")[0]}]` : "") +
      (exp.finding ? ` [${exp.finding.split(":")[0]}]` : "");
    const run = () =>
      r.surface === "proactive send"
        ? runProactiveRow(r, tag, exp)
        : runIngressRow(r, tag, exp);
    if (exp.finding) it.fails(label, run);
    else it(label, run);
  }
});

describe("org-wide Slack Connect event: the receiving workspace (real Bolt 4.7.3, signed requests)", () => {
  const row: Row = {
    surface: "reaction",
    org: "cross org",
    install: "org-wide",
    stamp: "unstamped",
    dir: "learned",
  };

  /** A cross-org reaction with the envelope's context fields replaced. */
  function reaction(
    eventId: string,
    context: Record<string, unknown>,
    envelopeOrg: { team_id: string; enterprise_id?: string },
  ) {
    const {
      context_team_id: _t,
      context_enterprise_id: _e,
      enterprise_id: _env,
      ...rest
    } = envelope(row, eventId, {
      type: "reaction_added",
      user: "UX",
      reaction: "eyes",
      item: { type: "message", channel: "C1", ts: "5.000001" },
      event_ts: "7.0001",
    }) as Record<string, unknown>;
    return { ...rest, ...envelopeOrg, ...context };
  }

  async function deliver(payload: unknown) {
    const env = makeAdapter(row);
    const sink = makeSink();
    await env.adapter.start(sink, { stateStore: new MemoryStore() });
    try {
      const res = await env.adapter.handler!(signedEvent(payload));
      expect(res.status).toBe(200);
      await settle();
      return { ingress: env.ingress, reactions: sink.onReaction.mock.calls };
    } finally {
      await env.adapter.stop();
    }
  }

  it("another org's envelope and no context_team_id: dropped, never authorized as {TX, E1}", async () => {
    const { ingress, reactions } = await deliver(
      reaction("EvNoCtx", {}, { team_id: "TX", enterprise_id: "EX" }),
    );
    expect(ingress).toEqual([]);
    expect(reactions).toHaveLength(0);
  });

  it("a context_team_id of another enterprise is not the receiving workspace: dropped", async () => {
    const { ingress, reactions } = await deliver(
      reaction(
        "EvForeignCtx",
        { context_team_id: "TX", context_enterprise_id: "EX" },
        { team_id: "TX", enterprise_id: "EX" },
      ),
    );
    expect(ingress).toEqual([]);
    expect(reactions).toHaveLength(0);
  });

  it("no context fields, envelope in the installation's enterprise: Bolt's team stands", async () => {
    const { ingress, reactions } = await deliver(
      reaction("EvSameOrg", {}, { team_id: "T5", enterprise_id: "E1" }),
    );
    expect(ingress).toEqual([
      { teamId: "T5", enterpriseId: "E1", isEnterpriseInstall: true },
    ]);
    expect(reactions).toHaveLength(1);
    const [evt] = reactions[0] as unknown as [{ conversationKey: string }];
    expect(evt.conversationKey).toBe(TURN_KEY);
  });
});

// ------------------------------------------------- repeated proactive sends

/**
 * An unstamped (team-only) proactive send on Grid, made TWICE on the same
 * adapter inside one identity-cache window, the second message carrying a
 * bound button that is then clicked through the signed handler. With
 * `afterTtl`, the identity cache then expires and the same thread posts
 * again. Every target, stamp and click must use the posting installation's
 * own org-wide flag, also when the directory's flag is stale (R6-A1).
 */
async function runRepeatedProactiveRow(
  r: Row,
  tag: string,
  exp: Expectation,
  afterTtl: boolean,
) {
  const store = new MemoryStore();
  const a = makeAdapter(r);
  const channelA = channelFor(a, store);
  await channelA.ɵruntime.start();
  const stops = [() => channelA.ɵruntime.stop()];
  try {
    await a.adapter.handler!(signedEvent(turnMention(r, `Ev-${tag}`)));
    await settle();
    let channel = channelA;
    let target = a;
    if (r.dir !== "learned") {
      target = makeAdapter(r);
      channel = channelFor(
        target,
        r.dir === "replica" ? store : seededStore(r),
      );
      await channel.ɵruntime.start();
      stops.push(() => channel.ɵruntime.stop());
    }
    let now = Date.now();
    (
      target.adapter as unknown as { workspaces: { nowMs: () => number } }
    ).workspaces.nowMs = () => now;
    target.sends.length = 0;
    target.resetEgress();
    const C = posting(r);
    const address = {
      platform: "slack",
      teamId: "T5",
      channel: "C1",
      threadTs: "5.000001",
    } as ConversationAddress;
    const clicks: unknown[] = [];
    const sendTwice = async () => {
      await (await channel.thread(address)).post("first");
      const dm = await channel.openDirect({
        platform: "slack",
        teamId: "T5",
        userId: "U5",
      });
      await (await channel.thread(dm)).post("dm");
      const second = await channel.thread(address);
      await second.post(
        Actions({
          children: [
            Button({
              value: "again",
              onClick: (ctx) => {
                clicks.push(ctx.action.value);
              },
              children: "Again",
            }),
          ],
        }),
      );
      return second;
    };
    if (exp.outcome !== "delivered") {
      await expect(sendTwice()).rejects.toBeInstanceOf(Error);
      return;
    }
    const second = await sendTwice();
    await settle();
    // Both sends' lookups: the row's first-send sources and nothing else.
    expect([...new Set(target.sends.map((s) => JSON.stringify(s)))]).toEqual(
      exp.sources.map((s) => JSON.stringify(s)),
    );
    const posted = target.egress.posts.at(-1)!;
    const actionId = firstButton(posted.blocks);
    const ts = `${100 + target.egress.posts.length}.0001`;

    target.ingress.length = 0;
    const res = await target.adapter.handler!(
      signedInteraction({
        type: "block_actions",
        ...clickerFields({ ...r, org: "same team" }),
        trigger_id: "trig-r",
        channel: { id: "C1", name: "c1" },
        container: {
          type: "message",
          channel_id: "C1",
          message_ts: ts,
          thread_ts: "5.000001",
          is_ephemeral: false,
        },
        message: {
          type: "message",
          subtype: "bot_message",
          ts,
          thread_ts: "5.000001",
          bot_id: "BB",
          user: "UB",
          team: "T5",
        },
        actions: [
          {
            type: "button",
            action_id: actionId,
            value: "again",
            action_ts: "9.9",
          },
        ],
      }),
    );
    expect(res.status).toBe(200);
    await settle();
    expect(target.ingress).toEqual([C]);
    expect(clicks).toEqual(["again"]);

    if (!afterTtl) return;
    now += 10 * 60 * 1000;
    target.sends.length = 0;
    await second.post("after the cache window");
    expect(target.sends).toEqual([C]);
  } finally {
    for (const stop of stops) await stop();
  }
}

describe("Slack routing matrix: an unstamped Grid proactive send made twice in one cache window, its button clicked (R6-A1)", () => {
  const rows = RUN.filter(
    (r) => r.surface === "proactive send" && r.stamp === "unstamped" && grid(r),
  );

  it("covers every unstamped Grid proactive row", () => {
    expect(rows).toHaveLength(1 * 2 * 5);
  });

  for (const r of rows) {
    const exp = expectation(r);
    const base = `${r.install} | ${r.dir} → ${exp.outcome}`;
    const tag = `twice|${r.install}|${r.dir}`.replace(/[^A-Za-z0-9|-]/g, "_");
    const what =
      exp.outcome === "delivered"
        ? "the second send's button resolves"
        : "the second send is dropped too";
    it(`${base}: ${what}`, () => runRepeatedProactiveRow(r, tag, exp, false));
    if (exp.outcome === "delivered") {
      it(`${base}: the thread posts again after the cache TTL`, () =>
        runRepeatedProactiveRow(r, `${tag}|ttl`, exp, true));
    }
  }
});
