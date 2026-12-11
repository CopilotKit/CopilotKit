/**
 * The semantic layer over the sample data: each metric with its
 * definition, unit and dimensions, and the queries the agent's tools run.
 * Every figure the agent shows comes from these results.
 */
import {
  BUDGET,
  CUSTOMERS,
  DATA_END,
  DATA_START,
  DEALS,
  PIPELINE,
  TODAY,
  addDays,
} from "./dataset.server";

export const SOURCE = "northwind_warehouse (sample data)";

export type Grain = "none" | "day" | "week" | "month" | "quarter" | "year";
export type Compare = "previous_period" | "previous_year";
export type Filters = Partial<Record<string, string>>;

type Row = Record<string, string | number>;

interface Fact {
  date: string;
  dims: Record<string, string>;
  /** The measures of the fact, summed by the metric's aggregate. */
  values: Record<string, number>;
}

interface Metric {
  name: string;
  label: string;
  definition: string;
  format: "currency" | "number" | "percent";
  unit: string;
  table: string;
  dateColumn: string;
  dimensions: string[];
  facts: () => Fact[];
  /** The figure of a group of facts. */
  aggregate: (facts: Fact[]) => number;
  /** The SQL expression, for the query text. */
  sql: string;
  /** Additive metrics can be split into drivers. */
  additive: boolean;
  /** The last day with data. Monthly data covers the whole last month. */
  end: string;
}

const sum = (key: string) => (facts: Fact[]) =>
  facts.reduce((total, fact) => total + (fact.values[key] ?? 0), 0);

const dealFacts = () =>
  DEALS.map((deal) => ({
    date: deal.date,
    dims: {
      region: deal.region,
      product: deal.product,
      segment: deal.segment,
      channel: deal.channel,
      owner: deal.owner,
    },
    values: { amount: deal.amount, count: 1 },
  }));

const pipelineFacts = () =>
  PIPELINE.map((record) => ({
    date: record.date,
    dims: {
      region: record.region,
      channel: record.channel,
      segment: record.segment,
    },
    values: { amount: record.amount },
  }));

const customerFacts = () =>
  CUSTOMERS.map((month) => ({
    date: month.date,
    dims: { region: month.region, segment: month.segment },
    values: {
      start: month.startCustomers,
      churned: month.churned,
      added: month.added,
      end: month.startCustomers - month.churned + month.added,
    },
  }));

const budgetFacts = () =>
  BUDGET.map((record) => ({
    date: record.date,
    dims: { line: record.line },
    values: { amount: record.amount },
  }));

const DEAL_DIMENSIONS = ["region", "product", "segment", "channel", "owner"];

/** Pipeline runs a month ahead of bookings, so it ends before the deals do. */
const PIPELINE_END = PIPELINE.reduce(
  (last, record) => (record.date > last ? record.date : last),
  DATA_START,
);

