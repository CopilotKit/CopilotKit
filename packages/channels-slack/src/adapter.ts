import { App, LogLevel } from "@slack/bolt";
import type { AuthorizeResult, AuthorizeSourceData } from "@slack/bolt";
import { WebClient } from "@slack/web-api";
import type {
  ChatStartStreamArguments,
  ChatAppendStreamArguments,
  ChatStopStreamArguments,
  ChatPostMessageArguments,
  ChatUpdateArguments,
} from "@slack/web-api";
import type { AnyChunk, KnownBlock } from "@slack/types";
import type {
  PlatformAdapter,
  SurfaceCapabilities,
  IngressSink,
  InteractionEvent,
  RunRenderer,
  ReplyTarget as BotReplyTarget,
  ConversationStore,
  AgentSession,
  MessageRef,
  ProviderActor,
  UserQuery,
  EphemeralResult,
  NativePayload,
  ReplyContinuationOptions,
  IngressIdentityContext,
  PlatformEventAuthorization,
  ConversationAddress,
  AddressedTarget,
  OpenDirectInput,
  AdapterStartContext,
} from "@copilotkit/channels-core";
import { NotReachableError } from "@copilotkit/channels-core";
import type { AbstractAgent } from "@ag-ui/client";
import type {
  ChannelNode,
  ThreadMessage,
  EmojiValue,
} from "@copilotkit/channels-ui";
import { toPlatformEmoji } from "@copilotkit/channels-ui";
import { SlackConversationStore } from "./conversation-store.js";
import { FetchReceiver } from "./fetch-receiver.js";
import {
  Workspaces,
  describeSlackError,
  resolveWorkspace,
  postingInstallation,
  InstallationDirectory,
  stampBlocksWorkspace,
} from "./workspaces.js";
import type {
  SlackAuthorize,
  SlackInstallation,
  SlackWorkspaceContext,
} from "./workspaces.js";
import { attachSlackListener } from "./slack-listener.js";
import { createRunRenderer } from "./event-renderer.js";
import {
  decodeInteraction,
  decodeReaction,
  decodeViewSubmission,
  decodeViewClosed,
  conversationKeyOf,
  parseConversationKey,
  postedMessageConversationKey,
} from "./interaction.js";
import {
  renderBlockKit,
  renderSlackMessage,
  buildFeedbackBlocks,
  FEEDBACK_ACTION_ID,
} from "./render/block-kit.js";
import { renderSlackModal } from "./render/modal.js";
import type { SlackRenderTransport } from "./render/transport.js";
import { ChunkedMessageStream } from "./chunked-message-stream.js";
import { NativeMessageStream } from "./native-stream.js";
import type { TextStream, NativeStreamTransport } from "./native-stream.js";
import { attachAssistant } from "./assistant.js";
import type { AssistantHandle } from "./assistant.js";
import { autoCloseOpenMarkdown } from "./auto-close-streaming.js";
import { slackFallbackText } from "./native-codec.js";
import { markdownToMrkdwn } from "./markdown-to-mrkdwn.js";
import {
  CHANNEL_SCOPE,
  DM_SCOPE,
  resolveSlackRespondToOptions,
} from "./types.js";
import type {
  ReplyTarget,
  SlackWorkspaceRef,
  SlackAssistantOptions,
  SlackFeedbackOptions,
  SlackRespondToOptions,
} from "./types.js";

export interface SlackAdapterOptions {
  /**
   * Slack bot token (xoxb-…) for a single workspace. Pass exactly one of
   * `botToken` or `authorize`.
   */
  botToken?: string;
  /**
   * Serve many workspaces from one app: resolves the installation of the
   * workspace an event comes from or a message goes to. Bolt calls it once
   * for every incoming event, with no cache (except `app_uninstalled` and
   * `tokens_revoked`, which skip it). Sends use a separate lookup that is
   * cached per workspace for 5 minutes, so a workspace you removed can keep
   * receiving sends for up to 5 minutes. The cache entry is dropped earlier
   * on an `app_uninstalled` event, a `tokens_revoked` event that revokes the
   * bot token (one for user tokens only keeps it), or when a send fails
   * with a revoked-token error. A lookup that throws is not cached.
   *
   * Return `null` when the app is not installed there: an incoming event is
   * acknowledged and dropped, and a send fails. A throw while handling an
   * incoming event depends on the ingress. `"handler"` answers 500, so Slack
   * delivers the event again. `"server"` answers 401. Socket Mode
   * acknowledges the event and drops it. Pass exactly one of `botToken` or
   * `authorize`.
   */
  authorize?: SlackAuthorize;
  /** Slack app-level token (xapp-…). Required for Socket Mode. In any mode, it also enables `authorizations()` on raw platform events (apps.event.authorizations.list). */
  appToken?: string;
  /** Signing secret; required for `ingress: "handler"` and `ingress: "server"`. */
  signingSecret?: string;
  /**
   * Use Socket Mode (default true). `false` selects `ingress: "server"`, which
   * requires `signingSecret`. Must agree with `ingress` when both are set.
   */
  socketMode?: boolean;
  /**
   * How events reach the adapter. "socket" (Socket Mode), "server" (own-port
   * HTTP server) or "handler" (a mountable web-standard `handler`, no server).
   * Defaults to "server" when `socketMode === false`, otherwise "socket".
   */
  ingress?: "socket" | "server" | "handler";
  /**
   * Handler mode only. Receives work that continues after the handler's
   * Response (the event's processing, feedback callbacks), so a serverless or
   * edge host can keep it alive: pass Vercel's `waitUntil` or a Workers
   * `ctx.waitUntil`. Without it the work runs unattended, which suits
   * long-lived servers.
   */
  waitUntil?: (work: Promise<unknown>) => void;
  /** HTTP port for `ingress: "server"` (ignored by the other ingresses). */
  port?: number;
  /** Bolt log level. */
  logLevel?: LogLevel;
  /** Custom-event names treated as interrupts by the run renderer. */
  interruptEventNames?: ReadonlySet<string>;
  /** Surface tool-call progress in Slack. Default false. */
  showToolStatus?: boolean;
  /**
   * Tuning for splitting a long reply across continuation messages once Slack's
   * per-message ceiling is reached. See {@link ReplyContinuationOptions}.
   */
  replyContinuation?: ReplyContinuationOptions;
  /**
   * Assistant-pane behavior ("Agents & AI Apps"). ON by default — the pane
   * activates whenever the app's Slack config has the toggle (see the README),
   * and lies dormant without it. Pass an object to customize, or `false` to
   * disable pane handling entirely.
   */
  assistant?: SlackAssistantOptions | false;
  /**
   * Controls which Slack message surfaces become bot turns. Defaults: DMs
   * respond, app mentions respond in-thread, and plain channel thread replies
   * require another app mention.
   */
  respondTo?: SlackRespondToOptions;
  /**
   * Reply-stream transport. "native" (default): `chat.startStream` wherever the
   * reply target is a thread; flat DMs and workspaces where the streaming API
   * is unavailable fall back to legacy automatically. "legacy": the shipped
   * `chat.update` transport.
   */
  streaming?: "native" | "legacy";
  /**
   * Opt-in native AI feedback buttons (👍/👎). When set, streamed replies on
   * the native path finalize with a `feedback_buttons` row and clicks are
   * routed to `onFeedback` (they never reach the engine). Omit for no feedback.
   */
  feedback?: SlackFeedbackOptions;
}

/** Thrown from Bolt's authorize when a workspace has no installation. */
class NotInstalledSignal extends Error {
  constructor(message = "[slack-adapter] workspace not installed") {
    super(message);
    this.name = "NotInstalledSignal";
  }
}

/**
 * Adapts the public `authorize` to Bolt's authorize contract. For a click,
 * Bolt's source team is the clicking user's (`body.team.id`); in a Slack
 * Connect channel that is not the workspace whose bot posted the clicked
 * message, so the click is authorized (and keyed, via the returned `teamId`)
 * for the message's own workspace instead, as Bolt already does for modal
 * submissions with `view.app_installed_team_id`. An ephemeral message's
 * click carries no message: its workspace is the one stamped onto the
 * clicked action's id at post time (see `interactionSurfaceWorkspace`).
 * The enterprise and org-wide flag come from the same posting side, not from
 * the clicker (the stamp, else the installation the adapter already used for
 * that team, see `InstallationDirectory`); when Bolt fills the returned
 * (absent) enterprise from the clicker's payload, `resolveWorkspace`
 * overrides it the same way. The learned installation is read through to
 * the Channel's state store first. An event's own installation (Slack's
 * `authorizations[0]`) is recorded in `directory` once `authorize` accepts it.
 */
