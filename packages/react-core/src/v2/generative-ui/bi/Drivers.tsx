import React from "react";
import type { z } from "zod";
import {
  FONT_WEIGHT,
  changeOf,
  changeTone,
  formatDelta,
  formatFigure,
  formatPoints,
  formatShort,
  isFigure,
  textColor,
  textFont,
} from "@copilotkit/shared/generative-ui";
import type {
  driversSchema,
  selectArgs,
} from "@copilotkit/shared/generative-ui";
import {
  ChangeBadge,
  FRAME,
  FocusRing,
  HAIRLINE,
  Heading,
  MUTED,
  NUMERIC,
  figureOptions,
  numberAt,
  rowsOf,
  stableKeys,
  textAt,
  toneText,
} from "./parts";

export type DriversProps = Partial<z.output<typeof driversSchema>> & {
  onSelect?: (args: z.input<typeof selectArgs>) => Promise<unknown>;
};

export interface Driver {
  label: string;
  change: number;
  /** True for what the drivers leave unexplained. */
  rest?: boolean;
}

/**
 * The drivers, largest push or pull first, and what they leave unexplained:
 * the end minus the start minus every driver's change, when it is not zero.
 */
export function driversOf(props: DriversProps): Driver[] {
  const drivers = rowsOf(props.data).flatMap((row): Driver[] => {
    const change = numberAt(row, props.changeKey);
    return change === undefined
      ? []
      : [{ label: textAt(row, props.labelKey), change }];
  });
  drivers.sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
  if (!isFigure(props.start) || !isFigure(props.end)) return drivers;
  const explained = drivers.reduce((sum, driver) => sum + driver.change, 0);
  const rest = props.end - props.start - explained;
  // Rounding in the query leaves cents; only a real gap is shown. The gap
  // is measured against the change and the bars drawn, not the level of the
  // metric: $4,000 of a $10,000 move matters even on a $10M metric.
  const scale = Math.max(
    Math.abs(props.end - props.start),
    ...drivers.map((driver) => Math.abs(driver.change)),
  );
  if (Math.abs(rest) <= scale * 0.0005) return drivers;
  return [...drivers, { label: "Everything else", change: rest, rest: true }];
}

function Total({
  label,
  value,
  options,
}: {
  label?: string;
  value?: number;
  options: ReturnType<typeof figureOptions>;
}) {
  return (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "baseline",
        gap: 8,
        ...textFont("sm"),
      }}
    >
      <span
        style={{ fontWeight: FONT_WEIGHT.medium, color: textColor("default") }}
      >
        {label}
      </span>
      <span
        title={formatFigure(value, options)}
        style={{
          ...NUMERIC,
          fontWeight: FONT_WEIGHT.semibold,
          color: textColor("default"),
        }}
      >
        {formatShort(value, options)}
      </span>
    </div>
  );
}

/**
 * Why a measure changed: the start figure, each driver's push up or pull
 * down as a bar from a shared zero line, largest first, then the end figure.
 * What the drivers leave unexplained is worked out here and shown as its own
 * row, so the bars always add up to the change.
 */
export function Drivers(props: DriversProps) {
  const options = figureOptions(props);
  const drivers = driversOf(props);
  const largest = Math.max(
    0,
    ...drivers.map((driver) => Math.abs(driver.change)),
  );
  const moved = changeOf(props.end, props.start, props.format);
  const select = props.onSelect;
  // A rate's driver moves it in points, as the headline does: 24% to 27%
  // is "+3 pts", not "+3%".
  const changeText = (change: number) =>
    props.format === "percent"
      ? formatPoints(change)
      : formatDelta(change, options);
  const keys = stableKeys(drivers.map((driver) => driver.label));
  return (
    <div data-bi="Drivers" style={FRAME}>
      <FocusRing />
      <Heading>{props.title}</Heading>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <span style={MUTED}>
          {props.metric}: {props.startLabel} → {props.endLabel}
        </span>
        {moved ? (
          <ChangeBadge
            change={moved.change}
            text={moved.text}
            tone={changeTone(moved.change, props.goodWhen)}
          />
        ) : null}
      </div>
      <Total label={props.startLabel} value={props.start} options={options} />
      <ul
        style={{
          listStyle: "none",
          margin: 0,
          padding: "8px 0",
          borderTop: HAIRLINE,
          borderBottom: HAIRLINE,
          display: "flex",
          flexDirection: "column",
          gap: 8,
        }}
      >
        {drivers.map((driver, index) => {
          const tone = changeTone(driver.change, props.goodWhen);
          const share = largest > 0 ? Math.abs(driver.change) / largest : 0;
          const color = driver.rest ? textColor("tertiary") : toneText(tone);
          const row = (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 2fr) minmax(0, 3fr) auto",
                alignItems: "center",
                gap: 8,
                ...textFont("sm"),
              }}
            >
              <span
                data-bi-driver-label=""
                title={driver.label}
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  color: textColor(driver.rest ? "secondary" : "default"),
                }}
              >
                {driver.label}
              </span>
              {/* A shared zero line in the middle: pulls go left, pushes right. */}
              <div aria-hidden="true" style={{ display: "flex", height: 10 }}>
                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    justifyContent: "flex-end",
                  }}
                >
                  {driver.change < 0 ? (
                    <div
                      style={{
                        width: `${share * 100}%`,
                        background: color,
                        borderRadius: "4px 0 0 4px",
                      }}
                    />
                  ) : null}
                </div>
                <div style={{ width: 1, background: textColor("tertiary") }} />
                <div style={{ flex: 1, display: "flex" }}>
                  {driver.change > 0 ? (
                    <div
                      style={{
                        width: `${share * 100}%`,
                        background: color,
                        borderRadius: "0 4px 4px 0",
                      }}
                    />
                  ) : null}
                </div>
              </div>
              <span
                data-bi-driver-change=""
                style={{ ...NUMERIC, color, textAlign: "end", minWidth: 64 }}
                title={
                  props.format === "percent"
                    ? formatPoints(driver.change)
                    : formatFigure(driver.change, options)
                }
              >
                {changeText(driver.change)}
              </span>
            </div>
          );
          return (
            <li
              key={driver.rest ? "rest" : keys[index]}
              data-bi-driver={driver.rest ? "rest" : tone}
            >
              {select && !driver.rest ? (
                <button
                  type="button"
                  data-bi-press=""
                  onClick={() => void select({ label: driver.label })}
                  style={{
                    all: "unset",
                    display: "block",
                    width: "100%",
                    cursor: "pointer",
                  }}
                >
                  {row}
                </button>
              ) : (
                row
              )}
            </li>
          );
        })}
      </ul>
      <Total label={props.endLabel} value={props.end} options={options} />
    </div>
  );
}
