import type {
  ConversationAddress,
  PlatformAdapter,
  ReplyTarget,
} from "./platform-adapter.js";
import { ActionInitiatorMismatchError } from "./action-registry.js";
import type { ActionRegistry, ChoiceGate } from "./action-registry.js";
import type {
  ActionContinuationContext,
  ActionContinuationSnapshot,
} from "./action-store.js";
import type {
  AgentContentPart,
  Renderable,
  MessageRef,
  ProviderActor,
  ApplicationUser,
  ThreadMessage,
  IncomingMessage,
  Thread as ThreadInterface,
  EmojiValue,
  EphemeralResult,
  ReactElementLike,
  PostFileResult,
  ChannelNode,
} from "@copilotkit/channels-ui";
import { runAgentLoop } from "./run-loop.js";
import type { RunLoopArgs } from "./run-loop.js";
import { errorClass, normalizePlatform } from "./telemetry/sanitize-error.js";
import type { Transcripts } from "./transcripts.js";
import { toAgentToolDescriptors } from "./tools.js";
import type {
  ChannelTool,
  ChannelToolContext,
  ContextEntry,
  AgentToolDescriptor,
} from "./tools.js";
import type { AbstractAgent } from "@ag-ui/client";
import type { StateStore } from "./state/state-store.js";
import { validateSchema } from "./standard-schema.js";
import type { StandardSchemaV1 } from "./standard-schema.js";
import { channelActorIdentity } from "./identity.js";
import { hasMemoryAccess, resolveMemoryGrant } from "./memory.js";
import type { MemoryGrant, ResolvedChannelMemory } from "./memory.js";
import type { ChannelComponentRenderContext } from "./channel-component.js";
import type { RenderConfig, ResolvedRenderConfig } from "./render/config.js";
import type {
  AwaitChoiceOptions,
  ChoiceAnswerableBy,
  PostImageOptions,
} from "@copilotkit/channels-ui";
import { isHostElement } from "@copilotkit/channels-ui";
import { resolveArbitraryElement } from "./render/detect.js";
import { mintActionId, stableStringify } from "./mint-id.js";
import { resolveRenders } from "./render/resolve-renders.js";
import { validateRenderTree } from "./render/validate-render.js";
import { defaultAllowImageUrl } from "./render/url-policy.js";

/**
 * Warn once per platform that an image post produced no addressable message id.
 * Once per platform, not per post: on a surface that structurally never reports
 * one (the managed transport hands uploads to an async outbox) this would
 * otherwise fire on every single image.
 */
const warnedNoMessageId = new Set<string>();
function warnNoMessageId(platform: string): void {
  if (warnedNoMessageId.has(platform)) return;
  warnedNoMessageId.add(platform);
  console.warn(
    `[channel] post(image): the upload reported no message id on ${platform}; ` +
      "the returned ref cannot be used for delete/react/update (the upload itself succeeded)",
  );
}

// Image rendering is opt-in. Nothing here imports the Takumi renderer: app
// bundlers follow every literal import, so a default import would put Takumi's
// native binary (or an unresolvable optional peer) into every app that loads
// the runtime. Apps that post images pass `render.renderer` instead.
async function missingRenderer(): Promise<Uint8Array> {
  throw new Error(
    "Posting JSX as an image needs a renderer. Install `react` and `takumi-js`, then pass `render: { renderer: takumiRenderer }` to createChannel, with `takumiRenderer` from `@copilotkit/channels/takumi`.",
  );
}

/**
 * Default retention for a captured interrupt value (7 days) — deliberately the
 * same default the action store uses, so the retained value and the button that
 * consumes it expire together. If a channel configures a LONGER
 * `actionRetentionMs`, the value can lapse before the button does; a resume then
 * simply omits `command.interruptEvent`, which is exactly the pre-existing
 * behaviour rather than a new failure.
 */
const DEFAULT_INTERRUPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** A Channel run requested Memory without an attached Intelligence backend. */
export class ChannelMemoryUnavailableError extends Error {
  readonly code = "channel_memory_unavailable";

  constructor() {
    super("Channel Memory requires an attached Intelligence Runtime");
    this.name = "ChannelMemoryUnavailableError";
  }
}

/** A Channel run requested personal Memory without an application user. */
export class ChannelMemoryUserRequiredError extends Error {
  readonly code = "channel_memory_user_required";

  constructor() {
    super("Channel user Memory requires an identified application user");
    this.name = "ChannelMemoryUserRequiredError";
  }
}

/** A personal-Memory resume omitted the trusted principal selector. */
export class ChannelMemorySubjectRequiredError extends Error {
  readonly code = "channel_memory_subject_required";

  constructor() {
    super(
      'Channel user Memory on resume requires subject "initiator" or "actor"',
    );
    this.name = "ChannelMemorySubjectRequiredError";
  }
}

/** A resume was not triggered by a persisted one-use action capability. */
export class ChannelContinuationRequiredError extends Error {
  readonly code = "channel_continuation_required";

  constructor() {
    super("Channel resume requires a valid interaction continuation");
    this.name = "ChannelContinuationRequiredError";
  }
}

export interface ThreadDeps {
  adapter: PlatformAdapter;
  /** Source provider for this ingress event; falls back to the adapter identity. */
  platform?: string;
  replyTarget: ReplyTarget;
  conversationKey: string;
  registry: ActionRegistry;
  agentFactory: (threadId: string) => AbstractAgent;
  tools: Map<string, ChannelTool>;
  toolDescriptors: AgentToolDescriptor[];
  context: ContextEntry[];
  /**
   * Register a pending choice under `conversationKey`. Returns a function that
   * retires it (unregisters it and revokes its controls) and then rejects it
   * with `reason`, once no process can run its controls any more.
   */
  registerWaiter: (
    conversationKey: string,
    waiter: ChoiceWaiter,
  ) => (reason: unknown) => void | Promise<void>;
  /**
   * Claim a picker's controls for `actorId` (`undefined`: anyone) before the
   * picker is posted: until {@link registerWaiter} opens its choice, no click
   * runs them. Returns a function that abandons the claim (and revokes the
   * controls, and takes `choiceGate`) if the picker never became a pending
   * choice; its promise settles once no process can run them, and rejects
   * when that cannot be confirmed.
   */
  reserveChoiceControls: (
    controlIds: Iterable<string>,
    actorId: string | undefined,
    choiceGate?: ChoiceGate,
  ) => () => void | Promise<void>;
  interruptHandlers: Map<
    string,
    (args: {
      payload: unknown;
      thread: Thread;
      user: ApplicationUser | null;
      actor: ProviderActor;
    }) => void | Promise<void>
  >;
  /** Pluggable persistence. Injected by createChannel; always required. */
  state: StateStore;
  /**
   * How long a captured interrupt value is retained so `resume` can echo it back
   * as `command.interruptEvent`. Should match the action retention, since the
   * button that triggers the resume is what bounds its useful life. Defaults to
   * {@link DEFAULT_INTERRUPT_RETENTION_MS}.
   */
  interruptRetentionMs?: number;
  /**
   * Optional Standard Schema for per-thread state. When set, `setState`
   * validates its argument before persisting and throws on a schema mismatch.
   */
  stateSchema?: StandardSchemaV1;
  /** Cross-platform transcript store. Present only when `store.transcripts` is configured. */
  transcripts?: Transcripts;
  /** The inbound message that triggered this turn (for transcript bridging). */
  message?: IncomingMessage;
  /** Fallback prompt for agent runs with neither an explicit nor an inbound prompt. */
  defaultPrompt?: string;
  user: ApplicationUser | null;
  actor: ProviderActor;
  /**
   * Set on a Thread from `channel.thread(address)`, which no actor started:
   * `awaitChoice` and the run chains it starts default to `answerableBy:
   * "conversation"` instead of {@link DEFAULT_AWAIT_CHOICE_ANSWERABLE_BY}.
   */
  noInitiator?: boolean;
  /** Declared Channel identity bound to one-use continuations. */
  channelName: string;
  /** Trusted canonical Thread identity bound to one-use continuations. */
  threadId: string;
  /** Action capability that created this interaction Thread. */
  interactionActionId?: string;
  /** Set only when the owning Runtime attached Intelligence Memory. */
  intelligenceMemoryAvailable?: boolean;
  /**
   * Optional anonymous telemetry sink. Structural type (not the concrete
   * ChannelTelemetry) avoids an import cycle; the real ChannelTelemetry satisfies it.
   */
  telemetry?: {
    capture(event: string, properties: Record<string, unknown>): void;
  };
  /** Channel-wide image-render config (fonts + compiled CSS), from createChannel({ render }). */
  render?: RenderConfig;
  /**
   * Test seam: override the image renderer. Defaults to `render.renderer`.
   */
  renderImage?: (
    node: unknown,
    cfg: ResolvedRenderConfig,
  ) => Promise<Uint8Array>;
}

