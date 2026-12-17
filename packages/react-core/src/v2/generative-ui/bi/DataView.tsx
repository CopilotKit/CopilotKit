import React, { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { z } from "zod";
import {
  FONT_WEIGHT,
  backgroundColor,
  borderColor,
  textColor,
  textFont,
} from "@copilotkit/shared/generative-ui";
import type { dataViewSchema } from "@copilotkit/shared/generative-ui";
import { Chart } from "../standard/Chart";
import { DataTable } from "./DataTable";
import { FRAME, Heading, groupedBy, rowsOf } from "./parts";

export type DataViewProps = Partial<z.output<typeof dataViewSchema>>;

type View = "chart" | "table";

const VIEWS: { name: View; label: string }[] = [
  { name: "chart", label: "Chart" },
  { name: "table", label: "Table" },
];

/**
 * One dataset the user switches between a chart and a table, as Power BI's
 * and Genie's answers do: the shape and the exact values of the same rows,
 * with the data written once.
 */
export function DataView(given: DataViewProps) {
  // Rows by period and group become one series, and one column, per group.
  const props = groupedBy(given);
  const [view, setView] = useState<View>(props.view ?? "chart");
  useEffect(() => {
    if (props.view) setView(props.view);
  }, [props.view]);
  const rows = rowsOf(props.data);
  const measure = { format: props.format, currency: props.currency };
  const first = rows[0];
  // The table's columns: xKey and the series with the chart's format. With
  // no series the chart draws every number field of the first row, so the
  // table formats those the same and keeps the other fields as they are.
  const columns =
    props.series && props.series.length > 0
      ? props.xKey
        ? [
            { key: props.xKey },
            ...props.series.map((item) =>
              typeof item === "string"
                ? { key: item, ...measure }
                : { key: item.key, label: item.label, ...measure },
            ),
          ]
        : undefined
      : first
        ? Object.keys(first).map((key) =>
            key !== props.xKey && typeof first[key] === "number"
              ? { key, ...measure }
              : { key },
          )
        : undefined;
  // One tab stop: the arrow keys, Home and End move between the views and
  // open them, as the standard Tabs do.
  const id = useId();
  const tabRefs = useRef<Partial<Record<View, HTMLButtonElement | null>>>({});
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = VIEWS.findIndex((entry) => entry.name === view);
    const next =
      event.key === "ArrowRight"
        ? (at + 1) % VIEWS.length
        : event.key === "ArrowLeft"
          ? (at - 1 + VIEWS.length) % VIEWS.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? VIEWS.length - 1
              : undefined;
    if (next === undefined) return;
    event.preventDefault();
    const name = VIEWS[next].name;
    setView(name);
    tabRefs.current[name]?.focus();
  };
  const tab = (name: View, label: string) => (
    <button
      key={name}
      ref={(element) => {
        tabRefs.current[name] = element;
      }}
      type="button"
      role="tab"
      id={`${id}-tab-${name}`}
      aria-selected={view === name}
      aria-controls={`${id}-panel`}
      tabIndex={view === name ? 0 : -1}
      data-bi-view={name}
      onClick={() => setView(name)}
      style={{
        font: "inherit",
        ...textFont("xs"),
        fontWeight: FONT_WEIGHT.medium,
        padding: "3px 10px",
        border: 0,
        borderRadius: 6,
        cursor: "pointer",
        color: textColor(view === name ? "default" : "secondary"),
        background: view === name ? backgroundColor("surface") : "transparent",
        boxShadow:
          view === name ? `0 0 0 1px ${borderColor("subtle")}` : "none",
      }}
    >
      {label}
    </button>
  );
  return (
    <div data-bi="DataView" style={FRAME}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8,
        }}
      >
        <Heading>{props.title}</Heading>
        <div
          role="tablist"
          aria-label="Show as"
          onKeyDown={onKeyDown}
          style={{
            display: "inline-flex",
            gap: 2,
            padding: 2,
            borderRadius: 8,
            background: backgroundColor("surface-secondary"),
          }}
        >
          {VIEWS.map((entry) => tab(entry.name, entry.label))}
        </div>
      </div>
      <div
        role="tabpanel"
        id={`${id}-panel`}
        aria-labelledby={`${id}-tab-${view}`}
      >
        {view === "chart" ? (
          <Chart
            data={rows}
            xKey={props.xKey}
            series={props.series}
            chartType={props.chartType}
            layout={props.layout}
            format={props.format}
            currency={props.currency}
            showLegend={(props.series?.length ?? 0) > 1}
          />
        ) : (
          <DataTable data={rows} columns={columns} />
        )}
      </div>
    </div>
  );
}
