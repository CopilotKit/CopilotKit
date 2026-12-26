import type { AgentSubscriber, AbstractAgent } from "@ag-ui/client";
import type {
  AgentContentPart,
  ApplicationUser,
  ChannelNode,
  EmojiValue,
  EphemeralResult,
  MessageRef,
  MessageOperation,
  ProviderActor,
  ThreadMessage,
  PostFileResult,
} from "@copilotkit/channels-ui";
import type { IngressIdentityContext } from "./identity.js";
import type { ResolvedChannelMemory } from "./memory.js";
import type { CommandSpec } from "./commands.js";
import type { StateStore } from "./state/state-store.js";
import type { AgentToolDescriptor, ContextEntry } from "./tools.js";

/** Opaque to the channel core — created by an adapter during ingress and passed back to post/createRunRenderer. */
export type ReplyTarget = unknown;
/** Opaque native payload produced by an adapter's render(). */
export type NativePayload = unknown;

/** Durable, JSON-safe address of a Slack conversation. */
export interface SlackConversationAddress {
  platform: "slack";
  teamId: string;
  enterpriseId?: string;
  /** True for an Enterprise Grid org-wide install. */
  isEnterpriseInstall?: boolean;
  channel: string;
  threadTs?: string;
}

/** Durable, JSON-safe address of a Teams conversation. */
export interface TeamsConversationAddress {
  platform: "teams";
  tenantId: string;
  serviceUrl: string;
  conversationId: string;
  conversationType: "personal" | "groupChat" | "channel";
  replyToId?: string;
}

/** Durable, JSON-safe address from which an adapter can rebuild a reply target. */
export type ConversationAddress =
  | SlackConversationAddress
  | TeamsConversationAddress;

/** Input for opening a direct conversation with a user. */
export type OpenDirectInput =
  | {
      platform: "slack";
      teamId: string;
      enterpriseId?: string;
      /** True for an Enterprise Grid org-wide install. */
      isEnterpriseInstall?: boolean;
      userId: string;
    }
  | { platform: "teams"; tenantId: string; userId: string; serviceUrl: string };

/** A rebuilt reply target plus the conversation key its decoders report. */
export interface AddressedTarget {
  target: ReplyTarget;
  conversationKey: string;
}

/** The platform workspace/tenant has no installation. */
export class NotInstalledError extends Error {
  readonly platform: string;
  constructor(platform: string, message?: string) {
    super(message ?? `${platform} workspace is not installed`);
    this.name = "NotInstalledError";
    this.platform = platform;
  }
}

/** The platform conversation cannot be reached. */
export class NotReachableError extends Error {
  readonly platform: string;
  constructor(platform: string, message?: string) {
    super(message ?? `${platform} conversation is not reachable`);
    this.name = "NotReachableError";
    this.platform = platform;
  }
}

/** One identity the platform says an event is authorized for. */
export interface PlatformEventAuthorization {
  teamId?: string;
  userId?: string;
  isBot: boolean;
}

/** A raw platform event routed to {@link IngressSink.onPlatformEvent}. */
export interface PlatformEvent {
  /** Provider label; selects the `onPlatformEvent` handlers that receive it. */
  platform: string;
  /**
   * The installation the event belongs to, resolved by the same rule as the
   * adapter's turns. `id` is absent when the event names no workspace.
   */
  workspace: {
    id?: string;
    enterpriseId?: string;
    isEnterpriseInstall?: boolean;
  };
  eventId?: string;
  type: string;
  payload: unknown;
  authorizations?: () => Promise<PlatformEventAuthorization[]>;
}

export interface SurfaceCapabilities {
  /** This adapter can deliver provider messages through `onTurn`. */
  supportsMessageEvents?: boolean;
  supportsModals: boolean;
  supportsTyping: boolean;
  supportsReactions: boolean;
  supportsStreaming: boolean;
  maxBlocksPerMessage?: number;
  /** Pinned prompt chips on a conversation surface (Slack assistant pane). */
  supportsSuggestedPrompts?: boolean;
  /** Nameable conversations (Slack assistant-thread titles). */
  supportsThreadTitle?: boolean;
  /** Native ephemeral messages (Slack). When false, `postEphemeral` still works via DM fallback. */
  supportsEphemeral?: boolean;
  /**
   * Whether `Thread.awaitChoice` can block synchronously for a user's click
   * within a single run. `true`/undefined on interactive surfaces (Slack Socket
   * Mode, Discord, …). Set `false` on ack-first surfaces like the Intelligence
   * Intelligence HTTP loop, where a run must end after posting the picker and
   * resume on the click's separate inbound delivery (a blocking wait would
   * deadlock the one-delivery-at-a-time claim loop). The HITL resume flow will
   * gate on this; no code reads it yet (forward-declared for that work).
   */
  supportsBlockingChoice?: boolean;
  [k: string]: unknown;
}