/**
 * A pending `awaitChoice` was settled because a newer `awaitChoice` was posted
 * in the same conversation. Its picker no longer answers anything.
 */
export class ChannelChoiceSupersededError extends Error {
  readonly code = "channel_choice_superseded";

  constructor() {
    super(
      "This awaitChoice was superseded by a newer awaitChoice in the same conversation",
    );
    this.name = "ChannelChoiceSupersededError";
  }
}

/**
 * How long `awaitChoice` waits for an answer by default: one hour. While it
 * waits, the turn (and, with `concurrency: "serial"`, the conversation's turn
 * queue) stays open; pass `timeoutMs` per call to change it.
 */
export const DEFAULT_AWAIT_CHOICE_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * Longest finite `awaitChoice` timeout: 2^31-1 ms (about 24.8 days), the
 * largest delay a timer holds. Node runs a longer delay after 1 ms, so a
 * longer finite timeout is rejected with a `RangeError` when `awaitChoice` is
 * called; pass `Infinity` for no limit.
 */
const MAX_AWAIT_CHOICE_TIMEOUT_MS = 2_147_483_647;

/**
 * Who may answer an `awaitChoice` picker when the call does not say: the
 * actor who started the turn. This is the one place the default is defined;
 * flip it here to make pickers answerable by anyone in the conversation.
 */
export const DEFAULT_AWAIT_CHOICE_ANSWERABLE_BY: ChoiceAnswerableBy =
  "initiator";

/**
 * An `answerableBy: "initiator"` choice or resume was requested for a run
 * whose actor has no usable id, so no click could ever be matched to it. Use
 * `answerableBy: "conversation"` for such runs.
 */
export class ChannelChoiceInitiatorUnknownError extends Error {
  readonly code = "channel_choice_initiator_unknown";

  constructor() {
    super(
      'This cannot be limited to the initiator: the run\'s actor has no id. Pass answerableBy: "conversation" to let anyone in the conversation answer.',
    );
    this.name = "ChannelChoiceInitiatorUnknownError";
  }
}

/** A pending `awaitChoice` got no answer within its timeout. */
export class ChannelChoiceTimeoutError extends Error {
  readonly code = "channel_choice_timeout";

  constructor(readonly timeoutMs: number) {
    super(`awaitChoice got no answer within ${timeoutMs} ms`);
    this.name = "ChannelChoiceTimeoutError";
  }
}

/** A pending `awaitChoice` was aborted through its `signal`. */
export class ChannelChoiceAbortedError extends Error {
  readonly code = "channel_choice_aborted";

  constructor(reason: unknown) {
    super("awaitChoice was aborted", { cause: reason });
    this.name = "ChannelChoiceAbortedError";
  }
}

/** Stable rejection for surfaces that cannot hold one run open for a choice. */
class ChannelAwaitChoiceNotSupportedError extends Error {
  readonly code = "channel_await_choice_not_supported";

  constructor() {
    super(
      "Managed Channels v1 does not support Thread.awaitChoice(); post the picker in an onInterrupt handler and call Thread.resume() from the later interaction delivery.",
    );
    this.name = "ChannelAwaitChoiceNotSupportedError";
  }
}

/** A concrete conversation thread: posts UI, runs the agent loop, and resolves HITL waiters. */
export class Thread implements ThreadInterface {
  readonly platform: string;
  /** Stable key identifying this conversation (used by transcript bridging). */
  readonly conversationKey: string;
  /** Mirrors the adapter's `supportsBlockingChoice` capability (see SurfaceCapabilities). */
  readonly supportsBlockingChoice?: boolean;
  /** Durable address of this conversation, when the adapter can derive one. */
  readonly address?: ConversationAddress;
  private readonly store: StateStore;
  private implicitInboundConsumed = false;
  private activeContinuation?: ActionContinuationContext;
  private agentRunTail: Promise<void> = Promise.resolve();

  constructor(private deps: ThreadDeps) {
    this.platform = deps.platform ?? deps.adapter.platform;
    this.conversationKey = deps.conversationKey;
    this.supportsBlockingChoice =
      deps.adapter.capabilities.supportsBlockingChoice;
    this.store = deps.state;
    this.address = deps.adapter.addressOf?.(deps.replyTarget);
  }

  private async bindForPost(ui: Renderable) {
    return this.deps.registry.bindRenderable(
      ui,
      this.deps.conversationKey,
      this.activeContinuation,
      {
        platform: this.platform as ChannelComponentRenderContext["platform"],
        signal: new AbortController().signal,
      },
    );
  }

  /**
   * Validate bound IR and rewrite every `<Render>` to a staged `image` node.
   * `bound.root` may be one node or an array; the return matches `adapter.post`.
   */
  private async prepareNative(
    root: ChannelNode | readonly ChannelNode[],
  ): Promise<ChannelNode[]> {
    const roots = Array.isArray(root) ? root : [root];
    validateRenderTree(roots);
    if (!containsType(roots, "render")) return roots;
    if (!this.deps.adapter.stageFile) {
      throw new Error(
        `channels.render: ${this.platform} does not support stageFile`,
      );
    }
    const g = this.deps.render ?? {};
    return resolveRenders(roots, {
      renderJsxToPng: this.deps.renderImage ?? g.renderer ?? missingRenderer,
      stageFile: (args) =>
        this.deps.adapter.stageFile!(this.deps.replyTarget, args),
      defaultWidth: g.width ?? 720,
      defaultHeight: g.height ?? 480,
      fonts: g.fonts,
      stylesheets: g.stylesheets,
      allowImageUrl: g.allowImageUrl,
    });
  }

