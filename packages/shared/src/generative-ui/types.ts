/** A2UI protocol version used on the wire. */
export const A2UI_VERSION = "1.0";
/** Activity type of a generated surface message. */
export const GENERATIVE_UI_ACTIVITY_TYPE = "generative-ui-surface";
/** Activity type of a function call that the agent asks the client to run. */
export const GENERATIVE_UI_FUNCTION_CALL_ACTIVITY_TYPE =
  "generative-ui-function-call";
/** Tool the model calls to render or update surfaces. */
export const GENERATIVE_UI_RENDER_TOOL = "render_ui";
/** Target id of the chat transcript. */
export const GENERATIVE_UI_CHAT_TARGET = "chat";
/** Component id every surface renders from. */
export const GENERATIVE_UI_ROOT_ID = "root";
/**
 * Whether the agent may call renderer functions with `callRendererFunction`.
 * Off for now: the result goes back as a developer message, and not every
 * backend keeps that message where the model reads it in order. While off,
 * the prompts do not mention the operation, the validator rejects it, and
 * the dispatcher refuses the agent, whatever a declaration's
 * `allowedCallers` says. The code and its tests stay for when it is on.
 */
export const GENERATIVE_UI_AGENT_FUNCTION_CALLS = false;
/** The reason an agent function call is rejected while they are off. */
export const GENERATIVE_UI_AGENT_FUNCTION_CALLS_OFF_REASON =
  "callRendererFunction is not supported in this version: the agent cannot call renderer functions until their results can be sent back to it reliably";

/** Activity message id of a surface. One message per surface. */
export function generativeUISurfaceMessageId(surfaceId: string) {
  return `genui:${surfaceId}`;
}

/**
 * Activity message id of an agent-called function. One message per
 * `functionCallId`.
 *
 * @param functionCallId - The `functionCallId` of the `callRendererFunction` operation.
 *
 * @example
 * ```ts
 * generativeUIFunctionCallMessageId("f1"); // "genui-fn:f1"
 * ```
 */
export function generativeUIFunctionCallMessageId(functionCallId: string) {
  return `genui-fn:${functionCallId}`;
}

import type {
  A2UIFunctionPermissions,
  A2UIFunctionReturnType,
} from "./basic-functions";
import { hasOwnKey, isRecord } from "./is-record";

// Named `GenerativeUIJSONSchema` because the package root already exports a
// `JSONSchema` (utils/json-schema.ts); the bare name would collide.
export type GenerativeUIJSONSchema = Record<string, unknown>;

export type A2UIComponentNode = {
  id: string;
  component: string;
  [prop: string]: unknown;
};

/**
 * The keys of the A2UI 1.0 component envelope next to `id` and
 * `component`: `catalogId`, `accessibility` and `metadata`. They are not
 * props of the component. The renderer reads `accessibility` and ignores
 * the other two.
 */
export const A2UI_COMPONENT_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  "catalogId",
  "accessibility",
  "metadata",
]);

/**
 * A call of a named function: `{ "@call": "addToCart", "args": { ... } }`.
 * Without `catalogId`, the function comes from the catalog of the run.
 */
export type A2UIFunctionCall = {
  "@call": string;
  args?: Record<string, unknown>;
  catalogId?: string;
};

export type A2UIOperation =
  | {
      version: typeof A2UI_VERSION;
      createSurface: {
        surfaceId: string;
        /** Left out by the model. The run's catalog id is filled in. */
        catalogId?: string;
        /** Components to add at once, checked like `updateComponents`. */
        components?: A2UIComponentNode[];
        /** The initial root data model. */
        dataModel?: Record<string, unknown>;
        sendDataModel?: boolean;
        metadata?: { extensions?: Record<string, unknown> };
      };
    }
  | {
      version: typeof A2UI_VERSION;
      updateComponents: { surfaceId: string; components: A2UIComponentNode[] };
    }
  | {
      version: typeof A2UI_VERSION;
      /**
       * Sets `value` at `path`. A `null` value deletes the key at `path`.
       * With no `path`, or `"/"`, it sets the whole data model.
       */
      updateDataModel: { surfaceId: string; path?: string; value: unknown };
    }
  | {
      version: typeof A2UI_VERSION;
      deleteSurface: { surfaceId: string };
    }
  | {
      version: typeof A2UI_VERSION;
      /** Runs an app function in the browser, with no user interaction. */
      callRendererFunction: {
        functionCallId: string;
        callFunction: A2UIFunctionCall;
      };
    };

/** Value of an event prop: run a host function, or report the event to the agent. */
export type GenerativeUIActionBinding =
  | {
      event: {
        name: string;
        /**
         * First line of the user message that the event becomes: text, a
         * data binding, or a function value such as formatString.
         */
        userMessage?: string | { "@path": string } | A2UIFunctionCall;
        context?: Record<string, unknown>;
      };
    }
  | { functionCall: A2UIFunctionCall };