export const METRICS: Record<string, Metric> = {
  bookings: {
    name: "bookings",
    label: "Bookings",
    definition:
      "The total contract value of deals won, by the day they closed.",
    format: "currency",
    unit: "USD",
    table: "northwind.deals",
    dateColumn: "closed_on",
    dimensions: DEAL_DIMENSIONS,
    facts: dealFacts,
    aggregate: sum("amount"),
    sql: "SUM(amount)",
    additive: true,
    end: DATA_END,
  },
  deals_won: {
    name: "deals_won",
    label: "Deals won",
    definition: "The number of deals won.",
    format: "number",
    unit: "deals",
    table: "northwind.deals",
    dateColumn: "closed_on",
    dimensions: DEAL_DIMENSIONS,
    facts: dealFacts,
    aggregate: sum("count"),
    sql: "COUNT(*)",
    additive: true,
    end: DATA_END,
  },
  avg_deal_size: {
    name: "avg_deal_size",
    label: "Average deal size",
    definition: "Bookings divided by the number of deals won.",
    format: "currency",
    unit: "USD",
    table: "northwind.deals",
    dateColumn: "closed_on",
    dimensions: DEAL_DIMENSIONS,
    facts: dealFacts,
    aggregate: (facts) => {
      const count = sum("count")(facts);
      return count === 0 ? 0 : Math.round(sum("amount")(facts) / count);
    },
    sql: "SUM(amount) / COUNT(*)",
    additive: false,
    end: DATA_END,
  },
  pipeline_created: {
    name: "pipeline_created",
    label: "Pipeline created",
    definition: "The value of new opportunities, by the day they were created.",
    format: "currency",
    unit: "USD",
    table: "northwind.opportunities",
    dateColumn: "created_on",
    dimensions: ["region", "channel", "segment"],
    facts: pipelineFacts,
    aggregate: sum("amount"),
    sql: "SUM(amount)",
    additive: true,
    end: PIPELINE_END,
  },
  churn_rate: {
    name: "churn_rate",
    label: "Customer churn rate",
    definition:
      "Customers lost in the period divided by customers at the start of each month, summed over the months. A fraction: 0.02 is 2%. Monthly data.",
    format: "percent",
    unit: "fraction",
    table: "northwind.customer_months",
    dateColumn: "month",
    dimensions: ["region", "segment"],
    facts: customerFacts,
    aggregate: (facts) => {
      const start = sum("start")(facts);
      return start === 0
        ? 0
        : Math.round((sum("churned")(facts) / start) * 10000) / 10000;
    },
    sql: "SUM(churned) / SUM(start_customers)",
    additive: false,
    end: "2026-11-30",
  },
  new_customers: {
    name: "new_customers",
    label: "New customers",
    definition: "Customers added. Monthly data.",
    format: "number",
    unit: "customers",
    table: "northwind.customer_months",
    dateColumn: "month",
    dimensions: ["region", "segment"],
    facts: customerFacts,
    aggregate: sum("added"),
    sql: "SUM(added)",
    additive: true,
    end: "2026-11-30",
  },
  active_customers: {
    name: "active_customers",
    label: "Active customers",
    definition:
      "Customers at the end of the last month of the period. Monthly data.",
    format: "number",
    unit: "customers",
    table: "northwind.customer_months",
    dateColumn: "month",
    dimensions: ["region", "segment"],
    facts: customerFacts,
    aggregate: (facts) => {
      const last = facts.reduce(
        (latest, fact) => (fact.date > latest ? fact.date : latest),
        "",
      );
      return sum("end")(facts.filter((fact) => fact.date === last));
    },
    sql: "SUM(end_customers) at the last month",
    additive: false,
    end: "2026-11-30",
  },
  marketing_spend: {
    name: "marketing_spend",
    label: "Marketing budget",
    definition:
      "The planned marketing budget by line, per month. 2025 and 2026, through December 2026.",
    format: "currency",
    unit: "USD",
    table: "northwind.marketing_budget",
    dateColumn: "month",
    dimensions: ["line"],
    facts: budgetFacts,
    aggregate: sum("amount"),
    sql: "SUM(amount)",
    additive: true,
    end: "2026-12-31",
  },
};

/** A registered metric by name; never an inherited property such as "constructor". */
function metricOf(name: string): Metric | undefined {
  return Object.hasOwn(METRICS, name) ? METRICS[name] : undefined;
}

/** The dimensions a metric doesn't have, of those asked for. */
function unknownDimensions(metric: Metric, keys: string[]) {
  return keys.filter((key) => !metric.dimensions.includes(key));
}

function dimensionError(metric: Metric, unknown: string[]) {
  return {
    error: `${metric.name} has no dimension ${unknown.map((key) => `"${key}"`).join(", ")}. Its dimensions: ${metric.dimensions.join(", ")}.`,
  };
}

// ---- Periods ----

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function parts(day: string) {
  return {
    year: Number(day.slice(0, 4)),
    month: Number(day.slice(5, 7)),
    date: Number(day.slice(8, 10)),
  };
}

function lastDayOfMonth(year: number, month: number) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** The bucket a day falls in at a grain: "2026-11-03", "2026-W45", "2026-11", "2026-Q4", "2026". */
export function bucketOf(day: string, grain: Grain) {
  const { year, month } = parts(day);
  switch (grain) {
    case "day":
      return day;
    case "week": {
      // The Monday of the week.
      const date = new Date(`${day}T00:00:00Z`);
      const offset = (date.getUTCDay() + 6) % 7;
      return addDays(day, -offset);
    }
    case "month":
      return day.slice(0, 7);
    case "quarter":
      return `${year}-Q${Math.ceil(month / 3)}`;
    case "year":
      return String(year);
    default:
      return "all";
  }
}

