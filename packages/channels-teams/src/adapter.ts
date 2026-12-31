import {
  CloudAdapter,
  CardFactory,
  MessageFactory,
  AzureBotScope,
  CreateConversationOptionsBuilder,
} from "@microsoft/agents-hosting";
import type { AuthConfiguration, TurnContext } from "@microsoft/agents-hosting";
import { ActivityTypes, Activity } from "@microsoft/agents-activity";
import type {
  PlatformAdapter,
  SurfaceCapabilities,
  IngressSink,
  AdapterStartContext,
  InteractionEvent,
  RunRenderer,
  ReplyTarget,
  ConversationStore,
  MessageRef,
  ProviderActor,
  EphemeralResult,
  UserQuery,
  IngressIdentityContext,
  ConversationAddress,
  AddressedTarget,
  OpenDirectInput,
} from "@copilotkit/channels-core";
import {
  NotInstalledError,
  NotReachableError,
  MemoryStore,
} from "@copilotkit/channels-core";
import type {
  ChannelNode,
  ThreadMessage,
  AgentContentPart,
} from "@copilotkit/channels-ui";
import type { ConversationReference } from "@microsoft/agents-activity";
import {
  TeamsConversationStore,
  resolveHistoryLimits,
} from "./conversation-store.js";
import { buildFileContentParts } from "./download-files.js";
import {
  DownloadBudget,
  resolveDownloadLimits,
} from "./attachment-download.js";
import type { TeamsAttachmentRef } from "./download-files.js";
import { buildChannelFileContentParts } from "./graph-files.js";
import type { GraphCredentials, ChannelMessageRef } from "./graph-files.js";
import { createTeamsServer } from "./listener.js";
import { activityTenant, createTeamsFetchHandler } from "./fetch-handler.js";
import { resolveTeamsAuth } from "./auth-config.js";
import {
  isAllowedServiceUrl,
  resolveAllowedServiceUrls,
} from "./service-url.js";
import type { TeamsServer } from "./listener.js";
import { conversationKeyOf, parseCardAction } from "./interaction.js";
import { createRunRenderer } from "./event-renderer.js";
import { renderTeamsMarkdown } from "./render/markdown.js";
import { renderAdaptiveCard, isPlainText } from "./render/adaptive-card.js";
import type { AdaptiveCard } from "./render/adaptive-card.js";
import { containsTeamsNative, renderTeamsNativeCard } from "./native-codec.js";
import { TeamsMessageStream } from "./message-stream.js";
import type { TeamsAdapterOptions, TeamsReplyTarget } from "./types.js";

/** A connector refusal that means this user cannot be messaged (403/404). */
/**
 * `context` when its turn is still live, otherwise undefined. The SDK wraps
 * every TurnContext in `Proxy.revocable` and revokes it when the turn (or the
 * `continueConversation` callback) ends, after which any property access
 * throws a TypeError. A target or message ref can outlive its turn (a picker
 * card edited after its run has detached), so callers fall back to the
 * conversation reference when this returns undefined.
 */
function liveContext(
  context: TurnContext | undefined,
): TurnContext | undefined {
  if (!context) return undefined;
  try {
    void context.activity;
    return context;
  } catch {
    return undefined;
  }
}

function isUnreachableConnectorError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const e = error as {
    status?: unknown;
    code?: unknown;
    response?: { status?: unknown; data?: { error?: { code?: unknown } } };
  };
  const status = e.status ?? e.response?.status;
  if (status === 403 || status === 404) return true;
  const code = e.code ?? e.response?.data?.error?.code;
  return code === "Forbidden" || code === "NotFound";
}

/** Native render output: a plain text activity or an Adaptive Card attachment. */
type TeamsActivityPayload = { text: string } | { card: AdaptiveCard };

/**
 * A Teams `MessageRef`. `context` is a live turn context when one is in scope;
 * `reference` lets `update`/`delete` re-enter the conversation out-of-turn (via
 * `continueConversation`) when it isn't, e.g. editing a picker card after the
 * agent run that posted it has detached from its inbound turn.
 */
interface TeamsMessageRef extends MessageRef {
  conversationKey: string;
  context?: TurnContext;
  reference?: Partial<ConversationReference>;
}

/**
 * Microsoft Teams `PlatformAdapter`.
 *
 * Ingress: a `CloudAdapter` receives Teams activities at `POST /api/messages`
 * (M365 Agents SDK). The inbound HTTP turn is **acked immediately**; the agent
 * run is handed off to a detached `continueConversation` so it can outlive the
 * turn. This is required for HITL, where `awaitChoice` suspends the run until a user
 * clicks an Adaptive Card button (possibly minutes later). That detached
 * `continueConversation` provides a stable `TurnContext` the whole run streams
 * on, exactly as the Slack adapter runs in the background off a web client.
 *
 * Adaptive Card `Action.Submit` clicks arrive as Message activities carrying
 * the action `data` in `activity.value`; those are decoded and routed to
 * `sink.onInteraction` to resolve the waiter. This path needs no Microsoft
 * credentials in the local M365 Agents Playground.
 */