  private trackOperation<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.deps.adapter.trackThreadOperation) {
      try {
        return operation();
      } catch (error) {
        return Promise.reject(error);
      }
    }
    return this.deps.adapter.trackThreadOperation(
      this.deps.replyTarget,
      operation,
    );
  }

  /** Keep one Thread's agent runs isolated while preserving failure independence. */
  private enqueueAgentRun<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.agentRunTail.then(operation, operation);
    this.agentRunTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Wire a posted message's `onReaction` to its returned id: cache it for this
   * process and, when it came from a component, persist a durable snapshot so a
   * reaction after a restart re-derives it (parity with a component `onClick`).
   */
  private async bindReaction(
    ref: MessageRef,
    bound: Awaited<ReturnType<Thread["bindForPost"]>>,
  ): Promise<void> {
    if (!bound.onReaction && !bound.reactionComponent) return;
    const conversationKey = this.postedConversationKey(ref, "reaction");
    if (bound.onReaction) {
      this.deps.registry.registerMessageReaction(ref.id, bound.onReaction, {
        conversationKey,
        platform: this.platform,
      });
    }
    if (bound.reactionComponent) {
      await this.deps.registry.persistMessageReaction(ref.id, {
        ...bound.reactionComponent,
        conversationKey,
      });
    }
  }

  /**
   * The conversation key a click (or reaction) on the posted message `ref`
   * arrives with. The adapter decides when it differs from this turn's key.
   */
  private postedConversationKey(
    ref: MessageRef,
    kind: "action" | "reaction",
  ): string {
    return (
      this.deps.adapter.postedConversationKey?.(
        this.deps.replyTarget,
        ref,
        kind,
      ) ?? this.deps.conversationKey
    );
  }

  /**
   * Move the actions bound in a posted message to the conversation a click on
   * it arrives from, when the adapter keys that differently from this turn. A
   * click's Thread takes that key as its thread id too unless the adapter
   * resolves a canonical one, so a continuation's thread binding follows it
   * then, and `resume()` from the click matches.
   */
  private async rescopePosted(
    ref: MessageRef,
    root: readonly ChannelNode[],
  ): Promise<void> {
    const actionKey = this.postedConversationKey(ref, "action");
    if (actionKey === this.deps.conversationKey) return;
    await this.deps.registry.rescopeActions(root, {
      conversationKey: actionKey,
      ...(this.deps.adapter.getCanonicalThreadId
        ? {}
        : { threadId: actionKey }),
    });
  }

  /**
   * Finish a post or update: scope the message's actions to the conversation a
   * click on it will arrive from, then wire its reaction handler.
   */
  private async bindPosted(
    ref: MessageRef,
    bound: Awaited<ReturnType<Thread["bindForPost"]>>,
  ): Promise<void> {
    await this.rescopePosted(ref, bound.root);
    await this.bindReaction(ref, bound);
  }

  post(
    ui: Renderable | ReactElementLike,
    opts?: PostImageOptions,
  ): Promise<MessageRef> {
    return this.trackOperation(async () => {
      const bound = await this.bindForPost(ui as Renderable);
      const el = resolveArbitraryElement(bound.root);
      if (el) return this.postImage(el, opts);
      const ir = await this.prepareNative(bound.root);
      const ref = await this.deps.adapter.post(this.deps.replyTarget, ir);
      await this.bindPosted(ref, bound);
      return ref;
    });
  }

  /**
   * Render a resolved React element to a PNG via the configured renderer,
   * then upload it through `postFile`.
   */
  private async postImage(
    node: unknown,
    opts?: PostImageOptions,
  ): Promise<MessageRef> {
    if (!this.deps.adapter.supportsJsxImages) {
      throw new Error(
        "JSX image posts require a managed Slack or Teams channel.",
      );
    }
    // Fail fast BEFORE the (expensive) render if the surface can't upload files
    // at all — no point rasterizing a PNG we could never post.
    if (!this.deps.adapter.postFile) {
      throw new Error(
        `post(image): ${this.platform} does not support file upload`,
      );
    }
    const g = this.deps.render ?? {};
    const cfg: ResolvedRenderConfig = {
      fonts: opts?.fonts ?? g.fonts ?? [],
      stylesheets: opts?.stylesheets ?? g.stylesheets ?? [],
      width: opts?.width ?? g.width ?? 720,
      height: opts?.height ?? g.height ?? 480,
      // Channel-wide only (not per-post): a fetch policy is a security boundary,
      // and a per-call override is exactly the knob an injected tool argument
      // would reach for.
      allowImageUrl: g.allowImageUrl ?? defaultAllowImageUrl,
    };
    const renderFn = this.deps.renderImage ?? g.renderer ?? missingRenderer;
    const bytes = await renderFn(node, cfg);
    // post() already tracks this operation; calling postFile() would track it twice.
    const res = await this.deps.adapter.postFile(this.deps.replyTarget, {
      bytes,
      filename: opts?.filename ?? "image.png",
      title: opts?.title,
      altText: opts?.altText,
    });
    if (!res.ok) {
      throw new Error(
        `post(image): upload failed — ${res.error ?? "unknown error"}`,
      );
    }
    // Only a *message* id is a usable MessageRef. Platforms that upload media
    // separately from posting it (Slack, Telegram, WhatsApp) also return a
    // media id in `fileId`, which their delete/react/update APIs reject — so
    // never pass that off as a message id.
    if (!res.messageRef && !res.messageId) warnNoMessageId(this.platform);
    return res.messageRef ?? { id: res.messageId ?? "" };
  }

  /** @internal Post a registered component through the normal bind and adapter path. */
  postRegisteredComponent(
    componentName: string,
    props: Record<string, unknown>,
    renderContext: ChannelComponentRenderContext,
  ): Promise<MessageRef> {
    return this.trackOperation(async () => {
      const bound = await this.deps.registry.bindRegisteredRenderable(
        componentName,
        props,
        this.deps.conversationKey,
        this.activeContinuation,
        renderContext,
      );
      const ir = await this.prepareNative(bound.root);
      const ref = await this.deps.adapter.post(this.deps.replyTarget, ir);
      await this.bindPosted(ref, bound);
      return ref;
    });
  }

  update(ref: MessageRef, ui: Renderable): Promise<MessageRef> {
    return this.trackOperation(async () => {
      const bound = await this.bindForPost(ui);
      if (resolveArbitraryElement(bound.root)) {
        throw new Error(
          "thread.update does not support arbitrary JSX (an image post can't be edited in place). Post a new image instead.",
        );
      }
      const ir = await this.prepareNative(bound.root);
      await this.deps.adapter.update(ref, ir);
      await this.bindPosted(ref, bound);
      return ref;
    });
  }

  delete(ref: MessageRef): Promise<void> {
    return this.trackOperation(() => this.deps.adapter.delete(ref));
  }

  stream(src: string | AsyncIterable<string>): Promise<MessageRef> {
    return this.trackOperation(() => {
      const iter =
        typeof src === "string"
          ? (async function* () {
              yield src;
            })()
          : src;
      return this.deps.adapter.stream(this.deps.replyTarget, iter);
    });
  }

  postFile(args: {
    bytes: Uint8Array;
    filename: string;
    title?: string;
    altText?: string;
  }): Promise<PostFileResult> {
    return this.trackOperation(async () => {
      const adapter = this.deps.adapter;
      if (!adapter.postFile) {
        return {
          ok: false,
          error: `${this.platform} does not support file upload`,
        };
      }
      return adapter.postFile(this.deps.replyTarget, args);
    });
  }

  /** Pin suggested prompts (returns `{ ok: false }` on surfaces without support). */
  setSuggestedPrompts(
    prompts: ReadonlyArray<{ title: string; message: string }>,
    opts?: { title?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    return this.trackOperation(async () => {
      const adapter = this.deps.adapter;
      if (!adapter.setSuggestedPrompts) {
        return {
          ok: false,
          error: `${this.platform} does not support suggested prompts`,
        };
      }
      return adapter.setSuggestedPrompts(this.deps.replyTarget, prompts, opts);
    });
  }

  /** Name this conversation (returns `{ ok: false }` on surfaces without support). */
  setTitle(title: string): Promise<{ ok: boolean; error?: string }> {
    return this.trackOperation(async () => {
      const adapter = this.deps.adapter;
      if (!adapter.setThreadTitle) {
        return {
          ok: false,
          error: `${this.platform} does not support thread titles`,
        };
      }
      return adapter.setThreadTitle(this.deps.replyTarget, title);
    });
  }

  /** Add an emoji reaction to a message (capability-gated; `{ ok: false }` on surfaces without support). */
  react(
    messageRef: MessageRef,
    emoji: EmojiValue,
  ): Promise<{ ok: boolean; error?: string }> {
    return this.trackOperation(async () => {
      const adapter = this.deps.adapter;
      if (!adapter.addReaction) {
        return {
          ok: false,
          error: `${this.platform} does not support reactions`,
        };
      }
      return adapter.addReaction(this.deps.replyTarget, messageRef, emoji);
    });
  }

  /** Remove the channel's emoji reaction from a message (capability-gated). */
  unreact(
    messageRef: MessageRef,
    emoji: EmojiValue,
  ): Promise<{ ok: boolean; error?: string }> {
    return this.trackOperation(async () => {
      const adapter = this.deps.adapter;
      if (!adapter.removeReaction) {
        return {
          ok: false,
          error: `${this.platform} does not support reactions`,
        };
      }
      return adapter.removeReaction(this.deps.replyTarget, messageRef, emoji);
    });
  }

  /**
   * Post a message only `user` can see. `fallbackToDM` is required:
   * `true` → DM the user when native ephemeral is unsupported; `false` →
   * resolve to `null` when native ephemeral is unsupported.
   */
  postEphemeral(
    user: ProviderActor | string,
    ui: Renderable,
    opts: { fallbackToDM: boolean },
  ): Promise<EphemeralResult | null> {
    return this.trackOperation(async () => {
      const adapter = this.deps.adapter;
      if (!adapter.postEphemeral) {
        return {
          ok: false,
          error: `${this.platform} does not support ephemeral messages`,
        };
      }
      const bound = await this.bindForPost(ui);
      if (resolveArbitraryElement(bound.root)) {
        throw new Error(
          "thread.postEphemeral does not support arbitrary JSX. Post an image with thread.post, or pass channel components.",
        );
      }
      if (containsType(bound.root, "render")) {
        throw new Error(
          "thread.postEphemeral does not support <Render> snapshots. Use thread.post, or pass native channel components.",
        );
      }
      validateRenderTree(bound.root);
      // Ephemeral messages can't be reacted to, so any `onReaction` is dropped
      // (stripped by bindForPost) rather than registered.
      const { root } = bound;
      const result = await adapter.postEphemeral(
        this.deps.replyTarget,
        user,
        root,
        opts,
      );
      if (result?.ok && result.ref?.id) {
        await this.rescopePosted(result.ref, root);
      }
      return result;
    });
  }

  // Subscription STORAGE lands here; subscription ROUTING (onSubscribedMessage) is deferred.

  /** Record this conversation as subscribed (persisted in state). Proactive delivery to subscribed conversations is not yet wired. */
  subscribe(): Promise<void> {
    return this.trackOperation(() =>
      this.store.kv.set(`sub:${this.deps.conversationKey}`, true),
    );
  }

  /** Remove the subscription for this conversation. */
  unsubscribe(): Promise<void> {
    return this.trackOperation(() =>
      this.store.kv.delete(`sub:${this.deps.conversationKey}`),
    );
  }

  /** Returns true if this conversation is currently subscribed. */
  isSubscribed(): Promise<boolean> {
    return this.trackOperation(
      async () =>
        (await this.store.kv.get<boolean>(
          `sub:${this.deps.conversationKey}`,
        )) === true,
    );
  }

  /** Persist arbitrary per-thread state (e.g. workflow step). */
  setState<T>(v: T): Promise<void> {
    return this.trackOperation(async () => {
      let value: unknown = v;
      if (this.deps.stateSchema) {
        const r = await validateSchema(this.deps.stateSchema, v);
        if (!r.ok)
          throw new Error(`thread.setState: invalid state — ${r.error}`);
        value = r.value;
      }
      await this.store.kv.set(
        `threadstate:${this.deps.conversationKey}`,
        value,
      );
    });
  }

  /** Read back per-thread state previously written with `setState`. */
  state<T>(): Promise<T | undefined> {
    return this.trackOperation(() =>
      this.store.kv.get<T>(`threadstate:${this.deps.conversationKey}`),
    );
  }

  private interruptEventKey(): string {
    return `interruptevent:${this.deps.conversationKey}`;
  }

  /**
   * Retain the raw value of a captured interrupt so a later {@link resume} can
   * echo it back to the agent as `command.interruptEvent`.
   *
   * PERSISTED, not in-memory, because the resume arrives in a DIFFERENT run —
   * possibly in a different process after a restart, which is the whole reason
   * this HITL path exists. Stored per conversation, matching the fact that a
   * renderer tracks a single pending interrupt: a second interrupt in the same
   * conversation legitimately supersedes the first.
   *
   * Best-effort: an agent that needs no correlation data (LangGraph) resumes
   * fine without this, so a store failure must not take the interrupt down.
   */
  private async rememberInterruptEvent(value: unknown): Promise<void> {
    if (value === undefined) return;
    try {
      await this.store.kv.set(
        this.interruptEventKey(),
        value,
        this.deps.interruptRetentionMs ?? DEFAULT_INTERRUPT_RETENTION_MS,
      );
    } catch (err) {
      console.warn(
        "[channel] could not retain the interrupt value; a resume will omit " +
          "command.interruptEvent (fine for LangGraph, breaks Mastra):",
        err,
      );
    }
  }

  /** Read the conversation's messages (returns `[]` when the adapter can't read history). */
  getMessages(): Promise<ThreadMessage[]> {
    return this.trackOperation(
      async () =>
        (await this.deps.adapter.getMessages?.(this.deps.replyTarget)) ?? [],
    );
  }

  /** Resolve a platform user by free-form query (returns `undefined` when unsupported). */
  lookupUser(query: string): Promise<ProviderActor | undefined> {
    return this.trackOperation(() =>
      this.deps.adapter.lookupUser({
        query,
        target: this.deps.replyTarget,
      }),
    );
  }

  /**
   * Post a picker and wait until a click on one of its own controls, in this
   * conversation on this platform, answers it with the value the picker
   * offered for that control.
   *
   * `options.answerableBy` decides who may answer (default
   * {@link DEFAULT_AWAIT_CHOICE_ANSWERABLE_BY}, or `"conversation"` on a
   * Thread from `channel.thread(address)` and in run chains started on one,
   * since no actor started those): `"initiator"` accepts only
   * the provider account that started the turn, matched by its id (its
   * `kind` is never consulted), and rejects at once with
   * {@link ChannelChoiceInitiatorUnknownError} when that actor has no id;
   * `"conversation"` accepts anyone in the conversation.
   *
   * A conversation has at most one pending choice: a newer `awaitChoice`
   * there rejects this one with {@link ChannelChoiceSupersededError}. It also
   * rejects after `options.timeoutMs` ({@link ChannelChoiceTimeoutError};
   * a finite timeout above 2^31-1 ms is rejected at once with a `RangeError`),
   * when `options.signal` aborts ({@link ChannelChoiceAbortedError}), or with
   * the error the clicked control's own handler throws. Once settled, the
   * picker's controls neither run nor answer anything.
   */
  awaitChoice<T = unknown>(
    ui: Renderable,
    options: AwaitChoiceOptions = {},
  ): Promise<T> {
    if (this.supportsBlockingChoice === false) {
      return Promise.reject(new ChannelAwaitChoiceNotSupportedError());
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_AWAIT_CHOICE_TIMEOUT_MS;
    if (
      !(timeoutMs > 0) ||
      (Number.isFinite(timeoutMs) && timeoutMs > MAX_AWAIT_CHOICE_TIMEOUT_MS)
    ) {
      return Promise.reject(
        new RangeError(
          `awaitChoice timeoutMs must be a positive number of milliseconds no larger than ${MAX_AWAIT_CHOICE_TIMEOUT_MS} (about 24.8 days), or Infinity for no limit; got ${timeoutMs}`,
        ),
      );
    }
    const { signal } = options;
    const answerableBy =
      options.answerableBy ??
      (this.activeContinuation
        ? continuationDefaultAnswerableBy(
            this.activeContinuation,
            DEFAULT_AWAIT_CHOICE_ANSWERABLE_BY,
          )
        : this.deps.noInitiator
          ? "conversation"
          : DEFAULT_AWAIT_CHOICE_ANSWERABLE_BY);
    if (answerableBy !== "initiator" && answerableBy !== "conversation") {
      return Promise.reject(
        new RangeError(
          'awaitChoice answerableBy must be "initiator" or "conversation"',
        ),
      );
    }
    // Inside a run chain the owner is the chain's initiator, the same account
    // `resume` defaults to, even when someone else resumed this leg of it.
    const actorId =
      answerableBy === "initiator"
        ? initiatorId(
            this.activeContinuation?.initiator.actor ?? this.deps.actor,
          )
        : undefined;
    if (answerableBy === "initiator" && actorId === undefined) {
      return Promise.reject(new ChannelChoiceInitiatorUnknownError());
    }
    if (signal?.aborted) {
      return Promise.reject(new ChannelChoiceAbortedError(signal.reason));
    }
    return this.trackOperation(async () => {
      const bound = await this.bindForPost(ui);
      if (resolveArbitraryElement(bound.root)) {
        throw new Error(
          "thread.awaitChoice does not support arbitrary JSX — use native channel components.",
        );
      }
      // Controls without a handler get a per-post id too, so every control of
      // this picker round-trips on every platform, and no other control (a
      // stale picker, an unrelated card) shares an id with it.
      const unboundActionIds = stampUnboundPickerControls(bound.root);
      const ir = await this.prepareNative(bound.root);
      const controls = collectChoiceControls(ir, unboundActionIds);
      // The controls' ids can reach the platform as soon as the post starts:
      // open the picker's shared gate and claim the controls for this choice
      // first (a failed write means nothing is posted), and revoke them if
      // the post fails.
      const choiceGate = await this.deps.registry.openChoiceGate(
        controls.keys(),
        {
          lifetimeMs: timeoutMs,
          ...(actorId !== undefined ? { ownerActorId: actorId } : {}),
        },
      );
      const abandon = this.deps.reserveChoiceControls(
        controls.keys(),
        actorId,
        choiceGate,
      );
      let ref: MessageRef;
      try {
        ref = await this.deps.adapter.post(this.deps.replyTarget, ir);
        await this.bindPosted(ref, bound);
      } catch (err) {
        // The controls may have been published: report the failure only once
        // no process can run them, or with the store error as well when that
        // cannot be confirmed.
        try {
          await abandon();
        } catch (retirementError) {
          throw new AggregateError(
            [retirementError, err],
            "the picker could not be retired in the shared store; its controls may still run in other processes until their deadline",
            { cause: retirementError },
          );
        }
        throw err;
      }
      // The timeout counts from the moment the gate opened, so the choice
      // and its controls end together. A post that used it all up leaves a
      // picker nobody can answer: settle as timed out without waiting.
      const remainingMs = Number.isFinite(timeoutMs)
        ? choiceGate.deadline - Date.now()
        : Infinity;
      if (remainingMs <= 0) {
        // Past its gate's deadline the picker is retired everywhere anyway.
        await Promise.resolve(abandon()).catch(() => {});
        throw new ChannelChoiceTimeoutError(timeoutMs);
      }
      // Registered only once the picker is posted (a failed post leaves no
      // waiter behind), under the key a click on the posted picker carries.
      return new Promise<T>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () =>
          giveUp(new ChannelChoiceAbortedError(signal?.reason));
        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const retire = this.deps.registerWaiter(
          this.postedConversationKey(ref, "action"),
          {
            resolve: (value) => {
              cleanup();
              resolve(value as T);
            },
            reject: (reason) => {
              cleanup();
              reject(reason);
            },
            platform: this.platform,
            controls,
            actorId,
            choiceGate,
          },
        );
        // Give up on the choice: retire the picker so it answers nothing more,
        // here at once and in every process before the choice settles (with
        // `reason`, or with the store error if that cannot be confirmed).
        const giveUp = (reason: Error) => {
          cleanup();
          void Promise.resolve(retire(reason)).finally(() => reject(reason));
        };
        if (Number.isFinite(remainingMs)) {
          timer = setTimeout(
            () => giveUp(new ChannelChoiceTimeoutError(timeoutMs)),
            remainingMs,
          );
          // A pending choice must not keep the process alive on its own.
          if (typeof timer === "object" && "unref" in timer) timer.unref();
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        // An abort fires its event once: one that landed while the picker was
        // being posted happened before this listener existed.
        if (signal?.aborted) onAbort();
      });
    });
  }

  runAgent(input?: {
    context?: ContextEntry[];
    tools?: ChannelTool[];
    /**
     * A user message to inject before running. When the adapter's conversation
     * store does not seed the in-flight turn, an omitted prompt defaults to
     * non-empty inbound `message.contentParts` or `message.text`. Welcome
     * handlers instead default to `"Introduce yourself to the channel!"`.
     * Pass a prompt explicitly to override either default or when input isn't in
     * reconstructed history — e.g. slash-command args, which are never posted to
     * the channel.
     */
    prompt?: string | AgentContentPart[];
    /**
     * Auto-bridge cross-platform transcripts for this run. When truthy AND the
     * thread has a resolved `userId` AND a `Transcripts` instance, this:
     *   1. injects prior history (`transcripts.list`, default limit 20) as a
     *      context entry,
     *   2. appends the current user turn,
     *   3. runs the agent,
     *   4. captures the assistant reply and appends it.
     * This flag OWNS the bridge — callers using it should NOT also manually
     * append the same user/assistant turn via `channel.transcripts.append`.
     * No-ops with a one-time warning when identity/transcripts aren't configured.
     */
    transcript?: boolean | { limit?: number };
    /** Intelligence Memory access for this run only. Omission disables Memory. */
    memory?: MemoryGrant;
  }): Promise<MessageRef | undefined> {
    try {
      this.deps.adapter.assertRunAgentSupported?.(this.deps.replyTarget);
    } catch (error) {
      return Promise.reject(error);
    }
    const memoryRequest =
      input?.memory === undefined
        ? undefined
        : { user: input.memory.user, project: input.memory.project };
    return this.enqueueAgentRun(() =>
      this.trackOperation(async () => {
        const memory = this.resolveMemory(memoryRequest, this.deps.user);
        const message = this.deps.message;
        const inboundPrompt =
          message?.contentParts && message.contentParts.length > 0
            ? message.contentParts
            : message?.text;
        const implicitPrompt =
          input?.prompt === undefined &&
          !this.deps.adapter.conversationStore.seedsInboundTurn &&
          (!this.deps.adapter.injectInboundTurnOnce ||
            !this.implicitInboundConsumed);
        if (implicitPrompt && inboundPrompt) {
          this.implicitInboundConsumed = true;
        }
        const continuation: ActionContinuationContext = {
          channelName: this.deps.channelName,
          conversationKey: this.deps.conversationKey,
          threadId: this.deps.threadId,
          runChainId: globalThis.crypto.randomUUID(),
          initiator: { user: this.deps.user, actor: this.deps.actor },
          ...(this.deps.noInitiator
            ? { defaultAnswerableBy: "conversation" as const }
            : {}),
        };
        this.activeContinuation = continuation;
        try {
          return await this.run(undefined, {
            ...input,
            memory,
            prompt:
              input?.prompt ??
              (implicitPrompt ? inboundPrompt : undefined) ??
              this.deps.defaultPrompt,
          });
        } finally {
          if (this.activeContinuation === continuation) {
            this.activeContinuation = undefined;
          }
        }
      }),
    );
  }

  /**
   * Re-enter the interrupted run this click's action continues, consuming the
   * action.
   *
   * `options.answerableBy` decides who may resume (default `"initiator"`,
   * or `"conversation"` for a chain started on a Thread from
   * `channel.thread(address)`, which no actor started): `"initiator"` accepts only the provider account that started the run
   * chain, matched by its id. Any other account gets
   * {@link ActionInitiatorMismatchError}, which the Channel reports as a
   * refused click; the action is not consumed, so the initiator can still use
   * it. It rejects with {@link ChannelChoiceInitiatorUnknownError} when the
   * chain's actor has no id. `"conversation"` accepts anyone in the
   * conversation. Only one action of an interrupt can resume it: once one has,
   * the others are refused with {@link ActionAlreadyClaimedError}. Call
   * {@link assertCanResume} first to do work a refused click must not do.
   */
  resume(
    value: unknown,
    options?: ResumeOptions,
  ): Promise<MessageRef | undefined> {
    return this.trackOperation(async () => {
      const { actionId, binding, memory } = await this.checkResume(options);
      const claimed = await this.deps.registry.claimContinuation(
        actionId,
        binding,
      );
      const continuation: ActionContinuationContext = {
        channelName: claimed.channelName,
        conversationKey: claimed.conversationKey,
        threadId: claimed.threadId,
        runChainId: claimed.runChainId,
        initiator: claimed.initiator,
        ...(claimed.defaultAnswerableBy === "conversation"
          ? { defaultAnswerableBy: "conversation" as const }
          : {}),
      };
      this.activeContinuation = continuation;
      // Echo the originating interrupt back to the agent. Some AG-UI bridges
      // (e.g. @ag-ui/mastra) key their resume off it — it carries the correlation
      // ids identifying WHICH suspended call to continue — and silently ignore a
      // resume without it. LangGraph needs no correlation data and ignores the
      // extra field, so this is additive for existing agents.
      //
      // `consume` is atomic take-and-delete, matching the one-use continuation
      // claimed just above: a replayed click must not resurrect a spent resume.
      // Omitted entirely when absent, so the wire shape is byte-identical to
      // before for any flow that never captured an interrupt value.
      let interruptEvent: unknown;
      try {
        interruptEvent = await this.store.kv.consume(this.interruptEventKey());
      } catch (err) {
        console.warn(
          "[channel] could not read the retained interrupt value; resuming " +
            "without command.interruptEvent:",
          err,
        );
      }
      try {
        return await this.run(
          interruptEvent === undefined
            ? { resume: value }
            : { resume: value, interruptEvent },
          { memory },
        );
      } finally {
        if (this.activeContinuation === continuation) {
          this.activeContinuation = undefined;
        }
      }
    });
  }

  /**
   * Refuse exactly as {@link resume} would, with the same options, and consume
   * nothing. Call it before updating a card, so a refused click changes
   * nothing. Two clicks racing can both pass; `resume` still lets only one
   * through.
   */
  assertCanResume(options?: ResumeOptions): Promise<void> {
    return this.trackOperation(async () => {
      await this.checkResume(options);
    });
  }

  private async checkResume(options: ResumeOptions | undefined) {
    const memoryRequest =
      options?.memory === undefined
        ? undefined
        : { user: options.memory.user, project: options.memory.project };
    const subject = options?.subject;
    const answerableByOption = options?.answerableBy;
    if (
      answerableByOption !== undefined &&
      answerableByOption !== "initiator" &&
      answerableByOption !== "conversation"
    ) {
      throw new RangeError(
        'resume answerableBy must be "initiator" or "conversation"',
      );
    }
    const actionId = this.deps.interactionActionId;
    if (!actionId) throw new ChannelContinuationRequiredError();
    const binding = {
      channelName: this.deps.channelName,
      conversationKey: this.deps.conversationKey,
      threadId: this.deps.threadId,
    };
    const available = await this.deps.registry.getContinuation(
      actionId,
      binding,
    );
    const answerableBy =
      answerableByOption ??
      continuationDefaultAnswerableBy(available, "initiator");
    if (answerableBy === "initiator") {
      const initiator = initiatorId(available.initiator.actor);
      if (initiator === undefined) {
        throw new ChannelChoiceInitiatorUnknownError();
      }
      if (initiator !== this.deps.actor.id) {
        throw new ActionInitiatorMismatchError();
      }
    }
    const memory = this.resolveResumeMemory(
      memoryRequest === undefined && subject === undefined
        ? undefined
        : { memory: memoryRequest, subject },
      available,
    );
    return { actionId, binding, memory };
  }

  private resolveResumeMemory(
    options:
      | { memory?: MemoryGrant; subject?: "initiator" | "actor" }
      | undefined,
    continuation: ActionContinuationSnapshot,
  ): ResolvedChannelMemory | undefined {
    if (options?.memory === undefined) return undefined;
    const grant = resolveMemoryGrant(options.memory);
    if (!hasMemoryAccess(grant)) return undefined;
    let user: ApplicationUser | null = null;
    if (grant.user !== "none") {
      if (!options.subject) throw new ChannelMemorySubjectRequiredError();
      user =
        options.subject === "initiator"
          ? continuation.initiator.user
          : this.deps.user;
      if (user === null) throw new ChannelMemoryUserRequiredError();
    }
    this.assertMemoryAvailable();
    return Object.freeze({ grant, user });
  }

  private resolveMemory(
    requested: MemoryGrant | undefined,
    user: ApplicationUser | null,
  ): ResolvedChannelMemory | undefined {
    if (requested === undefined) return undefined;
    const grant = resolveMemoryGrant(requested);
    if (!hasMemoryAccess(grant)) return undefined;
    if (grant.user !== "none" && user === null) {
      throw new ChannelMemoryUserRequiredError();
    }
    this.assertMemoryAvailable();
    return Object.freeze({
      grant,
      user: grant.user === "none" ? null : user,
    });
  }

  private assertMemoryAvailable(): void {
    if (
      this.deps.intelligenceMemoryAvailable !== true &&
      this.deps.adapter.supportsIntelligenceMemory !== true
    ) {
      throw new ChannelMemoryUnavailableError();
    }
  }

  private async run(
    initialResume?: { resume: unknown; interruptEvent?: unknown },
    extra?: {
      context?: ContextEntry[];
      tools?: ChannelTool[];
      prompt?: string | AgentContentPart[];
      transcript?: boolean | { limit?: number };
      memory?: ResolvedChannelMemory;
    },
  ): Promise<MessageRef | undefined> {
    const session = await this.deps.adapter.conversationStore.getOrCreate(
      this.deps.conversationKey,
      this.deps.replyTarget,
      this.deps.agentFactory,
    );
    try {
      // Inject an explicit user message when the input isn't in the adapter's
      // reconstructed history (e.g. a slash command's args, or inbound image/file
      // attachments built into multimodal content parts). A non-empty array is
      // truthy, so this guard also admits multimodal prompts.
      const promptAlreadySeeded =
        this.deps.adapter.conversationStore.seedsInboundTurn &&
        promptMatchesInbound(extra?.prompt, this.deps.message);
      if (extra?.prompt && !promptAlreadySeeded) {
        session.agent.addMessage({
          id: globalThis.crypto.randomUUID(),
          role: "user",
          // AG-UI types `content` as `string`, but multimodal works at runtime by
          // setting it to an `AgentContentPart[]` — the runtime's LLM adapter
          // converts the parts to the provider's multimodal format. We cast to
          // satisfy the string-typed field (channels-slack parity — it does the same
          // when assigning multimodal `content` to its reconstructed messages).
          content: extra.prompt as unknown as string,
        });
      }
      const renderer = this.deps.adapter.createRunRenderer(
        this.deps.replyTarget,
      );

      // Transcript auto-bridge (step 1 + 2): inject prior cross-platform history
      // as a context entry, then append the current user turn. This flag owns the
      // bridge — see `runAgent`'s `transcript` doc. No-ops with one warning when
      // identity/transcripts aren't configured.
      const transcripts = this.deps.transcripts;
      const userId = this.deps.user?.id;
      let transcriptContext: ContextEntry | undefined;
      if (extra?.transcript) {
        if (transcripts && userId) {
          const limit =
            typeof extra.transcript === "object"
              ? (extra.transcript.limit ?? 20)
              : 20;
          // List BEFORE appending the current user turn so the current message
          // isn't counted as its own "prior history".
          const prior = await transcripts.list({ userId, limit });
          if (prior.length > 0) {
            transcriptContext = {
              description: `Prior cross-platform conversation history with this user. Current channel: ${this.platform}.`,
              value: prior
                .map((e) => `[${e.platform}] ${e.role}: ${e.text}`)
                .join("\n"),
            };
          }
          if (this.deps.message) {
            await transcripts.append(this, this.deps.message, { userId });
          }
        } else {
          warnTranscriptIgnored();
        }
      }

      // Merge per-run context/tools (this run only) on top of the channel-level deps.
      const extraTools = extra?.tools ?? [];
      let tools = this.deps.tools;
      let toolDescriptors = this.deps.toolDescriptors;
      if (extraTools.length > 0) {
        tools = new Map(this.deps.tools);
        for (const t of extraTools) tools.set(t.name, t);
        toolDescriptors = [
          ...this.deps.toolDescriptors,
          ...toAgentToolDescriptors(extraTools),
        ];
      }
      const context: ContextEntry[] = [
        ...this.deps.context,
        ...(transcriptContext ? [transcriptContext] : []),
        ...(extra?.context ?? []),
      ];

      // Snapshot the message count BEFORE the loop so we can isolate the
      // assistant messages this run produced (step 4).
      const messagesBefore = session.agent.messages.length;

      const startedAt = Date.now();
      let loopResult: { iterations: number; interrupted: boolean };
      // Telemetry stage: "agent" while the run loop runs, "finalize" for the
      // transcript-append + renderer.finish() steps below. A throw in either is
      // reported as agent_run_failed (with the right stage) instead of being
      // hidden behind an already-sent success event.
      let stage: "agent" | "finalize" = "agent";
      const identity = channelActorIdentity(this.deps.actor, this.platform);
      try {
        const loopArgs: RunLoopArgs = {
          agent: session.agent,
          renderer,
          tools,
          toolDescriptors,
          context,
          // The platform's word for who spoke, taken from this Thread's ingress
          // rather than from the run's caller. See `channelActorIdentity`.
          ...(identity ? { identity } : {}),
          makeToolCtx: (): ChannelToolContext => ({
            thread: this,
            message: this.deps.message,
            user: this.deps.user,
            actor: this.deps.actor,
            signal:
              (
                session.agent as AbstractAgent & {
                  abortController?: AbortController;
                }
              ).abortController?.signal ?? new AbortController().signal,
            platform: this.platform,
          }),
          handleInterrupt: async (interrupt) => {
            // Retain BEFORE dispatching: the handler posts the picker, and the
            // click that resumes it can arrive at any later moment, so the value
            // has to already be durable by the time the button exists.
            await this.rememberInterruptEvent(interrupt.value);
            const h = this.deps.interruptHandlers.get(interrupt.eventName);
            if (h)
              await h({
                payload: interrupt.value,
                thread: this,
                user: this.deps.user,
                actor: this.deps.actor,
              });
          },
          initialResume,
        };
        loopResult = this.deps.adapter.runAgentLifecycle
          ? await this.deps.adapter.runAgentLifecycle({
              replyTarget: this.deps.replyTarget,
              agent: session.agent,
              renderer,
              tools: toolDescriptors,
              context,
              isResume: initialResume !== undefined,
              user: this.deps.user,
              memory: extra?.memory,
              execute: (subscriber, canonicalRun) =>
                runAgentLoop({
                  ...loopArgs,
                  subscriber,
                  ...(canonicalRun ? { canonicalRun } : {}),
                }),
            })
          : await runAgentLoop(loopArgs);
        stage = "finalize";
        // Transcript auto-bridge (step 4): capture the assistant text this run
        // produced and append it. Only when the bridge actually applied (transcripts
        // + userId both present and `transcript` was requested).
        if (extra?.transcript && transcripts && userId) {
          const produced = session.agent.messages.slice(messagesBefore);
          const text = produced
            .filter(
              (m) =>
                m.role === "assistant" &&
                typeof m.content === "string" &&
                m.content.trim().length > 0,
            )
            .map((m) => m.content as string)
            .join("\n\n");
          if (text.length > 0) {
            await transcripts.append(
              this,
              { role: "assistant", text },
              { userId },
            );
          }
        }

        // Turn-end hook: lets a renderer finalize any turn-scoped resource it kept
        // open across runAgent iterations (e.g. a native streaming message). A
        // no-op for renderers whose per-message streams already self-terminate, and
        // for runs that were interrupted (the renderer guards that internally).
        await renderer.finish?.();
      } catch (err) {
        // Best-effort finalize on failure so native Slack streams still get
        // stopStream after mid-run delivery/append errors (deferred deliveryError
        // or run-loop throw). finish is idempotent; original error wins.
        try {
          await renderer.finish?.();
        } catch {
          // Prefer the original failure over finalize noise.
        }
        // A throw is a run failure — in the agent loop (tool-handler errors are
        // swallowed inside the loop, so a throw is agent-level) or in finalization.
        // `stage` distinguishes the two.
        this.deps.telemetry?.capture("oss.channel.agent_run_failed", {
          platform: normalizePlatform(this.platform),
          errorClass: errorClass(err),
          stage,
        });
        throw err;
      }
      // Emit success ONLY after the loop AND finalization both completed, so a
      // late transcript/finish rejection can never follow a success event.
      this.deps.telemetry?.capture("oss.channel.agent_run", {
        platform: normalizePlatform(this.platform),
        durationMs: Date.now() - startedAt,
        toolCallCount: renderer.getCapturedToolCalls().length,
        iterations: loopResult.iterations,
        interrupted: loopResult.interrupted,
      });
      return undefined;
    } finally {
      await session.release?.();
    }
  }
}

