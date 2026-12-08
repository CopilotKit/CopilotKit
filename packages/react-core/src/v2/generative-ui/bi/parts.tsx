import React from "react";
import type { CSSProperties, ReactNode } from "react";
import {
  CHART_PALETTE,
  FONT_WEIGHT,
  backgroundColor,
  borderColor,
  textColor,
  textFont,
  titleFont,
} from "@copilotkit/shared/generative-ui";
import type {
  ChartSeries,
  FigureFormat,
  FigureOptions,
  GenerativeUIInvokeResult,
  Tone,
} from "@copilotkit/shared/generative-ui";

/** An event prop of a BI component, as the renderer passes it. */
export type EventProp<Args> = (args: Args) => Promise<GenerativeUIInvokeResult>;

/** A row of a query result. */
export type Row = Record<string, unknown>;

/** The rows of a query result; anything else is no rows. */
export function rowsOf(data: unknown): Row[] {
  return Array.isArray(data)
    ? data.filter(
        (row): row is Row =>
          typeof row === "object" && row !== null && !Array.isArray(row),
      )
    : [];
}

/** The number in a field of a row, else `undefined`. */
export function numberAt(row: Row | undefined, key: string | undefined) {
  const value = key === undefined ? undefined : row?.[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/** The text of a field of a row. */
export function textAt(row: Row | undefined, key: string | undefined) {
  const value = key === undefined ? undefined : row?.[key];
  return value === undefined || value === null ? "" : String(value);
}

/**
 * Long rows, one per period and group as a query grouped by a period and a
 * dimension returns them, made into one row per x value with a field per
 * group, so each group is drawn as its own series. The value is the first
 * series given, else the first number field. The group fields are keyed by
 * position ("group:0"), since a chart reads a dot in a key as a path. A
 * group seen twice at one x value adds up. Without seriesKey the props are
 * returned as they are.
 */
export function groupedBy<
  P extends {
    data?: unknown;
    xKey?: string;
    seriesKey?: string;
    series?: ChartSeries[];
  },
>(props: P): P & { series?: ChartSeries[] } {
  const { xKey, seriesKey } = props;
  if (!xKey || !seriesKey) return props;
  const rows = rowsOf(props.data);
  const given = props.series?.[0];
  const valueKey = given
    ? typeof given === "string"
      ? given
      : given.key
    : Object.keys(rows[0] ?? {}).find(
        (key) =>
          key !== xKey &&
          key !== seriesKey &&
          numberAt(rows[0], key) !== undefined,
      );
  if (!valueKey) return props;
  // A group field must never be xKey, or its value would replace the period.
  // xKey can match only one of the two patterns.
  const prefix = /^group:\d+$/.test(xKey) ? "series:" : "group:";
  const groups: string[] = [];
  const byX = new Map<string, Row>();
  for (const row of rows) {
    const x = row[xKey];
    if (x === undefined || x === null) continue;
    const group = textAt(row, seriesKey);
    let index = groups.indexOf(group);
    if (index < 0) index = groups.push(group) - 1;
    let out = byX.get(String(x));
    if (!out) byX.set(String(x), (out = { [xKey]: x }));
    const value = numberAt(row, valueKey);
    if (value === undefined) continue;
    const key = `${prefix}${index}`;
    out[key] = (numberAt(out, key) ?? 0) + value;
  }
  return {
    ...props,
    data: [...byX.values()],
    series: groups.map((label, index) => ({ key: `${prefix}${index}`, label })),
    seriesKey: undefined,
  };
}

/**
 * React keys for a list that the model can reorder: each label, with a
 * count for a label seen again, so a row keeps its key (and its focused
 * button) when its rank changes.
 */
export function stableKeys(labels: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return labels.map((label) => {
    const count = seen.get(label) ?? 0;
    seen.set(label, count + 1);
    return `${label}#${count}`;
  });
}

/**
 * The focus ring of the BI buttons marked `data-bi-press`. They are reset
 * with `all: "unset"`, which drops the browser's own ring too, and an inline
 * style beats a stylesheet, hence `!important`. The same ring as the
 * standard components.
 */
const FOCUS_CSS =
  "[data-bi-press]:focus-visible{outline:2px solid var(--a2ui-color-focus,#0285ff)!important;outline-offset:2px}";

export function FocusRing() {
  return <style>{FOCUS_CSS}</style>;
}

/** The format options of a component's props. */
export function figureOptions(props: {
  format?: FigureFormat;
  currency?: string;
  unit?: string;
}): FigureOptions {
  return { format: props.format, currency: props.currency, unit: props.unit };
}

/** The text colour of a tone. */
export function toneText(tone: Tone): string {
  const color =
    tone === "positive"
      ? textColor("success")
      : tone === "negative"
        ? textColor("danger")
        : textColor("secondary");
  return color ?? "currentColor";
}

/** The tinted background of a tone. */
export function toneBackground(tone: Tone): string {
  const color =
    tone === "positive"
      ? backgroundColor("success")
      : tone === "negative"
        ? backgroundColor("danger")
        : backgroundColor("surface-secondary");
  return color ?? "transparent";
}

/** The colour of a series or a part at its place. */
export function paletteAt(index: number) {
  return CHART_PALETTE[index % CHART_PALETTE.length];
}

export const MUTED: CSSProperties = {
  ...textFont("sm"),
  color: textColor("secondary"),
};

export const SMALL_MUTED: CSSProperties = {
  ...textFont("xs"),
  color: textColor("secondary"),
};

export const NUMERIC: CSSProperties = {
  fontVariantNumeric: "tabular-nums",
};

/** The frame every BI component sits in: full width, never wider. */
export const FRAME: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 12,
  width: "100%",
  minWidth: 0,
};

/** A component's heading. */
export function Heading({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <div
      style={{
        ...titleFont("sm"),
        fontWeight: FONT_WEIGHT.semibold,
        color: textColor("default"),
      }}
    >
      {children}
    </div>
  );
}

const ARROWS: Record<"up" | "down" | "flat", string> = {
  up: "↑",
  down: "↓",
  flat: "→",
};

/**
 * A change as a badge: the arrow and the change, green when it is good
 * news and red when it is bad, and the same in words for a screen reader.
 */
export function ChangeBadge({
  change,
  text,
  tone,
}: {
  change: number;
  text: string;
  tone: Tone;
}) {
  const direction = change > 0 ? "up" : change < 0 ? "down" : "flat";
  return (
    <span
      data-bi-change={tone}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 2,
        padding: "1px 6px",
        borderRadius: 9999,
        ...textFont("xs"),
        ...NUMERIC,
        fontWeight: FONT_WEIGHT.medium,
        color: toneText(tone),
        background: toneBackground(tone),
        whiteSpace: "nowrap",
      }}
    >
      <span aria-hidden="true">{ARROWS[direction]}</span>
      {text}
      {tone === "neutral" ? null : (
        <span style={VISUALLY_HIDDEN}>
          {tone === "positive" ? " (good)" : " (bad)"}
        </span>
      )}
    </span>
  );
}

/** A share kept between 0 and 1. */
function clamp(value: number) {
  return Math.max(0, Math.min(1, value));
}

/** A horizontal track with a filled share, for ranked and progress bars. */
export function Track({
  share,
  color,
  height = 8,
  start = 0,
}: {
  /** 0 to 1. */
  share: number;
  color: string;
  height?: number;
  /** Where the fill starts, 0 to 1, for a bar that does not start at zero. */
  start?: number;
}) {
  return (
    <div
      aria-hidden="true"
      style={{
        position: "relative",
        height,
        borderRadius: 9999,
        background: backgroundColor("surface-secondary"),
        overflow: "hidden",
      }}
    >
      <div
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: `${clamp(start) * 100}%`,
          width: `${clamp(share) * 100}%`,
          borderRadius: 9999,
          background: color,
        }}
      />
    </div>
  );
}

export const VISUALLY_HIDDEN: CSSProperties = {
  position: "absolute",
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
  border: 0,
};

export const HAIRLINE = `1px solid ${borderColor("subtle")}`;