export class TeamsAdapter implements PlatformAdapter {
  readonly platform = "teams";
  readonly capabilities: SurfaceCapabilities;
  // Teams keeps the inbound HTTP turn open while the bot works; ~15s is the
  // practical channel window. Declarative today (the engine doesn't enforce it).
  readonly ackDeadlineMs = 15000;

  // Map-mode until `start()` swaps in the Channel's StateStore-backed store.
  private store = new TeamsConversationStore();
  private cloud: CloudAdapter | undefined;
  private server: TeamsServer | undefined;
  private sink: IngressSink | undefined;
  /** Auth settings as the SDK resolved them at `start` (see `appId`). */
  private resolvedAuth: AuthConfiguration | undefined;
  private readonly allowedServiceUrls: readonly string[];
  private fetchHandler: ((request: Request) => Promise<Response>) | undefined;
  /**
   * Fetch-style ingress, present only with `ingress: "handler"`. Answers 503
   * until `start()` has run.
   */
  readonly handler?: (request: Request) => Promise<Response>;

  constructor(private readonly opts: TeamsAdapterOptions = {}) {
    if (opts.tenantAllowed && opts.ingress !== "handler") {
      throw new Error('[bot-teams] tenantAllowed requires ingress: "handler"');
    }
    if (opts.waitUntil && opts.ingress !== "handler") {
      throw new Error('[bot-teams] waitUntil requires ingress: "handler"');
    }
    if (opts.ingress === "handler") {
      this.handler = (request) =>
        this.fetchHandler
          ? this.fetchHandler(request)
          : Promise.resolve(new Response(null, { status: 503 }));
    }
    // Fail on invalid limits before accepting turns; budgets remain per-message.
    resolveDownloadLimits(opts.files);
    resolveHistoryLimits(opts.history);
    this.allowedServiceUrls = resolveAllowedServiceUrls(
      opts.allowedServiceUrls,
    );
    this.capabilities = {
      supportsModals: false,
      supportsTyping: true,
      supportsReactions: false,
      // Streamed by message edit (post-then-updateActivity), not native
      // token-by-token streaming, but the engine's streaming path is honored.
      supportsStreaming: true,
      // In a personal chat only; see `postEphemeral`.
      supportsEphemeral: true,
    };
  }

  async start(sink: IngressSink, ctx?: AdapterStartContext): Promise<void> {
    this.sink = sink;
    this.store = new TeamsConversationStore({
      state: ctx?.stateStore ?? new MemoryStore(),
      maxMessages: this.opts.history?.maxMessages,
      ttlMs: this.opts.history?.ttlMs,
    });

    const configured: AuthConfiguration = {};
    const clientId = this.opts.clientId ?? process.env.clientId;
    const clientSecret = this.opts.clientSecret ?? process.env.clientSecret;
    const tenantId = this.opts.tenantId ?? process.env.tenantId;
    if (clientId) configured.clientId = clientId;
    if (clientSecret) configured.clientSecret = clientSecret;
    if (tenantId) configured.tenantId = tenantId;
    // Resolve the way `CloudAdapter` does, once, so the app id the bot sends
    // as, the token audience it accepts, and whether the endpoint requires a
    // token at all come from the same settings, including credentials that
    // only arrive through the SDK's own env vars (`Connections__*`).
    // Fails startup when env settings drop or change the configured app id,
    // or when only legacy (MicrosoftApp*) credentials are set.
    const authConfig = resolveTeamsAuth(configured);
    this.resolvedAuth = authConfig;
    this.cloud = new CloudAdapter(authConfig);
    // Contain turn-handler failures at the SDK boundary. Without this the M365
    // adapter rethrows (e.g. a Bot Connector 401 surfaces as "Unknown error
    // type"), which becomes an unhandled rejection and crashes the process,
    // turning one bad turn into a service-wide outage + restart loop.
    this.cloud.onTurnError = async (_context, error) => {
      console.error("[bot-teams] turn error:", error);
    };

    if (this.opts.ingress === "handler") {
      this.fetchHandler = createTeamsFetchHandler({
        adapter: this.cloud,
        authConfig: authConfig.clientId ? authConfig : undefined,
        allowedServiceUrls: this.allowedServiceUrls,
        tenantAllowed: this.opts.tenantAllowed,
        onTurnContext: (context) => this.handleActivity(context, sink),
      });
      return;
    }

    this.server = createTeamsServer({
      adapter: this.cloud,
      port: this.opts.port ?? 3978,
      host: this.opts.host,
      // With a clientId, inbound requests must carry a valid token for it and
      // name an allowed `serviceUrl`; without one the endpoint is anonymous.
      authConfig,
      allowedServiceUrls: this.allowedServiceUrls,
      onTurnContext: (context) => this.handleActivity(context, sink),
    });
    await this.server.start();
  }

  async stop(): Promise<void> {
    // Handler mode: stop accepting activities (the wrapper answers 503 again).
    this.fetchHandler = undefined;
    await this.server?.stop();
  }

