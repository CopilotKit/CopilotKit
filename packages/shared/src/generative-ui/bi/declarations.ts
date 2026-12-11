import { z } from "zod";
import { chartSeries } from "../standard/chart";
import type { GenerativeUIComponentDeclaration } from "../standard/components";

/** The id of the business-intelligence catalog. */
export const BI_CATALOG_ID = "copilotkit/bi@1";

// ---- Shared props ----

/*
 * Every BI component takes raw numbers and formats them itself, and works out
 * every change, share, total and rank itself. A model that writes "$10.2M" or
 * "+9.8%" is a model doing arithmetic, which is the figure most often wrong.
 * The descriptions are prompts, written for a model.
 */

const format = z
  .enum(["number", "currency", "percent"])
  .optional()
  .describe(
    'How the figures read. "percent" takes fractions: 0.42 reads 42%. Default "number"',
  );
const currency = z
  .string()
  .optional()
  .describe('For "currency", the ISO 4217 code. Default "USD"');
const unit = z
  .string()
  .optional()
  .describe('For counts that are not money, the unit, e.g. "deals"');
const goodWhen = z
  .enum(["up", "down"])
  .optional()
  .describe(
    'Which way is good news, for the colour of a change: "down" for costs, churn or time taken. Default "up"',
  );
const rows = z
  .array(z.record(z.string(), z.unknown()))
  .describe(
    "The rows of a query result, as they came back: one object per row, raw numbers",
  );
const title = z.string().optional().describe("A short heading");

// ---- KpiCard ----

export const kpiCardSchema = z.object({
  label: z.string().describe('What is measured, e.g. "Bookings"'),
  value: z
    .number()
    .optional()
    .describe(
      "The figure, a raw number (10200000, not 10.2M). Leave out when you give numerator and denominator",
    ),
  numerator: z
    .number()
    .optional()
    .describe(
      "For a rate, the count it is of, e.g. deals won. The card divides it by denominator itself",
    ),
  denominator: z
    .number()
    .optional()
    .describe("For a rate, the count it is out of, e.g. deals closed"),
  format,
  currency,
  unit,
  period: z
    .string()
    .optional()
    .describe('What the figure covers, e.g. "Q3 2026"'),
  previous: z
    .number()
    .optional()
    .describe(
      "The same measure for the period it is compared with, a raw number. The card works out the change itself; never pass a change you worked out",
    ),
  previousLabel: z
    .string()
    .optional()
    .describe('The period compared with, e.g. "vs Q2 2026"'),
  goodWhen,
  caption: z
    .string()
    .optional()
    .describe("One line under the figure: what to take from it"),
  sparkline: z
    .array(z.number())
    .optional()
    .describe(
      "The figure's recent values in time order, oldest first, for a small trend line",
    ),
  data: z
    .array(z.record(z.string(), z.unknown()))
    .optional()
    .describe(
      "When the figure is a total of rows: the rows of a query result, as they came back. The card adds up valueKey itself (and previousKey), and draws the rows as its sparkline. Never add rows up yourself",
    ),
  valueKey: z
    .string()
    .optional()
    .describe("With data: the field to add up for the figure"),
  previousKey: z
    .string()
    .optional()
    .describe("With data: the field to add up for the comparison period"),
  numeratorKey: z
    .string()
    .optional()
    .describe(
      "With data, for a rate or a cost per unit across rows: the field to add up for the numerator, e.g. spend. The card divides its sum by denominatorKey's sum",
    ),
  denominatorKey: z
    .string()
    .optional()
    .describe("With data: the field to add up for the denominator, e.g. leads"),
  aggregate: z
    .enum(["sum", "average", "last"])
    .optional()
    .describe(
      'With data: how the rows make the figure. "last" for a level such as headcount or ARR at the end of the period. Default "sum"',
    ),
});

// ---- FilterBar ----

export const filterOptionSchema = z.object({
  label: z.string().describe('What the person reads, e.g. "EMEA"'),
  value: z.string().describe("What is sent back to you when it is picked"),
});

export const filterSchema = z.object({
  id: z.string().describe('The key sent back to you, e.g. "region"'),
  label: z.string().describe('What it filters, e.g. "Region"'),
  kind: z
    .enum(["date", "category"])
    .optional()
    .describe(
      '"date" for a period, "category" for anything else. Default "category"',
    ),
  value: z.string().describe("The option in effect now"),
  options: z
    .array(filterOptionSchema)
    .describe('The choices. Give a category an "All" option'),
});

export const filterBarSchema = z.object({
  filters: z
    .array(filterSchema)
    .describe(
      "The filters of the answer, one to four, each always showing what it is set to",
    ),
});