function promptMatchesInbound(
  prompt: string | AgentContentPart[] | undefined,
  message: ThreadDeps["message"],
): boolean {
  if (prompt === undefined || message === undefined) return false;
  if (typeof prompt === "string") return prompt === message.text;
  return (
    message.contentParts !== undefined &&
    JSON.stringify(prompt) === JSON.stringify(message.contentParts)
  );
}

/** Options for {@link Thread.resume} and {@link Thread.assertCanResume}. */
export interface ResumeOptions {
  memory?: MemoryGrant;
  subject?: "initiator" | "actor";
  answerableBy?: ChoiceAnswerableBy;
}

/** A pending `awaitChoice`: who may answer it, and with which controls. */
export interface ChoiceWaiter {
  resolve: (value: unknown) => void;
  /**
   * Settle the choice with an error: the picker's own handler threw, or a
   * newer `awaitChoice` in the same conversation superseded it
   * ({@link ChannelChoiceSupersededError}).
   */
  reject: (reason: unknown) => void;
  /** Ingress platform the picker was posted on. */
  platform: string;
  /**
   * The picker's own controls, by the per-post action id a click on each one
   * arrives with. A click with any other id never answers the picker.
   */
  controls: ReadonlyMap<string, ChoiceControl>;
  /**
   * The only provider account allowed to answer (`answerableBy: "initiator"`),
   * or `undefined` when anyone in the conversation may (`"conversation"`).
   */
  actorId?: string;
  /**
   * The picker's one-shot gate: the click that answers it takes the gate,
   * and retiring the picker takes it too, in the store every process shares.
   */
  choiceGate?: ChoiceGate;
}

