import React from "react";
import type { z } from "zod";
import {
  changeOf,
  changeTone,
  formatFigure,
  formatShort,
  textColor,
  textFont,
} from "@copilotkit/shared/generative-ui";
import type {
  rankingSchema,
  selectArgs,
} from "@copilotkit/shared/generative-ui";
import {
  ChangeBadge,
  FRAME,
  FocusRing,
  Heading,
  NUMERIC,
  SMALL_MUTED,
  Track,
  figureOptions,
  numberAt,
  paletteAt,
  rowsOf,
  stableKeys,
  textAt,
} from "./parts";

export type RankingProps = Partial<z.output<typeof rankingSchema>> & {
  onSelect?: (args: z.input<typeof selectArgs>) => Promise<unknown>;
};

export interface RankedItem {
  label: string;
  value: number;
  previous?: number;
  /** True for the row that sums everything past the limit. */
  other?: boolean;
}

const OTHER_COLOR = "var(--a2ui-color-text-tertiary, #8f8f8f)";

/**
 * The ranked rows: sorted largest first (or smallest, for "bottom"), cut at
 * the limit, with the rest summed into "Other". Rows without a number are
 * left out: a missing value is not zero.
 */
export function rankItems(props: RankingProps): RankedItem[] {
  const items = rowsOf(props.data).flatMap((row): RankedItem[] => {
    const value = numberAt(row, props.valueKey);
    if (value === undefined) return [];
    return [
      {
        label: textAt(row, props.labelKey),
        value,
        previous: numberAt(row, props.previousKey),
      },
    ];
  });
  const bottom = props.order === "bottom";
  items.sort((a, b) => (bottom ? a.value - b.value : b.value - a.value));
  // At least one row: a limit of 0.5 must not round down to none.
  const limit =
    props.limit !== undefined && props.limit > 0
      ? Math.max(1, Math.floor(props.limit))
      : 10;
  if (items.length <= limit) return items;
  const shown = items.slice(0, limit);
  const rest = items.slice(limit);
  if (props.showOther === false) return shown;
  const restPrevious = rest.every((item) => item.previous !== undefined)
    ? rest.reduce((sum, item) => sum + (item.previous as number), 0)
    : undefined;
  return [
    ...shown,
    {
      label: `Other (${rest.length})`,
      value: rest.reduce((sum, item) => sum + item.value, 0),
      previous: restPrevious,
      other: true,
    },
  ];
}

/**
 * Top or bottom N by a value, as bars ranked from the largest, with each
 * row's change when the earlier value is given. The sorting, the cut, the
 * "Other" sum and the changes are worked out here, never by the model.
 */
export function Ranking(props: RankingProps) {
  const items = rankItems(props);
  const options = figureOptions(props);
  const largest = Math.max(0, ...items.map((item) => Math.abs(item.value)));
  const select = props.onSelect;
  const keys = stableKeys(items.map((item) => item.label));
  return (
    <div data-bi="Ranking" style={FRAME}>
      <FocusRing />
      <Heading>{props.title}</Heading>
      <ol
        style={{
          listStyle: "none",
          margin: 0,
          padding: 0,
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        {items.map((item, index) => {
          const moved = changeOf(item.value, item.previous, props.format);
          const clickable = select !== undefined && !item.other;
          const body = (
            <>
              <div
                style={{
                  display: "flex",
                  alignItems: "baseline",
                  gap: 8,
                  ...textFont("sm"),
                }}
              >
                <span
                  style={{
                    ...SMALL_MUTED,
                    ...NUMERIC,
                    width: 20,
                    flex: "none",
                  }}
                >
                  {item.other ? "" : index + 1}
                </span>
                <span
                  data-bi-rank-label=""
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    color: textColor(item.other ? "secondary" : "default"),
                  }}
                  title={item.label}
                >
                  {item.label}
                </span>
                {moved ? (
                  <ChangeBadge
                    change={moved.change}
                    text={moved.text}
                    tone={changeTone(moved.change, props.goodWhen)}
                  />
                ) : null}
                <span
                  data-bi-rank-value=""
                  title={formatFigure(item.value, options)}
                  style={{
                    ...NUMERIC,
                    color: textColor("default"),
                    flex: "none",
                  }}
                >
                  {formatShort(item.value, options)}
                </span>
              </div>
              <div style={{ paddingLeft: 28, marginTop: 4 }}>
                <Track
                  share={largest > 0 ? Math.abs(item.value) / largest : 0}
                  color={item.other ? OTHER_COLOR : paletteAt(1)}
                />
              </div>
            </>
          );
          return (
            <li
              key={item.other ? "other" : keys[index]}
              data-bi-rank={index + 1}
            >
              {clickable ? (
                <button
                  type="button"
                  data-bi-press=""
                  onClick={() => void select({ label: item.label })}
                  style={{
                    all: "unset",
                    display: "block",
                    width: "100%",
                    cursor: "pointer",
                  }}
                >
                  {body}
                </button>
              ) : (
                body
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