export const filterChangeArgs = z.object({
  filter: z.string().describe("The id of the filter that changed"),
  value: z.string().describe("The value picked"),
  label: z.string().describe("The label of the value picked"),
  filters: z
    .record(z.string(), z.string())
    .describe("Every filter's value now, by id"),
});

// ---- SourceNote ----

export const sourceNoteSchema = z.object({
  source: z
    .string()
    .describe(
      'Where the figures were read, named as a person would, e.g. "revops_gold.bookings (Databricks)"',
    ),
  url: z
    .string()
    .optional()
    .describe("A web address for the source, only one you actually have"),
  dateRange: z
    .string()
    .optional()
    .describe('The dates the figures cover, e.g. "1 Jul – 30 Sep 2026"'),
  units: z.string().optional().describe('e.g. "USD" or "deals"'),
  filters: z
    .array(z.object({ label: z.string(), value: z.string() }))
    .optional()
    .describe(
      'The filters in effect, e.g. [{ "label": "Region", "value": "All" }]',
    ),
  asOf: z
    .string()
    .optional()
    .describe("When the data was read or last refreshed"),
  sample: z
    .boolean()
    .optional()
    .describe(
      "True for sample or made-up data, so it is never taken for real figures",
    ),
  query: z
    .string()
    .optional()
    .describe(
      'The query that produced the figures, exactly as you ran it. Shown behind "How this was calculated"',
    ),
});

// ---- Breakdown ----

/**
 * A part of a Breakdown: { label, amount }, or a row of a query result whose
 * fields labelKey and amountKey name. An edit keeps the row's other fields.
 */
export const breakdownPartSchema = z.record(z.string(), z.unknown());

export const breakdownSchema = z.object({
  items: z
    .array(breakdownPartSchema)
    .describe(
      'The parts, two to eight, in the order to show them: { label, amount } items, or the rows of a query result as they came back with labelKey and amountKey. Bind it with { "@path": "/items" } to the list in the data model, so the user\'s changes are kept there',
    ),
  labelKey: z
    .string()
    .optional()
    .describe(
      'The field of each part\'s name. Default "label"; for query rows the dimension, e.g. "line"',
    ),
  amountKey: z
    .string()
    .optional()
    .describe(
      'The field of each part\'s amount. Default "amount"; for query rows the metric, e.g. "spend"',
    ),
  currency: z
    .string()
    .optional()
    .describe('For money, the ISO 4217 code, e.g. "USD" or "EUR"'),
  unit: z
    .string()
    .optional()
    .describe('For amounts that are not money, the unit, e.g. "h" or "kg"'),
  totalLabel: z.string().optional().describe('Default "Total"'),
  max: z
    .number()
    .optional()
    .describe(
      "The top of every slider. Default: about twice the largest amount",
    ),
  readOnly: z
    .boolean()
    .optional()
    .describe(
      "True to show how a total splits without letting the user change it",
    ),
});

// ---- TrendChart ----

export const trendChartSchema = z.object({
  title,
  data: rows.describe(
    "The rows of a query result, one per period, in time order, raw numbers",
  ),
  xKey: z.string().describe('The field of the period, e.g. "date" or "month"'),
  series: z
    .array(chartSeries)
    .optional()
    .describe("The value fields. Default: every number field except xKey"),
  seriesKey: z
    .string()
    .optional()
    .describe(
      'For rows with one row per period and group, as a query grouped by a period and a dimension returns them: the field of the group, e.g. "region". Each group becomes its own series, and series names the one value field. Never reshape the rows yourself',
    ),
  comparison: z
    .object({
      key: z.string().describe("The field of the earlier period's value"),
      label: z.string().optional().describe('e.g. "Last year"'),
    })
    .optional()
    .describe("The same measure for an earlier period, drawn dashed"),
  target: z
    .object({ value: z.number(), label: z.string().optional() })
    .optional()
    .describe("A goal, drawn as a level line"),
  band: z
    .object({
      lowerKey: z.string(),
      upperKey: z.string(),
      label: z
        .string()
        .optional()
        .describe('e.g. "Expected range" or "Forecast range"'),
    })
    .optional()
    .describe(
      "A shaded range from two fields of each row: the expected range, or a forecast's confidence range",
    ),
  forecastFrom: z
    .string()
    .optional()
    .describe(
      "The first period that is a forecast, not an actual. From there the line is dashed",
    ),
  markers: z
    .array(
      z.object({
        x: z.string().describe("The period, a value of xKey"),
        label: z.string().describe('What happened, e.g. "Outage"'),
      }),
    )
    .optional()
    .describe("Periods to point out, such as an unexpected value"),
  format,
  currency,
  height: z.number().optional().describe("Pixels. Default 260"),
});

// ---- Ranking ----

