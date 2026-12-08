import type {
  GenerativeUIActionBinding,
  GenerativeUIUserEvent,
} from "@copilotkit/shared";
import { GenerativeUIError } from "@copilotkit/shared/generative-ui";
import { resolveDynamicValue, resolvePath } from "./resolve";
import type { ResolveContext } from "./resolve";
import type { GenerativeUIInvokeResult } from "@copilotkit/shared/generative-ui";
import type { GenerativeUIInvocationOrigin } from "./dispatcher";
import { reportErrorSafely } from "./runtime";
import type { GenerativeUIEngine } from "./runtime";
import { formatIssues, validateSchema } from "@copilotkit/shared/generative-ui";
import type { GenerativeUISchema } from "@copilotkit/shared/generative-ui";
import type { ManagedSurface } from "./surface-manager";

/** One call of an event prop by a component. */
interface EventCall {
  runtime: GenerativeUIEngine;
  surface: ManagedSurface;
  componentId: string;
  /** The event prop name, for error messages. */
  name: string;
  /**
   * The event `parameters`. When absent, the args go on unchecked. That is
   * the case for a matched event without `parameters`: the function schema
   * checks them.
   */
  parameters?: GenerativeUISchema;
  args: unknown;
}

/**
 * The context of a running event binding: it reads the surface data model
 * and resolves relative paths against the template item of the component.
 * A function that needs a user gesture (openUrl) is not a value here
 * either; it runs through the dispatcher as the binding's functionCall.
 */
function eventContext(
  surface: ManagedSurface,
  basePath: string | undefined,
): ResolveContext {
  return { data: surface.model.dataModel, basePath };
}

/**
 * A value of an event binding with its dynamic values resolved: `{"@path"}`
 * bindings and function values, at any depth.
 */
function resolveValue(
  surface: ManagedSurface,
  basePath: string | undefined,
  value: unknown,
) {
  return resolveDynamicValue(value, eventContext(surface, basePath)).value;
}

/**
 * The entries of an args or context record, each resolved on its own. The
 * record is not resolved as a whole, because a record with one `event` or
 * `functionCall` key would look like an action binding and stay as it is.
 */
function resolveValues(
  surface: ManagedSurface,
  basePath: string | undefined,
  values: Record<string, unknown> | undefined,
) {
  return Object.fromEntries(
    Object.entries(values ?? {}).map(([key, value]) => [
      key,
      resolveValue(surface, basePath, value),
    ]),
  );
}

/**
 * The `userMessage` of an event binding, as text. A `{"@path"}` or a
 * function value is resolved. `undefined` when there is no message, or
 * the value is not a string.
 */
function resolveUserMessage(
  surface: ManagedSurface,
  basePath: string | undefined,
  userMessage: unknown,
) {
  const value = resolveValue(surface, basePath, userMessage);
  return typeof value === "string" ? value : undefined;
}

/**
 * Validates the component's args with the event `parameters`, then runs
 * `send` with them. Never throws: every failure is reported and becomes
 * `{ ok: false, error }`.
 */
async function runEvent(
  call: EventCall,
  send: (
    componentArgs: unknown,
    origin: GenerativeUIInvocationOrigin,
  ) => Promise<GenerativeUIInvokeResult>,
): Promise<GenerativeUIInvokeResult> {
  const { runtime, surface, componentId, name, parameters, args } = call;
  const origin = { surfaceId: surface.surfaceId, componentId };
  try {
    if (!parameters) return await send(args ?? {}, origin);
    // A schema that validates synchronously sends in the same tick.
    const result = validateSchema(parameters, args ?? {});
    const parsed = result instanceof Promise ? await result : result;
    if (!parsed.success) {
      return failEvent(
        runtime,
        origin,
        new GenerativeUIError(
          "invalid_event_args",
          `${name}: ${formatIssues(parsed.issues, "args")}`,
        ),
      );
    }
    return await send(parsed.data ?? {}, origin);
  } catch (cause) {
    return failEvent(
      runtime,
      origin,
      new GenerativeUIError(
        "event_forward_failed",
        `${name}: ${cause instanceof Error ? cause.message : String(cause)}`,
      ),
    );
  }
}

/** Reports a failed event run and gives its result. Never throws. */
function failEvent(
  runtime: GenerativeUIEngine,
  origin: GenerativeUIInvocationOrigin,
  error: GenerativeUIError,
) {
  reportErrorSafely(runtime, { kind: "event", ...origin, error });
  return { ok: false, error } as const;
}

/** The basic function that writes a value into the surface data model. */
const SET_DATA = "setData";

/**
 * Runs the basic function `setData` of an event: writes `args.value` at
 * `args.path` in the data model of the surface. A relative path resolves
 * against the template item, as a data binding does. It runs here and not
 * in the dispatcher, because a basic function has no access to the surface.
 */
function runSetData(
  runtime: GenerativeUIEngine,
  surface: ManagedSurface,
  basePath: string | undefined,
  args: Record<string, unknown>,
  origin: GenerativeUIInvocationOrigin,
) {
  const { path, value } = args;
  if (typeof path !== "string") {
    return failEvent(
      runtime,
      origin,
      new GenerativeUIError(
        "invalid_arguments",
        `Invalid arguments for "${SET_DATA}": path must be a string`,
      ),
    );
  }
  surface.model.dataModel.set(resolvePath(path, basePath), value);
  return { ok: true, result: undefined } as const;
}

/**
 * Runs one call of an event that the model bound: validates the component's
 * args, merges them with the args from the binding (binding literals win),
 * then calls a function or forwards an agent event. The basic `setData`
 * runs here, on the surface. Never throws.
 */
export function invokeBoundEvent(
  params: EventCall & {
    binding: GenerativeUIActionBinding;
    /** The template item path of the component, for relative paths. */
    basePath: string | undefined;
  },
) {
  const { runtime, surface, binding, basePath } = params;
  return runEvent(params, (args, origin) => {
    // ponytail: the args are spread into the call. Args that are not an object are lost, as before.
    const componentArgs = args as Record<string, unknown>;
    if ("functionCall" in binding) {
      const functionName = binding.functionCall["@call"];
      const callArgs = {
        ...componentArgs,
        ...resolveValues(surface, basePath, binding.functionCall.args),
      };
      // A declared function wins over the basic one of the same name, as in
      // the dispatcher.
      const isBasicSetData =
        functionName === SET_DATA && !runtime.ui.functions.has(SET_DATA);
      if (isBasicSetData) {
        return Promise.resolve(
          runSetData(runtime, surface, basePath, callArgs, origin),
        );
      }
      return runtime.dispatcher.invoke(functionName, callArgs, origin);
    }
    const { event } = binding;
    const forwarded: GenerativeUIUserEvent = {
      name: event.name,
      ...origin,
      timestamp: new Date().toISOString(),
      userMessage: resolveUserMessage(surface, basePath, event.userMessage),
      context: {
        ...componentArgs,
        ...resolveValues(surface, basePath, event.context),
      },
    };
    return runtime.forwardEvent(forwarded, surface.agentId);
  });
}

/**
 * Runs one call of an event that matches a declared function: validates the
 * component's args with the event `parameters` (if any), then calls the
 * function, which validates them with its own schema. Never throws.
 */
export function invokeMatchedEvent(
  params: EventCall & { functionName: string },
) {
  const { runtime, functionName } = params;
  return runEvent(params, (componentArgs, origin) =>
    runtime.dispatcher.invoke(functionName, componentArgs, origin),
  );
}
