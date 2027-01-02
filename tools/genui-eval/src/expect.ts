import type { SurfaceCheck } from "./render-check";

/** A rendered component instance, with its bindings resolved. */
export type Instance = NonNullable<SurfaceCheck["renderedComponents"]>[number];

/**
 * An expectation on the props of a rendered component: `path` is a dot path
 * into its props ("format", "comparison.key", "series.0"). It passes when
 * some component of that name in the final surfaces satisfies it:
 * - `equals`: the value is equal (deep, as JSON);
 * - `oneOf`: the value is equal to one of them, `null` standing for "not set";
 * - `exists`: the value is set (true) or not set (false).
 * With none of them, the value must be set.
 */
export interface PropCheck {
  component: string;
  path: string;
  equals?: unknown;
  oneOf?: unknown[];
  exists?: boolean;
}

/** The value at a dot path, else `undefined`. */
export function valueAt(props: unknown, path: string): unknown {
  return path
    .split(".")
    .filter((key) => key !== "")
    .reduce<unknown>(
      (value, key) =>
        value !== null && typeof value === "object"
          ? (value as Record<string, unknown>)[key]
          : undefined,
      props,
    );
}

const isSet = (value: unknown) =>
  value !== undefined && value !== null && value !== "";

/** Equal as JSON, with object keys in any order. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  ) {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  return (
    keysA.length === keysB.length &&
    keysA.every((key) =>
      sameValue(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
      ),
    )
  );
}

function satisfies(value: unknown, check: PropCheck) {
  if (check.exists !== undefined) return isSet(value) === check.exists;
  if (check.oneOf !== undefined) {
    return check.oneOf.some((option) =>
      option === null ? !isSet(value) : sameValue(value, option),
    );
  }
  if ("equals" in check) return sameValue(value, check.equals);
  return isSet(value);
}

/** What a check asks for, in words: `KpiCard.format = "currency"`. */
export function describeCheck(check: PropCheck) {
  const at = `${check.component}.${check.path}`;
  if (check.exists !== undefined)
    return `${at} ${check.exists ? "set" : "not set"}`;
  if (check.oneOf !== undefined) {
    return `${at} one of ${check.oneOf.map((o) => (o === null ? "unset" : JSON.stringify(o))).join(" | ")}`;
  }
  if ("equals" in check) return `${at} = ${JSON.stringify(check.equals)}`;
  return `${at} set`;
}

const shown = (value: unknown) => {
  if (value === undefined) return "unset";
  const text = JSON.stringify(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

/**
 * The prop checks that fail, one reason each: `prop check: KpiCard.format =
 * "currency" (got "number")`, or `(no KpiCard)` when the component is not
 * there at all.
 */
export function failedPropChecks(
  checks: readonly PropCheck[],
  instances: readonly Instance[],
): string[] {
  return checks.flatMap((check) => {
    const candidates = instances.filter(
      (instance) => instance.component === check.component,
    );
    if (
      candidates.some((instance) =>
        satisfies(valueAt(instance.props, check.path), check),
      )
    ) {
      return [];
    }
    const got =
      candidates.length === 0
        ? `no ${check.component}`
        : `got ${[...new Set(candidates.map((i) => shown(valueAt(i.props, check.path))))].join(", ")}`;
    return [`prop check: ${describeCheck(check)} (${got})`];
  });
}

/** Every number in a value, at any depth. Numeric strings count too. */
export function numbersIn(value: unknown, into = new Set<number>()) {
  if (typeof value === "number" && Number.isFinite(value)) into.add(value);
  else if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) into.add(Number(trimmed));
  } else if (Array.isArray(value)) {
    for (const item of value) numbersIn(item, into);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) numbersIn(item, into);
  }
  return into;
}

/**
 * The figures of a component that must come from the data: its single
 * figures, and every number in its data rows. Settings (height, limit,
 * pageSize) and ids are not figures. A KpiCard's rows count, not the total
 * it adds up from them.
 */
const FIGURE_PROPS: Record<string, string[]> = {
  KpiCard: [
    "value",
    "previous",
    "numerator",
    "denominator",
    "sparkline",
    "data",
  ],
  GoalProgress: ["value", "target"],
  Drivers: ["start", "end", "data"],
  Breakdown: ["items"],
  TrendChart: ["data", "target.value"],
  Ranking: ["data"],
  DataTable: ["data"],
  DataView: ["data"],
  Chart: ["data"],
};

/** The figures of one instance, each with where it was found. */
function figuresOf(instance: Instance) {
  const found: Array<{ at: string; value: number }> = [];
  for (const path of FIGURE_PROPS[instance.component] ?? []) {
    const value = valueAt(instance.props, path);
    if (path === "items") {
      // Breakdown parts: only the amounts are figures, in `amountKey`.
      const key =
        typeof instance.props.amountKey === "string" && instance.props.amountKey
          ? instance.props.amountKey
          : "amount";
      if (Array.isArray(value)) {
        value.forEach((part, index) => {
          const amount = (part as Record<string, unknown> | null)?.[key];
          if (typeof amount === "number")
            found.push({ at: `items.${index}.${key}`, value: amount });
        });
      }
      continue;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (typeof item === "number") {
          found.push({ at: `${path}.${index}`, value: item });
        } else if (item !== null && typeof item === "object") {
          for (const [key, cell] of Object.entries(item)) {
            if (typeof cell === "number")
              found.push({ at: `${path}.${index}.${key}`, value: cell });
          }
        }
      });
    } else if (typeof value === "number") {
      found.push({ at: path, value });
    }
  }
  return found;
}

/**
 * True when `value` is one of the data's numbers: exactly, or the same
 * figure written as a percent (0.021 for 2.1, or the other way round).
 */
function inData(value: number, data: ReadonlySet<number>) {
  const near = (a: number, b: number) =>
    Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  for (const known of data) {
    if (
      near(value, known) ||
      near(value * 100, known) ||
      near(value, known * 100)
    )
      return true;
  }
  return false;
}

/**
 * The figures that a reply drew but the case's data does not hold: a model
 * that adds up rows, works out a change or a rate, or fills a gap invents a
 * figure. One reason each: `invented figure: KpiCard.previous 41200`.
 */
export function inventedFigures(
  context: unknown,
  instances: readonly Instance[],
): string[] {
  const data = numbersIn(context);
  const reasons: string[] = [];
  for (const instance of instances) {
    for (const figure of figuresOf(instance)) {
      if (!inData(figure.value, data)) {
        reasons.push(
          `invented figure: ${instance.component}.${figure.at} ${figure.value}`,
        );
      }
    }
  }
  return [...new Set(reasons)];
}
