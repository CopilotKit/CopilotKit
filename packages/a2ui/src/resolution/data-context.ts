import { validateJsonSchema } from "../catalog/json-schema";
import {
  A2uiDataError,
  A2uiExpressionError,
  A2uiValidationError,
} from "../errors";
import { coerceToString } from "../functions/basic-functions";
import { DataModel } from "../state/data-model";
import type { SurfaceModel } from "../state/surface-model";
import type { Subscription } from "../events";
import type { Action, FunctionCall, ProtocolVersion } from "../types";
import { isRecord, jsonEqual } from "../utils";
import { parseTemplate } from "./expression";

/** The deepest nesting of arrays, objects and call args a dynamic value may have. */
export const MAX_DYNAMIC_VALUE_DEPTH = 1000;

/** The name of the system function that returns the template item index. */
export const INDEX_FUNCTION = "@index";

/** An event action after its context and user message were resolved. */
export interface ResolvedActionEvent {
  name: string;
  context: Record<string, unknown>;
  userMessage?: string;
}

/**
 * The outcome of {@link DataContext.resolveAction}: the resolved event, or
 * the function call that ran and its result.
 */
export type ResolvedAction =
  | { event: ResolvedActionEvent }
  | { functionCall: FunctionCall; result: unknown };

/** Options of {@link DataContext.resolveAction}. */
export interface ResolveActionOptions {
  /** Run with user activation, so `openUrl` may run. Defaults to `true`. */
  userActivation?: boolean;
}

/**
 * A view of a surface's data model scoped to one path, for example one
 * template item. It resolves dynamic values (literals, `{path}` /
 * `{"@path"}` bindings, `{call}` / `{"@call"}` function calls and
 * `formatString` templates), subscribes to them, writes data and resolves
 * actions. Relative paths resolve against {@link DataContext.path}.
 *
 * Failures never throw: they are reported on the surface (`onError`, code
 * `EXPRESSION_ERROR` or `DATA_ERROR`) and the failed value resolves to
 * `undefined`. Reading a path that holds no value reports a
 * `MISSING_DATA_BINDING` warning once per path.
 *
 * @example
 * ```ts
 * const context = new DataContext(surface, "/items/0");
 * context.resolveDynamicValue({ "@path": "name" }); // reads /items/0/name
 * const sub = context.subscribeDynamicValue({ "@path": "/total" }, render);
 * sub.unsubscribe();
 * ```
 */
export class DataContext {
  /** The absolute data model path this context is scoped to. */
  readonly path: string;
  readonly dataModel: DataModel;
  /** The surface, when the context was built from one. */
  readonly surface?: SurfaceModel;
  /** The context this one was nested from. */
  readonly parent?: DataContext;
  /** The template item index given to this context, if any. */
  readonly explicitIndex?: number;
  /** The binding dialect: the surface's version, else `"v1.0"`. */
  readonly version: ProtocolVersion;

  private readonly warnedPaths: Set<string>;
  private activations = 0;

  /**
   * @param surface - The surface whose data model, catalog and error events
   *   to use, or a bare data model (no functions, no error reports).
   * @param path - The absolute path this context is scoped to.
   * @param index - The template item index, for `@index`.
   * @param parent - The enclosing context.
   */
  constructor(
    surface: SurfaceModel | DataModel,
    path: string,
    index?: number,
    parent?: DataContext,
  ) {
    if (surface instanceof DataModel) {
      this.dataModel = surface;
    } else {
      this.surface = surface;
      this.dataModel = surface.dataModel;
    }
    this.version = this.surface?.version ?? "v1.0";
    this.path = path;
    this.explicitIndex = index;
    this.parent = parent;
    this.warnedPaths = parent?.warnedPaths ?? new Set();
  }

  /** True while a user gesture runs, inside {@link withUserActivation} here or in a parent. */
  get isUserActivated(): boolean {
    return this.activations > 0 || (this.parent?.isUserActivated ?? false);
  }

  /** The template item index, or `undefined` outside a template. See {@link getIndex}. */
  get index() {
    return this.getIndex();
  }

  /**
   * The index of the template item this context (or an ancestor) belongs
   * to: the explicit index if one was given, else the last path segment
   * when it is a number. `undefined` outside a template.
   */
  getIndex(): number | undefined {
    const hasExplicitIndex =
      this.explicitIndex !== undefined && Number.isFinite(this.explicitIndex);
    if (hasExplicitIndex) return this.explicitIndex;
    const last = this.path.split("/").filter(Boolean).pop();
    if (last !== undefined && /^\d+$/.test(last)) return Number(last);
    return this.parent?.getIndex();
  }