  /**
   * Normalize an inbound activity, ack the HTTP turn immediately, and drive the
   * work into the engine on a **detached** `continueConversation` so it can
   * outlive this turn (HITL suspends the run until a later click).
   */
  private async handleActivity(
    context: TurnContext,
    sink: IngressSink,
  ): Promise<void> {
    const activity = context.activity;
    if (activity.type !== ActivityTypes.Message) {
      // Not a turn: surface it as a raw platform event (conversationUpdate,
      // installationUpdate, ignored invokes, ...). The JWT/serviceUrl/tenant
      // gates already ran upstream. Handler errors never reach the turn.
      if (sink.onPlatformEvent) {
        // Per the PlatformEvent contract, `workspace.id` is absent (not "")
        // when the activity names no tenant.
        const tenantId = activityTenant(activity);
        // Fire and forget: a slow handler must not delay Teams' HTTP 200.
        try {
          const work = Promise.resolve(
            sink.onPlatformEvent({
              platform: "teams",
              workspace: tenantId ? { id: tenantId } : {},
              eventId: activity.id,
              type: String(activity.type),
              // `toJsonString()` maps the SDK's private `_channelId` back to the
              // public `channelId`; a bare JSON round-trip would leak `_channelId`.
              payload: JSON.parse(
                typeof activity.toJsonString === "function"
                  ? activity.toJsonString()
                  : JSON.stringify(activity),
              ),
            }),
          ).catch((err) => {
            console.error("[bot-teams] platform event handler failed:", err);
          });
          this.opts.waitUntil?.(work);
        } catch (err) {
          console.error("[bot-teams] platform event handler failed:", err);
        }
      }
      return;
    }

    const conversationKey = conversationKeyOf(activity);
    const reference = activity.getConversationReference();
    const actor = this.actorFrom(activity);
    const identityContext = this.identityContext(
      activity,
      conversationKey,
      actor,
      "message",
    );

    // An Adaptive Card `Action.Submit` arrives as a Message activity carrying
    // our action `data` in `value` (and no user text). Route it as an
    // interaction so the engine resolves the matching `awaitChoice` waiter and
    // runs the button's `onClick` (which edits the picker card in place).
    const action = parseCardAction(activity);
    if (action) {
      const onInteraction = (replyContext: TurnContext): Promise<void> =>
        Promise.resolve(
          sink.onInteraction({
            id: action.id,
            conversationKey,
            value: action.value,
            values: action.values,
            actor,
            identityContext: {
              ...identityContext,
              trigger: "interaction",
            },
            replyTarget: {
              conversationKey,
              reference,
              context: replyContext,
            } satisfies TeamsReplyTarget,
            messageRef: {
              id: activity.replyToId ?? "",
              conversationKey,
              reference,
              context: replyContext,
            } as TeamsMessageRef,
          }),
        );

      if (this.canGoProactive()) {
        // Credentialed (real Teams): the inbound card-click turn's connector
        // client is created with an anonymous identity, so editing the card in
        // place (`updateActivity`, a PUT to the Connector) is rejected 401.
        // Run the interaction on a detached, app-id-authenticated proactive
        // context (exactly like an ordinary turn) and ack the click now.
        this.runDetached(reference, onInteraction);
      } else {
        // Anonymous local Playground: the inbound turn context is the only one
        // available (no app id for `continueConversation`) and works there.
        try {
          await onInteraction(context);
        } catch (err) {
          console.error("[bot-teams] interaction failed:", err);
        }
      }
      return;
    }

    // Ordinary chat message. Strip any `<at>bot</at>` mention (channel scope).
    let text = "";
    try {
      text = (activity.removeRecipientMention() ?? activity.text ?? "").trim();
    } catch {
      text = (activity.text ?? "").trim();
    }

    // Uploaded files (e.g. a CSV the user wants charted) ride along as
    // attachments. Download them and hand the model multimodal content parts —
    // the "upload a CSV → get a chart" payoff. Done inside `drive` (not before
    // the ack) so a slow download never blocks the inbound HTTP turn, and so
    // the transcript records the file's CONTENT (not just the text), letting a
    // follow-up turn ("now make it a bar chart") still act on the data.
    const drive = async (target: TeamsReplyTarget): Promise<void> => {
      // Keep "…is typing" visible for the whole turn. Teams' indicator expires
      // after a few seconds, and slow work (downloading a file, rendering a
      // chart) posts nothing in the meantime, so a one-shot ping leaves dead
      // air. Heartbeat until the run resolves.
      const stopTyping = this.startTypingHeartbeat(target);
      try {
        const { parts, notes } = await this.collectInboundFileParts(activity);
        // Build contentParts only when we actually got file content (plus any
        // partial-failure notes). A pure failure with no parts is logged but
        // not surfaced, so routine no-file channel messages aren't polluted
        // with "couldn't read file" noise.
        let contentParts: AgentContentPart[] | undefined;
        if (parts.length > 0) {
          contentParts = [
            ...(text ? [{ type: "text" as const, text }] : []),
            ...parts,
            ...(notes.length
              ? [
                  {
                    type: "text" as const,
                    text: `[attachment notes: ${notes.join("; ")}]`,
                  },
                ]
              : []),
          ];
        }
        // Record the incoming message into the transcript so it (a) reaches the
        // model this turn via the seeded history and (b) persists for later
        // turns. Store the multimodal content when present (so an uploaded CSV
        // is remembered), else the plain text. The channel calls `onAccepted`
        // only for a turn it accepts, so a redelivered activity or a turn
        // dropped under `concurrency: "drop"` never reaches the shared
        // history. An older sink without that hook gets the record up front.
        const recordUser = (): Promise<void> =>
          this.store.recordUser(conversationKey, contentParts ?? text);
        const deferRecord = sink.callsOnAccepted === true;
        if (!deferRecord) await recordUser();
        await sink.onTurn({
          ...(deferRecord ? { onAccepted: recordUser } : {}),
          conversationKey,
          replyTarget: target,
          userText: text,
          operation: {
            kind: "created",
            logicalMessageId: activity.id ?? conversationKey,
            revisionId: activity.id ?? conversationKey,
            mentioned: false,
          },
          actor,
          identityContext,
          platform: this.platform,
          contentParts,
        });
      } finally {
        stopTyping();
      }
    };

    if (this.canGoProactive()) {
      // Credentialed (real Teams): ack the turn now and run on a detached
      // proactive context so HITL's `awaitChoice` can suspend the run for
      // minutes without holding the HTTP turn open.
      this.runDetached(reference, (proactive) =>
        drive({ conversationKey, reference, context: proactive }),
      );
    } else {
      // Anonymous/local (M365 Playground): `continueConversation` needs an app
      // id we don't have, so run on the inbound turn context. The localhost
      // connection stays open across an `awaitChoice` suspend until the click.
      try {
        await drive({ conversationKey, reference, context });
      } catch (err) {
        console.error("[bot-teams] in-turn run failed:", err);
      }
    }
  }