/**
 * The provider id an `"initiator"` picker is locked to: the id of the actor
 * who started the turn, as the platform's ingress event reported it. The
 * actor's `kind` is untrusted metadata and is never consulted, so a bot, app,
 * system or `kind: "unknown"` initiator with an id locks the picker to that id
 * like any other. Returns `undefined` when the actor has no usable id (empty,
 * or the `"unknown"` placeholder adapters use for an unidentified sender):
 * nobody could then be matched against it.
 */
/**
 * Who may answer in a run chain when the call does not say: `"conversation"`
 * only for a chain marked as started with no initiating actor; anything else
 * (absent, or a value this version does not know) keeps `fallback`.
 */
function continuationDefaultAnswerableBy(
  continuation: Pick<ActionContinuationContext, "defaultAnswerableBy">,
  fallback: ChoiceAnswerableBy,
): ChoiceAnswerableBy {
  return continuation.defaultAnswerableBy === "conversation"
    ? "conversation"
    : fallback;
}

function initiatorId(actor: ProviderActor): string | undefined {
  if (!actor.id || actor.id === "unknown") return undefined;
  return actor.id;
}

/**
 * One control of a pending picker, and what a click on it may answer with.
 * `bound` is true when the control has its own handler in the registry; an
 * unbound control only answers the picker.
 */