/** A range a person reads: "Q3 2026", "Nov 2026", "2026", or "1 Jul – 30 Sep 2026". */
export function labelOf(from: string, to: string) {
  const a = parts(from);
  const b = parts(to);
  if (
    a.date === 1 &&
    b.date === lastDayOfMonth(b.year, b.month) &&
    a.year === b.year
  ) {
    if (a.month === 1 && b.month === 12) return String(a.year);
    if (a.month === b.month) return `${MONTHS[a.month - 1]} ${a.year}`;
    if ((a.month - 1) % 3 === 0 && b.month === a.month + 2) {
      return `Q${Math.ceil(a.month / 3)} ${a.year}`;
    }
  }
  const left = `${a.date} ${MONTHS[a.month - 1]}${a.year === b.year ? "" : ` ${a.year}`}`;
  return `${left} – ${b.date} ${MONTHS[b.month - 1]} ${b.year}`;
}

/** A period name ("2026-Q3", "2026-11", "2026") as its first and last day. */
export function rangeOf(
  period: string,
): { from: string; to: string } | undefined {
  let match = /^(\d{4})-Q([1-4])$/.exec(period);
  if (match) {
    const year = Number(match[1]);
    const first = (Number(match[2]) - 1) * 3 + 1;
    return {
      from: `${year}-${String(first).padStart(2, "0")}-01`,
      to: `${year}-${String(first + 2).padStart(2, "0")}-${lastDayOfMonth(year, first + 2)}`,
    };
  }
  match = /^(\d{4})-(\d{2})$/.exec(period);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    return {
      from: `${period}-01`,
      to: `${period}-${lastDayOfMonth(year, month)}`,
    };
  }
  match = /^(\d{4})$/.exec(period);
  if (match) return { from: `${period}-01-01`, to: `${period}-12-31` };
  return undefined;
}

/** Every bucket of a range at a grain, in order, with or without data. */
function bucketsOf(from: string, to: string, grain: Grain) {
  const buckets: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const bucket = bucketOf(day, grain);
    if (buckets[buckets.length - 1] !== bucket) buckets.push(bucket);
  }
  return buckets;
}

function daysBetween(from: string, to: string) {
  return Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
      86400000,
  );
}

/** The period compared with: the one just before, of the same length, or the same one a year earlier. */
export function compareRange(from: string, to: string, compare: Compare) {
  if (compare === "previous_year") {
    const shift = (day: string) => {
      const { year, month, date } = parts(day);
      const last = lastDayOfMonth(year - 1, month);
      return `${year - 1}-${String(month).padStart(2, "0")}-${String(Math.min(date, last)).padStart(2, "0")}`;
    };
    return { from: shift(from), to: shift(to) };
  }
  // A whole month, quarter or year compares with the one before it.
  const a = parts(from);
  const b = parts(to);
  if (a.date === 1 && b.date === lastDayOfMonth(b.year, b.month)) {
    const months = (b.year - a.year) * 12 + (b.month - a.month) + 1;
    const start = new Date(Date.UTC(a.year, a.month - 1 - months, 1));
    const end = new Date(Date.UTC(a.year, a.month - 1, 0));
    return {
      from: start.toISOString().slice(0, 10),
      to: end.toISOString().slice(0, 10),
    };
  }
  const length = daysBetween(from, to);
  return { from: addDays(from, -length - 1), to: addDays(from, -1) };
}

// ---- Queries ----

export interface QueryInput {
  metric: string;
  from: string;
  to: string;
  grain?: Grain;
  groupBy?: string[];
  filters?: Filters;
  compare?: Compare;
  limit?: number;
}

function matches(fact: Fact, filters: Filters | undefined) {
  if (!filters) return true;
  return Object.entries(filters).every(
    ([key, value]) =>
      value === undefined ||
      value === "" ||
      value === "All" ||
      fact.dims[key] === value,
  );
}

function groups(facts: Fact[], grain: Grain, groupBy: string[]) {
  const map = new Map<
    string,
    { bucket: string; dims: Record<string, string>; facts: Fact[] }
  >();
  for (const fact of facts) {
    const bucket = bucketOf(fact.date, grain);
    const dims = Object.fromEntries(
      groupBy.map((key) => [key, fact.dims[key] ?? ""]),
    );
    const key = JSON.stringify([bucket, dims]);
    const entry = map.get(key) ?? { bucket, dims, facts: [] };
    entry.facts.push(fact);
    map.set(key, entry);
  }
  return [...map.values()];
}