/**
 * The key of the CopilotKit extensions in the `metadata.extensions` of a
 * component node. Other A2UI renderers ignore `metadata`, and no prop name
 * of a catalog can collide with it.
 *
 * @experimental
 *
 * @example
 * ```ts
 * const node = {
 *   id: "c1",
 *   component: "Text",
 *   text: "Hi",
 *   metadata: { extensions: { [GENERATIVE_UI_EXTENSION_KEY]: { visible: false } } },
 * };
 * ```
 */
export const GENERATIVE_UI_EXTENSION_KEY = "copilotkit";

/**
 * A boolean that can come from the data model or from a value function:
 * `true`, `{ "@path": "/show" }`, or `{ "@call": "calc", "args": { ... } }`.
 *
 * @experimental
 *
 * @example
 * ```ts
 * const visible: GenerativeUIDynamicBoolean = {
 *   "@call": "calc",
 *   args: { expression: "seats > 0", seats: { "@path": "/seats" } },
 * };
 * ```
 */
export type GenerativeUIDynamicBoolean =
  | boolean
  | { "@path": string }
  | A2UIFunctionCall;

/**
 * The CopilotKit extensions of one component node, at
 * `metadata.extensions.copilotkit`.
 *
 * @experimental
 *
 * @example
 * ```ts
 * const extensions: GenerativeUIComponentExtensions = {
 *   visible: { "@path": "/hasCountry" },
 *   watch: { "/country": { event: { name: "countryChanged" } } },
 * };
 * ```
 */
export interface GenerativeUIComponentExtensions {
  /** `false` hides the component. Left out, the component shows. */
  visible?: GenerativeUIDynamicBoolean;
  /**
   * Actions by JSON pointer path. When the value at a path changes (not on
   * the first render), the engine runs the action of that path.
   */
  watch?: Record<string, GenerativeUIActionBinding>;
}

/**
 * Reads the CopilotKit extensions of a component node, at
 * `metadata.extensions.copilotkit`. Gives `undefined` when they are missing
 * or are not an object. It never throws.
 *
 * The node must come from a validated operation: `validateOperation` checks
 * the content of the extensions, and this function does not.
 *
 * @param node - A component node of a committed operation.
 *
 * @experimental
 *
 * @example
 * ```ts
 * readComponentExtensions({
 *   id: "c1",
 *   component: "Text",
 *   metadata: { extensions: { copilotkit: { visible: false } } },
 * }); // { visible: false }
 * readComponentExtensions({ id: "c1", component: "Text" }); // undefined
 * ```
 */
export function readComponentExtensions(node: { readonly metadata?: unknown }) {
  const { metadata } = node;
  if (!isRecord(metadata) || !isRecord(metadata.extensions)) return undefined;
  const { extensions } = metadata;
  if (!hasOwnKey(extensions, GENERATIVE_UI_EXTENSION_KEY)) return undefined;
  const value = extensions[GENERATIVE_UI_EXTENSION_KEY];
  // validateOperation checked the shape before the operation was committed.
  return isRecord(value)
    ? (value as GenerativeUIComponentExtensions)
    : undefined;
}

export type GenerativeUISurfaceStatus = "streaming" | "ready" | "error";

export interface GenerativeUIRejectedOperation {
  /** Position of the operation in the render_ui call, or in the content list. */
  index: number;
  reason: string;
}

/** Content of a `generative-ui-surface` activity message. */
export interface GenerativeUISurfaceContent {
  surfaceId: string;
  target: string;
  catalogId: string;
  /** Committed (validated) operations, cumulative. */
  operations: A2UIOperation[];
  status: GenerativeUISurfaceStatus;
  rejected: GenerativeUIRejectedOperation[];
  /**
   * `"0.9"` when the runtime converted the surface from A2UI v0.9 operations,
   * so a user event on it goes back to the agent as a v0.9 action. Left out
   * for a surface that the agent wrote in 1.0.
   */
  a2uiSourceVersion?: "0.9";
}

/** Content of a `generative-ui-function-call` activity message. */
export interface GenerativeUIFunctionCallContent {
  functionCallId: string;
  callFunction: A2UIFunctionCall;
}

/**
 * Value of a "multiple" slot that repeats one component for each item of the
 * list at `path`. Paths inside the repeated component are relative to the item.
 */
export type GenerativeUITemplateChildren = {
  componentId: string;
  path: string;
};

export interface GenerativeUIComponentManifest {
  /** CopilotKit positional order across model-visible props, slots and events.
   * Exporters encode this as JSON Schema property order; it is not an A2UI keyword. */
  parameterOrder?: readonly string[];
  description?: string;
  props: GenerativeUIJSONSchema;
  events?: Record<
    string,
    { description?: string; parameters: GenerativeUIJSONSchema }
  >;
  /**
   * Props that hold child components. A "single" slot takes one component id.
   * A "multiple" slot takes a `string[]` of component ids, or a
   * {@link GenerativeUITemplateChildren} template.
   */
  slots?: Record<string, "single" | "multiple">;
}

