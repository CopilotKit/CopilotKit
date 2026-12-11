import React, { Suspense, memo } from "react";
import type { ComponentType } from "react";
import type * as Recharts from "recharts";
import type { z } from "zod";
import {
  CHART_CURSOR,
  SHADOW_MD,
  backgroundColor,
  borderColor,
  formatFigure,
  formatShort,
  parseDay,
  textColor,
} from "@copilotkit/shared/generative-ui";
import type {
  ChartSeries,
  FigureOptions,
  trendChartSchema,
} from "@copilotkit/shared/generative-ui";
import { useStableValue } from "../standard/Chart";
import {
  FRAME,
  Heading,
  VISUALLY_HIDDEN,
  groupedBy,
  numberAt,
  paletteAt,
  rowsOf,
  textAt,
} from "./parts";
import type { Row } from "./parts";

export type TrendChartProps = Partial<z.output<typeof trendChartSchema>>;

const DEFAULT_HEIGHT = 260;
const COMPARISON_COLOR = "var(--a2ui-color-text-tertiary, #8f8f8f)";
const TARGET_COLOR = "var(--a2ui-color-text-secondary, #5d5d5d)";
const MARKER_COLOR = "var(--a2ui-color-text-danger, #c1322c)";

interface Line {
  key: string;
  label: string;
  color: string;
}

/** The value lines: the given series, else every number field but xKey and the extra fields. */
function linesOf(props: TrendChartProps, rows: Row[]): Line[] {
  const reserved = new Set(
    [
      props.xKey,
      props.comparison?.key,
      props.band?.lowerKey,
      props.band?.upperKey,
    ].filter(Boolean),
  );
  const first = rows[0];
  const given: ChartSeries[] =
    Array.isArray(props.series) && props.series.length > 0
      ? props.series
      : first
        ? Object.keys(first).filter(
            (key) => !reserved.has(key) && typeof first[key] === "number",
          )
        : [];
  return given.map((item, index) => {
    const entry = typeof item === "string" ? { key: item } : item;
    return {
      key: entry.key,
      label: ("label" in entry && entry.label) || entry.key,
      color: paletteAt(index + 1),
    };
  });
}

/** The time of a period, for sorting: a day, a number, else `undefined`. */
function timeOf(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return parseDay(value)?.getTime();
}

/**
 * The rows in time order when every period can be read as a time, else as
 * given. A line drawn out of order is a line that lies.
 */
export function inTimeOrder(rows: Row[], xKey: string | undefined): Row[] {
  if (!xKey) return rows;
  const times = rows.map((row) => timeOf(row[xKey]));
  if (times.some((time) => time === undefined)) return rows;
  return rows
    .map((row, index) => ({ row, time: times[index] as number }))
    .sort((a, b) => a.time - b.time)
    .map(({ row }) => row);
}

/**
 * The rows the chart draws. Each line is split at forecastFrom into an
 * actual part and a forecast part that share the last actual period, so
 * the dashed forecast starts where the solid line ends. The band becomes
 * one [lower, upper] field.
 */
export function chartRows(props: TrendChartProps, rows: Row[], lines: Line[]) {
  const xKey = props.xKey;
  const forecastAt =
    props.forecastFrom === undefined || !xKey
      ? -1
      : rows.findIndex((row) => textAt(row, xKey) === props.forecastFrom);
  return rows.map((row, index) => {
    const out: Row = { ...row };
    for (const line of lines) {
      const value = numberAt(row, line.key);
      if (forecastAt < 0) {
        out[`${line.key}::actual`] = value;
        continue;
      }
      out[`${line.key}::actual`] = index < forecastAt ? value : undefined;
      out[`${line.key}::forecast`] =
        index >= forecastAt - 1 ? value : undefined;
    }
    if (props.band) {
      const lower = numberAt(row, props.band.lowerKey);
      const upper = numberAt(row, props.band.upperKey);
      out["::band"] =
        lower !== undefined && upper !== undefined ? [lower, upper] : undefined;
    }
    return out;
  });
}

/**
 * The dot of a line: only at a value with no value beside it, since a line
 * needs two points. A group seen in one period alone (or a value between
 * gaps) would otherwise not show at all. Gaps stay gaps.
 */