function sqlOf(
  metric: Metric,
  input: QueryInput,
  grain: Grain,
  groupBy: string[],
) {
  const select: string[] = [];
  if (grain !== "none")
    select.push(`date_trunc('${grain}', ${metric.dateColumn}) AS period`);
  select.push(...groupBy);
  select.push(`${metric.sql} AS ${metric.name}`);
  const where = [
    `${metric.dateColumn} BETWEEN '${input.from}' AND '${input.to}'`,
  ];
  for (const [key, value] of Object.entries(input.filters ?? {})) {
    if (value && value !== "All") where.push(`${key} = '${value}'`);
  }
  const group =
    select.length > 1
      ? `\nGROUP BY ${select
          .slice(0, -1)
          .map((_, index) => index + 1)
          .join(", ")}`
      : "";
  const order =
    grain !== "none"
      ? "\nORDER BY 1"
      : groupBy.length
        ? `\nORDER BY ${metric.name} DESC`
        : "";
  return `SELECT ${select.join(", ")}\nFROM ${metric.table}\nWHERE ${where.join("\n  AND ")}${group}${order}`;
}

function run(
  metric: Metric,
  from: string,
  to: string,
  grain: Grain,
  groupBy: string[],
  filters?: Filters,
) {
  const facts = metric
    .facts()
    .filter(
      (fact) => fact.date >= from && fact.date <= to && matches(fact, filters),
    );
  return groups(facts, grain, groupBy)
    .map((group) => ({ ...group, value: metric.aggregate(group.facts) }))
    .sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0));
}

export function queryMetric(input: QueryInput) {
  const metric = metricOf(input.metric);
  if (!metric) {
    return {
      error: `Unknown metric "${input.metric}". Call list_metrics for the metrics.`,
    };
  }
  const grain = input.grain ?? "none";
  const groupBy = (input.groupBy ?? []).filter(Boolean);
  const unknown = unknownDimensions(metric, [
    ...groupBy,
    ...Object.keys(input.filters ?? {}),
  ]);
  if (unknown.length > 0) return dimensionError(metric, unknown);
  const current = run(
    metric,
    input.from,
    input.to,
    grain,
    groupBy,
    input.filters,
  );
  const base = {
    metric: metric.name,
    label: metric.label,
    format: metric.format,
    unit: metric.unit,
    ...(metric.format === "currency" ? { currency: "USD" } : {}),
    source: `${metric.table} · ${SOURCE}`,
    sample: true,
    from: input.from,
    to: input.to,
    dateRange: labelOf(input.from, input.to),
    filters: input.filters ?? {},
    grain,
    groupBy,
    asOf: TODAY,
    // The range runs past the data: the figures stop at this day.
    ...(input.to > metric.end ? { lastDay: metric.end } : {}),
    query: sqlOf(metric, input, grain, groupBy),
  };
  if (current.length === 0) {
    return {
      ...base,
      rows: [],
      note: `No data for ${base.dateRange}${Object.keys(input.filters ?? {}).length ? " with these filters" : ""}. The data covers ${DATA_START} to ${metric.end}.`,
    };
  }
  let previousByKey: Map<string, number> | undefined;
  let comparison: { from: string; to: string; label: string } | undefined;
  if (input.compare) {
    const range = compareRange(input.from, input.to, input.compare);
    comparison = { ...range, label: labelOf(range.from, range.to) };
    const previous = run(
      metric,
      range.from,
      range.to,
      grain,
      groupBy,
      input.filters,
    );
    // Buckets line up by their place in their range, with or without data,
    // so a missing day moves no later pair; groups by their dimension values.
    const buckets = bucketsOf(range.from, range.to, grain);
    const currentBuckets = bucketsOf(input.from, input.to, grain);
    previousByKey = new Map();
    for (const row of previous) {
      const bucket = currentBuckets[buckets.indexOf(row.bucket)];
      if (bucket === undefined) continue;
      previousByKey.set(JSON.stringify([bucket, row.dims]), row.value);
    }
  }
  let rows: Row[] = current.map((group) => {
    const row: Row = {};
    if (grain !== "none") row.period = group.bucket;
    Object.assign(row, group.dims);
    row[metric.name] = group.value;
    if (previousByKey) {
      const previous = previousByKey.get(
        JSON.stringify([group.bucket, group.dims]),
      );
      if (previous !== undefined) row[`previous_${metric.name}`] = previous;
    }
    return row;
  });
  if (grain === "none" && groupBy.length > 0) {
    rows.sort(
      (a, b) => (b[metric.name] as number) - (a[metric.name] as number),
    );
  }
  const total = rows.length;
  if (input.limit && input.limit > 0) rows = rows.slice(0, input.limit);
  return {
    ...base,
    ...(comparison ? { comparedWith: comparison } : {}),
    rows,
    ...(total > rows.length ? { rowsNotShown: total - rows.length } : {}),
  };
}