export type ChoiceControl =
  | { kind: "button"; value: unknown; bound: boolean }
  | {
      kind: "select";
      options: readonly unknown[];
      multi: boolean;
      bound: boolean;
    }
  | { kind: "input"; bound: boolean };

/**
 * The value a click on `control` answers the picker with, or `ok: false` when
 * the clicked value is not one the control offers.
 *
 * - A button answers with its own `value` as rendered; the value a click
 *   carries back is ignored.
 * - A select answers with the picker's own option value(s) matching the
 *   clicked one(s). When the platform delivered the clicked value as a raw
 *   string (`raw`, see `InteractionEvent.rawValue`), a primitive option
 *   matches when its string form equals that string exactly. Otherwise
 *   platforms carry option values as strings, so a primitive matches by its
 *   string form and an object by its stable JSON. A value that matches no
 *   option (or an array for a single select) is refused. A multi select
 *   also accepts a single value: a platform without multi select (WhatsApp,
 *   Telegram) sends the one option the user picked.
 * - An input answers with the text the user typed.
 */
export function choiceAnswer(
  control: ChoiceControl,
  clicked: unknown,
  raw?: string | readonly string[],
): { ok: true; value: unknown } | { ok: false } {
  switch (control.kind) {
    case "button":
      return { ok: true, value: control.value };
    case "input":
      return clicked === undefined || typeof clicked === "string"
        ? { ok: true, value: clicked }
        : { ok: false };
    case "select": {
      const match = (v: unknown, r: string | undefined) =>
        control.options.find((own) =>
          r !== undefined && (own === null || typeof own !== "object")
            ? String(own) === r
            : sameChoiceValue(own, v),
        );
      if (control.multi) {
        if (clicked === undefined) return { ok: false };
        const values = Array.isArray(clicked) ? clicked : [clicked];
        const raws = Array.isArray(raw)
          ? raw
          : typeof raw === "string"
            ? [raw]
            : undefined;
        const chosen: unknown[] = [];
        for (const [i, v] of values.entries()) {
          const own = match(v, raws?.[i]);
          if (own === undefined) return { ok: false };
          chosen.push(own);
        }
        return { ok: true, value: chosen };
      }
      const own = match(clicked, typeof raw === "string" ? raw : undefined);
      return own === undefined ? { ok: false } : { ok: true, value: own };
    }
  }
}