  /**
   * Resolve a message's uploaded files into AG-UI content parts. Personal chats
   * deliver the file inline (the Teams bot file API), which `buildFileContentParts`
   * handles; a channel doesn't include the file at all, so we fetch it through
   * Microsoft Graph when credentials are configured (group chats aren't wired
   * up yet). Failures are logged, never thrown.
   */
  private async collectInboundFileParts(
    activity: Activity,
  ): Promise<{ parts: AgentContentPart[]; notes: string[] }> {
    const attachments = (activity.attachments ?? []) as TeamsAttachmentRef[];
    const convType = (
      activity.conversation as { conversationType?: string } | undefined
    )?.conversationType;

    const budget = new DownloadBudget(this.opts.files);
    const notes: string[] = [];
    // Inline path (personal chat, or any direct file/media attachment).
    if (attachments.length > 0) {
      const result = await buildFileContentParts(
        attachments,
        this.opts.files,
        budget,
      );
      notes.push(...result.notes);
      this.logFileParts("attachment", result);
      if (result.parts.length > 0) return result;
    }

    // Channel path: the file lives in SharePoint, reachable only via Graph.
    if (convType === "channel") {
      const creds = this.graphCredentialsFor(activityTenant(activity));
      const ref = this.channelMessageRef(activity);
      if (creds && ref) {
        const result = await buildChannelFileContentParts(
          ref,
          creds,
          this.opts.files,
          budget,
        );
        this.logFileParts("graph", result);
        return { parts: result.parts, notes: [...notes, ...result.notes] };
      }
    }
    return { parts: [], notes };
  }

  /**
   * App-only Graph credentials for the activity's tenant, when clientId,
   * clientSecret and a tenant are all available. The bot's home tenant is only
   * a fallback for activities that carry no tenant.
   */
  private graphCredentialsFor(
    tenantId: string | undefined,
  ): GraphCredentials | undefined {
    const clientId = this.opts.clientId ?? process.env.clientId;
    const clientSecret = this.opts.clientSecret ?? process.env.clientSecret;
    const tenant = tenantId ?? this.opts.tenantId ?? process.env.tenantId;
    if (clientId && clientSecret && tenant) {
      return { clientId, clientSecret, tenantId: tenant };
    }
    return undefined;
  }

  /** Pull the team/channel/message ids Graph needs out of a channel activity. */
  private channelMessageRef(activity: Activity): ChannelMessageRef | undefined {
    const cd = activity.channelData as
      | { team?: { aadGroupId?: string }; teamsChannelId?: string }
      | undefined;
    const teamId = cd?.team?.aadGroupId;
    const channelId = cd?.teamsChannelId;
    const messageId = activity.id;
    if (!teamId || !channelId || !messageId) return undefined;
    // conversation.id is "<channel>;messageid=<rootId>"; the root differs from
    // messageId only when the inbound message is a reply.
    const convId =
      (activity.conversation as { id?: string } | undefined)?.id ?? "";
    const rootId = convId.match(/messageid=(\d+)/)?.[1] ?? messageId;
    return { teamId, channelId, messageId, rootId };
  }

  /**
   * Concise operational log for the inbound-file pipeline: how many parts we
   * built and any skip reasons. Deliberately content-free — it never logs file
   * bytes, decoded text, or SharePoint URLs.
   */
  private logFileParts(
    source: string,
    result: { parts: AgentContentPart[]; notes: string[] },
  ): void {
    if (result.parts.length === 0 && result.notes.length === 0) return;
    console.log(
      `[bot-teams] ${source}: ${result.parts.length} file part(s)` +
        (result.notes.length ? `; notes: ${result.notes.join(" | ")}` : ""),
    );
  }

