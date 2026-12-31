import type { ProviderActor } from "@copilotkit/channels-core";
import type { MessageOperation } from "@copilotkit/channels-ui";

/**
 * Where to post a reply in Slack. Used by the renderer; constructed by the
 * listener once per turn.
 */
export interface ReplyTarget {
  channel: string;
  /** Thread ts to post into. Omit for flat replies (DMs). */
  threadTs?: string;
  /**
   * Turn sender's Slack user id. `chat.startStream` requires it
   * (`recipient_user_id`) when streaming into a channel; carried here so the
   * native streamer can read it off the target.
   */
  recipientUserId?: string;
  /**
   * Inbound message ts used as the thread anchor for
   * `assistant.threads.setStatus` in flat DMs (which have no `threadTs`).
   * Replies still post flat; this only gives the native "is thinking…"
   * indicator a thread to attach to.
   */
  statusTs?: string;
  /** Slack workspace (team) the turn came from; set in multi-workspace mode. */
  teamId?: string;
  /** Enterprise Grid org the workspace belongs to, if any. */
  enterpriseId?: string;
  /** True when the app is installed org-wide on the Enterprise Grid org. */
  isEnterpriseInstall?: boolean;
}

/**
 * Assistant-pane behavior ("Agents & AI Apps"). The pane is ON by default —
 * it activates whenever the Slack app config has the Agents toggle, and lies
 * dormant otherwise. Pass an object to {@link SlackAdapterOptions.assistant} to
 * customize, or `false` to disable pane handling entirely.
 */
export interface SlackAssistantOptions {
  /** Posted when a user opens the pane. */
  greeting?: string;
  /** Up to 4 prompt chips shown on thread start. */
  suggestedPrompts?: ReadonlyArray<{ title: string; message: string }>;
  /** "auto" (default): title the thread from the first user message. false: never title. */
  title?: "auto" | false;
  /** Native status shown under the composer while the agent runs. */
  status?: {
    /** Status while reasoning. Default "is thinking…". */
    thinking?: string;
    /** Up to 10 loading messages Slack rotates through. */
    loadingMessages?: readonly string[];
    /** Surface "is using `tool`…" when global tool status is enabled. Default true. */
    toolStatus?: boolean;
  };
}

/**
 * A 👍/👎 click on a streamed AI reply's native feedback row (Slack's
 * `feedback_buttons` element, attached at `chat.stopStream`). Delivered to
 * {@link SlackFeedbackOptions.onFeedback}.
 */
export interface SlackFeedback {
  sentiment: "positive" | "negative";
  /** The user who clicked, if Slack supplied their identity. */
  user?: ProviderActor;
  /** Channel (or DM) the reply lives in. */
  channel: string;
  /** Thread the reply belongs to, if any. */
  threadTs?: string;
  /** ts of the streamed reply message the feedback is about. */
  messageTs: string;
  /**
   * Workspace the click came from. Set only in multi-workspace mode
   * (`authorize`), where channel ids are workspace-scoped.
   */
  teamId?: string;
  enterpriseId?: string;
  /** True when the app is installed org-wide on the Enterprise Grid org. */
  isEnterpriseInstall?: boolean;
}

/**
 * Opt-in native AI feedback buttons. When provided, streamed replies on the
 * native path finalize with a `context_actions` + `feedback_buttons` row, and
 * clicks are routed to {@link onFeedback} (they never reach the engine's
 * interaction dispatch). Omit to show no feedback row.
 */
export interface SlackFeedbackOptions {
  /** Invoked when a user clicks 👍/👎 on a streamed reply. */
  onFeedback: (feedback: SlackFeedback) => void | Promise<void>;
  /** Positive button label. Default "Good response". */
  positiveLabel?: string;
  /** Negative button label. Default "Bad response". */
  negativeLabel?: string;
}

export type SlackMentionReplyMode = "thread" | "channel";

export type SlackThreadReplyMode = "mentionsOnly" | "afterBotReply";

export interface SlackAppMentionOptions {
  /**
   * Where an app mention should reply. "thread" keeps channel noise down and is
   * the default; "channel" posts a top-level channel reply.
   */
  reply?: SlackMentionReplyMode;
}

