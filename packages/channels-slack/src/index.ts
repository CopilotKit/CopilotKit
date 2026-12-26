export { SlackConversationStore } from "./conversation-store.js";
export type { AgentSession } from "./conversation-store.js";

// Pure Slack codec shared by local delivery and managed webhook ingress.
export { slackCodec } from "./codec.js";
export {
  normalizeSlackEvent,
  stripMentions,
  deriveEventId,
  isPlainUserMessage,
} from "./ingress-normalize.js";
export type {
  SlackNeutralEvent,
  PlainUserMessage,
} from "./ingress-normalize.js";

export type {
  ConversationKey,
  IncomingTurn,
  ResolvedSlackRespondToOptions,
  ReplyTarget,
  SlackAssistantOptions,
  SlackAppMentionOptions,
  SlackFeedback,
  SlackFeedbackOptions,
  SlackMentionReplyMode,
  SlackRespondToOptions,
  SlackThreadReplyMode,
  SlackWorkspaceRef,
} from "./types.js";
export {
  DEFAULT_SLACK_RESPOND_TO_OPTIONS,
  DM_SCOPE,
  resolveSlackRespondToOptions,
} from "./types.js";

export { MessageStream } from "./message-stream.js";
export type { MessageStreamConfig } from "./message-stream.js";

export { ChunkedMessageStream } from "./chunked-message-stream.js";
export type { ChunkedMessageStreamConfig } from "./chunked-message-stream.js";

export { NativeMessageStream } from "./native-stream.js";
export type {
  NativeMessageStreamConfig,
  NativeStreamTransport,
  TextStream,
} from "./native-stream.js";

export { attachAssistant } from "./assistant.js";
export type { AttachAssistantConfig, AssistantHandle } from "./assistant.js";

export {
  autoCloseOpenMarkdown,
  detectOpenContext,
  renderContextOpener,
} from "./auto-close-streaming.js";
export type { OpenMarkdownContext } from "./auto-close-streaming.js";

export { markdownToMrkdwn } from "./markdown-to-mrkdwn.js";

export { attachSlackListener } from "./slack-listener.js";
export type { ListenerConfig, TurnHandler } from "./slack-listener.js";

export {
  slackTaggingContext,
  slackFormattingContext,
  slackConversationModelContext,
  defaultSlackContext,
} from "./built-in-context.js";

export { SanitizingHttpAgent } from "./sanitizing-http-agent.js";

export { buildFileContentParts } from "./download-files.js";
export type {
  SlackFileRef,
  AgentContentPart,
  FileDeliveryConfig,
} from "./download-files.js";

export { lookupSlackUserTool, defaultSlackTools } from "./built-in-tools.js";

export { slack, SlackAdapter } from "./adapter.js";
export type { SlackAdapterOptions } from "./adapter.js";
export type {
  SlackInstallation,
  SlackAuthorize,
  SlackAuthorizeSource,
} from "./workspaces.js";

export { createRunRenderer } from "./event-renderer.js";
export type { SlackRenderTransport } from "./render/transport.js";

export { decodeInteraction, conversationKeyOf } from "./interaction.js";

export {
  renderBlockKit,
  renderSlackMessage,
  buildFeedbackBlocks,
  FEEDBACK_ACTION_ID,
} from "./render/block-kit.js";
export { renderSlackModal } from "./render/modal.js";
export { SLACK_LIMITS } from "./render/budget.js";
export { Slack } from "./native.js";
export type {
  SlackDataVisualizationAxisConfig,
  SlackDataVisualizationChart,
  SlackDataVisualizationDataPoint,
  SlackDataVisualizationPieChart,
  SlackDataVisualizationProps,
  SlackDataVisualizationSegment,
  SlackDataVisualizationSeries,
  SlackDataVisualizationSeriesChart,
  SlackNativeProps,
  SlackRawProps,
} from "./native.js";
export {
  SLACK_NATIVE_MANIFEST,
  SLACK_BLOCK_MANIFEST,
  SLACK_ELEMENT_MANIFEST,
  SLACK_OBJECT_MANIFEST,
} from "./native-manifest.js";