  /**
   * The Microsoft app id the bot acts as: the SDK-resolved one once started,
   * else the configured option / env var.
   */
  private appId(): string | undefined {
    if (this.resolvedAuth) return this.resolvedAuth.clientId || undefined;
    return this.opts.clientId ?? process.env.clientId;
  }

  /** Whether we can send proactively (out-of-turn). Requires a Microsoft app id. */
  private canGoProactive(): boolean {
    return Boolean(this.appId());
  }

  /**
   * Run `fn` against a proactive `TurnContext` opened by `continueConversation`,
   * detached from any inbound HTTP turn. Fire-and-forget: the caller acks the
   * inbound turn immediately and this runs (and may suspend at `awaitChoice`)
   * in the background, handed to `waitUntil` when set. Errors are logged,
   * never surfaced to the inbound turn.
   */
  private runDetached(
    reference: Partial<ConversationReference>,
    fn: (context: TurnContext) => Promise<void>,
  ): void {
    const work = this.withProactive(reference, fn).catch((err) => {
      console.error("[bot-teams] detached turn failed:", err);
    });
    this.opts.waitUntil?.(work);
  }

  /** Open a proactive `TurnContext` for the conversation and await `fn`. */
  private async withProactive(
    reference: Partial<ConversationReference>,
    fn: (context: TurnContext) => Promise<void>,
  ): Promise<void> {
    if (!this.cloud) return;
    await this.continueConversation(this.cloud, reference, fn);
  }

  /**
   * Durable address of a Teams reply target: enough to re-enter the
   * conversation by reference after a restart. Undefined when the captured
   * reference lacks a tenant, service URL, conversation id or a known type.
   */
  addressOf(target: ReplyTarget): ConversationAddress | undefined {
    const reference = (target as TeamsReplyTarget | undefined)?.reference;
    const conversation = reference?.conversation;
    const conversationType = conversation?.conversationType;
    if (
      !reference?.serviceUrl ||
      !conversation?.id ||
      !conversation.tenantId ||
      (conversationType !== "personal" &&
        conversationType !== "groupChat" &&
        conversationType !== "channel")
    ) {
      return undefined;
    }
    return {
      platform: "teams",
      tenantId: conversation.tenantId,
      serviceUrl: reference.serviceUrl,
      conversationId: conversation.id,
      conversationType,
      ...(reference.activityId ? { replyToId: reference.activityId } : {}),
    };
  }

  /**
   * Posts outside a turn skip the inbound tenant gate, so apply it here:
   * a tenant `tenantAllowed` refuses is {@link NotInstalledError}; a throwing
   * callback propagates. Runs before any token request.
   */
  private async assertTenantAllowed(tenantId: string): Promise<void> {
    if (this.opts.tenantAllowed && !(await this.opts.tenantAllowed(tenantId))) {
      throw new NotInstalledError("teams");
    }
  }

  /**
   * Rebuild a reply target from an address. The target carries no live turn
   * context, so every send re-enters the conversation through
   * `continueConversation`, which enforces the service URL allowlist. The
   * check also runs here so a refused address fails before any token request.
   */
  async targetFor(address: ConversationAddress): Promise<AddressedTarget> {
    if (address.platform !== "teams") throw new NotReachableError("teams");
    await this.assertTenantAllowed(address.tenantId);
    const appId = this.appId();
    if (
      appId &&
      !isAllowedServiceUrl(address.serviceUrl, this.allowedServiceUrls)
    ) {
      throw new NotReachableError("teams");
    }
    const reference: Partial<ConversationReference> = {
      channelId: "msteams",
      serviceUrl: address.serviceUrl,
      conversation: {
        id: address.conversationId,
        tenantId: address.tenantId,
        conversationType: address.conversationType,
        isGroup: address.conversationType !== "personal",
      },
      ...(appId ? { agent: { id: appId } } : {}),
      ...(address.replyToId ? { activityId: address.replyToId } : {}),
    };
    const conversationKey = conversationKeyOf({
      conversation: { id: address.conversationId },
    });
    return {
      target: { conversationKey, reference } satisfies TeamsReplyTarget,
      conversationKey,
    };
  }