  /**
   * Runs `run` as a user gesture: functions that require user activation
   * (`openUrl`) may run inside it. Use it from click and key handlers.
   *
   * @param run - Synchronous work to run with activation.
   */
  withUserActivation<T>(run: () => T) {
    this.activations++;
    try {
      return run();
    } finally {
      this.activations--;
    }
  }

  /**
   * The absolute path of `path`: an absolute path stays, a relative one (or
   * `"."`) resolves against {@link path}.
   *
   * @param path - For example `"name"` or `"/user/name"`.
   */
  resolvePath(path: string) {
    return DataModel.resolvePath(path === "." ? "" : path, this.path);
  }

  /**
   * A context scoped to `relativePath`, for example one template item.
   *
   * @param relativePath - A path relative to this context, or absolute.
   * @param index - The template item index of the new context.
   */
  nested(relativePath: string, index?: number) {
    return new DataContext(
      this.surface ?? this.dataModel,
      this.resolvePath(relativePath),
      index,
      this,
    );
  }

  /**
   * Writes `value` at `path` (relative to this context). On a v0.9 surface
   * `null` is stored; otherwise it removes the entry.
   *
   * @param path - Where to write.
   * @param value - The value to write.
   * @throws A2uiDataError when the path is invalid.
   */
  set(path: string, value: unknown) {
    this.dataModel.set(this.resolvePath(path), value, this.version === "v0.9");
  }

  /**
   * Resolves `value` once: bindings read the data model, calls run catalog
   * functions with resolved args, `formatString` expands its `${...}`
   * template, and arrays and plain objects are resolved item by item. A
   * value with nothing dynamic keeps its identity.
   *
   * @param value - A prop value from an A2UI component.
   */
  resolveDynamicValue(value: unknown) {
    return this.resolve(value, 0);
  }

  /**
   * Resolves `value` now and again after every write to a path it read
   * (args and template parts included). `onChange` runs only when the
   * result changed (deep JSON equality).
   *
   * @param value - A prop value from an A2UI component.
   * @param onChange - Called with each new result.
   * @returns The current `value` and `unsubscribe()`, which stops every
   *   data subscription.
   */
  subscribeDynamicValue(value: unknown, onChange: (value: unknown) => void) {
    const watched = new Map<string, Subscription>();
    let active = true;
    const evaluate = () => {
      const reads = new Set<string>();
      const result = this.resolve(value, 0, reads);
      for (const [path, subscription] of watched) {
        if (reads.has(path)) continue;
        subscription.unsubscribe();
        watched.delete(path);
      }
      for (const path of reads) {
        if (!watched.has(path)) {
          watched.set(path, this.dataModel.subscribe(path, onData));
        }
      }
      return result;
    };
    const onData = () => {
      if (!active) return;
      const next = evaluate();
      if (jsonEqual(next, current)) return;
      current = next;
      onChange(next);
    };
    let current = evaluate();
    return {
      get value() {
        return current;
      },
      unsubscribe: () => {
        active = false;
        for (const subscription of watched.values()) subscription.unsubscribe();
        watched.clear();
      },
    };
  }

  /**
   * Resolves an action. An event action gets its `context` values and
   * `userMessage` resolved; one without a name, or with a non-string
   * `userMessage`, is reported as `INVALID_ACTION` and gives `undefined`.
   * A `functionCall` action runs its function and gives its result.
   *
   * @param action - A v0.9 or v1.0 action.
   * @param options - `userActivation` (default `true`).
   */
  resolveAction(action: Action, options: ResolveActionOptions = {}) {
    const resolveNow = () => this.resolveActionNow(action);
    return options.userActivation === false
      ? resolveNow()
      : this.withUserActivation(resolveNow);
  }

  private resolveActionNow(action: Action): ResolvedAction | undefined {
    if ("functionCall" in action) {
      const call = action.functionCall;
      const name = "@call" in call ? call["@call"] : call.call;
      return { functionCall: call, result: this.call(name, call.args, 0) };
    }
    const { event } = action;
    if (!isRecord(event) || typeof event.name !== "string" || !event.name) {
      return this.invalidAction(
        "Action event is missing required 'name' string.",
      );
    }
    const entries = isRecord(event.context)
      ? Object.entries(event.context)
      : [];
    const context = Object.fromEntries(
      entries.map(([key, item]) => [key, this.resolve(item, 0)]),
    );
    const userMessage = this.resolve(event.userMessage, 0);
    const hasMessage = userMessage !== undefined && userMessage !== null;
    if (hasMessage && typeof userMessage !== "string") {
      return this.invalidAction(
        "Action event 'userMessage' must resolve to a string.",
      );
    }
    return {
      event: {
        name: event.name,
        context,
        ...(typeof userMessage === "string" ? { userMessage } : {}),
      },
    };
  }

