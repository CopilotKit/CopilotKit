import React, { useEffect, useState } from "react";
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
  const seriesKeys = (props.series ?? []).map((item) =>
    typeof item === "string" ? item : item.key,
  );
  const columns =
    props.xKey && seriesKeys.length > 0
      ? [
          { key: props.xKey },
          ...(props.series ?? []).map((item) =>
            typeof item === "string"
              ? { key: item, format: props.format, currency: props.currency }
              : {
                  key: item.key,
                  label: item.label,
                  format: props.format,
                  currency: props.currency,
                },
          ),
        ]
      : undefined;
  const tab = (name: View, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={view === name}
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
          style={{
            display: "inline-flex",
            gap: 2,
            padding: 2,
            borderRadius: 8,
            background: backgroundColor("surface-secondary"),
          }}
        >
          {tab("chart", "Chart")}
          {tab("table", "Table")}
        </div>
      </div>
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
  );
}
