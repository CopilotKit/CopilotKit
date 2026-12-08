import React, { useEffect, useState } from "react";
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

export type FilterBarProps = Partial<z.output<typeof filterBarSchema>> & {
  onChange?: EventProp<z.input<typeof filterChangeArgs>>;
};

/** The current values of the filters, by id, as the model set them. */
function valuesOf(filters: readonly Filter[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const filter of filters) {
    if (typeof filter?.id === "string" && typeof filter.value === "string") {
      values[filter.id] = filter.value;
    }
  }
  return values;
}

/**
 * The filters of an answer, each a select that always says what it is set
 * to, as Power BI's slicers and Looker's filter bar do. Picking an option
 * sends the bound event with every filter's value; the model fetches again
 * and redraws. Until it does, the pick shows as made, and the values the
 * model sends back win over it, so the bar always agrees with the answer.
 */
export function FilterBar({ filters: given, onChange }: FilterBarProps) {
  const filters = Array.isArray(given) ? given : [];
  const fromModel = valuesOf(filters);
  const modelKey = JSON.stringify(fromModel);
  const [picked, setPicked] = useState<Record<string, string>>({});
  // New values from the model replace the person's picks.
  useEffect(() => setPicked({}), [modelKey]);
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
      {filters.map((filter, index) => {
        if (!filter?.id) return null;
        const id = filter.id;
        const options = Array.isArray(filter.options) ? filter.options : [];
        return (
          <label
            key={`${id}-${index}`}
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
              onChange={(event) => {
                const value = event.target.value;
                const option = options.find((entry) => entry?.value === value);
                const filtersNow = { ...current, [id]: value };
                setPicked((was) => ({ ...was, [id]: value }));
                void onChange?.({
                  filter: id,
                  value,
                  label: option?.label ?? value,
                  filters: filtersNow,
                });
              }}
              style={{
                font: "inherit",
                fontWeight: FONT_WEIGHT.medium,
                color: textColor("default"),
                background: "transparent",
                border: 0,
                padding: 0,
                cursor: "pointer",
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