export interface CapturedToolCall {
  toolCallId: string;
  toolCallName: string;
  toolCallArgs: Record<string, unknown>;
}
export interface CapturedInterrupt {
  eventName: string;
  value: unknown;
}

/** A per-run handle: the AG-UI subscriber to stream into, plus capture accessors the run-loop reads after each runAgent. */
export interface RunRenderer {
  subscriber: AgentSubscriber;
  markInterrupted(): Promise<void>;
  getCapturedToolCalls(): readonly CapturedToolCall[];
  getPendingInterrupt(): CapturedInterrupt | undefined;
  clearPendingInterrupt(): void;
  /**
   * Optional turn-end hook. Called once after the run-loop resolves normally
   * (no more tool calls, or an interrupt was acked), so a renderer that keeps a
   * turn-scoped resource open across `runAgent` iterations — e.g. a single
   * native streaming message that interleaves text and tool-progress — can
   * finalize it. Symmetric with {@link markInterrupted}; renderers whose
   * streams self-terminate per message simply omit it. Must be a no-op if the
   * run was already interrupted.
   */
  finish?(): Promise<void>;
}

/** Result of one public Channel agent invocation, including local tool steps. */
export interface ChannelAgentLoopResult {
  iterations: number;
  interrupted: boolean;
  /**
   * Managed renderer/provider failure deferred until the AgentRunner records
   * its canonical terminal event. The managed lifecycle wrapper rejects the
   * delivery with this error after the runner settles.
   */
  deliveryError?: unknown;
}

/** Canonical thread/run ownership opened by the managed AgentRunner. */
export interface CanonicalRunIdentity {
  threadId: string;
  runId: string;
  /** Fence the delivery immediately before an irreversible local tool call. */
  beforeToolCall?: () => Promise<void>;
}

/**
 * Adapter hook for wrapping the whole local Channel tool loop in one canonical
 * runner lifecycle. Managed Intelligence implements this; direct adapters omit
 * it and keep calling the agent in process.
 */
export interface ChannelAgentLifecycleArgs {
  replyTarget: ReplyTarget;
  agent: AbstractAgent;
  renderer: RunRenderer;
  tools: readonly AgentToolDescriptor[];
  context: readonly ContextEntry[];
  /**
   * True only for `Thread.resume()`. The resume value remains private to the
   * agent command and never crosses the managed run-open boundary.
   */
  isResume?: boolean;
  /** Canonical application user resolved for the current Channel event. */
  user?: ApplicationUser | null;
  /** Explicit Memory access resolved before agent execution. */
  memory?: ResolvedChannelMemory;
  execute(
    subscriber: AgentSubscriber,
    canonicalRun?: CanonicalRunIdentity,
  ): Promise<ChannelAgentLoopResult>;
}

/**
 * Fields shared by every ingress event routed through the {@link IngressSink}:
 * the conversation it belongs to, the opaque target to reply on, and the user
 * who triggered it (when the platform reports one).
 */
export interface IngressEventBase {
  conversationKey: string;
  replyTarget: ReplyTarget;
  /** Provider account that caused this event. */
  actor: ProviderActor;
  /** Provider facts used by the Channel identity strategy. */
  identityContext: IngressIdentityContext;
  /**
   * Provider that produced this event when it differs from the transport
   * adapter identity. Multiplexing adapters set it per event.
   */
  platform?: string;
}

/**
 * Idempotency ids carried by turn/command/interaction ingress. Set on the
 * Intelligence Channel path; local adapters omit them.
 */
