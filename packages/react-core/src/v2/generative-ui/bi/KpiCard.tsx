import React from "react";
import type { z } from "zod";
import {
  FONT_WEIGHT,
  changeOf,
  changeTone,
  formatDelta,
  formatFigure,
  formatShort,
  isFigure,
  textColor,
  textFont,
  titleFont,
} from "@copilotkit/shared/generative-ui";
import type { kpiCardSchema } from "@copilotkit/shared/generative-ui";
import {
  ChangeBadge,
  FRAME,
  MUTED,
  NUMERIC,
  SMALL_MUTED,
  VISUALLY_HIDDEN,
  numberAt,
  rowsOf,
} from "./parts";
import type { Row } from "./parts";

export type KpiCardProps = Partial<z.output<typeof kpiCardSchema>>;

/**
 * The figures of a KPI card, worked out from what the model gave: the value,
 * or the rate from its counts, and the change from the previous value,
 * relative for an amount and in points for a rate.
 */
/** The rows' field made into one figure: their sum, average or last value. */
function aggregateOf(
  rows: Row[],
  key: string | undefined,
  aggregate: KpiCardProps["aggregate"],
) {
  if (!key) return undefined;
  // The last value is the final row's, also when it is missing: headcount
  // without a September figure is not August's headcount.
  if (aggregate === "last") return numberAt(rows[rows.length - 1], key);
  const values = rows
    .map((row) => numberAt(row, key))
    .filter((value): value is number => value !== undefined);
  if (values.length === 0) return undefined;
  const sum = values.reduce((total, value) => total + value, 0);
  return aggregate === "average" ? sum / values.length : sum;
}

/** The value and previous value, given directly or made from the rows. */
function givenFigures(props: KpiCardProps) {
  const rows = rowsOf(props.data);
  return {
    value: isFigure(props.value)
      ? props.value
      : aggregateOf(rows, props.valueKey, props.aggregate),
    previous: isFigure(props.previous)
      ? props.previous
      : aggregateOf(rows, props.previousKey, props.aggregate),
    numerator: isFigure(props.numerator)
      ? props.numerator
      : aggregateOf(rows, props.numeratorKey, "sum"),
    denominator: isFigure(props.denominator)
      ? props.denominator
      : aggregateOf(rows, props.denominatorKey, "sum"),
    rows,
  };
}

export function kpiFigures(props: KpiCardProps) {
  const given = givenFigures(props);
  props = {
    ...props,
    value: given.value,
    previous: given.previous,
    numerator: given.numerator,
    denominator: given.denominator,
  };
  const fromCounts =
    !isFigure(props.value) &&
    isFigure(props.numerator) &&
    isFigure(props.denominator) &&
    props.denominator !== 0;
  const value = fromCounts
    ? (props.numerator as number) / (props.denominator as number)
    : isFigure(props.value)
      ? props.value
      : undefined;
  const format = props.format ?? (fromCounts ? "percent" : "number");
  const options = { format, currency: props.currency, unit: props.unit };
  const moved = changeOf(value, props.previous, format);
  // The amount it moved, also from zero, where there is no percentage.
  const difference =
    value !== undefined && isFigure(props.previous)
      ? value - props.previous
      : undefined;
  return {
    value,
    format,
    short: value === undefined ? undefined : formatShort(value, options),
    exact: value === undefined ? undefined : formatFigure(value, options),
    change: moved?.change,
    changeText: moved?.text,
    amount:
      difference === undefined || format === "percent" || difference === 0
        ? undefined
        : formatDelta(difference, options),
    counts: fromCounts
      ? `${formatFigure(props.numerator)} of ${formatFigure(props.denominator)}`
      : undefined,
  };
}

/** A small trend line of the figure's recent values. */
function Sparkline({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const width = 120;
  const height = 32;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const points = values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * width;
      const y = height - 2 - ((value - min) / span) * (height - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg
      aria-hidden="true"
      data-bi-sparkline=""
      width="100%"
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      // Under the figure and as wide as the card allows, so it never runs
      // into the card beside it.
      style={{ display: "block", maxWidth: 160, overflow: "visible" }}
    >
      <polyline
        vectorEffect="non-scaling-stroke"
        points={points}
        fill="none"
        stroke="var(--a2ui-chart-2, #2f6fd1)"
        strokeWidth={2}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * One headline figure: its label and period, the figure written short, and
 * how it moved against the period it is compared with. The change is worked
 * out here, never taken from the model. A rate's change is in percentage
 * points (24% to 27% is "+3 pts"), never a percent of a percent.
 */
export function KpiCard(props: KpiCardProps) {
  const figures = kpiFigures(props);
  const period = props.period?.trim();
  const comparison = [props.previousLabel?.trim(), figures.amount]
    .filter(Boolean)
    .join(" · ");
  const rows = rowsOf(props.data);
  const sparkline = Array.isArray(props.sparkline)
    ? props.sparkline.filter(isFigure)
    : rows.length > 1 && props.valueKey
      ? rows
          .map((row) => numberAt(row, props.valueKey))
          .filter((value): value is number => value !== undefined)
      : [];
  return (
    <div data-bi="KpiCard" style={{ ...FRAME, gap: 4 }}>
      <div style={{ ...MUTED, display: "flex", gap: 6, minWidth: 0 }}>
        <span
          data-bi-label=""
          style={{
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {props.label}
        </span>
        {period ? (
          <>
            <span aria-hidden="true">·</span>
            <span style={{ flex: "none" }}>{period}</span>
          </>
        ) : null}
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "flex-end",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <div
          data-bi-value=""
          title={figures.exact}
          style={{
            ...titleFont("2xl"),
            ...NUMERIC,
            fontWeight: FONT_WEIGHT.semibold,
            color: textColor("default"),
            letterSpacing: "-0.01em",
          }}
        >
          <span aria-hidden={figures.exact !== figures.short || undefined}>
            {figures.short ?? "–"}
          </span>
          {figures.exact && figures.exact !== figures.short ? (
            <span style={VISUALLY_HIDDEN}>{figures.exact}</span>
          ) : null}
        </div>
      </div>
      <Sparkline values={sparkline} />
      {(figures.changeText !== undefined && figures.change !== undefined) ||
      figures.amount ? (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 6,
            ...textFont("xs"),
          }}
        >
          {figures.changeText !== undefined && figures.change !== undefined ? (
            <ChangeBadge
              change={figures.change}
              text={figures.changeText}
              tone={changeTone(figures.change, props.goodWhen)}
            />
          ) : null}
          {comparison ? <span style={SMALL_MUTED}>{comparison}</span> : null}
        </div>
      ) : null}
      {figures.counts ? (
        <div style={{ ...SMALL_MUTED, ...NUMERIC }}>{figures.counts}</div>
      ) : null}
      {props.caption?.trim() ? (
        <div style={{ ...MUTED, marginTop: 4 }}>{props.caption.trim()}</div>
      ) : null}
    </div>
  );
}