function boltAuthorize(
  authorize: SlackAuthorize,
  directory: InstallationDirectory,
): (
  source: AuthorizeSourceData<boolean>,
  body?: unknown,
) => Promise<AuthorizeResult> {
  return async (source, body) => {
    // The posting side's whole triple, never its team with the clicker's
    // enterprise: that pair names no installation (see postingInstallation).
    const surface = postingInstallation(body);
    const unstamped =
      surface !== undefined &&
      surface.enterpriseId === undefined &&
      !surface.isEnterpriseInstall;
    // Read the surface team's installation through to the state store, so
    // `postingInstallation` (here and in `resolveWorkspace`) finds it.
    const learned = unstamped
      ? await directory.load(surface.teamId)
      : undefined;
    const posting = postingInstallation(body, directory.lookup);
    // An org-wide install's event: Bolt's team is the envelope's, which in
    // Slack Connect is the other org's. Use the receiving workspace instead.
    const orgWideTeam = posting ? undefined : orgWideEventTeam(body);
    if (orgWideTeam === null) {
      throw new NotInstalledSignal(
        "[slack-adapter] org-wide event from another org names no receiving workspace (no context_team_id); dropped",
      );
    }
    const first = posting
      ? {
          teamId: posting.teamId,
          enterpriseId: posting.enterpriseId,
          isEnterpriseInstall: posting.isEnterpriseInstall === true,
        }
      : {
          teamId: orgWideTeam ?? source.teamId,
          enterpriseId: source.enterpriseId,
          isEnterpriseInstall: source.isEnterpriseInstall,
        };
    // An unstamped surface with a learned installation resolves to it, and
    // that may be stale (the app reinstalled org-wide or per workspace
    // since): then try the same team and enterprise with the other flag.
    // Both name the surface team's own enterprise, never the clicker's.
    const candidates =
      learned?.enterpriseId !== undefined
        ? [first, { ...first, isEnterpriseInstall: !first.isEnterpriseInstall }]
        : [first];
    let installation: SlackInstallation | null = null;
    let chosen = first;
    for (const candidate of candidates) {
      chosen = candidate;
      installation = await authorize({ ...candidate, userId: source.userId });
      if (installation) break;
    }
    if (!installation) throw new NotInstalledSignal();
    const { teamId, enterpriseId } = chosen;
    if (learned && chosen !== first) {
      // Keep resolveWorkspace on the installation that was accepted.
      directory.record({ ...chosen, teamId: learned.teamId });
    }
    const installedTeam = eventInstallationTeam(body);
    if (!posting && installedTeam !== undefined && installedTeam === teamId) {
      directory.record({
        teamId: installedTeam,
        enterpriseId,
        isEnterpriseInstall: source.isEnterpriseInstall,
      });
    }
    return {
      botToken: installation.botToken,
      botUserId: installation.botUserId,
      botId: installation.botId,
      userToken: installation.userToken,
      teamId,
      enterpriseId,
    };
  };
}

/**
 * Whether a `tokens_revoked` event revokes bot tokens: Slack lists them in
 * `tokens.bot`, and user tokens in `tokens.oauth`. An event naming user
 * tokens only leaves the bot installation valid.
 */
function revokesBotTokens(event: unknown): boolean {
  const bot = (event as { tokens?: { bot?: unknown } } | undefined)?.tokens
    ?.bot;
  return Array.isArray(bot) && bot.length > 0;
}

/**
 * The installation's own team as Slack names it in an Events API payload's
 * `authorizations[0]`; undefined for any other payload, and for an org-wide
 * install (whose entry has no team). Bolt pairs it with that entry's own
 * enterprise, so the pair is the installation, never another org's.
 */
function eventInstallationTeam(body: unknown): string | undefined {
  const b = body as {
    type?: unknown;
    authorizations?: Array<{ team_id?: unknown } | null> | null;
  } | null;
  if (b?.type !== "event_callback") return undefined;
  return nonEmptyString(b.authorizations?.[0]?.team_id);
}

/**
 * The receiving workspace of an Events API payload delivered to an org-wide
 * install, whose `authorizations[0]` names the enterprise but no team. Bolt
 * then takes the envelope's `team_id`, which Slack sets to the workspace the
 * event came from: in a Slack Connect channel another org's team. Paired with
 * this installation's enterprise and org-wide flag that names no
 * installation, and it would key the turn apart from the conversation's
 * other ingress (the mention, the clicks on the bot's messages), all under
 * the receiving workspace. In order:
 * 1. `context_team_id`, the workspace the app receives the event through,
 *    when `context_enterprise_id` is absent or this installation's;
 * 2. the envelope's `team_id`, unless the envelope's `enterprise_id` is
 *    another org's (Bolt's own choice, kept for payloads without context);
 * 3. `null`: nothing in the payload names a workspace of this installation.
 * Undefined for any other payload (Bolt's source stands).
 */