/** Whether a clicked option value is the picker's own option value `own`. */
function sameChoiceValue(own: unknown, clicked: unknown): boolean {
  if (Object.is(own, clicked)) return true;
  if (clicked === undefined || clicked === null) return false;
  if (own === null || typeof own !== "object") {
    return typeof clicked !== "object" && String(own) === String(clicked);
  }
  return (
    typeof clicked === "object" &&
    stableStringify(own) === stableStringify(clicked)
  );
}

const CHOICE_EVENT_PROPS = ["onClick", "onSelect", "onSubmit"];

/** The event prop that carries each picker control's action id. */
const PICKER_CONTROL_EVENT_PROP: Readonly<Record<string, string>> = {
  button: "onClick",
  select: "onSelect",
  input: "onSubmit",
};

/**
 * Give every picker control that has no handler its own per-post action id
 * (`{ id }` on its event prop, unregistered: there is no handler to run).
 * Without one, each renderer derives a fallback id that may not round-trip:
 * Slack truncates a long JSON `action_id` and uses `"action"` / `"input"` for
 * valueless buttons and inputs, and Teams sends no `ckActionId` at all, so the
 * picker could never be answered. Link buttons never dispatch and are skipped.
 * Returns the ids it minted. Walks every prop, so provider-native slots are
 * covered; `<Render>` snapshots and host elements are not.
 */