// ---- Drivers ----

export interface DriversInput {
  metric: string;
  periodA: { from: string; to: string };
  periodB: { from: string; to: string };
  by: string;
  filters?: Filters;
}

export function metricDrivers(input: DriversInput) {
  const metric = metricOf(input.metric);
  if (!metric) return { error: `Unknown metric "${input.metric}".` };
  if (!metric.additive) {
    return {
      error: `${metric.name} is a ratio, so it cannot be split into drivers. Use an additive metric such as bookings.`,
    };
  }
  // A filter on a dimension the metric doesn't have would drop every fact
  // and look like a real zero.
  const unknown = unknownDimensions(metric, [
    input.by,
    ...Object.keys(input.filters ?? {}),
  ]);
  if (unknown.length > 0) return dimensionError(metric, unknown);
  const total = (from: string, to: string) =>
    run(metric, from, to, "none", [], input.filters)[0]?.value ?? 0;
  const byDim = (from: string, to: string) =>
    new Map(
      run(metric, from, to, "none", [input.by], input.filters).map((row) => [
        row.dims[input.by],
        row.value,
      ]),
    );
  const a = byDim(input.periodA.from, input.periodA.to);
  const b = byDim(input.periodB.from, input.periodB.to);
  const names = [...new Set([...a.keys(), ...b.keys()])];
  const rows = names
    .map((name) => ({
      [input.by]: name,
      start: a.get(name) ?? 0,
      end: b.get(name) ?? 0,
      change: (b.get(name) ?? 0) - (a.get(name) ?? 0),
    }))
    .sort((x, y) => Math.abs(y.change) - Math.abs(x.change));
  const startLabel = labelOf(input.periodA.from, input.periodA.to);
  const endLabel = labelOf(input.periodB.from, input.periodB.to);
  const filters = Object.entries(input.filters ?? {}).filter(
    ([, value]) => value && value !== "All",
  );
  const where = (from: string, to: string) =>
    [
      `${metric.dateColumn} BETWEEN '${from}' AND '${to}'`,
      ...filters.map(([key, value]) => `${key} = '${value}'`),
    ].join(" AND ");
  return {
    metric: metric.name,
    label: metric.label,
    format: metric.format,
    unit: metric.unit,
    ...(metric.format === "currency" ? { currency: "USD" } : {}),
    by: input.by,
    startLabel,
    endLabel,
    start: total(input.periodA.from, input.periodA.to),
    end: total(input.periodB.from, input.periodB.to),
    filters: input.filters ?? {},
    source: `${metric.table} · ${SOURCE}`,
    sample: true,
    asOf: TODAY,
    query: `WITH a AS (SELECT ${input.by}, ${metric.sql} AS v FROM ${metric.table} WHERE ${where(input.periodA.from, input.periodA.to)} GROUP BY 1),\n     b AS (SELECT ${input.by}, ${metric.sql} AS v FROM ${metric.table} WHERE ${where(input.periodB.from, input.periodB.to)} GROUP BY 1)\nSELECT ${input.by}, a.v AS start, b.v AS end, b.v - a.v AS change\nFROM a FULL JOIN b USING (${input.by})\nORDER BY ABS(change) DESC`,
    rows,
  };
}

// ---- Targets ----

function roundTo(value: number, step: number) {
  return Math.round(value / step) * step;
}

