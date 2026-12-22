/** The A2UI protocol versions this package reads. */
export type ProtocolVersion = "v0.9" | "v1.0";

/** The `version` field of a v0.9 message. */
export type V09MessageVersion = "v0.9" | "v0.9.1";

/** The `version` field of a v1.0 message. The wire value has no `v`. */
export type V10MessageVersion = "1.0";

/** Free-form metadata attached to a surface, component or catalog. */
export type A2uiMetadata = Record<string, unknown>;

/**
 * One component in an `updateComponents` list: its id, its catalog type and
 * its props. v1.0 envelope keys start with `@`.
 */
export interface ComponentInstance {
  id: string;
  component: string;
  /** v1.0: the catalog of this component, overriding the surface catalog. */
  "@catalogId"?: string;
  /** v1.0: component-level metadata, for example `{ extensions }`. */
  "@metadata"?: A2uiMetadata;
  [prop: string]: unknown;
}

/** v0.9 `createSurface` payload. */
export interface CreateSurfaceV09 {
  surfaceId: string;
  catalogId: string;
  /** Theme parameters, for example `{ primaryColor: "#FF0000" }`. */
  theme?: Record<string, unknown>;
  /** Send the surface data model with every outbound message. */
  sendDataModel?: boolean;
}

/** v1.0 `createSurface` payload. Components and data may come inline. */
export interface CreateSurfaceV10 {
  surfaceId: string;
  /** The default catalog. Components and calls may override it. */
  catalogId?: string;
  /** Send the surface data model with every outbound message. */
  sendDataModel?: boolean;
  components?: ComponentInstance[];
  /** The initial root data model. */
  dataModel?: Record<string, unknown>;
  metadata?: { extensions?: A2uiMetadata };
}

/** `updateComponents` payload, the same in v0.9 and v1.0. */
export interface UpdateComponents {
  surfaceId: string;
  components: ComponentInstance[];
}

/** v0.9 `updateDataModel` payload. An omitted `value` deletes `path`. */
export interface UpdateDataModelV09 {
  surfaceId: string;
  /** JSON Pointer. Omitted or `"/"` is the whole data model. */
  path?: string;
  value?: unknown;
}

/** v1.0 `updateDataModel` payload. A `null` value deletes `path`. */
export interface UpdateDataModelV10 {
  surfaceId: string;
  /** JSON Pointer. Omitted or `"/"` is the whole data model. */
  path?: string;
  value: unknown;
}

/** `deleteSurface` payload, the same in v0.9 and v1.0. */
export interface DeleteSurface {
  surfaceId: string;
}

export interface CreateSurfaceMessageV09 {
  version: V09MessageVersion;
  createSurface: CreateSurfaceV09;
}
export interface UpdateComponentsMessageV09 {
  version: V09MessageVersion;
  updateComponents: UpdateComponents;
}
export interface UpdateDataModelMessageV09 {
  version: V09MessageVersion;
  updateDataModel: UpdateDataModelV09;
}
export interface DeleteSurfaceMessageV09 {
  version: V09MessageVersion;
  deleteSurface: DeleteSurface;
}

export interface CreateSurfaceMessageV10 {
  version: V10MessageVersion;
  createSurface: CreateSurfaceV10;
}
export interface UpdateComponentsMessageV10 {
  version: V10MessageVersion;
  updateComponents: UpdateComponents;
}
export interface UpdateDataModelMessageV10 {
  version: V10MessageVersion;
  updateDataModel: UpdateDataModelV10;
}
export interface DeleteSurfaceMessageV10 {
  version: V10MessageVersion;
  deleteSurface: DeleteSurface;
}

/** An agent-to-renderer message of A2UI v0.9. */
export type A2uiMessageV09 =
  | CreateSurfaceMessageV09
  | UpdateComponentsMessageV09
  | UpdateDataModelMessageV09
  | DeleteSurfaceMessageV09;

/** An agent-to-renderer message of A2UI v1.0 (function-call messages excluded). */
export type A2uiMessageV10 =
  | CreateSurfaceMessageV10
  | UpdateComponentsMessageV10
  | UpdateDataModelMessageV10
  | DeleteSurfaceMessageV10;

/** Any agent-to-renderer message this package processes. */
export type A2uiMessage = A2uiMessageV09 | A2uiMessageV10;

/** v0.9 data binding: a JSON Pointer into the data model. */
export interface DataBindingV09 {
  path: string;
}