function stampUnboundPickerControls(
  value: unknown,
  ids = new Set<string>(),
): Set<string> {
  if (Array.isArray(value)) {
    for (const v of value) stampUnboundPickerControls(v, ids);
    return ids;
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("type" in value) ||
    !("props" in value) ||
    typeof value.props !== "object" ||
    value.props === null
  ) {
    return ids;
  }
  const node = value as ChannelNode;
  // A <Render> snapshot becomes an image, and a host (React DOM) element is
  // part of one: neither holds picker controls, and React freezes its props.
  if (isOpaqueNode(node)) return ids;
  const eventProp =
    typeof node.type === "string"
      ? PICKER_CONTROL_EVENT_PROP[node.type]
      : undefined;
  const isLink =
    typeof node.props.url === "string" && node.props.url.length > 0;
  if (eventProp && !isLink && !isActionRef(node.props[eventProp])) {
    const id = mintActionId();
    node.props[eventProp] = { id };
    ids.add(id);
  }
  for (const [name, v] of Object.entries(node.props)) {
    if (!CHOICE_EVENT_PROPS.includes(name)) stampUnboundPickerControls(v, ids);
  }
  return ids;
}

/**
 * A node whose props are not channel IR: a `<Render>` snapshot or a host
 * (React DOM) element. `ActionRegistry` skips the same nodes when it binds.
 */
function isOpaqueNode(node: ChannelNode): boolean {
  return node.type === "render" || isHostElement(node);
}

/** A registry-minted `{ id }` reference on an event prop. */
function isActionRef(ref: unknown): ref is { id: string } {
  return (
    typeof ref === "object" &&
    ref !== null &&
    "id" in ref &&
    typeof ref.id === "string"
  );
}

/**
 * The picker's controls by the action id a click on each arrives with. After
 * {@link stampUnboundPickerControls} every button, select and input carries a
 * per-post `{ id }` on its event prop; `unbound` holds the ids that have no
 * registered handler. Walks every prop, so provider-native slots are covered;
 * `<Render>` snapshots and host elements are not.
 */
function collectChoiceControls(
  value: unknown,
  unbound: ReadonlySet<string>,
  controls = new Map<string, ChoiceControl>(),
): Map<string, ChoiceControl> {
  if (Array.isArray(value)) {
    for (const v of value) collectChoiceControls(v, unbound, controls);
    return controls;
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("type" in value) ||
    !("props" in value) ||
    typeof value.props !== "object" ||
    value.props === null
  ) {
    return controls;
  }
  const node = value as ChannelNode;
  if (isOpaqueNode(node)) return controls;
  for (const prop of CHOICE_EVENT_PROPS) {
    const ref = node.props[prop];
    if (!isActionRef(ref)) continue;
    const bound = !unbound.has(ref.id);
    if (node.type === "select") {
      const options =
        (node.props.options as { value: unknown }[] | undefined) ?? [];
      controls.set(ref.id, {
        kind: "select",
        options: options.map((o) => o.value),
        multi: node.props.multi === true,
        bound,
      });
    } else if (node.type === "input") {
      controls.set(ref.id, { kind: "input", bound });
    } else {
      controls.set(ref.id, { kind: "button", value: node.props.value, bound });
    }
  }
  for (const [name, v] of Object.entries(node.props)) {
    if (!CHOICE_EVENT_PROPS.includes(name)) {
      collectChoiceControls(v, unbound, controls);
    }
  }
  return controls;
}

function containsType(nodes: readonly ChannelNode[], type: string): boolean {
  for (const node of nodes) {
    if (node.type === type) return true;
    const raw = node.props.children;
    const kids = Array.isArray(raw) ? raw : raw != null ? [raw] : [];
    const next: ChannelNode[] = [];
    for (const k of kids) {
      if (typeof k === "object" && k !== null && "type" in k) {
        next.push(k as ChannelNode);
      }
    }
    if (containsType(next, type)) return true;
  }
  return false;
}

let transcriptWarned = false;
/** Warn once when `runAgent({ transcript })` is used without identity/transcripts configured. */
function warnTranscriptIgnored(): void {
  if (transcriptWarned) return;
  transcriptWarned = true;
  console.warn(
    "[channel] runAgent({ transcript }) ignored — configure store.transcripts and identify the current application user",
  );
}
