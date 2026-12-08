import React, { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import {
  CONTROL_BG,
  FONT_WEIGHT,
  borderColor,
  textColor,
  textFont,
} from "@copilotkit/shared/generative-ui";
import type {
  filterBarSchema,
  filterChangeArgs,
  filterSchema,
} from "@copilotkit/shared/generative-ui";
import type { EventProp } from "./parts";

type Filter = Partial<z.output<typeof filterSchema>>;

/** A pick of the person: which filter, the value, and whether its send failed. */
interface Pick {
  key: number;
  id: string;
  value: string;
  failed: boolean;
}

export type FilterBarProps = Partial<z.output<typeof filterBarSchema>> & {
  onChange?: EventProp<z.input<typeof filterChangeArgs>>;
};

/**
 * The filters with an id, the first of each id only: the id names the
 * filter in the event's values and keys its control.
 */
function uniqueFilters(filters: readonly Filter[]) {
  const seen = new Set<string>();
  return filters.filter((filter): filter is Filter & { id: string } => {
    if (typeof filter?.id !== "string" || !filter.id || seen.has(filter.id)) {
      return false;
    }
    seen.add(filter.id);
    return true;
  });
}

/** The current values of the filters, by id, as the model set them. */
function valuesOf(filters: readonly Filter[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const filter of uniqueFilters(filters)) {
    if (typeof filter.value === "string") values[filter.id] = filter.value;
  }
  return values;
}

/**
 * The filters of an answer, each a select that always says what it is set
 * to, as Power BI's slicers and Looker's filter bar do. Picking an option
 * sends the bound event with every filter's value; the model fetches again
 * and redraws. Until it does, the pick shows as made, and the filters the
 * model sends back win over it, so the bar always agrees with the answer.
 * A pick whose send fails (the agent was busy, or the run failed later) is
 * taken back, in whatever order the sends settle: each filter shows its
 * latest pick that has not failed.
 * Without a bound event a pick could change nothing, so the bar only shows.
 */
export function FilterBar({ filters: given, onChange }: FilterBarProps) {
  const filters = uniqueFilters(Array.isArray(given) ? given : []);
  const fromModel = valuesOf(filters);
  // The person's picks since the model last sent the filters, oldest first.
  const [picks, setPicks] = useState<Pick[]>([]);
  const next = useRef(0);
  // The filters the model sends replace the person's picks, also when the
  // values are the same: the answer under the bar is the model's. The
  // renderer keeps the prop's identity until the model sends it again.
  useEffect(() => {
    setPicks([]);
  }, [given]);
  const picked: Record<string, string> = {};
  for (const pick of picks) {
    if (!pick.failed) picked[pick.id] = pick.value;
  }
  const current = { ...fromModel, ...picked };
  return (
    <fieldset
      aria-label="Filters"
      data-bi="FilterBar"
      style={{
        margin: 0,
        padding: 0,
        border: 0,
        display: "flex",
        flexWrap: "wrap",
        gap: 8,
        minWidth: 0,
      }}
    >
      {filters.map((filter) => {
        const id = filter.id;
        const options = Array.isArray(filter.options) ? filter.options : [];
        return (
          <label
            key={id}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "4px 8px",
              borderRadius: 8,
              border: `1px solid ${borderColor("default")}`,
              background: CONTROL_BG,
              ...textFont("sm"),
            }}
          >
            <span aria-hidden="true" style={{ color: textColor("secondary") }}>
              {filter.kind === "date" ? "📅" : "⏷"}
            </span>
            <span style={{ color: textColor("secondary") }}>
              {filter.label ?? id}
            </span>
            <select
              data-filter={id}
              aria-label={filter.label ?? id}
              value={current[id] ?? ""}
              disabled={!onChange}
              onChange={(event) => {
                if (!onChange) return;
                const value = event.target.value;
                const option = options.find((entry) => entry?.value === value);
                const filtersNow = { ...current, [id]: value };
                const key = ++next.current;
                setPicks((was) => [...was, { key, id, value, failed: false }]);
                void onChange({
                  filter: id,
                  value,
                  label: option?.label ?? value,
                  filters: filtersNow,
                }).then((result) => {
                  if (result?.ok !== false) return;
                  setPicks((was) =>
                    was.map((pick) =>
                      pick.key === key ? { ...pick, failed: true } : pick,
                    ),
                  );
                });
              }}
              style={{
                font: "inherit",
                fontWeight: FONT_WEIGHT.medium,
                color: textColor("default"),
                background: "transparent",
                border: 0,
                padding: 0,
                cursor: onChange ? "pointer" : "default",
              }}
            >
              {options.map((option, at) =>
                option?.value === undefined ? null : (
                  <option key={`${option.value}-${at}`} value={option.value}>
                    {option.label ?? option.value}
                  </option>
                ),
              )}
            </select>
          </label>
        );
      })}
    </fieldset>
  );
}