export function isolatedDot(data: Row[], dataKey: string, color: string) {
  const has = (index: number) => numberAt(data[index], dataKey) !== undefined;
  const isolated = (index: number) =>
    has(index) && !has(index - 1) && !has(index + 1);
  if (!data.some((_, index) => isolated(index))) return false;
  return function IsolatedDot(dot: {
    index: number;
    cx?: number;
    cy?: number;
  }) {
    return isolated(dot.index) &&
      dot.cx !== undefined &&
      dot.cy !== undefined ? (
      <circle cx={dot.cx} cy={dot.cy} r={3} fill={color} />
    ) : null;
  };
}

type RechartsModule = typeof Recharts;
type ChartComponent = ComponentType<{ props: TrendChartProps }>;

function createTrendChart(R: RechartsModule) {
  return memo(function RechartsTrend({ props }: { props: TrendChartProps }) {
    const options: FigureOptions = {
      format: props.format,
      currency: props.currency,
    };
    const rows = inTimeOrder(rowsOf(props.data), props.xKey);
    const lines = linesOf(props, rows);
    const data = chartRows(props, rows, lines);
    const hasForecast = data.some((row) =>
      lines.some((line) => row[`${line.key}::forecast`] !== undefined),
    );
    const axisTick = { fontSize: 12, fill: textColor("secondary") };
    const short = (value: unknown) => formatShort(value, options);
    const exact = (value: unknown) =>
      Array.isArray(value)
        ? value.map((item) => formatFigure(item, options)).join(" – ")
        : formatFigure(value, options);
    const firstLine = lines[0];
    return (
      <R.ResponsiveContainer
        width="100%"
        height={props.height ?? DEFAULT_HEIGHT}
        initialDimension={{
          width: 320,
          height: props.height ?? DEFAULT_HEIGHT,
        }}
      >
        <R.ComposedChart
          data={data}
          margin={{ top: 12, right: 12, bottom: 0, left: 0 }}
        >
          <R.CartesianGrid stroke={borderColor("subtle")} vertical={false} />
          <R.XAxis
            dataKey={props.xKey}
            tick={axisTick}
            tickLine={false}
            axisLine={{ stroke: borderColor("default") }}
            minTickGap={16}
          />
          <R.YAxis
            tick={axisTick}
            tickLine={false}
            axisLine={false}
            tickFormatter={short}
            width={64}
            domain={["auto", "auto"]}
          />
          <R.Tooltip
            formatter={exact}
            contentStyle={{
              borderRadius: 10,
              border: `1px solid ${borderColor("subtle")}`,
              boxShadow: SHADOW_MD,
              fontSize: 13,
            }}
            cursor={{ stroke: CHART_CURSOR }}
          />
          <R.Legend
            itemSorter={null}
            iconType="plainline"
            wrapperStyle={{ paddingTop: 8, fontSize: 13 }}
          />
          {props.band ? (
            <R.Area
              dataKey="::band"
              name={props.band.label ?? "Range"}
              stroke="none"
              fill={paletteAt(1)}
              fillOpacity={0.15}
              isAnimationActive={false}
            />
          ) : null}
          {props.comparison ? (
            <R.Line
              dataKey={props.comparison.key}
              name={props.comparison.label ?? props.comparison.key}
              stroke={COMPARISON_COLOR}
              strokeDasharray="4 4"
              strokeWidth={1.5}
              dot={false}
              isAnimationActive={false}
            />
          ) : null}
          {lines.map((line) => (
            <R.Line
              key={line.key}
              dataKey={`${line.key}::actual`}
              name={line.label}
              stroke={line.color}
              strokeWidth={2}
              dot={isolatedDot(data, `${line.key}::actual`, line.color)}
              connectNulls={false}
              isAnimationActive={false}
            />
          ))}
          {hasForecast
            ? lines.map((line) => (
                <R.Line
                  key={`${line.key}-forecast`}
                  dataKey={`${line.key}::forecast`}
                  name={`${line.label} (forecast)`}
                  stroke={line.color}
                  strokeDasharray="6 4"
                  strokeWidth={2}
                  dot={isolatedDot(data, `${line.key}::forecast`, line.color)}
                  isAnimationActive={false}
                />
              ))
            : null}
          {props.target ? (
            <R.ReferenceLine
              y={props.target.value}
              // A target outside the values widens the axis rather than
              // being dropped: 1,000 stays visible over values of 100.
              ifOverflow="extendDomain"
              stroke={TARGET_COLOR}
              strokeDasharray="2 3"
              label={{
                value: `${props.target.label ?? "Target"} ${short(props.target.value)}`,
                position: "insideTopRight",
                fontSize: 11,
                fill: TARGET_COLOR,
              }}
            />
          ) : null}
          {firstLine && props.xKey
            ? (props.markers ?? []).map((marker, index) => {
                const row = rows.find(
                  (entry) => textAt(entry, props.xKey) === marker.x,
                );
                const y = numberAt(row, firstLine.key);
                return y === undefined ? null : (
                  <R.ReferenceDot
                    key={`${marker.x}-${index}`}
                    x={marker.x}
                    y={y}
                    r={5}
                    fill={MARKER_COLOR}
                    stroke="white"
                    label={{
                      value: marker.label,
                      position: "top",
                      fontSize: 11,
                      fill: MARKER_COLOR,
                    }}
                  />
                );
              })
            : null}
        </R.ComposedChart>
      </R.ResponsiveContainer>
    );
  });
}