  /**
   * Open a one-to-one conversation with a user. The service URL allowlist is
   * checked before the SDK requests a token. A user who cannot be reached
   * (app not installed, tenant policy) surfaces as {@link NotReachableError}
   * with the connector error as `cause`. Sovereign clouds (US Gov, China)
   * are not supported for sends outside a turn.
   */
  async openDirect(input: OpenDirectInput): Promise<ConversationAddress> {
    if (input.platform !== "teams") throw new NotReachableError("teams");
    await this.assertTenantAllowed(input.tenantId);
    const appId = this.appId();
    if (
      !this.cloud ||
      !appId ||
      !isAllowedServiceUrl(input.serviceUrl, this.allowedServiceUrls)
    ) {
      throw new NotReachableError("teams");
    }
    // The SDK's own builder, so the request carries the agent member
    // (`agent: { id: appId, role: "bot" }`) the connector expects next to
    // the user, exactly as the SDK's proactive API sends it. The builder
    // returns `Partial<ConversationParameters>` (no `isGroup` for a 1:1);
    // the SDK's `Proactive.createConversation` passes that same object to
    // `createConversationAsync`, hence the cast below.
    const { parameters } = CreateConversationOptionsBuilder.create(
      appId,
      "msteams",
      input.serviceUrl,
    )
      .withUser(input.userId)
      .withTenantId(input.tenantId)
      .build();
    let conversationId: string | undefined;
    try {
      await this.cloud.createConversationAsync(
        appId,
        "msteams",
        input.serviceUrl,
        // Commercial cloud only. The SDK's continueConversation hard-codes the
        // same scope, so every send outside a turn shares this limit.
        AzureBotScope,
        parameters as Parameters<CloudAdapter["createConversationAsync"]>[4],
        async (ctx) => {
          conversationId = ctx.activity.conversation?.id;
        },
      );
    } catch (error) {
      if (isUnreachableConnectorError(error)) {
        const unreachable = new NotReachableError("teams");
        unreachable.cause = error;
        throw unreachable;
      }
      throw error;
    }
    if (!conversationId) throw new NotReachableError("teams");
    return {
      platform: "teams",
      tenantId: input.tenantId,
      serviceUrl: input.serviceUrl,
      conversationId,
      conversationType: "personal",
    };
  }

  /**
   * `CloudAdapter.continueConversation`, but only toward an allowed connector.
   * The SDK sends the bot's app token to `reference.serviceUrl` without
   * checking it, and a reference can come from an inbound activity, so with
   * credentials configured an unknown host is refused before any token is
   * requested or sent. (Anonymous mode has no app token, and the SDK refuses
   * `continueConversation` without an app id anyway.)
   *
   * A reference without `activityId` (an `openDirect` result, a personal chat
   * with no `replyToId`) gets a random continuation activity id from the SDK,
   * which `sendActivity` would then reply to. Clearing it makes those sends
   * post to the conversation instead; a reference with `activityId` still
   * replies in its thread.
   */
  private async continueConversation(
    cloud: CloudAdapter,
    reference: Partial<ConversationReference>,
    fn: (context: TurnContext) => Promise<void>,
  ): Promise<void> {
    const appId = this.appId() ?? "";
    if (
      appId &&
      !isAllowedServiceUrl(reference.serviceUrl, this.allowedServiceUrls)
    ) {
      throw new Error(
        "[bot-teams] refusing to send to a serviceUrl that is not an allowed connector host",
      );
    }
    await cloud.continueConversation(
      appId,
      reference as Parameters<CloudAdapter["continueConversation"]>[1],
      (context) => {
        if (!reference.activityId && context.activity) {
          context.activity.id = undefined;
        }
        return fn(context);
      },
    );
  }

  /**
   * Render IR to a native payload: plain text when it collapses to text,
   * otherwise an Adaptive Card. (A bare `Echo: hi` is a text bubble; structured
   * or interactive UI becomes a card.)
   */
  render(ir: ChannelNode[]): TeamsActivityPayload {
    if (containsTeamsNative(ir)) {
      return { card: renderTeamsNativeCard(ir) };
    }
    return isPlainText(ir)
      ? { text: renderTeamsMarkdown(ir) }
      : { card: renderAdaptiveCard(ir) };
  }

  async post(target: ReplyTarget, ir: ChannelNode[]): Promise<MessageRef> {
    const t = target as TeamsReplyTarget;
    const payload = this.render(ir);
    const id =
      "text" in payload
        ? await this.sendText(t, payload.text)
        : await this.sendCard(t, payload.card);
    return this.messageRef(t, id);
  }

  /**
   * A personal chat has one person in it, so an ordinary reply is private.
   * `Action.Submit` clicks arrive as Message activities with no invoke to
   * answer, so a group chat or channel has no reply limited to the clicker,
   * and a personal chat reaches only its own participant. The reply is sent
   * only when the target's reference names that participant and it is
   * `user`; a target rebuilt from an address (`targetFor`) does not name one,
   * so it declines rather than risk reaching someone else.
   */
  async postEphemeral(
    target: ReplyTarget,
    user: ProviderActor | string,
    ir: ChannelNode[],
  ): Promise<EphemeralResult | null> {
    const t = target as TeamsReplyTarget;
    if (t.reference.conversation?.conversationType !== "personal") return null;
    const userId = typeof user === "string" ? user : user.id;
    const participantId = t.reference.user?.id;
    if (!userId || !participantId || participantId !== userId) return null;
    return { ok: true, usedFallback: false, ref: await this.post(t, ir) };
  }

  async update(ref: MessageRef, ir: ChannelNode[]): Promise<void> {
    const r = ref as TeamsMessageRef;
    if (!r.id) return;
    const payload = this.render(ir);
    // `updateActivity` re-derives addressing from the turn, so we build a fresh
    // activity carrying only the id + new content (cloning the inbound activity
    // drags fields that fail the SDK's re-validation).
    const edit = async (context: TurnContext): Promise<void> => {
      const activity =
        "text" in payload
          ? MessageFactory.text(payload.text)
          : MessageFactory.attachment(CardFactory.adaptiveCard(payload.card));
      activity.id = r.id;
      await context.updateActivity(activity);
    };
    // Prefer a live context; otherwise (none, or its turn has ended and the SDK
    // revoked it) re-enter the conversation out-of-turn so a picker card can
    // be edited in place after its run has detached.
    const live = liveContext(r.context);
    if (live) {
      await edit(live);
    } else if (r.reference) {
      await this.withProactive(r.reference, edit);
    } else {
      console.warn(
        "[bot-teams] cannot edit a message: its ref has no turn context or conversation reference",
      );
    }
  }

