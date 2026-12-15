// The `@copilotkit/core/generative-ui` entry: the framework-free runtime of
// generative UI. Surfaces, data binding, expressions, the basic functions,
// the function dispatcher, the runner of the agent's function calls, events,
// the envelope and the markdown transport source. The framework packages
// build their rendering on it. The catalog definitions are in
// `@copilotkit/shared/generative-ui`.
export * from "./runtime";
export * from "./functions";
export * from "./function-calls";
export * from "./calc";
export * from "./resolve";
export * from "./surface-manager";
export type {
  ComponentModel,
  DataModel,
  DataSubscription,
  SurfaceComponentsModel,
  SurfaceModel,
} from "./surface-model";
export * from "./dispatcher";
export * from "./events";
export * from "./manifest";
export * from "./markdown-source";
export * from "./action-message";
export * from "./debug-source";
export * from "./accessibility";
export * from "./targets";
export * from "./activity-content";
export { watchGenerativeUISurfaces } from "./watch";
export {
  MAX_COMPOSE_REPORT_HTML_BYTES,
  findComposeInfo,
  readComposeInfo,
  sendComposeRenderReport,
} from "./compose-report";
export type {
  ComposeInfo,
  ComposeRenderSnapshot,
  ComposeReportResult,
  ComposeReportTarget,
  SendComposeRenderReportOptions,
} from "./compose-report";
export {
  createA2UIRenderBridge,
  createCopilotKitStandardUIBinding,
  createStandardUISession,
  ɵisMessageFenceSurfaceId,
  ɵsplitMessageFences,
} from "./standard-ui";
export type {
  A2UIRenderBridgeOptions,
  CopilotKitStandardUIBindingOptions,
  StandardUIRenderBridge,
  StandardUIRenderScope,
  StandardUISession,
  StandardUISessionOptions,
  ɵMessageFencePart,
} from "./standard-ui";
export {
  STANDARD_UI_ACTIVITY_TYPE,
  StandardUIActivityContentSchema,
  ɵstandardUIActivityRenderer,
} from "../chat/standard-ui-activity";
export type { StandardUIActivityContent } from "../chat/standard-ui-activity";