function orgWideEventTeam(body: unknown): string | null | undefined {
  const b = body as {
    type?: unknown;
    team_id?: unknown;
    enterprise_id?: unknown;
    context_team_id?: unknown;
    context_enterprise_id?: unknown;
    authorizations?: Array<{
      team_id?: unknown;
      enterprise_id?: unknown;
      is_enterprise_install?: unknown;
    } | null> | null;
  } | null;
  if (b?.type !== "event_callback") return undefined;
  const auth = b.authorizations?.[0];
  const enterprise = nonEmptyString(auth?.enterprise_id);
  if (
    auth?.is_enterprise_install !== true ||
    enterprise === undefined ||
    nonEmptyString(auth.team_id) !== undefined
  ) {
    return undefined;
  }
  const contextTeam = nonEmptyString(b.context_team_id);
  const contextEnterprise = nonEmptyString(b.context_enterprise_id);
  if (
    contextTeam !== undefined &&
    (contextEnterprise === undefined || contextEnterprise === enterprise)
  ) {
    return contextTeam;
  }
  const envelopeTeam = nonEmptyString(b.team_id);
  const envelopeEnterprise = nonEmptyString(b.enterprise_id);
  if (
    envelopeTeam !== undefined &&
    (envelopeEnterprise === undefined || envelopeEnterprise === enterprise)
  ) {
    return envelopeTeam;
  }
  return null;
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Slack `PlatformAdapter`: ingress via Bolt, egress via Block Kit + streaming. */
export class SlackAdapter implements PlatformAdapter {
  readonly platform = "slack";
  readonly capabilities: SurfaceCapabilities;
  readonly ackDeadlineMs = 3000;

  readonly app: App;
  /** Web-standard request handler; present only with `ingress: "handler"`. */
  readonly handler?: (request: Request) => Promise<Response>;
  private readonly ingress: "socket" | "server" | "handler";
  /** Handler mode: true between the end of start() and stop(). */
  private accepting = false;
  client: WebClient;
  botUserId = "";
  private botId: string | undefined;
  private appId: string | undefined;
  private readonly store: SlackConversationStore;
  private sink: IngressSink | undefined;
  /** Per-id cache for sender-profile resolution (repeat turns are cheap). */
  private readonly userCache = new Map<string, ProviderActor>();
  /** Set once the Assistant middleware is attached (when assistant !== false). */
  private assistantHandle: AssistantHandle | undefined;
  /** Our team id (from auth.test); native channel streams need it. */
  private teamId: string | undefined;
  /** Per-workspace bot identity: one fixed workspace, or many via `authorize`. */
  private readonly workspaces: Workspaces;
  /** Installations used per team; a click's or modal's surface enterprise. */
  private readonly directory = new InstallationDirectory();

  constructor(private readonly opts: SlackAdapterOptions) {
    const assistantEnabled = opts.assistant !== false;
    this.capabilities = {
      supportsMessageEvents: true,
      supportsModals: true,
      supportsTyping: false,
      supportsReactions: true,
      supportsStreaming: true,
      supportsEphemeral: true,
      maxBlocksPerMessage: 50,
      supportsSuggestedPrompts: assistantEnabled,
      supportsThreadTitle: assistantEnabled,
    };
    if (opts.botToken !== undefined && opts.authorize !== undefined) {
      throw new Error("[slack-adapter] pass botToken or authorize, not both");
    }
    if (opts.botToken === undefined && opts.authorize === undefined) {
      throw new Error("[slack-adapter] botToken or authorize is required");
    }
    const authorize = opts.authorize;
    // Authorize mode hands Bolt a per-event authorize instead of a token.
    const credentials = authorize
      ? { authorize: boltAuthorize(authorize, this.directory) }
      : { token: opts.botToken };
    if (
      opts.ingress !== undefined &&
      opts.socketMode !== undefined &&
      opts.socketMode !== (opts.ingress === "socket")
    ) {
      throw new Error(
        `[slack-adapter] socketMode: ${opts.socketMode} contradicts ingress: "${opts.ingress}"; pass only ingress`,
      );
    }
    this.ingress =
      opts.ingress ?? (opts.socketMode === false ? "server" : "socket");
    if (this.ingress === "socket" && !opts.appToken) {
      throw new Error("[slack-adapter] appToken is required for Socket Mode");
    }
    if (this.ingress === "server" && !opts.signingSecret) {
      throw new Error(
        '[slack-adapter] signingSecret is required for ingress: "server"',
      );
    }
    if (opts.waitUntil && this.ingress !== "handler") {
      throw new Error('[slack-adapter] waitUntil requires ingress: "handler"');
    }
    if (this.ingress === "handler") {
      if (!opts.signingSecret) {
        throw new Error(
          '[slack-adapter] signingSecret is required for ingress: "handler"',
        );
      }
      const receiver = new FetchReceiver({
        signingSecret: opts.signingSecret,
        waitUntil: opts.waitUntil,
      });
      this.app = new App({
        ...credentials,
        receiver,
        logLevel: opts.logLevel ?? LogLevel.INFO,
        deferInitialization: true,
      });
      // Until start() has attached the listeners, Bolt would ack an event
      // with 200 and drop it. Answer 503 so Slack delivers it again.
      this.handler = (request) =>
        this.accepting
          ? receiver.handle(request)
          : Promise.resolve(new Response(null, { status: 503 }));
    } else {
      this.app = new App({
        ...credentials,
        appToken: opts.appToken,
        signingSecret: opts.signingSecret,
        socketMode: this.ingress === "socket",
        logLevel: opts.logLevel ?? LogLevel.INFO,
        // Without this, Bolt's constructor fires a background auth.test that
        // can't be awaited or error-handled (and phones home from unit tests).
        // start() owns initialization: app.init() below, then our own awaited
        // auth.test — construction stays side-effect-free.
        deferInitialization: true,
      });
    }
    if (authorize) {
      // Not installed: swallowing the error lets Bolt ack (200) and drop the
      // event. Anything else rejects before the ack and the event never
      // reaches the sink. What the receiver does then depends on the ingress:
      // our fetch receiver ("handler") answers 500; Bolt's HTTPReceiver
      // ("server") answers 401 (the error carries Bolt's authorization code);
      // Bolt's SocketModeReceiver acks the event and drops it.
      this.app.error(async (error) => {
        if (error instanceof NotInstalledSignal) return;
        throw error;
      });
    }
    this.client = this.app.client;
    const logLevel = opts.logLevel ?? LogLevel.INFO;
    this.workspaces = new Workspaces(
      authorize
        ? {
            authorize,
            directory: this.directory,
            makeClient: (token, teamId) =>
              new WebClient(token, { logLevel, teamId }),
          }
        : {
            single: () => ({
              botToken: opts.botToken!,
              botUserId: this.botUserId,
              botId: this.botId,
            }),
            // Read at call time so a replaced `client` is the one used.
            singleClient: () => this.client,
          },
    );
    this.store = new SlackConversationStore({
      client: this.client,
      botUserId: "",
      botToken: opts.botToken ?? "",
      ...(authorize
        ? {
            credentialsFor: (key) =>
              this.workspaceCredentials(
                key.teamId,
                key.enterpriseId,
                key.isEnterpriseInstall,
              ),
          }
        : {}),
    });
  }

  /** WebClient on the app-level token, created on first use. */
  private appTokenClient?: WebClient;

  /** Every authorization of an event, across all pages. */
  private async listAuthorizations(
    eventContext: string,
  ): Promise<PlatformEventAuthorization[]> {
    this.appTokenClient ??= new WebClient(this.opts.appToken, {
      logLevel: this.opts.logLevel ?? LogLevel.INFO,
    });
    const out: PlatformEventAuthorization[] = [];
    let cursor: string | undefined;
    do {
      const res = await this.appTokenClient.apps.event.authorizations.list({
        event_context: eventContext,
        ...(cursor ? { cursor } : {}),
      });
      for (const a of res.authorizations ?? []) {
        out.push({
          teamId: a.team_id,
          userId: a.user_id,
          isBot: a.is_bot === true,
        });
      }
      cursor = res.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return out;
  }

  async start(sink: IngressSink, ctx?: AdapterStartContext): Promise<void> {
    this.sink = sink;
    // A shared store lets replicas (and restarts) resolve a click's surface
    // installation the same way; without one the directory is per process.
    this.directory.attach(ctx?.stateStore);

    // Deferred from the constructor (see above); Bolt requires init() before
    // app.start(), and doing it here surfaces auth/config errors to the caller.
    await this.app.init();

    // Resolve our own bot user id before attaching the listener so the loop
    // guard (skip our own posts) is in place from the first event. Authorize
    // mode has no bot token at start; identity is resolved per event.
    if (!this.workspaces.multi) {
      const auth = await this.withClient(undefined, (c) => c.auth.test());
      this.botUserId = auth.user_id as string;
      this.botId =
        typeof auth.bot_id === "string" && auth.bot_id.length > 0
          ? auth.bot_id
          : undefined;
      this.appId =
        typeof auth.app_id === "string" && auth.app_id.length > 0
          ? auth.app_id
          : undefined;
      this.teamId = auth.team_id as string | undefined;
      (this.store as unknown as { botUserId: string }).botUserId =
        this.botUserId;
    }

    // Raw platform events: every verified Events API event is handed to the
    // sink beside (never instead of) normal routing, so it cannot change what
    // becomes a turn. This is global middleware registered BEFORE the
    // Assistant: Bolt's `Assistant` middleware claims threaded DMs and
    // `assistant_thread_*` events without calling next(), so a listener would
    // never see them. Delivery runs concurrently with the rest of the chain
    // and is awaited after it, so routing is not delayed and every event is
    // delivered exactly once.
    if (sink.onPlatformEvent) {
      const onPlatformEvent = sink.onPlatformEvent.bind(sink);
      const deliver = async (
        event: { type: string },
        body: unknown,
        context: unknown,
      ): Promise<void> => {
        try {
          const b = body as Record<string, unknown>;
          const eventContext = nonEmptyString(b.event_context);
          // Same rule as turns: Bolt's installation first, payload as fallback.
          const ws = resolveWorkspace(body, context as SlackWorkspaceContext);
          const teamId = nonEmptyString(ws.teamId);
          const enterpriseId = nonEmptyString(ws.enterpriseId);
          await onPlatformEvent({
            platform: "slack",
            workspace: {
              ...(teamId ? { id: teamId } : {}),
              ...(enterpriseId ? { enterpriseId } : {}),
              ...(ws.isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
            },
            eventId: nonEmptyString(b.event_id),
            type: event.type,
            payload: body,
            ...(this.opts.appToken
              ? {
                  authorizations: async () =>
                    eventContext ? this.listAuthorizations(eventContext) : [],
                }
              : {}),
          });
        } catch (err) {
          console.warn(
            "[slack-adapter] platform event handler failed:",
            describeSlackError(err),
          );
        }
      };
      this.app.use(async (args) => {
        const { body, context, next } = args;
        const event = (args as { event?: { type?: unknown } }).event;
        if (
          (body as { type?: unknown }).type !== "event_callback" ||
          typeof event?.type !== "string"
        ) {
          await next();
          return;
        }
        const delivered = deliver(event as { type: string }, body, context);
        try {
          await next();
        } finally {
          await delivered;
        }
      });
    }

    // Attach the assistant-pane middleware (after the platform-event tap,
    // before the message listener, when enabled) so its
    // `isAssistantThread` predicate is available to the message listener's
    // no-double-delivery guard below.
    if (this.opts.assistant !== false) {
      this.assistantHandle = attachAssistant({
        app: this.app,
        sink,
        opts: this.opts.assistant ?? {},
        identityContext: (input) => this.identityContext(input),
        multiWorkspace: this.workspaces.multi,
        ...(this.opts.appToken
          ? { listAuthorizations: (ec) => this.listAuthorizations(ec) }
          : {}),
      });
    }

    attachSlackListener({
      app: this.app,
      store: this.store,
      botUserId: this.botUserId,
      botId: this.botId,
      appId: this.appId,
      respondTo: resolveSlackRespondToOptions(this.opts.respondTo),
      isAssistantThread: this.assistantHandle?.isAssistantThread,
      multiWorkspace: this.workspaces.multi,
      ...(this.opts.appToken
        ? { listAuthorizations: (ec) => this.listAuthorizations(ec) }
        : {}),
      onTurn: async (turn) => {
        const teamId = this.workspaces.multi
          ? turn.workspace?.teamId
          : undefined;
        const conversationKey = conversationKeyOf(turn.conversation, teamId);
        const actor = turn.senderUserId
          ? { id: turn.senderUserId, kind: "human" as const }
          : { id: "", kind: "unknown" as const };
        await sink.onTurn({
          conversationKey,
          // Carry the sender id so native channel streams can pass
          // `recipient_user_id` to chat.startStream.
          replyTarget: {
            ...turn.replyTarget,
            recipientUserId: turn.senderUserId,
            ...this.workspaceTarget(turn.workspace),
          },
          userText: turn.userText,
          operation: turn.operation,
          actor,
          identityContext: this.identityContext({
            conversationKey,
            conversationKind:
              turn.conversation.scope === DM_SCOPE ? "direct" : "thread",
            trigger: "message",
            eventId: turn.eventId,
            actor,
            raw: { operation: turn.operation },
            workspace: turn.workspace,
          }),
          // Stable per-delivery id for inbound dedup (Events API event_id, or a
          // fallback derived by the listener); undefined when unavailable.
          eventId: turn.eventId,
          platform: "slack",
        });
      },
      onCommand: async (cmd) => {
        const teamId = this.workspaces.multi
          ? cmd.workspace?.teamId
          : undefined;
        const conversationKey = conversationKeyOf(cmd.conversation, teamId);
        const actor = cmd.senderUserId
          ? { id: cmd.senderUserId, kind: "human" as const }
          : { id: "", kind: "unknown" as const };
        await sink.onCommand({
          command: cmd.command,
          text: cmd.text,
          // Slack delivers args as free text only; structured `rawOptions`
          // are a Discord-style capability, so they're left unset here.
          conversationKey,
          replyTarget: {
            ...cmd.replyTarget,
            ...this.workspaceTarget(cmd.workspace),
          },
          actor,
          identityContext: this.identityContext({
            conversationKey,
            conversationKind:
              cmd.conversation.scope === DM_SCOPE ? "direct" : "thread",
            trigger: "command",
            eventId: cmd.eventId,
            actor,
            raw: { command: cmd.command },
            workspace: cmd.workspace,
          }),
          // Stable per-invocation id for inbound dedup (command:user:trigger_id).
          eventId: cmd.eventId,
          platform: "slack",
          triggerId: cmd.triggerId,
        });
      },
    });

    // An uninstall, or a revocation of the bot token, ends the workspace's
    // installation: drop it from the cache and the learned directory so the
    // next send asks `authorize` again. A `tokens_revoked` that names only
    // user tokens (`tokens.oauth`) leaves the bot installation valid, so it
    // drops nothing: sends use the bot token, and no user-token client is
    // cached. Bolt skips authorize for these two events, so they arrive even
    // when it returns null.
    if (this.workspaces.multi) {
      this.app.event("app_uninstalled", async ({ body, context }) => {
        this.evictInstallation(body, context);
      });
      this.app.event("tokens_revoked", async ({ body, context, event }) => {
        if (revokesBotTokens(event)) this.evictInstallation(body, context);
      });
    }

    // Every block_actions click → decode to an opaque-id InteractionEvent and
    // hand to the sink. The matching `ck:` action either resolves an awaiting
    // HITL picker or dispatches via the ActionRegistry; unrelated clicks decode
    // to events the bot harmlessly ignores.
    this.app.action(/.*/, async ({ ack, body, context }) => {
      await ack();
      // Native feedback-row clicks are handled adapter-locally and never reach
      // the engine's interaction dispatch (which would swallow the unknown id).
      if (this.handleFeedbackClick(body, context)) return;
      const evt = this.decodeInteractionIn(body, context);
      if (evt) await sink.onInteraction(evt);
    });

    this.app.event("reaction_added", async ({ event, body, context }) => {
      // Loop guard: Slack delivers reaction events for the bot's OWN reactions
      // (e.g. our addReaction egress), which would echo back as phantom user
      // reactions. Skip them, like every other ingress path guards botUserId.
      // In multi mode the bot user id is the event's workspace's own.
      if (event.user === this.reactionBotUserId(context)) return;
      const workspace = this.reactionWorkspace(body, context);
      const evt = decodeReaction(event, true, workspace);
      if (!evt) return;
      await this.recordReactedThread(evt.messageRef);
      // Enrich the reactor to parity with onTurn/onCommand so per-user
      // attribution (e.g. senderContext(evt.user) → filter by email) works
      // for reaction-triggered runs, not just mentions and commands.
      if (event.user) evt.actor = { id: event.user, kind: "human" };
      evt.identityContext = this.identityContext({
        conversationKey: evt.conversationKey,
        conversationKind: "thread",
        trigger: "reaction",
        actor: evt.actor ?? { id: "", kind: "unknown" },
        raw: { rawEmoji: evt.rawEmoji, added: evt.added },
        workspace,
      });
      await sink.onReaction(evt);
    });
    this.app.event("reaction_removed", async ({ event, body, context }) => {
      if (event.user === this.reactionBotUserId(context)) return;
      const workspace = this.reactionWorkspace(body, context);
      const evt = decodeReaction(event, false, workspace);
      if (!evt) return;
      await this.recordReactedThread(evt.messageRef);
      if (event.user) evt.actor = { id: event.user, kind: "human" };
      evt.identityContext = this.identityContext({
        conversationKey: evt.conversationKey,
        conversationKind: "thread",
        trigger: "reaction",
        actor: evt.actor ?? { id: "", kind: "unknown" },
        raw: { rawEmoji: evt.rawEmoji, added: evt.added },
        workspace,
      });
      await sink.onReaction(evt);
    });

    // Modal submit: route to the engine and ack. When the handler returns
    // per-field errors, ack with `response_action: "errors"` (keeps the modal
    // open with inline messages); otherwise a plain ack closes the modal.
    // A catch-all `/.*/` callback_id constraint defaults to `view_submission`.
    this.app.view(/.*/, async ({ ack, body, view, context }) => {
      const actor = body.user?.id
        ? { id: body.user.id, kind: "human" as const, name: body.user.name }
        : undefined;
      const event = decodeViewSubmission(view, actor);
      event.identityContext = this.identityContext({
        conversationKey: event.conversationKey ?? `modal:${event.callbackId}`,
        conversationKind: "modal",
        trigger: "modal-submit",
        actor: actor ?? { id: "", kind: "unknown" },
        raw: { callbackId: event.callbackId },
        workspace: this.viewWorkspace(
          body,
          context,
          event.replyTarget as ReplyTarget | undefined,
        ),
      });
      const result = await sink.onModalSubmit(event);
      if (result?.errors) {
        await ack({ response_action: "errors", errors: result.errors });
      } else {
        await ack();
      }
    });
    // Modal dismissed (only delivered when the view set `notify_on_close`).
    this.app.view(
      { type: "view_closed", callback_id: /.*/ },
      async ({ ack, body, view, context }) => {
        const actor = body.user?.id
          ? { id: body.user.id, kind: "human" as const, name: body.user.name }
          : undefined;
        const event = decodeViewClosed(view, actor);
        event.identityContext = this.identityContext({
          conversationKey: event.conversationKey ?? `modal:${event.callbackId}`,
          conversationKind: "modal",
          trigger: "modal-close",
          actor: actor ?? { id: "", kind: "unknown" },
          raw: { callbackId: event.callbackId },
          workspace: this.viewWorkspace(
            body,
            context,
            event.replyTarget as ReplyTarget | undefined,
          ),
        });
        await sink.onModalClose(event);
        await ack();
      },
    );

    this.accepting = true;

    // Handler mode has no server to start; Socket Mode ignores the port and
    // server mode binds it.
    if (this.ingress !== "handler") {
      await this.app.start(this.opts.port ?? 0);
    }
  }

  async stop(): Promise<void> {
    this.accepting = false;
    await this.app.stop();
  }

  render(ir: ChannelNode[]) {
    return renderBlockKit(ir);
  }

  /**
   * Render a message for the workspace `ws`. In multi-workspace mode every
   * minted action id carries that posting workspace, so a click on it is
   * authorized and keyed for the workspace that posted it even where Slack's
   * payload names only the clicker's (an ephemeral message in a Slack Connect
   * channel); see `interactionSurfaceWorkspace`. Single-token mode renders
   * as before.
   */
  private renderMessage(
    ir: ChannelNode[],
    ws: {
      teamId?: string;
      enterpriseId?: string;
      isEnterpriseInstall?: boolean;
    },
  ): ReturnType<typeof renderSlackMessage> {
    const rendered = renderSlackMessage(ir);
    if (!this.workspaces.multi || !ws.teamId) return rendered;
    stampBlocksWorkspace(rendered.blocks, {
      teamId: ws.teamId,
      ...(ws.enterpriseId ? { enterpriseId: ws.enterpriseId } : {}),
      ...(ws.isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
    });
    return rendered;
  }

  async post(target: BotReplyTarget, ir: ChannelNode[]): Promise<MessageRef> {
    const t = target as ReplyTarget;
    const { blocks, accent } = this.renderMessage(ir, t);
    const summary = slackFallbackText(ir);
    // Suppress Slack link/media unfurling: a card with many links (e.g. an
    // issue_list of Linear URLs) would otherwise spawn a wall of preview
    // attachments. The gen-UI card IS the presentation.
    const base = {
      channel: t.channel,
      thread_ts: t.threadTs,
      unfurl_links: false,
      unfurl_media: false,
      // Short one-line notification/a11y fallback. Slack does NOT render a
      // top-level `text` as the message body when `blocks`/`attachments` are
      // present, so this is safe on both paths.
      text: summary,
    };
    // ACCENT path: render the colored attachment card. The attachment carries
    // ONLY `{ color, blocks }` — adding a legacy `fallback` field alongside
    // `blocks` makes Slack reject the payload with `invalid_attachments`.
    const args: ChatPostMessageArguments = accent
      ? { ...base, attachments: [{ color: accent, blocks }] }
      : { ...base, blocks };
    const res = await this.withClient(t, (c) => c.chat.postMessage(args));
    return {
      id: res.ts as string,
      channel: t.channel,
      ts: res.ts,
      threadTs: postedThreadTs(res, t),
      ...this.refWorkspace(t),
    };
  }

  async update(ref: MessageRef, ir: ChannelNode[]): Promise<void> {
    const channel = channelOf(ref);
    const { blocks, accent } = this.renderMessage(ir, ref as SlackMessageRef);
    const summary = slackFallbackText(ir);
    // Mirror `post`'s accent/non-accent split. `chat.update` does not accept
    // the `unfurl_*` flags, so they are only set on `postMessage`.
    const args: ChatUpdateArguments = accent
      ? {
          channel,
          ts: ref.id,
          text: summary,
          attachments: [{ color: accent, blocks }],
        }
      : {
          channel,
          ts: ref.id,
          text: summary,
          blocks,
        };
    await this.withClient(ref as SlackMessageRef, (c) => c.chat.update(args));
  }

  async stream(
    target: BotReplyTarget,
    chunks: AsyncIterable<string>,
  ): Promise<MessageRef> {
    const t = target as ReplyTarget;
    let firstTs: string | undefined;
    let channel = t.channel;

    // The shipped chat.update streamer — also the automatic fallback for native.
    const makeLegacy = (): TextStream =>
      new ChunkedMessageStream({
        postPlaceholder: async (text) => {
          const posted = await this.withClient(t, (c) =>
            c.chat.postMessage({
              channel: t.channel,
              thread_ts: t.threadTs,
              text,
              unfurl_links: false,
              unfurl_media: false,
            }),
          );
          if (!posted.ts) throw new Error("postMessage returned no ts");
          if (!firstTs) {
            firstTs = posted.ts;
            channel = posted.channel ?? t.channel;
          }
          return posted.ts;
        },
        updateAt: async (ts, text) => {
          await this.withClient(t, (c) =>
            c.chat.update({ channel: t.channel, ts, text }),
          );
        },
        transform: (s) => markdownToMrkdwn(autoCloseOpenMarkdown(s)),
      });

    const useNative = this.useNativeStreaming(t);

    let sink: TextStream;
    if (useNative) {
      sink = new NativeMessageStream({
        transport: this.nativeTransport(t, (ts, ch) => {
          if (!firstTs) {
            firstTs = ts;
            channel = ch ?? t.channel;
          }
        }),
        fallback: makeLegacy,
        onStartFailure: () => {
          this.workspaces.streaming(t.teamId).nativeOk = false;
        },
        ...(this.opts.replyContinuation?.messageByteLimit !== undefined
          ? { messageByteLimit: this.opts.replyContinuation.messageByteLimit }
          : {}),
        ...(this.opts.replyContinuation?.maxMessages !== undefined
          ? { maxMessages: this.opts.replyContinuation.maxMessages }
          : {}),
        ...(this.opts.replyContinuation?.truncationMarker !== undefined
          ? { truncationMarker: this.opts.replyContinuation.truncationMarker }
          : {}),
      });
    } else {
      sink = makeLegacy();
    }

    let acc = "";
    for await (const chunk of chunks) {
      acc += chunk;
      sink.append(acc);
    }
    await sink.finish();

    return {
      id: firstTs ?? "",
      channel,
      ts: firstTs,
      ...this.refWorkspace(t),
    };
  }

  /**
   * Whether a reply to `t` streams natively (chat.startStream) rather than
   * through the legacy postMessage/update streamer. Slack streams only as
   * thread replies, so flat DMs stay legacy. A channel (non-DM) stream also
   * needs `recipient_user_id`, so a channel target without a recipient (an
   * address from `channel.thread`, a click with no user) stays legacy too:
   * its start would be rejected, and a rejected start marks the whole
   * workspace's native streaming as failed (`nativeOk`).
   */
  private useNativeStreaming(t: ReplyTarget): boolean {
    if (this.opts.streaming === "legacy" || !t.threadTs) return false;
    if (!t.channel.startsWith("D") && !t.recipientUserId) return false;
    return this.workspaces.streaming(t.teamId).nativeOk;
  }

  /**
   * Build the {@link NativeStreamTransport} (chat.startStream/appendStream/
   * stopStream) for a thread target. `onFirstTs` records the first streamed
   * message's ts/channel for the returned MessageRef. Native channel streams
   * pass `recipient_user_id` (the turn sender) + `recipient_team_id`; callers
   * build one only for targets {@link useNativeStreaming} accepts.
   */
  private nativeTransport(
    t: ReplyTarget,
    onFirstTs: (ts: string, channel?: string) => void,
  ): NativeStreamTransport {
    const threadTs = t.threadTs;
    if (!threadTs) {
      // Native streaming is only wired up where a thread exists (Slack requires
      // streams to be thread replies); the callers gate on this already.
      throw new Error("native streaming requires a thread_ts");
    }
    // `recipient_user_id` / `recipient_team_id` are required when streaming to a
    // channel and implicit in DMs / assistant threads — pass them only for
    // non-DM targets (DM channel ids start with "D").
    const isChannel = !t.channel.startsWith("D");
    const startStream = async (markdownText?: string): Promise<string> => {
      const args: ChatStartStreamArguments = {
        channel: t.channel,
        thread_ts: threadTs,
        task_display_mode: "timeline",
        ...(markdownText !== undefined ? { markdown_text: markdownText } : {}),
        ...(isChannel && t.recipientUserId
          ? { recipient_user_id: t.recipientUserId }
          : {}),
        ...(isChannel && (t.teamId ?? this.teamId)
          ? { recipient_team_id: t.teamId ?? this.teamId }
          : {}),
      };
      const res = await this.withClient(t, (c) => c.chat.startStream(args));
      if (!res.ts) throw new Error("startStream returned no ts");
      onFirstTs(res.ts, res.channel);
      return res.ts;
    };
    return {
      startStream: () => startStream(),
      startStreamWithText: startStream,
      appendText: async (ts, markdownText) => {
        const args: ChatAppendStreamArguments = {
          channel: t.channel,
          ts,
          markdown_text: markdownText,
        };
        await this.withClient(t, (c) => c.chat.appendStream(args));
      },
      appendChunks: async (ts, chunks: AnyChunk[]) => {
        const args: ChatAppendStreamArguments = {
          channel: t.channel,
          ts,
          chunks,
        };
        await this.withClient(t, (c) => c.chat.appendStream(args));
      },
      stopStream: async (ts, finalBlocks?: KnownBlock[]) => {
        const args: ChatStopStreamArguments = {
          channel: t.channel,
          ts,
          ...(finalBlocks && finalBlocks.length > 0
            ? { blocks: finalBlocks }
            : {}),
        };
        await this.withClient(t, (c) => c.chat.stopStream(args));
      },
    };
  }

  /**
   * The credentialed {@link SlackRenderTransport} the run renderer calls
   * (setStatus / postMessage / update), wrapping this adapter's `WebClient`.
   * Extracted so `createRunRenderer` stays Bolt-free and the managed Connector
   * Outbox can drive the identical renderer with its own sender.
   */
  private renderTransport(t: ReplyTarget): SlackRenderTransport {
    return {
      setStatus: async (a) => {
        await this.withClient(t, (c) => c.assistant.threads.setStatus(a));
      },
      postMessage: async (a) => {
        const res = await this.withClient(t, (c) =>
          c.chat.postMessage(a as ChatPostMessageArguments),
        );
        return { ts: res.ts };
      },
      updateMessage: async (a) => {
        await this.withClient(t, (c) =>
          c.chat.update(a as ChatUpdateArguments),
        );
      },
    };
  }

  /**
   * Route a `feedback_buttons` click to the configured feedback callback.
   * Returns `true` if this was a feedback click (so the caller skips the
   * engine's interaction dispatch). Best-effort: payload-shape or handler
   * errors are logged, never thrown.
   */
  private handleFeedbackClick(
    raw: unknown,
    context?: SlackWorkspaceContext,
  ): boolean {
    const feedback = this.opts.feedback;
    if (!feedback) return false;
    const body = raw as {
      actions?: Array<{ action_id?: string; value?: string }>;
      user?: { id?: string; name?: string; username?: string };
      channel?: { id?: string };
      container?: { channel_id?: string };
      message?: { ts?: string; thread_ts?: string };
    };
    const action = body.actions?.[0];
    if (action?.action_id !== FEEDBACK_ACTION_ID) return false;
    const sentiment = action.value === "negative" ? "negative" : "positive";
    const channel = body.channel?.id ?? body.container?.channel_id;
    const messageTs = body.message?.ts;
    if (!channel || !messageTs) {
      // It's a feedback click (so we still swallow it rather than forwarding to
      // the engine), but the payload lacked the refs the handler needs.
      console.warn(
        "[slack-adapter] feedback click missing channel/message ts; ignoring",
      );
      return true;
    }
    // Channel ids are workspace-scoped in multi-workspace mode; tell the
    // handler which tenant the click came from (same rule as every ingress).
    const workspace = this.interactionWorkspace(raw, context);
    const work = Promise.resolve(
      feedback.onFeedback({
        sentiment,
        channel,
        messageTs,
        ...(workspace?.teamId ? { teamId: workspace.teamId } : {}),
        ...(workspace?.enterpriseId
          ? { enterpriseId: workspace.enterpriseId }
          : {}),
        ...(workspace?.isEnterpriseInstall
          ? { isEnterpriseInstall: true }
          : {}),
        threadTs: body.message?.thread_ts,
        user: body.user?.id
          ? {
              id: body.user.id,
              kind: "human",
              name: body.user.name ?? body.user.username,
            }
          : undefined,
      }),
    ).catch((err) =>
      console.error("[slack-adapter] onFeedback handler failed:", err),
    );
    this.opts.waitUntil?.(work);
    return true;
  }

  async delete(ref: MessageRef): Promise<void> {
    await this.withClient(ref as SlackMessageRef, (c) =>
      c.chat.delete({ channel: channelOf(ref), ts: ref.id }),
    );
  }

  /**
   * True if `target` is a known assistant-pane thread (recorded by the
   * Assistant middleware). Pane targets drive native status and back the
   * pane-only `setSuggestedPrompts` / `setThreadTitle` methods.
   */
  private isPaneTarget(
    t: ReplyTarget,
  ): t is ReplyTarget & { threadTs: string } {
    return Boolean(
      t.threadTs &&
      this.assistantHandle?.isAssistantThread(t.channel, t.threadTs),
    );
  }

  createRunRenderer(target: BotReplyTarget): RunRenderer {
    const t = target as ReplyTarget;
    const assistantOpts: SlackAssistantOptions | undefined =
      this.opts.assistant === false ? undefined : (this.opts.assistant ?? {});
    const isPane = this.isPaneTarget(t);
    // Native `setStatus` ("is thinking…") works for any thread we can anchor it
    // to — pane, channel @-mention, tracked channel thread, or (via the carried
    // inbound ts) a flat DM. `assistant: false` opts out everywhere.
    const statusThreadTs = t.threadTs ?? t.statusTs;
    const status =
      assistantOpts && statusThreadTs
        ? {
            threadTs: statusThreadTs,
            isPane,
            config: assistantOpts.status ?? {},
          }
        : undefined;
    const useNative = this.useNativeStreaming(t);
    return createRunRenderer({
      transport: this.renderTransport(t),
      target: t,
      interruptEventNames: this.opts.interruptEventNames,
      showToolStatus: this.opts.showToolStatus,
      status,
      nativeStreaming: useNative
        ? {
            transport: this.nativeTransport(t, () => {}),
            onStartFailure: () => {
              this.workspaces.streaming(t.teamId).nativeOk = false;
            },
            // Pane threads keep composer status for tool progress; elsewhere
            // surface it as in-message task_update chunks (when supported).
            taskChunks:
              !isPane && this.workspaces.streaming(t.teamId).taskChunksOk,
            onChunkFailure: () => {
              this.workspaces.streaming(t.teamId).taskChunksOk = false;
            },
            ...(this.opts.replyContinuation !== undefined
              ? { replyContinuation: this.opts.replyContinuation }
              : {}),
          }
        : undefined,
      // Native AI feedback row (opt-in); only attached to native streamed
      // replies, so omit it on the legacy path.
      feedbackBlocks:
        useNative && this.opts.feedback
          ? buildFeedbackBlocks({
              positiveLabel: this.opts.feedback.positiveLabel,
              negativeLabel: this.opts.feedback.negativeLabel,
            })
          : undefined,
    });
  }

  /** Backs the capability-gated `Thread.setSuggestedPrompts` for pane threads. */
  async setSuggestedPrompts(
    target: BotReplyTarget,
    prompts: ReadonlyArray<{ title: string; message: string }>,
    opts?: { title?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    const t = target as ReplyTarget;
    if (!this.isPaneTarget(t)) {
      return {
        ok: false,
        error: "suggested prompts require an assistant-pane thread",
      };
    }
    try {
      await this.withClient(t, (c) =>
        c.assistant.threads.setSuggestedPrompts({
          channel_id: t.channel,
          thread_ts: t.threadTs,
          prompts: prompts.map((p) => ({
            title: p.title,
            message: p.message,
          })) as [
            { title: string; message: string },
            ...{ title: string; message: string }[],
          ],
          ...(opts?.title ? { title: opts.title } : {}),
        }),
      );
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  /** Backs the capability-gated `Thread.setTitle` for pane threads. */
  async setThreadTitle(
    target: BotReplyTarget,
    title: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const t = target as ReplyTarget;
    if (!this.isPaneTarget(t)) {
      return {
        ok: false,
        error: "thread title requires an assistant-pane thread",
      };
    }
    try {
      await this.withClient(t, (c) =>
        c.assistant.threads.setTitle({
          channel_id: t.channel,
          thread_ts: t.threadTs,
          title,
        }),
      );
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  /**
   * Durable address of a reply target, so a conversation can be posted to
   * outside a turn. Undefined when no workspace is known.
   */
  addressOf(target: BotReplyTarget): ConversationAddress | undefined {
    const t = target as ReplyTarget;
    const teamId = t.teamId ?? this.teamId;
    if (!teamId) return undefined;
    return {
      platform: "slack",
      teamId,
      ...(t.enterpriseId ? { enterpriseId: t.enterpriseId } : {}),
      ...(t.isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
      channel: t.channel,
      ...(t.threadTs ? { threadTs: t.threadTs } : {}),
    };
  }

  /**
   * Rebuild the reply target and conversation key for an address. In multi
   * mode the workspace's installation is resolved first, so an uninstalled
   * workspace throws NotInstalledError and never borrows another token. In
   * single mode an address for another workspace throws NotReachableError.
   */
  async targetFor(address: ConversationAddress): Promise<AddressedTarget> {
    if (address.platform !== "slack") {
      throw new NotReachableError(address.platform);
    }
    const multi = this.workspaces.multi;
    if (!multi) this.assertOwnWorkspace(address.teamId);
    // Multi mode: the installation the address names, an enterprise the
    // directory learned for its team included (see Workspaces.addressed).
    const ws = multi
      ? await this.workspaces.addressed(
          address.teamId,
          address.enterpriseId,
          address.isEnterpriseInstall,
        )
      : undefined;
    const { channel, threadTs } = address;
    const target: ReplyTarget = {
      channel,
      threadTs,
      ...(ws
        ? {
            teamId: ws.teamId,
            ...(ws.enterpriseId ? { enterpriseId: ws.enterpriseId } : {}),
            ...(ws.isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
          }
        : {}),
    };
    const conversationKey = conversationKeyOf(
      {
        channelId: channel,
        scope: threadTs ?? (channel.startsWith("D") ? DM_SCOPE : CHANNEL_SCOPE),
      },
      multi ? address.teamId : undefined,
    );
    return { target, conversationKey };
  }

  /**
   * Single mode serves one workspace: an address for another one is not
   * reachable with this token, so the channel can try its next adapter.
   */
  private assertOwnWorkspace(teamId: string | undefined): void {
    if (teamId && this.teamId && teamId !== this.teamId) {
      throw new NotReachableError(
        "slack",
        "slack workspace is not served by this adapter",
      );
    }
  }

  /**
   * Open (or find) the direct message with a user and return its address.
   * Single mode uses the one client (and only for its own workspace); multi
   * mode uses the workspace's token.
   */
  async openDirect(input: OpenDirectInput): Promise<ConversationAddress> {
    if (input.platform !== "slack") {
      throw new NotReachableError(input.platform);
    }
    const { enterpriseId, isEnterpriseInstall, userId } = input;
    const multi = this.workspaces.multi;
    if (!multi) this.assertOwnWorkspace(input.teamId);
    const teamId = multi ? input.teamId : (this.teamId ?? input.teamId);
    // Multi mode: as `targetFor`, the team's learned enterprise when the
    // input names none. The returned address stays what the caller passed.
    const ws = multi
      ? await this.workspaces.addressed(
          teamId,
          enterpriseId,
          isEnterpriseInstall,
        )
      : undefined;
    const res = await this.workspaces.run(
      ws?.teamId,
      ws?.enterpriseId,
      (c) => c.conversations.open({ users: userId }),
      ws?.isEnterpriseInstall,
    );
    const channel = res.channel?.id;
    if (!channel) throw new NotReachableError("slack");
    return {
      platform: "slack",
      teamId,
      ...(enterpriseId ? { enterpriseId } : {}),
      ...(isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
      channel,
    };
  }

  /**
   * A click on a top-level message is keyed by that message's own ts, not by
   * the turn that posted it (a slash command's `slash::<user>` scope, or the
   * mention ts of a flat reply), and a click in a thread by the thread Slack
   * actually filed the message under. So the engine re-scopes the message's
   * actions to the key the click will carry. Uses the same scope rules as
   * {@link decodeInteraction} and {@link decodeReaction}.
   *
   * Where the message landed is read off `posted.threadTs` (see
   * {@link SlackMessageRef}): a thread ts, `null` for a top-level message, or
   * absent when unknown. A reaction's ref has it read from Slack (see
   * {@link recordReactedThread}); unknown is the case for a ref the caller
   * built, or one whose lookup failed. The message is then taken to be in this
   * turn's thread when it is in this channel, and top-level when it is in
   * another one.
   */
  postedConversationKey(
    target: BotReplyTarget,
    posted: MessageRef,
    kind: "action" | "reaction",
  ): string | undefined {
    const t = target as ReplyTarget;
    const messageTs =
      typeof posted.ts === "string" && posted.ts ? posted.ts : posted.id;
    if (!t.channel || !messageTs) return undefined;
    const postedChannel = channelOf(posted) || t.channel;
    const threadTs = (posted as SlackMessageRef).threadTs;
    const team = t.teamId ? { teamId: t.teamId } : {};
    const scopedTarget: ReplyTarget =
      typeof threadTs === "string" && threadTs
        ? { channel: postedChannel, threadTs, ...team }
        : threadTs === null || postedChannel !== t.channel
          ? { channel: postedChannel, ...team }
          : t;
    return postedMessageConversationKey(scopedTarget, messageTs, kind);
  }

  /**
   * Record on a reacted message's ref the thread Slack filed it under.
   *
   * A reaction event names only the reacted message, never its thread, so a
   * handler that updates a threaded reply in place would bind the new controls
   * under the reply's own ts while a click on it carries the thread root.
   * Slack's own record of the message is read instead, and the ref is left as
   * it was (thread unknown) when that read fails.
   */
  private async recordReactedThread(
    ref: MessageRef | undefined,
  ): Promise<void> {
    const slackRef = ref as SlackMessageRef | undefined;
    const channel = slackRef ? channelOf(slackRef) : "";
    const ts = slackRef?.id;
    if (!slackRef || !channel || !ts) return;
    try {
      const r = (await this.withClient(slackRef, (c) =>
        c.conversations.replies({ channel, ts, limit: 1 }),
      )) as { messages?: Array<{ ts?: string; thread_ts?: string }> };
      const messages = r.messages ?? [];
      const message = messages.find((m) => m.ts === ts) ?? messages[0];
      if (typeof message?.thread_ts === "string" && message.thread_ts) {
        slackRef.threadTs = message.thread_ts;
      } else if (message?.ts === ts) {
        slackRef.threadTs = null;
      }
    } catch (err) {
      console.warn(
        "[slack-adapter] reacted message thread lookup failed:",
        describeSlackError(err),
      );
    }
  }

  /**
   * Decode a `block_actions` payload. `context` is the listener's workspace
   * context (team, enterprise, bot ids); in multi-workspace mode the click is
   * scoped to its workspace: Bolt's `context` first, the payload as fallback.
   */
  decodeInteraction(raw: unknown): InteractionEvent | undefined {
    return this.decodeInteractionIn(raw, undefined);
  }

  private decodeInteractionIn(
    raw: unknown,
    context: SlackWorkspaceContext | undefined,
  ): InteractionEvent | undefined {
    const workspace = this.interactionWorkspace(raw, context);
    const event = decodeInteraction(raw, workspace);
    if (!event) return undefined;
    const actor = event.actor ?? { id: "", kind: "unknown" };
    event.identityContext = this.identityContext({
      conversationKey: event.conversationKey,
      conversationKind: "thread",
      trigger: "interaction",
      eventId: event.eventId,
      actor,
      raw: { actionId: event.id },
      workspace,
    });
    return event;
  }

  /** Workspace of a `block_actions` payload; undefined outside multi mode. */
  private interactionWorkspace(
    raw: unknown,
    context: SlackWorkspaceContext | undefined,
  ): SlackWorkspaceRef | undefined {
    return this.workspaces.multi
      ? resolveWorkspace(raw, context, this.directory.lookup)
      : undefined;
  }

  /** The bot user id a reaction's loop guard compares against. */
  private reactionBotUserId(
    context: SlackWorkspaceContext | undefined,
  ): string | undefined {
    return this.workspaces.multi ? context?.botUserId : this.botUserId;
  }

  /** Workspace of a reaction event; undefined outside multi mode. */
  private reactionWorkspace(
    body: unknown,
    context: SlackWorkspaceContext | undefined,
  ): SlackWorkspaceRef | undefined {
    return this.workspaces.multi ? resolveWorkspace(body, context) : undefined;
  }

  /**
   * Workspace of a modal submit/close; undefined outside multi mode. The team
   * stamped into the modal's envelope at open time wins; otherwise the shared
   * rule applies (Bolt's resolved installation, then the payload).
   */
  private viewWorkspace(
    body: unknown,
    context: SlackWorkspaceContext | undefined,
    target: ReplyTarget | undefined,
  ): SlackWorkspaceRef | undefined {
    if (!this.workspaces.multi) return undefined;
    const ws = resolveWorkspace(body, context, this.directory.lookup);
    // The envelope's workspace wins as a whole: never its team with the
    // payload's (clicker's) enterprise or org-wide flag.
    if (target?.teamId) {
      ws.teamId = target.teamId;
      if (target.enterpriseId) ws.enterpriseId = target.enterpriseId;
      else delete ws.enterpriseId;
      if (target.isEnterpriseInstall) ws.isEnterpriseInstall = true;
      else delete ws.isEnterpriseInstall;
    }
    return ws;
  }

  /**
   * Run `fn` with the Web API client of the workspace `ws` names. Single mode
   * always uses `this.client` (read at call time); multi mode needs a team id
   * and throws {@link NotReachableError} without one.
   */
  private withClient<T>(
    ws:
      | {
          teamId?: string;
          enterpriseId?: string;
          isEnterpriseInstall?: boolean;
        }
      | undefined,
    fn: (client: WebClient) => Promise<T>,
  ): Promise<T> {
    if (!this.workspaces.multi) {
      return this.workspaces.run(undefined, undefined, fn);
    }
    if (!ws?.teamId) {
      return Promise.reject(new NotReachableError("slack"));
    }
    return this.workspaces.run(
      ws.teamId,
      ws.enterpriseId,
      fn,
      ws.isEnterpriseInstall,
    );
  }

  /**
   * Evicts the installation an `app_uninstalled` event, or a `tokens_revoked`
   * event that revokes bot tokens, is about: its team, and for an org-wide
   * install its whole enterprise.
   */
  private evictInstallation(
    body: unknown,
    context: SlackWorkspaceContext | undefined,
  ): void {
    // Same rule as turns: Bolt's installation first, payload as fallback.
    const ws = resolveWorkspace(body, context);
    const teamId = nonEmptyString(ws.teamId);
    const enterpriseId = nonEmptyString(ws.enterpriseId);
    this.workspaces.evict(
      teamId,
      ws.isEnterpriseInstall ? enterpriseId : undefined,
    );
  }

  /** Client, bot token and bot user id of a conversation's workspace. */
  private async workspaceCredentials(
    teamId: string | undefined,
    enterpriseId: string | undefined,
    isEnterpriseInstall: boolean | undefined,
  ): Promise<{
    client: WebClient;
    botToken: string;
    botUserId: string;
  }> {
    if (!teamId) throw new NotReachableError("slack");
    const [client, identity] = await Promise.all([
      this.workspaces.clientFor(teamId, enterpriseId, isEnterpriseInstall),
      this.workspaces.identity(teamId, enterpriseId, isEnterpriseInstall),
    ]);
    return {
      client,
      botToken: identity.installation.botToken,
      botUserId: identity.botUserId,
    };
  }

  /** Workspace keys a posted message's ref carries; empty outside multi mode. */
  private refWorkspace(t: ReplyTarget): {
    teamId?: string;
    enterpriseId?: string;
    isEnterpriseInstall?: boolean;
  } {
    if (!this.workspaces.multi || !t.teamId) return {};
    return {
      teamId: t.teamId,
      ...(t.enterpriseId ? { enterpriseId: t.enterpriseId } : {}),
      ...(t.isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
    };
  }

  /** Team and enterprise a reply target carries; empty outside multi mode. */
  private workspaceTarget(workspace: SlackWorkspaceRef | undefined): {
    teamId?: string;
    enterpriseId?: string;
    isEnterpriseInstall?: boolean;
  } {
    if (!this.workspaces.multi || !workspace) return {};
    return {
      ...(workspace.teamId ? { teamId: workspace.teamId } : {}),
      ...(workspace.enterpriseId
        ? { enterpriseId: workspace.enterpriseId }
        : {}),
      ...(workspace.isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
    };
  }

  /** Build bounded identity facts without fetching a Slack profile eagerly. */
  private identityContext(input: {
    conversationKey: string;
    conversationKind: string;
    trigger: string;
    eventId?: string;
    actor: ProviderActor;
    raw: unknown;
    workspace?: SlackWorkspaceRef;
  }): IngressIdentityContext {
    const ws = this.workspaces.multi ? input.workspace : undefined;
    const teamId = ws?.teamId ?? this.teamId;
    return {
      tenant: { id: teamId ?? "unknown" },
      installation: {
        id:
          ws?.appId ??
          this.appId ??
          ws?.botId ??
          this.botId ??
          ws?.botUserId ??
          this.botUserId ??
          "unknown",
      },
      conversation: {
        id: input.conversationKey,
        kind: input.conversationKind,
      },
      trigger: input.trigger,
      event: input.eventId ? { id: input.eventId } : {},
      raw: input.raw,
      ...(input.actor.id && input.actor.kind === "human"
        ? {
            lookupProfile: () =>
              this.resolveUser(
                input.actor.id,
                ws?.teamId,
                ws?.enterpriseId,
                ws?.isEnterpriseInstall,
              ),
          }
        : {}),
    };
  }

  async lookupUser(q: UserQuery): Promise<ProviderActor | undefined> {
    const query = q.query.trim().toLowerCase();
    if (!query) return undefined;
    // Multi mode: the workspace to search is the thread's; without one there
    // is no directory to read.
    const target = q.target as ReplyTarget | undefined;
    if (this.workspaces.multi && !target) return undefined;
    try {
      let cursor: string | undefined;
      do {
        const page = cursor;
        const r = (await this.withClient(target, (c) =>
          c.users.list({ cursor: page, limit: 200 }),
        )) as {
          members?: Array<{
            id?: string;
            name?: string;
            real_name?: string;
            deleted?: boolean;
            is_bot?: boolean;
            profile?: { display_name?: string; email?: string };
          }>;
          response_metadata?: { next_cursor?: string };
        };
        for (const m of r.members ?? []) {
          if (!m.id || m.deleted || m.is_bot) continue;
          const candidates = [
            m.name,
            m.real_name,
            m.profile?.display_name,
            m.profile?.email,
          ]
            .filter((s): s is string => Boolean(s))
            .map((s) => s.toLowerCase());
          if (candidates.some((c) => c === query || c.startsWith(query))) {
            return {
              id: m.id,
              kind: "human",
              name: m.real_name ?? m.name,
              handle: m.name,
              email: m.profile?.email,
            };
          }
        }
        cursor = r.response_metadata?.next_cursor || undefined;
      } while (cursor);
    } catch {
      return undefined;
    }
    return undefined;
  }

  /**
   * Resolve a Slack user id to a richer `ProviderActor` (name + email) for each
   * turn, cached by id so repeat turns in the same conversation are cheap.
   * Tolerates lookup failure by falling back to a bare `{ id }`.
   */
  async resolveUser(
    userId: string,
    teamId?: string,
    enterpriseId?: string,
    isEnterpriseInstall?: boolean,
  ): Promise<ProviderActor> {
    const scoped =
      this.workspaces.multi &&
      (teamId !== undefined || enterpriseId !== undefined);
    const cacheKey = scoped ? `${teamId ?? enterpriseId}:${userId}` : userId;
    const cached = this.userCache.get(cacheKey);
    if (cached) return cached;
    let user: ProviderActor = { id: userId, kind: "human" };
    try {
      const r = (await this.withClient(
        { teamId, enterpriseId, isEnterpriseInstall },
        (c) => c.users.info({ user: userId }),
      )) as {
        user?: {
          id?: string;
          name?: string;
          real_name?: string;
          profile?: {
            real_name?: string;
            display_name?: string;
            email?: string;
          };
        };
      };
      const u = r.user;
      if (u?.id) {
        user = {
          id: u.id,
          kind: "human",
          name:
            u.real_name ??
            u.profile?.real_name ??
            u.profile?.display_name ??
            u.name,
          email: u.profile?.email,
        };
      }
    } catch {
      // Fall back to the bare id on any lookup failure.
    }
    this.userCache.set(cacheKey, user);
    return user;
  }

  get conversationStore(): ConversationStore {
    const store = this.store;
    return {
      seedsInboundTurn: store.seedsInboundTurn,
      async getOrCreate(
        conversationKey: string,
        replyTarget: BotReplyTarget,
        makeAgent: (threadId: string) => AbstractAgent,
      ): Promise<AgentSession> {
        const key = parseConversationKey(conversationKey);
        // The key string is team-scoped only; the installation lookup also
        // needs the workspace's Enterprise Grid org, carried on the target.
        const target = replyTarget as ReplyTarget;
        if (target.enterpriseId !== undefined) {
          key.enterpriseId = target.enterpriseId;
        }
        if (target.isEnterpriseInstall) key.isEnterpriseInstall = true;
        const session = await store.getOrCreate(
          key,
          replyTarget as ReplyTarget,
          makeAgent as unknown as Parameters<
            SlackConversationStore["getOrCreate"]
          >[2],
        );
        return { agent: session.agent as unknown as AbstractAgent };
      },
    };
  }

  /**
   * Read the conversation's recent messages. Backs the capability-gated
   * `Thread.getMessages()`. For a thread target we read its replies; a flat
   * target (DM, no `threadTs`) has no thread to fetch, so we return `[]`.
   * Capped defensively to the last 100 messages.
   */
  async getMessages(target: BotReplyTarget): Promise<ThreadMessage[]> {
    const t = target as ReplyTarget;
    const threadTs = t.threadTs;
    if (!threadTs) return [];
    let messages: Array<{
      text?: string;
      ts?: string;
      user?: string;
      bot_id?: string;
      subtype?: string;
    }> = [];
    try {
      const r = (await this.withClient(t, (c) =>
        c.conversations.replies({
          channel: t.channel,
          ts: threadTs,
          limit: 100,
        }),
      )) as {
        messages?: Array<{
          text?: string;
          ts?: string;
          user?: string;
          bot_id?: string;
          subtype?: string;
        }>;
      };
      messages = r.messages ?? [];
    } catch {
      return [];
    }
    const out: ThreadMessage[] = [];
    for (const m of messages.slice(-100)) {
      // Skip Slack's own join/system subtype messages; keep regular messages
      // and file shares.
      if (m.subtype && m.subtype !== "file_share") continue;
      out.push({
        text: m.text ?? "",
        ts: m.ts,
        isBot: Boolean(m.bot_id),
        user: m.user
          ? await this.resolveUser(
              m.user,
              t.teamId,
              t.enterpriseId,
              t.isEnterpriseInstall,
            )
          : undefined,
      });
    }
    return out;
  }

  async postFile(
    target: BotReplyTarget,
    {
      bytes,
      filename,
      title,
      altText,
    }: {
      bytes: Uint8Array;
      filename: string;
      title?: string;
      altText?: string;
    },
  ): Promise<{ ok: boolean; fileId?: string; error?: string }> {
    const t = target as ReplyTarget;
    try {
      // Slack's `FilesUploadV2Arguments` union types `thread_ts` as a
      // required `string` when present; omit the key entirely (rather
      // than passing `undefined`) under exactOptionalPropertyTypes.
      const args: Record<string, unknown> = {
        channel_id: t.channel,
        file: Buffer.from(bytes),
        filename,
        title,
        alt_text: altText,
      };
      if (t.threadTs) args.thread_ts = t.threadTs;
      await this.withClient(t, (c) =>
        c.files.uploadV2(
          args as unknown as Parameters<WebClient["files"]["uploadV2"]>[0],
        ),
      );
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  async addReaction(
    target: BotReplyTarget,
    messageRef: MessageRef,
    emoji: EmojiValue,
  ): Promise<{ ok: boolean; error?: string }> {
    const name = toPlatformEmoji(emoji, "slack") ?? emoji;
    const channel =
      (messageRef as { channel?: string }).channel ??
      (target as ReplyTarget).channel;
    try {
      await this.withClient(target as ReplyTarget, (c) =>
        c.reactions.add({ channel, timestamp: messageRef.id, name }),
      );
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async removeReaction(
    target: BotReplyTarget,
    messageRef: MessageRef,
    emoji: EmojiValue,
  ): Promise<{ ok: boolean; error?: string }> {
    const name = toPlatformEmoji(emoji, "slack") ?? emoji;
    const channel =
      (messageRef as { channel?: string }).channel ??
      (target as ReplyTarget).channel;
    try {
      await this.withClient(target as ReplyTarget, (c) =>
        c.reactions.remove({ channel, timestamp: messageRef.id, name }),
      );
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * Post an ephemeral message visible only to `user`. Slack always supports
   * native ephemeral, so `fallbackToDM` is ignored and `usedFallback` is
   * always `false` on success. On API error returns `{ ok: false, error }`.
   */
  async postEphemeral(
    target: BotReplyTarget,
    user: ProviderActor | string,
    ir: ChannelNode[],
    _opts: { fallbackToDM: boolean },
  ): Promise<EphemeralResult | null> {
    const t = target as ReplyTarget;
    const userId = typeof user === "string" ? user : user.id;
    const { blocks } = this.renderMessage(ir, t);
    const text = slackFallbackText(ir);
    try {
      const res = await this.withClient(t, (c) =>
        c.chat.postEphemeral({
          channel: t.channel,
          user: userId,
          ...(t.threadTs ? { thread_ts: t.threadTs } : {}),
          blocks,
          text,
        }),
      );
      return {
        ok: true,
        usedFallback: false,
        ref: {
          id: (res as { message_ts?: string }).message_ts ?? "",
          channel: t.channel,
          ...this.refWorkspace(t),
        },
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Render a modal IR tree to a Slack `views.open` `View` (pure; backs `openModal`). */
  renderModal(ir: ChannelNode[]): NativePayload {
    return renderSlackModal(ir);
  }

  /**
   * Open a modal against a Slack `trigger_id` via `views.open`. Degrades rather
   * than throwing: a render error (unsupported element) or API failure (expired
   * trigger, etc.) resolves to `{ ok: false, error }`.
   */
  async openModal(
    target: BotReplyTarget,
    triggerId: string,
    ir: ChannelNode[],
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      const t = target as ReplyTarget;
      const view = renderSlackModal(ir);
      // Slack `view_submission`/`view_closed` payloads are detached from the
      // originating channel, so private_metadata is the only carrier of the
      // conversation context. Stamp a `__cpk` envelope with the reply target,
      // preserving any author-set private_metadata under `pm` for round-trip.
      view.private_metadata = JSON.stringify({
        __cpk: {
          channel: t.channel,
          ...(t.threadTs ? { threadTs: t.threadTs } : {}),
          ...(t.teamId ? { teamId: t.teamId } : {}),
          ...(t.enterpriseId ? { enterpriseId: t.enterpriseId } : {}),
          ...(t.isEnterpriseInstall ? { isEnterpriseInstall: true } : {}),
        },
        ...(view.private_metadata !== undefined
          ? { pm: view.private_metadata }
          : {}),
      });
      await this.withClient(t, (c) =>
        c.views.open({ trigger_id: triggerId, view }),
      );
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
}

/** Construct a Slack `PlatformAdapter`. */
export function slack(opts: SlackAdapterOptions): SlackAdapter {
  return new SlackAdapter(opts);
}

/** Read the channel stashed on a MessageRef by `post`/`stream`. */
/**
 * A Slack message ref. `threadTs` records where Slack filed the message: the
 * ts of its thread's root, or `null` for a top-level message. It is absent
 * when that is not known.
 */
export interface SlackMessageRef extends MessageRef {
  channel?: string;
  ts?: string;
  threadTs?: string | null;
  /** Workspace the message lives in; set in multi-workspace mode. */
  teamId?: string;
  enterpriseId?: string;
  isEnterpriseInstall?: boolean;
}

/**
 * The thread Slack filed a posted message under. Slack files a reply to a
 * reply under its thread's root and reports that root as the posted
 * message's `thread_ts`; a message posted without one is top-level.
 */
function postedThreadTs(
  res: { message?: { thread_ts?: unknown } },
  target: ReplyTarget,
): string | null | undefined {
  const reported = res.message?.thread_ts;
  if (typeof reported === "string" && reported) return reported;
  return target.threadTs ? undefined : null;
}

function channelOf(ref: MessageRef): string {
  const channel = (ref as { channel?: unknown }).channel;
  return typeof channel === "string" ? channel : "";
}