export const rankingSchema = z.object({
  title,
  data: rows,
  labelKey: z.string().describe('The field of the name, e.g. "product"'),
  valueKey: z.string().describe('The field of the value, e.g. "revenue"'),
  previousKey: z
    .string()
    .optional()
    .describe(
      "The field of the value in the earlier period. The ranking works out each change itself",
    ),
  order: z
    .enum(["top", "bottom"])
    .optional()
    .describe(
      '"top" ranks the largest first, "bottom" the smallest. Default "top"',
    ),
  limit: z
    .number()
    .optional()
    .describe('How many to show. The rest are summed into "Other". Default 10'),
  showOther: z
    .boolean()
    .optional()
    .describe(
      'Whether the rest past limit show as one "Other" row. Default true',
    ),
  format,
  currency,
  unit,
  goodWhen,
});

export const selectArgs = z.object({
  label: z.string().describe("The label of the row the user picked"),
});

// ---- Drivers ----

export const driversSchema = z.object({
  title,
  metric: z.string().describe('What changed, e.g. "Revenue"'),
  startLabel: z.string().describe('The earlier period, e.g. "Q2 2026"'),
  start: z.number().describe("The metric in the earlier period, a raw number"),
  endLabel: z.string().describe('The later period, e.g. "Q3 2026"'),
  end: z.number().describe("The metric in the later period, a raw number"),
  data: rows.describe(
    "One row per driver: what moved the metric and by how much, in the metric's units, from a query result",
  ),
  labelKey: z.string().describe('The field of the driver, e.g. "region"'),
  changeKey: z
    .string()
    .describe(
      "The field of how much the driver moved the metric, up (positive) or down (negative)",
    ),
  format,
  currency,
  unit,
  goodWhen,
});

// ---- GoalProgress ----

export const goalProgressSchema = z.object({
  label: z.string().describe('What is measured, e.g. "Q4 bookings"'),
  value: z.number().describe("Where it stands now, a raw number"),
  target: z.number().describe("The goal, a raw number"),
  format,
  currency,
  unit,
  goodWhen: z
    .enum(["up", "down"])
    .optional()
    .describe(
      '"up" when reaching the target is good, "down" when staying under it is, e.g. a budget. Default "up"',
    ),
  start: z
    .string()
    .optional()
    .describe('The first day of the period, e.g. "2026-10-01"'),
  end: z
    .string()
    .optional()
    .describe('The last day of the period, e.g. "2026-12-31"'),
  asOf: z
    .string()
    .optional()
    .describe(
      "The day value was read. Default today. With start and end the card works out the pace itself",
    ),
  caption: z.string().optional().describe("One line: what to take from it"),
});

// ---- DataTable ----

export const dataTableColumnSchema = z.object({
  key: z.string().describe("The field of the rows"),
  label: z.string().optional().describe("The header. Default: the key"),
  format: z
    .enum(["text", "number", "currency", "percent", "date"])
    .optional()
    .describe('Default "number" for numbers, "text" for the rest'),
  currency: z.string().optional(),
  unit: z.string().optional(),
});

export const dataTableSchema = z.object({
  title,
  data: rows,
  columns: z
    .array(dataTableColumnSchema)
    .optional()
    .describe("The columns, in order. Default: every field of the first row"),
  sortBy: z
    .object({
      key: z.string(),
      direction: z.enum(["asc", "desc"]).optional().describe('Default "desc"'),
    })
    .optional()
    .describe("The first sort. The user can sort by any column"),
  totals: z
    .boolean()
    .optional()
    .describe(
      "Adds a Total row that sums every currency and number column. The table sums them itself",
    ),
  pageSize: z.number().optional().describe("Rows per page. Default 10"),
});

export const rowSelectArgs = z.object({
  row: z
    .record(z.string(), z.unknown())
    .describe("The row the user picked, as it was given"),
});

// ---- DataView ----

export const dataViewSchema = z.object({
  title,
  data: rows,
  xKey: z.string().describe("The field of the category or period"),
  series: z
    .array(chartSeries)
    .optional()
    .describe("The value fields. Default: every number field except xKey"),
  seriesKey: z
    .string()
    .optional()
    .describe(
      'For rows with one row per period and group, as a query grouped by a period and a dimension returns them: the field of the group, e.g. "region". Each group becomes its own series, and series names the one value field. Never reshape the rows yourself',
    ),
  chartType: z
    .enum(["bar", "line", "area", "pie", "donut"])
    .optional()
    .describe('Default "bar"'),
  layout: z
    .enum(["vertical", "horizontal"])
    .optional()
    .describe('"horizontal" for bars with long names. Default "vertical"'),
  view: z
    .enum(["chart", "table"])
    .optional()
    .describe('The view shown first. Default "chart"'),
  format,
  currency,
});