export interface GenerativeUIFunctionManifest extends A2UIFunctionPermissions {
  description?: string;
  parameters: GenerativeUIJSONSchema;
  /** What the function gives back, as A2UI 1.0 names it. */
  returnType?: A2UIFunctionReturnType;
}

/** Serializable description of what the browser can render and call. */
export interface GenerativeUIManifest {
  /** The catalog of the run. A surface with no `catalogId` gets this one. */
  catalogId: string;
  /**
   * Every catalog that a `catalogId` can name: `catalogId` first, then the
   * catalogs of `extends`. Left out, only `catalogId`.
   */
  catalogIds?: string[];
  components: Record<string, GenerativeUIComponentManifest>;
  functions: Record<string, GenerativeUIFunctionManifest>;
  /**
   * Places where the model can render surfaces. Only mounted targets are
   * listed. `description` tells the model where the target is on the page
   * and what to put in it.
   */
  targets: GenerativeUITarget[];
  /** Surfaces the client already holds for the current thread. */
  surfaces: Record<string, GenerativeUISurfaceSummary>;
}

/** A place where the model can render surfaces. */
export interface GenerativeUITarget {
  id: string;
  kind: "chat" | "inline";
  description?: string;
  /**
   * The only components that the surfaces of this target can use, at most
   * {@link GENERATIVE_UI_MAX_TARGET_COMPONENTS} names. Left out, the target
   * takes every component of the catalog.
   */
  components?: string[];
}

/** Most component names that one target can list. */
export const GENERATIVE_UI_MAX_TARGET_COMPONENTS = 100;

/** Most rejections that a surface summary lists. */
export const GENERATIVE_UI_MAX_SUMMARY_REJECTIONS = 20;
/** Most characters of one rejection in a surface summary. */
export const GENERATIVE_UI_MAX_REJECTION_LENGTH = 500;

/** One surface that the client holds, as the model sees it. */
export interface GenerativeUISurfaceSummary {
  target: string;
  /** The values that the user set, by path. Left out when there are none. */
  dataModel?: Record<string, unknown>;
  /**
   * Operations that the client dropped, as `"operation <index>: <reason>"`.
   * At most {@link GENERATIVE_UI_MAX_SUMMARY_REJECTIONS} entries of at most
   * {@link GENERATIVE_UI_MAX_REJECTION_LENGTH} characters. Left out when
   * there are none.
   */
  rejected?: string[];
  /**
   * Left out while the surface exists. `"deleted"`: a deleteSurface removed
   * it, and its id cannot be used again. `"failed"`: its createSurface was
   * rejected, so it does not exist; a corrected createSurface can use the id.
   */
  status?: "deleted" | "failed";
  /**
   * `"0.9"` when the runtime converted the surface from A2UI v0.9 (copied
   * from {@link GenerativeUISurfaceContent.a2uiSourceVersion}), so the
   * runtime sends a user event on it to the agent as a v0.9 action. Left out
   * for a surface that the agent wrote in 1.0.
   */
  a2uiSourceVersion?: "0.9";
}

/** A user interaction bound to `{ event }`, sent to the agent. */
export interface GenerativeUIUserEvent {
  name: string;
  surfaceId: string;
  componentId: string;
  context: Record<string, unknown>;
  /** The resolved `event.userMessage`: the first line of the user message. */
  userMessage?: string;
  /** When the user acted, as an ISO 8601 string. Filled in when left out. */
  timestamp?: string;
}

/**
 * The A2UI 1.0 action message of a user event: what a renderer sends to the
 * agent when the user triggers an `{ event }` action. The run that the
 * event starts carries it in the envelope (`copilotkit_action`), next to
 * the visible user message.
 */
export interface A2UIActionMessage {
  version: typeof A2UI_VERSION;
  action: {
    name: string;
    surfaceId: string;
    sourceComponentId: string;
    /** ISO 8601. */
    timestamp: string;
    userMessage?: string;
    context: Record<string, unknown>;
  };
}

/**
 * The action message of a user event, with the A2UI field names. Takes the
 * time of the call when the event has no timestamp.
 *
 * @example
 * ```ts
 * toA2UIActionMessage({ name: "buy", surfaceId: "s1", componentId: "b", context: { sku: "a" } });
 * // { version: "1.0", action: { name: "buy", surfaceId: "s1", sourceComponentId: "b", timestamp: "2026-…", context: { sku: "a" } } }
 * ```
 */
export function toA2UIActionMessage(
  event: GenerativeUIUserEvent,
): A2UIActionMessage {
  return {
    version: A2UI_VERSION,
    action: {
      name: event.name,
      surfaceId: event.surfaceId,
      sourceComponentId: event.componentId,
      timestamp: event.timestamp ?? new Date().toISOString(),
      ...(event.userMessage === undefined
        ? {}
        : { userMessage: event.userMessage }),
      context: event.context,
    },
  };
}