  /**
   * Stream a text reply by message edit: post the first content, then
   * `updateActivity` the same message as the buffer grows (throttled). This is
   * Teams' baseline streaming model: no native token streaming.
   */
  async stream(
    target: ReplyTarget,
    chunks: AsyncIterable<string>,
  ): Promise<MessageRef> {
    const t = target as TeamsReplyTarget;
    const stream = new TeamsMessageStream({
      post: (text) => this.sendText(t, text),
      update: (id, text) => this.updateText(t, id, text),
      typing: () => this.sendTyping(t),
    });
    let acc = "";
    for await (const chunk of chunks) {
      acc += chunk;
      stream.append(acc);
    }
    const id = (await stream.finish()) ?? "";
    return this.messageRef(t, id);
  }

  /**
   * A ref for a message posted to `t`. It carries the reference as well as any
   * live context, so a target with no turn (an addressed thread) can still be
   * edited and deleted out-of-turn.
   */
  private messageRef(t: TeamsReplyTarget, id: string): TeamsMessageRef {
    return {
      id,
      conversationKey: t.conversationKey,
      context: t.context,
      reference: t.reference,
    };
  }

  async delete(ref: MessageRef): Promise<void> {
    const r = ref as TeamsMessageRef;
    const id = r.id;
    if (!id) return;
    const live = liveContext(r.context);
    if (live) {
      await live.deleteActivity(id);
    } else if (r.reference) {
      await this.withProactive(r.reference, (context) =>
        context.deleteActivity(id),
      );
    } else {
      console.warn(
        "[bot-teams] cannot delete a message: its ref has no turn context or conversation reference",
      );
    }
  }