export interface SlackRespondToOptions {
  /** Respond to normal Slack DMs (`message.im`). Default true. */
  directMessages?: boolean;
  /**
   * Respond to Slack `app_mention` events in channels/private channels. Pass
   * false to ignore app mentions entirely. Default: `{ reply: "thread" }`.
   */
  appMentions?: false | SlackAppMentionOptions;
  /**
   * How to handle plain, non-mention replies in channel/private-channel threads.
   * "mentionsOnly" requires every thread turn to explicitly @mention the bot.
   * "afterBotReply" preserves the legacy behavior: once the bot has replied in a
   * thread, future plain replies in that thread can trigger new turns.
   */
  threadReplies?: SlackThreadReplyMode;
}

export interface ResolvedSlackRespondToOptions {
  directMessages: boolean;
  appMentions: false | { reply: SlackMentionReplyMode };
  threadReplies: SlackThreadReplyMode;
}

export const DEFAULT_SLACK_RESPOND_TO_OPTIONS: ResolvedSlackRespondToOptions = {
  directMessages: true,
  appMentions: { reply: "thread" },
  threadReplies: "mentionsOnly",
};

export function resolveSlackRespondToOptions(
  respondTo?: SlackRespondToOptions,
): ResolvedSlackRespondToOptions {
  return {
    directMessages:
      respondTo?.directMessages ??
      DEFAULT_SLACK_RESPOND_TO_OPTIONS.directMessages,
    appMentions:
      respondTo?.appMentions === false
        ? false
        : {
            reply: respondTo?.appMentions?.reply ?? "thread",
          },
    threadReplies:
      respondTo?.threadReplies ??
      DEFAULT_SLACK_RESPOND_TO_OPTIONS.threadReplies,
  };
}

/**
 * Stable key identifying one ongoing conversation with the bot.
 *
 * - For a channel thread: `{ channelId, scope: <threadTs> }`
 * - For a DM:             `{ channelId, scope: "dm" }`
 * - For a top-level channel address: `{ channelId, scope: "channel" }`
 *
 * The store uses the pair as a string key; conversations from different
 * channels never collide.
 */
export interface ConversationKey {
  channelId: string;
  scope: string;
  /** Slack workspace (team) the conversation lives in; set in multi-workspace mode. */
  teamId?: string;
  /**
   * Enterprise Grid org of the workspace; set in multi-workspace mode. Used to
   * resolve the workspace's installation only, never part of the store key.
   */
  enterpriseId?: string;
  /** True for an org-wide Enterprise Grid install; set in multi-workspace mode. */
  isEnterpriseInstall?: boolean;
}

/** Identity of the Slack workspace and bot that produced an event. */
export interface SlackWorkspaceRef {
  teamId?: string;
  enterpriseId?: string;
  /** True when the app is installed org-wide on the Enterprise Grid org. */
  isEnterpriseInstall?: boolean;
  appId?: string;
  botUserId?: string;
  botId?: string;
}

/** Sentinel scope used for DMs (DMs are flat — no thread). */
export const DM_SCOPE = "dm";

/**
 * Sentinel scope of a top-level (unthreaded) channel conversation, such as a
 * proactive run on a channel address with no `threadTs`. Like
 * {@link DM_SCOPE} it names no Slack thread.
 */
export const CHANNEL_SCOPE = "channel";

/**
 * Whether a conversation scope is a Slack message ts (a thread root whose
 * replies the Web API can read). Sentinel scopes ({@link DM_SCOPE},
 * {@link CHANNEL_SCOPE}, a slash command's `slash::<user>`) are not, and must
 * never be sent to Slack as a `ts`.
 */
export function isThreadScope(scope: string): boolean {
  return /^\d+(\.\d+)?$/.test(scope);
}

/**
 * What the listener emits per turn. Everything downstream of the listener
 * works in terms of these — they don't know about Slack event shapes.
 */
export interface IncomingTurn {
  conversation: ConversationKey;
  replyTarget: ReplyTarget;
  userText: string;
  operation: MessageOperation;
  /**
   * Slack user id of the person who sent this message (the requester).
   * Surfaced to the agent so it can act on behalf of the right person —
   * e.g. scope "my issues" to them, or assign created work to them.
   * Absent only if the originating event carried no user (rare).
   */
  senderUserId?: string;
  /**
   * Stable per-delivery id for inbound idempotency. Prefer the Events API
   * envelope `event_id` (survives Slack's retries), falling back to
   * `client_msg_id` or `${channel}:${ts}`. Undefined when no stable id is
   * available — the engine simply skips dedup for that event (never fabricate
   * a random id; that would defeat dedup).
   */
  eventId?: string;
  /** Workspace and bot identity of the event, taken from Bolt's listener args. */
  workspace?: SlackWorkspaceRef;
}