/** The values as a table, for screen readers and when recharts cannot load. */
function TrendTable({ props }: { props: TrendChartProps }) {
  const rows = inTimeOrder(rowsOf(props.data), props.xKey);
  const lines = linesOf(props, rows);
  const options = { format: props.format, currency: props.currency };
  const cell = { padding: "2px 6px", textAlign: "start" as const };
  return (
    <table style={{ width: "100%", borderCollapse: "collapse" }}>
      <thead>
        <tr>
          <th scope="col" style={cell}>
            {props.xKey}
          </th>
          {lines.map((line) => (
            <th key={line.key} scope="col" style={cell}>
              {line.label}
            </th>
          ))}
          {props.comparison ? (
            <th scope="col" style={cell}>
              {props.comparison.label ?? props.comparison.key}
            </th>
          ) : null}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={index}>
            <th scope="row" style={{ ...cell, fontWeight: "normal" }}>
              {textAt(row, props.xKey)}
            </th>
            {lines.map((line) => (
              <td key={line.key} style={cell}>
                {formatFigure(row[line.key], options)}
              </td>
            ))}
            {props.comparison ? (
              <td style={cell}>
                {formatFigure(row[props.comparison.key], options)}
              </td>
            ) : null}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const LazyTrend = React.lazy(() =>
  import("recharts").then(
    (R): { default: ChartComponent } => ({ default: createTrendChart(R) }),
    (): { default: ChartComponent } => ({ default: TrendTable }),
  ),
);

/**
 * How a measure changes over time: the periods in time order, with an
 * optional earlier period dashed, a target line, a shaded expected or
 * forecast range, a dashed forecast and markers on periods to point out.
 * The drawing is hidden from screen readers; they read a table of the values.
 */
export function TrendChart(props: TrendChartProps) {
  // Rows by period and group become one line per group. The comparison and
  // the band belong to a single line, so they are left out then.
  const stable = useStableValue(
    props.seriesKey
      ? { ...groupedBy(props), comparison: undefined, band: undefined }
      : props,
  );
  const height = stable.height ?? DEFAULT_HEIGHT;
  return (
    <figure
      data-bi="TrendChart"
      style={{ ...FRAME, margin: 0, position: "relative" }}
    >
      {stable.title ? (
        <figcaption>
          <Heading>{stable.title}</Heading>
        </figcaption>
      ) : null}
      <div aria-hidden="true" style={{ width: "100%", minWidth: 0 }}>
        <Suspense
          fallback={
            <div
              style={{
                height,
                borderRadius: 8,
                background: backgroundColor("surface-secondary"),
              }}
            />
          }
        >
          <LazyTrend props={stable} />
        </Suspense>
      </div>
      <div style={VISUALLY_HIDDEN}>
        <TrendTable props={stable} />
      </div>
    </figure>
  );
}