  /**
   * Post a file to the conversation. Teams renders an image inline when it's
   * sent as an attachment whose `contentUrl` is a `data:` URI, so we base64 the
   * bytes into one — exactly what `render_chart`/`render_diagram` need to drop a
   * PNG into the thread (the bot-slack `postFile` parallel). Non-image bytes are
   * still attached with their inferred MIME; whether Teams previews them is up
   * to the client. Sends on the live turn context, or proactively by reference.
   */
  async postFile(
    target: ReplyTarget,
    {
      bytes,
      filename,
      altText,
    }: {
      bytes: Uint8Array;
      filename: string;
      title?: string;
      altText?: string;
    },
  ): Promise<{ ok: boolean; fileId?: string; error?: string }> {
    const t = target as TeamsReplyTarget;
    const mime = mimeFromFilename(filename);
    const base64 = Buffer.from(bytes).toString("base64");
    const activity = MessageFactory.attachment({
      contentType: mime,
      contentUrl: `data:${mime};base64,${base64}`,
      name: altText ?? filename,
    });
    try {
      const live = liveContext(t.context);
      if (live) {
        const res = await live.sendActivity(activity);
        return { ok: true, fileId: res?.id };
      }
      if (this.cloud && t.reference) {
        let fileId: string | undefined;
        await this.continueConversation(
          this.cloud,
          t.reference,
          async (context) => {
            const res = await context.sendActivity(activity);
            fileId = res?.id;
          },
        );
        return { ok: true, fileId };
      }
      return { ok: false, error: "no live or proactive context to post on" };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  createRunRenderer(target: ReplyTarget): RunRenderer {
    const t = target as TeamsReplyTarget;
    return createRunRenderer({
      interruptEventNames: this.opts.interruptEventNames,
      post: (text) => this.sendText(t, text),
      update: (id, text) => this.updateText(t, id, text),
      typing: () => this.sendTyping(t),
      recordAssistant: (text) => {
        void this.store
          .recordAssistant(t.conversationKey, text)
          .catch((err) =>
            console.error(
              `[bot-teams] failed to record assistant message (conversation ${t.conversationKey}):`,
              err,
            ),
          );
      },
    });
  }

  decodeInteraction(raw: unknown): InteractionEvent | undefined {
    const activity = raw as Activity;
    const action = parseCardAction(activity);
    if (!action) return undefined;
    const conversationKey = conversationKeyOf(activity);
    const reference = activity.getConversationReference?.();
    const actor = this.actorFrom(activity);
    return {
      id: action.id,
      conversationKey,
      value: action.value,
      actor,
      identityContext: this.identityContext(
        activity,
        conversationKey,
        actor,
        "interaction",
      ),
      replyTarget: { conversationKey, reference } satisfies TeamsReplyTarget,
      messageRef: {
        id: activity.replyToId ?? "",
        conversationKey,
        reference,
      } as TeamsMessageRef,
    };
  }

  async lookupUser(_q: UserQuery): Promise<ProviderActor | undefined> {
    // Directory lookups require Microsoft Graph; not wired in milestone-1.
    return undefined;
  }

  /** Classify the provider principal from the role Microsoft supplies. */
  private actorFrom(activity: Activity): ProviderActor {
    const from = activity.from as
      | { id?: string; name?: string; role?: string }
      | undefined;
    const kind: ProviderActor["kind"] =
      from?.role === "user"
        ? "human"
        : from?.role === "bot"
          ? "bot"
          : from?.role === "application"
            ? "app"
            : from?.role === "system"
              ? "system"
              : "unknown";
    return {
      id: from?.id ?? "",
      kind,
      ...(from?.name ? { name: from.name } : {}),
    };
  }

  /** Build bounded identity facts from one Teams activity. */
  private identityContext(
    activity: Activity,
    conversationKey: string,
    _actor: ProviderActor,
    trigger: string,
  ): IngressIdentityContext {
    const value = activity as Activity & {
      id?: string;
      timestamp?: Date | string;
      conversation?: { id?: string; tenantId?: string };
      channelData?: { tenant?: { id?: string }; channel?: { id?: string } };
    };
    const occurredAt = value.timestamp
      ? new Date(value.timestamp).toISOString()
      : undefined;
    return {
      tenant: {
        id: activityTenant(value) ?? this.opts.tenantId ?? "unknown",
      },
      installation: {
        id: this.appId() ?? "anonymous",
      },
      conversation: {
        id: value.conversation?.id ?? conversationKey,
        kind: "conversation",
      },
      trigger,
      event: {
        ...(value.id ? { id: value.id } : {}),
        ...(occurredAt ? { occurredAt } : {}),
      },
      raw: {
        type: value.type,
        channelId: value.channelData?.channel?.id,
      },
    };
  }

  get conversationStore(): ConversationStore {
    return this.store;
  }

  /** Return the conversation transcript the adapter has accumulated. */
  async getMessages(target: ReplyTarget): Promise<ThreadMessage[]> {
    const t = target as TeamsReplyTarget;
    return this.store.transcript(t.conversationKey);
  }

  /** Send plain Markdown text, preferring the live turn context. */
  private async sendText(t: TeamsReplyTarget, text: string): Promise<string> {
    const trimmed = text.trim();
    if (!trimmed) return "";
    const live = liveContext(t.context);
    if (live) {
      const res = await live.sendActivity(trimmed);
      return res?.id ?? "";
    }
    // Out-of-turn (proactive) send: re-enter the conversation by reference.
    if (this.cloud && t.reference) {
      let id = "";
      await this.continueConversation(
        this.cloud,
        t.reference,
        async (context) => {
          const res = await context.sendActivity(trimmed);
          id = res?.id ?? "";
        },
      );
      return id;
    }
    return "";
  }

  /** Send an Adaptive Card as a message attachment on the live turn. */
  private async sendCard(
    t: TeamsReplyTarget,
    card: AdaptiveCard,
  ): Promise<string> {
    const activity = MessageFactory.attachment(CardFactory.adaptiveCard(card));
    const live = liveContext(t.context);
    if (live) {
      const res = await live.sendActivity(activity);
      return res?.id ?? "";
    }
    if (this.cloud && t.reference) {
      let id = "";
      await this.continueConversation(
        this.cloud,
        t.reference,
        async (context) => {
          const res = await context.sendActivity(activity);
          id = res?.id ?? "";
        },
      );
      return id;
    }
    return "";
  }

  /**
   * Edit a previously-posted text activity in place (streamed-by-edit), on the
   * live turn context or, for a target with none, out-of-turn by reference.
   */
  private async updateText(
    t: TeamsReplyTarget,
    id: string,
    text: string,
  ): Promise<void> {
    if (!id) return;
    const edit = async (context: TurnContext): Promise<void> => {
      const activity = MessageFactory.text(text);
      activity.id = id;
      await context.updateActivity(activity);
    };
    const live = liveContext(t.context);
    if (live) {
      await edit(live);
    } else if (t.reference) {
      await this.withProactive(t.reference, edit);
    }
  }

  /** Fire a typing indicator (shown while the agent works). */
  private async sendTyping(t: TeamsReplyTarget): Promise<void> {
    if (!t.context) return;
    try {
      await t.context.sendActivity(new Activity(ActivityTypes.Typing));
    } catch {
      // Typing is best-effort; never let it sink a reply.
    }
  }

  /**
   * Send a typing indicator now and keep re-sending it every few seconds until
   * the returned stop fn is called. Teams' typing indicator lapses after a few
   * seconds, so a single ping can't cover slow work (a Graph download, a chart
   * render) where nothing posts in between. Returns a stop fn; call it in a
   * `finally` so the timer is always cleared.
   */
  private startTypingHeartbeat(t: TeamsReplyTarget): () => void {
    void this.sendTyping(t); // immediate, so the indicator shows right away
    const timer = setInterval(() => void this.sendTyping(t), 3500);
    return () => clearInterval(timer);
  }
}

/** Construct a Microsoft Teams `PlatformAdapter`. */
export function teams(opts: TeamsAdapterOptions = {}): TeamsAdapter {
  return new TeamsAdapter(opts);
}

/** Best-effort MIME from a filename extension; defaults to PNG (the common case). */
function mimeFromFilename(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "svg":
      return "image/svg+xml";
    case "pdf":
      return "application/pdf";
    default:
      return "image/png";
  }
}