export interface IngressIds {
  /** Stable platform event id for idempotency; omit if the platform provides none. */
  eventId?: string;
  /** Stable per-turn id (Intelligence Channel path); local adapters omit it. */
  turnId?: string;
  /** Durable delivery id (Intelligence Channel path); local adapters omit it. */
  deliveryId?: string;
}

export interface IncomingTurn extends IngressEventBase, IngressIds {
  userText: string;
  operation: MessageOperation;
  /** Delivery-scoped opaque capability for mutating or reacting to this message. */
  messageRef?: MessageRef;
  /**
   * Optional multimodal content parts built by the adapter (e.g. inbound
   * image/file attachments). Carried through to `IncomingMessage.contentParts`.
   */
  contentParts?: AgentContentPart[];
  platform: string;
  /**
   * Called once when channel core accepts this turn: after the ingress dedup
   * check and the concurrency gate pass, before any handler runs. It is not
   * called for a duplicate delivery or a turn dropped under
   * `concurrency: "drop"`. An adapter that keeps its own transcript can
   * record the inbound message here so only accepted turns are stored. Only
   * a sink with {@link IngressSink.callsOnAccepted} calls it. When it throws,
   * the turn fails and the delivery is not marked seen, so a retry can run.
   */
  onAccepted?: () => void | Promise<void>;
}

export interface InteractionEvent extends IngressEventBase, IngressIds {
  id: string; // opaque minted action id (ck:...)
  value?: unknown;
  /**
   * The clicked element's value exactly as the platform delivered it, when
   * the adapter decoded `value` from it (Slack decodes a select option's value
   * as JSON, so `"9.90"` arrives in `value` as `9.9`). `awaitChoice` matches a
   * select option by this raw string when it is present.
   */
  rawValue?: string | readonly string[];
  /** Submitted input id → value, separate from the clicked action's envelope. */
  values?: Record<string, unknown>;
  /** The message the interaction occurred on (the picker), so handlers can update it in place. */
  messageRef?: MessageRef;
  /** Opaque platform trigger for opening a modal (Slack `trigger_id`; Discord interaction id). */
  triggerId?: string;
}

/** A slash-command invocation normalized by an adapter. */
export interface IncomingCommand extends IngressEventBase, IngressIds {
  /** Command name as invoked (a leading slash and case are normalized by the engine). */
  command: string;
  /** Raw argument string after the command name (the form text-only surfaces deliver). */
  text: string;
  /** Structured, pre-parsed options when the surface delivers them (e.g. Discord). */
  rawOptions?: Record<string, unknown>;
  platform: string;
  /** Opaque platform trigger for opening a modal (Slack `trigger_id`; Discord interaction id). */
  triggerId?: string;
}

/**
 * A "conversation opened" lifecycle event (Slack: `assistant_thread_started`).
 * Adapters without the concept never emit it.
 */
export interface IncomingThreadStart extends IngressEventBase {
  platform: string;
}

/** A provider installation or conversation activation that should be welcomed. */
export interface IncomingWelcome extends IngressEventBase, IngressIds {
  platform: string;
}

/** A reaction added/removed on a message. Adapters that can't observe reactions never emit it. */
export interface IncomingReaction extends IngressEventBase {
  /** Platform-native emoji token (Slack shortcode, Unicode, Discord custom). */
  rawEmoji: string;
  /** true = added, false = removed. */
  added: boolean;
  /** Id of the reacted-to message. */
  messageId: string;
  /**
   * Key under which a `<Message onReaction>` handler was persisted for this
   * message, when it differs from {@link messageId}. Needed on adapters where
   * the reaction arrives keyed by a provider id (e.g. a Slack `ts`) while the
   * handler was registered under the SDK post-time ref — the engine resolves
   * the per-message handler by `postedMessageId ?? messageId`. Omit when the
   * reacted-message id already equals the post ref (the common case).
   */
  postedMessageId?: string;
  /**
   * Update-capable ref to the reacted message (the platform-specific shape the
   * adapter's `update`/`delete` accept). Lets a `<Message onReaction>` handler
   * swap the message's UI in place. Adapters that can edit messages should set
   * this; the engine falls back to `{ id: messageId }` when omitted.
   */
  messageRef?: MessageRef;
  /** Containing thread/conversation id, when distinct from the message. */
  threadId?: string;
  /** Native payload. */
  raw: unknown;
}