// ---- Declarations ----

/**
 * The business-intelligence components, without their framework components.
 * Built from what Tableau Pulse, Power BI Copilot, ThoughtSpot, Databricks
 * Genie, Snowflake and Looker give a question about the business: the number
 * and its change, the trend, the ranking, the drivers of a change, the goal,
 * the exact values, and where the figures came from.
 */
export const biDeclarations = {
  KpiCard: {
    description:
      "One headline figure: what's the number? Its label and period, the figure written short ($10.2M), and, given previous, the change as a green or red badge (+9.8% vs Q2) with the amount. Pass raw numbers and let the card work out the change, for a rate pass numerator and denominator and let it work out the percent, and for a total of rows pass the rows as data with valueKey and let it add them up: never a figure you computed yourself. Put several side by side in a Grid. Put it first, above the chart that explains it.",
    props: kpiCardSchema,
  },
  FilterBar: {
    description:
      'The date and category filters of an answer, always showing what each is set to. Put it at the top. Bind onChange to an event, e.g. "onChange": {"event": {"name": "filter", "userMessage": "Apply the new filters"}}: when the person picks another option you get its context { filter, value, label, filters }, then fetch the data again and update every component of the surface in place, the FilterBar\'s values included.',
    props: filterBarSchema,
    events: {
      onChange: {
        description:
          "Sent when the person picks another option of a filter, with the filter's id, the value and label picked, and every filter's value.",
        parameters: filterChangeArgs,
      },
    },
  },
  SourceNote: {
    description:
      'Where the figures of an answer came from: the source, the dates they cover, the units and the filters in effect, in one quiet line, with the query behind "How this was calculated". Put one at the foot of every answer drawn from data, and keep it in step when a filter changes. Set sample for sample data. When a query returns no rows, draw nothing at all, not even a SourceNote: say in words what is missing.',
    props: sourceNoteSchema,
  },
  Breakdown: {
    description:
      "Amounts that add up to a total, such as a budget, a plan or a split. Each part has its own colour, a bar shows how the total splits, and the total updates as the user edits a part with its slider or by typing. Set readOnly to only show the split. Use it instead of separate number fields and a total you compute.",
    props: breakdownSchema,
    writable: ["items"] as const,
  },
  TrendChart: {
    description:
      "How is it changing? A measure over time as a line, the periods in time order. Optional: an earlier period dashed for comparison, a target line, a shaded expected or forecast range, a dashed forecast from forecastFrom, and markers on periods to point out, such as an unexpected value. Pass the query rows as they came back.",
    props: trendChartSchema,
  },
  Ranking: {
    description:
      'Which is biggest? Top or bottom N by a value, as bars ranked largest first, the rest summed into "Other", with each change when given previousKey. Pass the query rows as they came back: the ranking sorts, cuts and sums them itself. Bind onSelect to drill into a row.',
    props: rankingSchema,
    events: {
      onSelect: {
        description: "Sent when the user picks a row, with its label.",
        parameters: selectArgs,
      },
    },
  },
  Drivers: {
    description:
      "Why did it change? What moved a measure from one period to the next: the start figure, each driver's push up or pull down as a bar, largest first, and the end figure. Pass the start, the end and the drivers' changes from a query; the component works out what the drivers leave unexplained itself. Bind onSelect to drill into a driver.",
    props: driversSchema,
    events: {
      onSelect: {
        description: "Sent when the user picks a driver, with its label.",
        parameters: selectArgs,
      },
    },
  },
  GoalProgress: {
    description:
      "Are we on track? A figure against its target as a progress bar, with the share reached and, given the period's start and end, whether it is on pace. Pass raw numbers; the card works out the share and the pace itself.",
    props: goalProgressSchema,
  },
  DataTable: {
    description:
      "Exact values, or more than a handful of rows: a table of query rows with formatted columns the user can sort, pages, an optional Total row the table sums itself, and a CSV download. Pass the rows as they came back. Bind onRowSelect to drill into a row.",
    props: dataTableSchema,
    events: {
      onRowSelect: {
        description: "Sent when the user picks a row, with the row.",
        parameters: rowSelectArgs,
      },
    },
  },
  DataView: {
    description:
      "One dataset the user can switch between a chart and a table, with its own Chart and Table tabs. Use it when people will want both the shape and the exact values of the same rows, instead of a chart and a table side by side. Draw one DataView for the rows: never a second DataView, a DataTable or your own toggle for the other view.",
    props: dataViewSchema,
  },
} satisfies Record<string, GenerativeUIComponentDeclaration>;

/** The name of a BI component. */
export type BIComponentName = keyof typeof biDeclarations;
