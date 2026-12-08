// The `@copilotkit/shared/generative-ui` entry: the framework-free part of
// generative UI. The generative UI engine of `@copilotkit/core` builds on
// it, and through core so do the framework packages (`@copilotkit/react-core`,
// its React Native entry, and `@copilotkit/angular`). The A2UI protocol
// types stay on the package root, in `./base`.
export * from "./types";
export * from "./validate-operation";
export * from "./render-ui-args";
export type {
  GenerativeUIFormat,
  GenerativeUIFormatContext,
  GenerativeUIFormatOutput,
  GenerativeUIFormatTranslator,
  GenerativeUIFormatTransport,
} from "./format";
export {
  a2ui,
  A2UI_FORMAT_ID,
  jsonRender,
  JSON_RENDER_FORMAT_ID,
  openuiLang,
  OPENUI_LANG_FORMAT_ID,
} from "./formats";
export type {
  JsonRenderElement,
  JsonRenderPatch,
  JsonRenderSpec,
} from "./formats";
export { normalizeJsonPointer, parseJsonPointer } from "./json-pointer";
export * from "./basic-functions";
export * from "./child-refs";
export * from "./prompt";
export { buildCompactGenerativeUISchema } from "./compact-schema";
export * from "./prompt-spec";
export * from "./schema-render";
export * from "./catalog";
export * from "./standard";
export { isRecord } from "./is-record";
export { hasOwnKey } from "./is-record";
export { cloneValue } from "./clone-value";
export { toError, withCause } from "./thrown";
