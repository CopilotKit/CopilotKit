import { A2uiStateError } from "../errors";
import {
  coerceDynamicBoolean,
  coerceToString,
} from "../functions/basic-functions";
import type { ComponentModel } from "../state/component-model";
import type { SurfaceComponentsModel } from "../state/surface-components-model";
import type { SurfaceModel } from "../state/surface-model";
import type { A2uiMetadata, Action, CheckRule } from "../types";
import { isRecord, jsonEqual } from "../utils";
import { DataContext } from "./data-context";

/**
 * What a component needs to render: its model, a data context scoped to
 * its place in the tree, the surface components and theme, and a way to
 * dispatch actions.
 *
 * @example
 * ```ts
 * const context = new ComponentContext(surface, "submit");
 * button.onclick = () => context.dispatchAction(props.action);
 * ```
 */
export class ComponentContext {
  readonly componentModel: ComponentModel;
  /** Resolves this component's dynamic values. */
  readonly dataContext: DataContext;
  readonly surfaceComponents: SurfaceComponentsModel;
  /** The v0.9 theme of the surface (`{}` on v1.0). */
  readonly theme: Record<string, unknown>;
  private readonly surface: SurfaceModel;

  /**
   * @param surface - The surface the component belongs to.
   * @param componentId - The component id.
   * @param dataModelBasePath - The data path relative bindings resolve against.
   * @param parentDataContext - The data context of the enclosing template item.
   * @param index - The template item index, for `@index`.
   * @throws A2uiStateError when the surface has no component `componentId`.
   */
  constructor(
    surface: SurfaceModel,
    componentId: string,
    dataModelBasePath = "/",
    parentDataContext?: DataContext,
    index?: number,
  ) {
    const model = surface.componentsModel.get(componentId);
    if (!model) {
      throw new A2uiStateError(`Component not found: ${componentId}`, {
        surfaceId: surface.id,
      });
    }
    this.surface = surface;
    this.componentModel = model;
    this.surfaceComponents = surface.componentsModel;
    this.theme = surface.theme;
    this.dataContext = new DataContext(
      surface,
      dataModelBasePath,
      index,
      parentDataContext,
    );
  }

  /**
   * Runs an action as a user gesture. An event action is resolved and sent
   * to the surface's `onAction` listeners as a full `ActionPayload`; a
   * `functionCall` action (for example `openUrl`) runs locally and sends
   * nothing. An invalid event is reported as `INVALID_ACTION`.
   *
   * @param action - The component's v0.9 or v1.0 action.
   * @param metadata - Extension metadata to send with the action.
   * @returns A promise that settles after the action listeners finished.
   */
  async dispatchAction(action: Action, metadata?: A2uiMetadata) {
    const resolved = this.dataContext.resolveAction(action);
    if (!resolved || !("event" in resolved)) return;
    const { name, context, userMessage } = resolved.event;
    await this.surface.dispatchAction({
      name,
      surfaceId: this.surface.id,
      sourceComponentId: this.componentModel.id,
      timestamp: new Date().toISOString(),
      context,
      catalogId: this.surface.catalog.id,
      ...(userMessage ? { userMessage } : {}),
      ...(metadata === undefined ? {} : { metadata }),
    });
  }
}

/** The outcome of a component's `checks` (v0.9) or `@checks` (v1.0). */
export interface ChecksResult {
  /** False when an error-severity check failed. */
  valid: boolean;
  /** The messages of the failed error-severity checks, in order. */
  messages: string[];
}

const DEFAULT_CHECK_MESSAGE = "Validation failed";

function isPathBound(condition: unknown) {
  return isRecord(condition) && ("path" in condition || "@path" in condition);
}

/** The message of a failed check, or `undefined` when it passed or only warns. */
function failureMessage(rule: CheckRule, value: unknown) {
  const fallback = rule.message ?? DEFAULT_CHECK_MESSAGE;
  const isResult = isRecord(value) && "valid" in value;
  if (!isResult) return coerceDynamicBoolean(value) ? undefined : fallback;
  const isWarning = value.severity === "warning" || value.severity === "info";
  if (value.valid === true || isWarning) return undefined;
  // A path-bound condition reads a result someone wrote, so its own message wins.
  const ruleMessage = isPathBound(rule.condition) ? undefined : rule.message;
  const resultMessage =
    value.message === undefined || value.message === null
      ? undefined
      : coerceToString(value.message);
  return ruleMessage ?? resultMessage ?? fallback;
}

function summarize(checks: readonly CheckRule[], values: unknown) {
  const messages: string[] = [];
  checks.forEach((rule, i) => {
    const message = failureMessage(
      rule,
      Array.isArray(values) ? values[i] : undefined,
    );
    if (message !== undefined) messages.push(message);
  });
  return { valid: messages.length === 0, messages };
}

function conditionsOf(checks: readonly CheckRule[]) {
  return checks.map((rule) => rule.condition);
}

/**
 * Evaluates check rules once. A condition passes when it resolves to true
 * (coerced with `coerceDynamicBoolean`) or to a valid `ValidationResult`;
 * a failed result with severity `warning` or `info` does not fail.
 *
 * @param checks - The component's check rules; `undefined` is valid.
 * @param dataContext - The component's data context.
 * @example
 * ```ts
 * evaluateChecks(props.checks, context.dataContext); // { valid: false, messages: ["Required"] }
 * ```
 */
export function evaluateChecks(
  checks: readonly CheckRule[] | undefined,
  dataContext: DataContext,
) {
  const rules = checks ?? [];
  return summarize(rules, dataContext.resolveDynamicValue(conditionsOf(rules)));
}

/**
 * Like {@link evaluateChecks}, and calls `onChange` when the result changes
 * after a data write.
 *
 * @param checks - The component's check rules; `undefined` is valid.
 * @param dataContext - The component's data context.
 * @param onChange - Called with each new result.
 * @returns The current `value` and `unsubscribe()`.
 */
export function subscribeChecks(
  checks: readonly CheckRule[] | undefined,
  dataContext: DataContext,
  onChange: (result: ChecksResult) => void,
) {
  const rules = checks ?? [];
  let current: ChecksResult = { valid: true, messages: [] };
  const subscription = dataContext.subscribeDynamicValue(
    conditionsOf(rules),
    (values) => {
      const next = summarize(rules, values);
      if (jsonEqual(next, current)) return;
      current = next;
      onChange(next);
    },
  );
  current = summarize(rules, subscription.value);
  return {
    get value() {
      return current;
    },
    unsubscribe: subscription.unsubscribe,
  };
}