/** v1.0 data binding: a JSON Pointer into the data model. */
export interface DataBindingV10 {
  "@path": string;
}

/** A data binding in either version. */
export type DataBinding = DataBindingV09 | DataBindingV10;

/** The value type a function returns. */
export type FunctionReturnType =
  | "string"
  | "number"
  | "boolean"
  | "array"
  | "object"
  | "any"
  | "void"
  | "validationResult";

/** v0.9 function call. */
export interface FunctionCallV09 {
  call: string;
  args?: Record<string, unknown>;
  returnType?: FunctionReturnType;
}

/** v1.0 function call. */
export interface FunctionCallV10 {
  "@call": string;
  args?: Record<string, unknown>;
  /** The catalog of the function, overriding the surface catalog. */
  catalogId?: string;
}

/** A function call in either version. */
export type FunctionCall = FunctionCallV09 | FunctionCallV10;

/** A prop value: a literal, a data binding or a function call. */
export type DynamicValue =
  | string
  | number
  | boolean
  | unknown[]
  | { [key: string]: unknown }
  | DataBinding
  | FunctionCall;

export type DynamicString = string | DataBinding | FunctionCall;
export type DynamicNumber = number | DataBinding | FunctionCall;
export type DynamicBoolean = boolean | DataBinding | FunctionCall;
export type DynamicStringList = string[] | DataBinding | FunctionCall;

/** The event an action sends to the agent. */
export interface ActionEvent {
  name: string;
  /** Values resolved when the action fires. */
  context?: Record<string, DynamicValue>;
  /** v1.0: a human-readable note sent with the action. */
  userMessage?: DynamicString;
}

/** A user interaction: send an event to the agent, or run a local function. */
export type Action = { event: ActionEvent } | { functionCall: FunctionCall };

/**
 * A validation check on an input component. v0.9 requires `message`; v1.0
 * makes it optional and `condition` a binding or call.
 */
export interface CheckRule {
  condition: DynamicBoolean;
  message?: string;
}

/** Children generated from a data model list, one per item. */
export interface ChildTemplate {
  componentId: string;
  path: string;
}

/** A static list of child ids, or a template. */
export type ChildList = string[] | ChildTemplate;

export type JsonSchemaType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "object"
  | "array"
  | "null";

/** The JSON Schema subset catalogs use to declare component props. */
export interface JsonSchema {
  type?: JsonSchemaType | readonly JsonSchemaType[];
  enum?: readonly unknown[];
  const?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  oneOf?: readonly JsonSchema[];
  anyOf?: readonly JsonSchema[];
  allOf?: readonly JsonSchema[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  $ref?: string;
  $defs?: Record<string, JsonSchema>;
  description?: string;
  default?: unknown;
}

/** What a catalog declares about one component type. */
export interface ComponentApi {
  /** The type name in A2UI JSON, for example `"Button"`. */
  name: string;
  /** The props schema, without the `id` and `component` envelope keys. */
  schema: JsonSchema;
  /** Component types allowed as children. Omitted means any. */
  allowedChildren?: readonly string[];
  /** Component types allowed as parent. Omitted means any. */
  allowedParents?: readonly string[];
}

/** `"single"` for one child id, `"list"` for a {@link ChildList}. */
export type ChildRefKind = "single" | "list";

/** One child reference in a props schema. */
export interface ChildRef {
  /**
   * The keys from the props root to the reference. `"*"` stands for the
   * items of an array: `["tabs", "*", "child"]` is the `child` of each tab.
   */
  path: readonly string[];
  kind: ChildRefKind;
}

/** The child references of each component type, keyed by type name. */
export type ComponentRefMap = Map<string, ChildRef[]>;

/** What a function sees about the call that runs it. */
export interface FunctionContext {
  /** True when a user gesture (click, key press) started this call. */
  readonly isUserActivated: boolean;
  readonly surfaceId?: string;
}

/** A function a catalog offers to dynamic values and actions. */
export interface FunctionImplementation {
  name: string;
  returnType: FunctionReturnType;
  /** Schema of the resolved `args` object. */
  schema?: JsonSchema;
  /** Refuse to run unless {@link FunctionContext.isUserActivated} is true. */
  requiresUserActivation?: boolean;
  /**
   * Runs the function.
   *
   * @param args - The arguments, already resolved to plain values.
   * @param context - Facts about the call.
   */
  execute(args: Record<string, unknown>, context: FunctionContext): unknown;
}