export function metricTarget(input: {
  metric: string;
  period: string;
  region?: string;
}) {
  const metric = metricOf(input.metric);
  if (
    !metric ||
    (metric.name !== "bookings" && metric.name !== "pipeline_created")
  ) {
    return { error: "Targets exist for bookings and pipeline_created only." };
  }
  const range = rangeOf(input.period);
  if (!range || !/Q[1-4]$|^\d{4}$/.test(input.period)) {
    return {
      error: 'Targets are set per quarter ("2026-Q4") or year ("2026").',
    };
  }
  const filters = input.region ? { region: input.region } : undefined;
  const region = input.region ? ` AND region = '${input.region}'` : "";
  // The plan: the same period a year earlier, plus 22%.
  const last = compareRange(range.from, range.to, "previous_year");
  const base =
    run(metric, last.from, last.to, "none", [], filters)[0]?.value ?? 0;
  const target = roundTo(base * 1.22, 50000);
  const until = range.to < metric.end ? range.to : metric.end;
  const actual =
    until < range.from
      ? 0
      : (run(metric, range.from, until, "none", [], filters)[0]?.value ?? 0);
  return {
    metric: metric.name,
    label: metric.label,
    format: metric.format,
    currency: "USD",
    period: input.period,
    periodLabel: labelOf(range.from, range.to),
    start: range.from,
    end: range.to,
    asOf: until,
    target,
    actual,
    filters: filters ?? {},
    source: `${metric.table} · ${SOURCE}`,
    sample: true,
    // How the target was set, and the actual up to the last day of data.
    query: `-- The target: ${metric.label} in ${labelOf(last.from, last.to)} plus 22%, rounded to $50,000. The actual: up to ${until}.\nWITH plan AS (\n  SELECT ROUND(${metric.sql} * 1.22 / 50000) * 50000 AS target\n  FROM ${metric.table}\n  WHERE ${metric.dateColumn} BETWEEN '${last.from}' AND '${last.to}'${region}\n)\nSELECT plan.target, ${metric.sql} AS actual\nFROM plan, ${metric.table}\nWHERE ${metric.dateColumn} BETWEEN '${range.from}' AND '${until}'${region}\nGROUP BY plan.target`,
  };
}

// ---- Deals ----

export function listDeals(input: {
  from: string;
  to: string;
  filters?: Filters;
  minAmount?: number;
  limit?: number;
}) {
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 300);
  const all = DEALS.filter(
    (deal) =>
      deal.date >= input.from &&
      deal.date <= input.to &&
      (input.minAmount === undefined || deal.amount >= input.minAmount) &&
      Object.entries(input.filters ?? {}).every(
        ([key, value]) =>
          !value ||
          value === "All" ||
          (deal as unknown as Record<string, string>)[key] === value,
      ),
  ).sort((a, b) => b.amount - a.amount);
  const where = [
    `closed_on BETWEEN '${input.from}' AND '${input.to}'`,
    ...(input.minAmount !== undefined ? [`amount >= ${input.minAmount}`] : []),
    ...Object.entries(input.filters ?? {})
      .filter(([, value]) => value && value !== "All")
      .map(([key, value]) => `${key} = '${value}'`),
  ];
  return {
    source: `northwind.deals · ${SOURCE}`,
    sample: true,
    dateRange: labelOf(input.from, input.to),
    asOf: TODAY,
    query: `SELECT id, closed_on, customer, region, product, segment, channel, owner, amount\nFROM northwind.deals\nWHERE ${where.join("\n  AND ")}\nORDER BY amount DESC\nLIMIT ${limit}`,
    total: all.length,
    rows: all.slice(0, limit).map((deal) => ({
      id: deal.id,
      closed_on: deal.date,
      customer: deal.customer,
      region: deal.region,
      product: deal.product,
      segment: deal.segment,
      channel: deal.channel,
      owner: deal.owner,
      amount: deal.amount,
    })),
  };
}

export function listMetrics() {
  return {
    today: TODAY,
    dataCovers: { from: DATA_START, to: DATA_END },
    sample: true,
    metrics: Object.values(METRICS).map((metric) => ({
      name: metric.name,
      label: metric.label,
      definition: metric.definition,
      format: metric.format,
      unit: metric.unit,
      dimensions: metric.dimensions,
      additive: metric.additive,
      lastDay: metric.end,
    })),
    dimensionValues: {
      region: ["NA", "EMEA", "APAC", "LATAM"],
      product: [
        "Core Platform",
        "Analytics",
        "Security Suite",
        "Integrations",
        "Support Plus",
      ],
      segment: ["Enterprise", "Mid-Market", "SMB"],
      channel: ["Direct", "Partner", "Self-serve", "Outbound SDR"],
      line: ["Paid search", "Events", "Content", "Partner marketing", "Brand"],
    },
    targets:
      "metric_target has quarterly and yearly targets for bookings and pipeline_created.",
  };
}
