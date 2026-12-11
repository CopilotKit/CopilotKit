import { z } from "zod";
import {
  listDeals,
  listMetrics,
  metricDrivers,
  metricTarget,
  queryMetric,
} from "#app/data/metrics.server.ts";
import { toolDefinition } from "#app/tools/tool-definition.ts";

/**
 * OpenAI's strict tool schemas make every field required, so the model sends
 * null (or "") for a field it leaves out. Drops those, so the queries see
 * only the fields that were given.
 */
type Given<T> = T extends readonly (infer U)[]
  ? Given<U>[]
  : T extends object
    ? { [K in keyof T as null extends T[K] ? never : K]: Given<T[K]> } & {
        [K in keyof T as null extends T[K] ? K : never]?: Given<
          Exclude<T[K], null>
        >;
      }
    : T;

function given<T>(value: T): Given<T> {
  if (Array.isArray(value)) return value.map(given) as Given<T>;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(value)) {
      if (field === null || field === "") continue;
      out[key] = given(field);
    }
    return out as Given<T>;
  }
  return value as Given<T>;
}

/** A real calendar day as "YYYY-MM-DD": not "", "2026-7-1" or "2026-02-30". */
function isDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value
  );
}

// Checked before `given` drops empty fields, so a required date can't go
// missing; the check isn't in the JSON Schema the model sees.
const day = (what: string) =>
  z
    .string()
    .refine(isDay, { message: 'Expected a real date such as "2026-07-01"' })
    .describe(`${what}, an ISO date such as "2026-07-01"`);

const Filters = z
  .object({
    region: z.string().nullish().describe("NA, EMEA, APAC or LATAM"),
    product: z.string().nullish(),
    segment: z.string().nullish().describe("Enterprise, Mid-Market or SMB"),
    channel: z
      .string()
      .nullish()
      .describe("Direct, Partner, Self-serve or Outbound SDR"),
    owner: z.string().nullish().describe("The deal owner's name"),
    line: z.string().nullish().describe("A marketing budget line"),
  })
  .describe("Only the rows with these values. Leave a dimension out for all");

const listMetricsDef = toolDefinition({
  name: "list_metrics",
  description:
    "The metrics of the warehouse: each one's name, definition, format, unit and dimensions, the dimensions' values, the dates the data covers, and today's date. Call it before your first query in a conversation.",
  inputSchema: z.object({}),
});

export const listMetricsTool = listMetricsDef.server(async () => listMetrics());

const queryMetricDef = toolDefinition({
  name: "query_metric",
  description:
    'Runs a query for one metric over a date range: one figure, or rows by period (grain) and by dimensions (groupBy). With compare, each row also has the figure of the earlier period as "previous_<metric>". Returns the rows, the query text, the source, the date range and the filters. Every figure you show must come from a result like this.',
  inputSchema: z.object({
    metric: z
      .string()
      .describe('A metric name from list_metrics, e.g. "bookings"'),
    from: day("The first day"),
    to: day("The last day, included"),
    grain: z
      .enum(["none", "day", "week", "month", "quarter", "year"])
      .nullish()
      .describe('Rows by period. Default "none": no period column'),
    groupBy: z
      .array(z.string())
      .max(2)
      .nullish()
      .describe('Dimensions to group by, e.g. ["region"]'),
    filters: Filters.nullish(),
    compare: z
      .enum(["previous_period", "previous_year"])
      .nullish()
      .describe(
        'Adds the figure of the period just before ("previous_period") or a year earlier ("previous_year")',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .nullish()
      .describe(
        "The most rows to return, largest first for grouped rows. Leave it unset for a top or bottom N: Ranking cuts the rows itself and sums the rest into Other.",
      ),
  }),
});

export const queryMetricTool = queryMetricDef.server(async (input) =>
  queryMetric(given(input)),
);

const range = z.object({ from: day("The first day"), to: day("The last day") });

const metricDriversDef = toolDefinition({
  name: "metric_drivers",
  description:
    "Why did a metric change between two periods? Returns the metric's total in each period (start, end) and, for each value of one dimension, its figure in each period and its change. Additive metrics only, such as bookings.",
  inputSchema: z.object({
    metric: z.string(),
    periodA: range.describe("The earlier period"),
    periodB: range.describe("The later period"),
    by: z
      .string()
      .describe('The dimension that explains the change, e.g. "channel"'),
    filters: Filters.nullish(),
  }),
});

export const metricDriversTool = metricDriversDef.server(async (input) =>
  metricDrivers(given(input)),
);

const metricTargetDef = toolDefinition({
  name: "metric_target",
  description:
    "The plan target of a metric for a quarter or a year, the actual so far, the period's first and last day, and the day the actual was read (asOf). For bookings and pipeline_created.",
  inputSchema: z.object({
    metric: z.string(),
    period: z.string().describe('"2026-Q4" or "2026"'),
    region: z.string().nullish(),
  }),
});

export const metricTargetTool = metricTargetDef.server(async (input) =>
  metricTarget(given(input)),
);

const listDealsDef = toolDefinition({
  name: "list_deals",
  description:
    "The individual deals won in a date range, largest first: id, close date, customer, region, product, segment, channel, owner and amount. For questions about specific deals.",
  inputSchema: z.object({
    from: day("The first day"),
    to: day("The last day"),
    filters: Filters.nullish(),
    minAmount: z
      .number()
      .nullish()
      .describe("Only deals of at least this amount, in USD"),
    limit: z.number().int().min(1).max(300).nullish().describe("Default 100"),
  }),
});

export const listDealsTool = listDealsDef.server(async (input) =>
  listDeals(given(input)),
);

export const BI_TOOLS = [
  listMetricsTool,
  queryMetricTool,
  metricDriversTool,
  metricTargetTool,
  listDealsTool,
];