  private invalidAction(message: string) {
    void this.surface?.dispatchError({ code: "INVALID_ACTION", message });
    return undefined;
  }

  private resolve(value: unknown, depth: number, reads?: Set<string>): unknown {
    if (depth > MAX_DYNAMIC_VALUE_DEPTH) {
      this.report(
        new A2uiExpressionError(
          `Maximum dynamic value nesting depth exceeded (${MAX_DYNAMIC_VALUE_DEPTH})`,
        ),
      );
      return undefined;
    }
    if (Array.isArray(value)) {
      const items = value.map((item) => this.resolve(item, depth + 1, reads));
      const isChanged = items.some((next, i) => next !== value[i]);
      return isChanged ? items : value;
    }
    if (!isRecord(value)) return value;
    const isV10 = this.version === "v1.0";
    const path = isV10 ? value["@path"] : value.path;
    if (typeof path === "string" && !("componentId" in value)) {
      return this.read(path, reads);
    }
    const name = isV10 ? value["@call"] : value.call;
    if (typeof name === "string")
      return this.call(name, value.args, depth, reads);
    const source = Object.entries(value);
    const entries = source.map(([key, item]) => {
      // v1.0 escapes a literal "@key" as "@@key".
      const literalKey = isV10 && key.startsWith("@@") ? key.slice(1) : key;
      return [literalKey, this.resolve(item, depth + 1, reads)] as const;
    });
    const isChanged = entries.some(([key, next], i) => {
      const [sourceKey, item] = source[i] ?? [];
      return key !== sourceKey || next !== item;
    });
    return isChanged ? Object.fromEntries(entries) : value;
  }

  private read(path: string, reads?: Set<string>) {
    const absolute = this.resolvePath(path);
    let value: unknown;
    try {
      value = this.dataModel.get(absolute);
    } catch (error) {
      this.report(error);
      return undefined;
    }
    reads?.add(absolute);
    if (value === undefined && !this.warnedPaths.has(absolute)) {
      this.warnedPaths.add(absolute);
      void this.surface?.dispatchWarning({
        code: "MISSING_DATA_BINDING",
        path: absolute,
        message: `The bound path '${absolute}' does not exist in the data model.`,
      });
    }
    return value;
  }

  private call(
    name: string,
    rawArgs: unknown,
    depth: number,
    reads?: Set<string>,
  ) {
    try {
      if (rawArgs !== undefined && !isRecord(rawArgs)) {
        throw new A2uiExpressionError(
          `The args of '${name}' must be an object`,
        );
      }
      const args = Object.fromEntries(
        Object.entries(rawArgs ?? {}).map(([key, item]) => [
          key,
          this.resolve(item, depth + 1, reads),
        ]),
      );
      if (name === INDEX_FUNCTION) return this.indexWithOffset(args.offset);
      const fn = this.surface?.catalog.getFunction(name);
      if (!fn) throw new A2uiExpressionError(`Unknown function '${name}'`);
      if (fn.requiresUserActivation && !this.isUserActivated) {
        throw new A2uiExpressionError(
          `Function '${name}' requires user activation and cannot be evaluated without an active user gesture.`,
        );
      }
      const issue = fn.schema && validateJsonSchema(fn.schema, args)[0];
      if (issue) {
        throw new A2uiExpressionError(
          `Invalid args for '${name}' at ${issue.path}: ${issue.message}`,
        );
      }
      const isTemplate =
        name === "formatString" && typeof args.value === "string";
      const input = isTemplate
        ? { ...args, value: this.expand(String(args.value), depth, reads) }
        : args;
      return fn.execute(input, {
        isUserActivated: this.isUserActivated,
        surfaceId: this.surface?.id,
      });
    } catch (error) {
      this.report(error, name);
      return undefined;
    }
  }

  private indexWithOffset(offset: unknown) {
    const index = this.getIndex();
    if (index === undefined) {
      throw new A2uiValidationError(
        "@index can only be evaluated inside a collection template iteration scope.",
      );
    }
    const shift = offset === undefined ? 0 : Number(offset);
    return index + (Number.isFinite(shift) ? shift : 0);
  }

  private expand(template: string, depth: number, reads?: Set<string>) {
    return parseTemplate(template, this.version)
      .map((part) => coerceToString(this.resolve(part, depth + 1, reads)))
      .join("");
  }

  private report(error: unknown, expression?: string) {
    void this.surface?.dispatchError({
      code: error instanceof A2uiDataError ? error.code : "EXPRESSION_ERROR",
      message: error instanceof Error ? error.message : String(error),
      ...(expression === undefined ? {} : { expression }),
    });
  }
}