/** A modal submission. Adapters without modals never emit it. */
export interface IncomingModalSubmit {
  callbackId: string;
  /** Field id → value (text string, selected option value, etc.). */
  values: Record<string, unknown>;
  actor: ProviderActor;
  identityContext: IngressIdentityContext;
  privateMetadata?: string;
  /** Present when the submission carries a conversation context (so the engine can build a Thread). */
  conversationKey?: string;
  replyTarget?: ReplyTarget;
  platform: string;
  raw: unknown;
}

/** A modal dismissal (Slack `view_closed`; requires `notifyOnClose`). */
export interface IncomingModalClose {
  callbackId: string;
  actor: ProviderActor;
  identityContext: IngressIdentityContext;
  privateMetadata?: string;
  /** Present when the dismissal carries a conversation context (so the engine can build a Thread). */
  conversationKey?: string;
  replyTarget?: ReplyTarget;
  platform: string;
  raw: unknown;
}

/** What a submit handler may return to keep the modal open with per-field errors. */
export interface ModalSubmitResult {
  errors?: Record<string, string>;
}

export interface IngressSink {
  /**
   * True when {@link onTurn} calls {@link IncomingTurn.onAccepted} for every
   * turn it accepts. Absent on older sinks; an adapter then does its accept
   * work before calling `onTurn`.
   */
  readonly callsOnAccepted?: boolean;
  onTurn(turn: IncomingTurn): void | Promise<void>;
  onInteraction(evt: InteractionEvent): void | Promise<void>;
  /** A provider installation or conversation activation became usable. */
  onWelcome(evt: IncomingWelcome): void | Promise<void>;
  /** A slash command fired. Routed to the matching `channel.onCommand` handler (ignored if none). */
  onCommand(cmd: IncomingCommand): void | Promise<void>;
  /** A conversation surface opened. Adapters without the concept never call it. */
  onThreadStarted(evt: IncomingThreadStart): void | Promise<void>;
  /** A reaction was added/removed. Adapters that can't observe reactions never call it. */
  onReaction(evt: IncomingReaction): void | Promise<void>;
  /**
   * A modal was submitted. Returns the handler's result so the adapter can ack
   * with per-field errors (Slack `response_action: "errors"`). Adapters without
   * modals never call it.
   */
  onModalSubmit(evt: IncomingModalSubmit): Promise<ModalSubmitResult | void>;
  /** A modal was dismissed. Adapters without `view_closed` never call it. */
  onModalClose(evt: IncomingModalClose): void | Promise<void>;
  /** A raw platform event (install, uninstall, membership change, ...). Optional. */
  onPlatformEvent?(evt: PlatformEvent): Promise<void>;
}

export interface UserQuery {
  query: string;
  /** The thread's reply target, so multi-workspace adapters can pick the workspace. */
  target?: ReplyTarget;
}

/** A resolved agent session for a conversation (the adapter may build the agent's history from its own state). */
export interface AgentSession {
  agent: AbstractAgent;
  /**
   * Optional exclusive-session release hook.
   *
   * Managed adapters use it when an application supplied one mutable agent
   * instance for more than one canonical thread.
   */
  release?(): void | Promise<void>;
}

/** Adapter-owned conversation state; the adapter resolves (or creates) the agent session for a conversation. */
export interface ConversationStore {
  /**
   * Whether {@link getOrCreate} seeds the in-flight inbound turn into the
   * agent's messages. When true, `Thread.runAgent()` must not inject that turn
   * again.
   */
  readonly seedsInboundTurn?: boolean;
  getOrCreate(
    conversationKey: string,
    replyTarget: ReplyTarget,
    makeAgent: (threadId: string) => AbstractAgent,
  ): Promise<AgentSession>;
}

/**
 * Optional context channel core passes to {@link PlatformAdapter.start}. Carries
 * the channel's declared identity so a transport that must announce itself (e.g.
 * the Intelligence Channel adapter's heartbeat) can do so without separate
 * config. Local adapters ignore it.
 */
export interface AdapterStartContext {
  /** The channel's declared name (`createChannel({ name })`), when set. */
  channelName?: string;
  /** The store the Channel resolved in `ɵruntime.start()`. */
  stateStore?: StateStore;
}

