export {
  isRecord,
  parseJsonPointer,
  normalizeJsonPointer,
  escapeJsonPointerSegment,
  joinJsonPointer,
  cloneJson,
} from "./utils";
export { EventEmitter } from "./events";
export type { Subscription, EventListener, EventSource } from "./events";
export {
  A2uiError,
  A2uiValidationError,
  A2uiDataError,
  A2uiExpressionError,
  A2uiStateError,
  A2uiCatalogError,
  A2uiIntegrityError,
  A2uiRecursionError,
} from "./errors";
export type { A2uiErrorContext } from "./errors";
export type {
  ProtocolVersion,
  V09MessageVersion,
  V10MessageVersion,
  A2uiMetadata,
  ComponentInstance,
  CreateSurfaceV09,
  CreateSurfaceV10,
  UpdateComponents,
  UpdateDataModelV09,
  UpdateDataModelV10,
  DeleteSurface,
  CreateSurfaceMessageV09,
  UpdateComponentsMessageV09,
  UpdateDataModelMessageV09,
  DeleteSurfaceMessageV09,
  CreateSurfaceMessageV10,
  UpdateComponentsMessageV10,
  UpdateDataModelMessageV10,
  DeleteSurfaceMessageV10,
  A2uiMessageV09,
  A2uiMessageV10,
  A2uiMessage,
  DataBindingV09,
  DataBindingV10,
  DataBinding,
  FunctionReturnType,
  FunctionCallV09,
  FunctionCallV10,
  FunctionCall,
  DynamicValue,
  DynamicString,
  DynamicNumber,
  DynamicBoolean,
  DynamicStringList,
  ActionEvent,
  Action,
  CheckRule,
  ChildTemplate,
  ChildList,
  JsonSchemaType,
  JsonSchema,
  ComponentApi,
  ChildRefKind,
  ChildRef,
  ComponentRefMap,
  FunctionContext,
  FunctionImplementation,
} from "./types";

export { DataModel, MAX_ARRAY_INDEX } from "./state/data-model";
export type { DataSubscription } from "./state/data-model";
export { ComponentModel } from "./state/component-model";
export {
  SurfaceComponentsModel,
  MAX_GLOBAL_DEPTH,
} from "./state/surface-components-model";
export type {
  ChildReference,
  DetectCyclesOptions,
  ValidateReferencesOptions,
} from "./state/surface-components-model";
export { SurfaceModel } from "./state/surface-model";
export type {
  ActionPayload,
  A2uiErrorPayload,
  A2uiWarningPayload,
  ActionListener,
  SurfaceModelOptions,
} from "./state/surface-model";
export { SurfaceGroupModel } from "./state/surface-group-model";

export {
  DataContext,
  MAX_DYNAMIC_VALUE_DEPTH,
} from "./resolution/data-context";
export type {
  ResolvedAction,
  ResolvedActionEvent,
  ResolveActionOptions,
} from "./resolution/data-context";
export {
  ComponentContext,
  evaluateChecks,
  subscribeChecks,
} from "./resolution/component-context";
export type { ChecksResult } from "./resolution/component-context";
export {
  parseTemplate,
  parseExpression,
  MAX_EXPRESSION_TEMPLATE_LENGTH,
  MAX_EXPRESSION_PARTS,
} from "./resolution/expression";
export type { ExpressionNode } from "./resolution/expression";

export { Catalog, commonTypeRef } from "./catalog/catalog";
export type { CatalogOptions, CopyWithCatalogOptions } from "./catalog/catalog";
export { validateJsonSchema } from "./catalog/json-schema";
export type { JsonSchemaIssue, JsonSchemaOptions } from "./catalog/json-schema";

export {
  BASIC_FUNCTIONS,
  BASIC_FUNCTIONS_V09,
  createBasicCatalogFunctions,
  coerceDynamicBoolean,
  coerceToString,
  RequiredImplementation,
  RegexImplementation,
  LengthImplementation,
  NumericImplementation,
  EmailImplementation,
  FormatStringImplementation,
  FormatNumberImplementation,
  FormatCurrencyImplementation,
  FormatDateImplementation,
  PluralizeImplementation,
  AndImplementation,
  OrImplementation,
  NotImplementation,
  OpenUrlImplementation,
} from "./functions/basic-functions";
export type {
  BasicFunctionOptions,
  ValidationResult,
} from "./functions/basic-functions";
export {
  basicCatalog,
  basicCatalogV09,
  createBasicCatalog,
  BASIC_CATALOG_ID,
  BASIC_CATALOG_ID_V09,
  BASIC_CATALOG_ID_V09_ALIAS,
  BASIC_CATALOG_IDS,
} from "./catalogs/basic/catalog";
export {
  BASIC_COMPONENTS,
  BASIC_COMPONENTS_V09,
} from "./catalogs/basic/components";

export { MessageProcessor } from "./processing/message-processor";
export type {
  MessageProcessorOptions,
  ProcessableMessagePayload,
  OutboundMessageListener,
  CapabilitiesOptions,
  ClientCapabilities,
} from "./processing/message-processor";
export {
  buildActionMessage,
  buildErrorMessage,
  buildClientDataModel,
  readActionMessage,
  toWireVersion,
} from "./processing/outbound";
export type {
  WireVersion,
  OutboundAction,
  ActionMessage,
  OutboundError,
  ErrorMessage,
  OutboundMessage,
  ClientDataModel,
} from "./processing/outbound";

export {
  A2UI_FENCE_LANGUAGE,
  createA2uiTextReader,
  splitA2uiText,
  stripA2uiFences,
} from "./text/fences";
export type {
  A2uiTextLineError,
  A2uiTextParts,
  A2uiTextReader,
  A2uiTextReadResult,
} from "./text/fences";
export { a2uiInstructions } from "./text/instructions";
export type { A2uiInstructionsOptions } from "./text/instructions";