export interface StagedFile {
  fileId?: string;
  dataUrl?: string;
  attachmentName?: string;
  bytes?: Uint8Array;
}

export interface StageFileArgs {
  bytes: Uint8Array;
  filename: string;
  altText: string;
}

export interface PlatformAdapter {
  /** Opt in to standalone JSX image posts. Managed Slack and Teams provide this. */
  readonly supportsJsxImages?: boolean;

  readonly platform: string;
  /** Defined only when the adapter was created in handler mode. */
  handler?(request: Request): Promise<Response>;
  /** Durable address of a reply target, or undefined when it has none. */
  addressOf?(target: ReplyTarget): ConversationAddress | undefined;
  /**
   * Rebuild the reply target plus the conversation key its decoders report, so
   * actions route back to the conversation.
   */
  targetFor?(address: ConversationAddress): Promise<AddressedTarget>;
  /** Open a direct conversation with a user and return its address. */
  openDirect?(input: OpenDirectInput): Promise<ConversationAddress>;
  readonly capabilities: SurfaceCapabilities;
  readonly ackDeadlineMs: number;
  /** Return the trusted canonical Thread bound to an opaque reply target. */
  getCanonicalThreadId?(target: ReplyTarget): string;
  /**
   * The `conversationKey` this adapter's decoders will report for a click on a
   * control (`"action"`) or a reaction (`"reaction"`) on a message it posted to
   * `target` and returned as `posted`. Actions and reactions bound in that
   * message are scoped to this key, so a click is accepted only where the
   * message actually lives.
   *
   * Implement it when that key can differ from the key of the turn that posted
   * the message (Slack: a slash-command reply or a flat channel reply is keyed
   * by the posted message's own ts). Omit it, or return `undefined`, when the
   * two always agree; the posting turn's key is then used.
   */
  postedConversationKey?(
    target: ReplyTarget,
    posted: MessageRef,
    kind: "action" | "reaction",
  ): string | undefined;
  start(sink: IngressSink, ctx?: AdapterStartContext): Promise<void>;
  stop(): Promise<void>;
  render(ir: ChannelNode[]): NativePayload;
  post(target: ReplyTarget, ir: ChannelNode[]): Promise<MessageRef>;
  update(ref: MessageRef, ir: ChannelNode[]): Promise<void>;
  stream(
    target: ReplyTarget,
    chunks: AsyncIterable<string>,
  ): Promise<MessageRef>;
  delete(ref: MessageRef): Promise<void>;
  createRunRenderer(target: ReplyTarget): RunRenderer;
  /**
   * Optional synchronous preflight for a public `Thread.runAgent()` call.
   *
   * Surface-policy rejections happen before delivery-operation tracking so a
   * handler may catch them and use a supported fallback without failing the
   * containing delivery.
   */
  assertRunAgentSupported?(target: ReplyTarget): void;
  /** True when this adapter is attached to an Intelligence Memory backend. */
  supportsIntelligenceMemory?: boolean;
  runAgentLifecycle?(
    args: ChannelAgentLifecycleArgs,
  ): Promise<ChannelAgentLoopResult>;
  /**
   * Optional delivery-lifecycle hook. {@link Thread} invokes this synchronously
   * when a public operation starts so a managed transport can keep the delivery
   * open even when a handler intentionally does not await that operation.
   */
  trackThreadOperation?<T>(
    target: ReplyTarget,
    operation: () => Promise<T>,
  ): Promise<T>;
  decodeInteraction(raw: unknown): InteractionEvent | undefined;
  lookupUser(q: UserQuery): Promise<ProviderActor | undefined>;
  readonly conversationStore: ConversationStore;
  /**
   * Optional persistence backend supplied by the adapter. `createChannel` uses it
   * only when no explicit `store.adapter` is configured; if more than one
   * adapter provides one, `createChannel` warns and uses the first. Distinct from
   * {@link conversationStore}.
   */
  readonly stateStore?: StateStore;
  /** @internal Marks the Intelligence Channel adapter for the V1 exclusivity guard. */
  readonly __intelligenceChannel?: boolean;
  /**
   * When true, channel core skips its ingress dedup for events from this adapter.
   * Set by at-least-once transports (Channel delivery) that enforce
   * idempotency at egress instead — dropping a redelivery at ingress would lose
   * a legitimate retry.
   */
  readonly skipIngressDedup?: boolean;
  /** Inject the implicit inbound turn into only the first run in one handler. */
  readonly injectInboundTurnOnce?: boolean;
  /**
   * Optional conversation-history read. Backs the capability-gated
   * `Thread.getMessages()`; adapters that can't read history simply omit this,
   * and `Thread.getMessages()` returns `[]`.
   */
  getMessages?(target: ReplyTarget): Promise<ThreadMessage[]>;
  /**
   * Optional platform file upload. Threads expose `postFile` unconditionally;
   * adapters that can't upload simply omit this, and `Thread.postFile` returns
   * a capability-gated `{ ok: false, error }`.
   */
  postFile?(
    target: ReplyTarget,
    args: {
      bytes: Uint8Array;
      filename: string;
      title?: string;
      altText?: string;
    },
  ): Promise<PostFileResult>;
  /**
   * Optional file staging. Hosts that can upload a file without posting it
   * (or that return a data URL / bytes for later attach) implement this.
   * Adapters that omit it leave image-hosting to the caller.
   */
  stageFile?(target: ReplyTarget, args: StageFileArgs): Promise<StagedFile>;
  /**
   * Optional slash-command support. Called once on `start()` with the channel's
   * declared commands, so a surface that registers commands up front (e.g.
   * Discord's application-command API) can publish them. Surfaces that match
   * commands dynamically (e.g. Slack, which forwards every `/command` to
   * `sink.onCommand`) need not implement this; adapters that don't support
   * commands at all simply omit it and command handlers never fire there.
   */
  registerCommands?(commands: readonly CommandSpec[]): void | Promise<void>;
  /**
   * Optional: pin suggested prompts on a conversation surface (backs the
   * capability-gated `Thread.setSuggestedPrompts`). Adapters without the
   * concept omit this, and `Thread.setSuggestedPrompts` returns
   * `{ ok: false, error }` without throwing.
   */
  setSuggestedPrompts?(
    target: ReplyTarget,
    prompts: ReadonlyArray<{ title: string; message: string }>,
    opts?: { title?: string },
  ): Promise<{ ok: boolean; error?: string }>;
  /**
   * Optional: set the conversation's display title (backs `Thread.setTitle`).
   * Adapters without the concept omit this, and `Thread.setTitle` returns
   * `{ ok: false, error }` without throwing.
   */
  setThreadTitle?(
    target: ReplyTarget,
    title: string,
  ): Promise<{ ok: boolean; error?: string }>;
  /**
   * Optional reactions egress (backs `Thread.react`/`unreact`). Adapters without
   * reactions omit these; the Thread methods then return `{ ok: false, error }`.
   */
  addReaction?(
    target: ReplyTarget,
    messageRef: MessageRef,
    emoji: EmojiValue,
  ): Promise<{ ok: boolean; error?: string }>;
  removeReaction?(
    target: ReplyTarget,
    messageRef: MessageRef,
    emoji: EmojiValue,
  ): Promise<{ ok: boolean; error?: string }>;
  /**
   * Optional ephemeral post (backs `Thread.postEphemeral`). The adapter decides
   * native vs DM fallback based on `opts.fallbackToDM` and returns
   * `{ ok, usedFallback }` or `null` (native unsupported and no fallback).
   */
  postEphemeral?(
    target: ReplyTarget,
    user: ProviderActor | string,
    ir: ChannelNode[],
    opts: { fallbackToDM: boolean },
  ): Promise<EphemeralResult | null>;
  /** Optional modal render (pure; backs `openModal`). Throws `ModalRenderError` on unsupported elements. */
  renderModal?(ir: ChannelNode[]): NativePayload;
  /**
   * Optional modal open (backs context `openModal`). Renders `ir` and opens it
   * against the platform `triggerId`. Returns `{ ok: false }` on failure
   * (expired trigger, unsupported elements) — never throws.
   */
  openModal?(
    target: ReplyTarget,
    triggerId: string,
    ir: ChannelNode[],
  ): Promise<{ ok: boolean; error?: string }>;
}
