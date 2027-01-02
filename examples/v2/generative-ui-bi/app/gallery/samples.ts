/**
 * The gallery's samples: each BI component as A2UI operations with realistic
 * figures, the way the agent would send them. No model is involved.
 */
export const BI_CATALOG = "copilotkit/bi@1";

type Component = Record<string, unknown> & { id: string; component: string };

export interface Sample {
  id: string;
  name: string;
  question: string;
  components: Component[];
  data?: Record<string, unknown>;
}

const SOURCE = {
  id: "source",
  component: "SourceNote",
  source: "northwind.deals · northwind_warehouse (sample data)",
  dateRange: "1 Jul – 30 Sep 2026",
  units: "USD",
  filters: [{ label: "Region", value: "All" }],
  asOf: "2026-12-01",
  sample: true,
  query:
    "SELECT SUM(amount) AS bookings\nFROM northwind.deals\nWHERE closed_on BETWEEN '2026-07-01' AND '2026-09-30'",
};

const MONTHS_2026 = [
  ["2026-01", 3120400, 2580300],
  ["2026-02", 3290150, 2702900],
  ["2026-03", 4105800, 3390450],
  ["2026-04", 3510300, 2911200],
  ["2026-05", 3702650, 3050800],
  ["2026-06", 4380900, 3610300],
  ["2026-07", 3460200, 2950750],
  ["2026-08", 3301450, 2810900],
  ["2026-09", 4290600, 3702100],
  ["2026-10", 4012300, 3390400],
  ["2026-11", 4398750, 3605200],
] as const;

export const SAMPLES: Sample[] = [
  {
    id: "kpi",
    name: "KpiCard",
    question: "What were our bookings last quarter?",
    components: [
      {
        id: "root",
        component: "Row",
        children: ["kpi-1", "kpi-2", "kpi-3"],
        gap: 6,
      },
      {
        id: "kpi-1",
        component: "KpiCard",
        label: "Bookings",
        value: 11052250,
        previous: 10593650,
        previousLabel: "vs Q2 2026",
        format: "currency",
        period: "Q3 2026",
        sparkline: [3460200, 3301450, 4290600],
      },
      {
        id: "kpi-2",
        component: "KpiCard",
        label: "Win rate",
        numerator: 412,
        denominator: 1530,
        previous: 0.251,
        previousLabel: "vs Q2 2026",
        period: "Q3 2026",
      },
      {
        id: "kpi-3",
        component: "KpiCard",
        label: "Churn rate",
        value: 0.0142,
        previous: 0.0168,
        previousLabel: "vs Q2 2026",
        format: "percent",
        goodWhen: "down",
        period: "Q3 2026",
      },
    ],
  },
  {
    id: "trend",
    name: "TrendChart",
    question:
      "How have monthly bookings trended this year compared with last year?",
    components: [
      {
        id: "root",
        component: "TrendChart",
        title: "Monthly bookings, 2026 vs 2025",
        data: MONTHS_2026.map(([period, bookings, previous]) => ({
          period,
          bookings,
          previous_bookings: previous,
        })),
        xKey: "period",
        series: [{ key: "bookings", label: "2026" }],
        comparison: { key: "previous_bookings", label: "2025" },
        target: { value: 4000000, label: "Monthly plan" },
        markers: [{ x: "2026-08", label: "EMEA SDR cut" }],
        format: "currency",
      },
    ],
  },
  {
    id: "forecast",
    name: "TrendChart (forecast)",
    question: "What will pipeline look like through Q1?",
    components: [
      {
        id: "root",
        component: "TrendChart",
        title: "Pipeline created, with forecast",
        data: [
          { period: "2026-08", pipeline: 10.4e6, low: 10.4e6, high: 10.4e6 },
          { period: "2026-09", pipeline: 12.9e6, low: 12.9e6, high: 12.9e6 },
          { period: "2026-10", pipeline: 12.1e6, low: 12.1e6, high: 12.1e6 },
          { period: "2026-11", pipeline: 13.3e6, low: 13.3e6, high: 13.3e6 },
          { period: "2026-12", pipeline: 14.2e6, low: 13.1e6, high: 15.4e6 },
          { period: "2027-01", pipeline: 11.8e6, low: 10.2e6, high: 13.5e6 },
          { period: "2027-02", pipeline: 12.6e6, low: 10.6e6, high: 14.9e6 },
        ],
        xKey: "period",
        series: [{ key: "pipeline", label: "Pipeline created" }],
        band: { lowerKey: "low", upperKey: "high", label: "Forecast range" },
        forecastFrom: "2026-12",
        format: "currency",
      },
    ],
  },
  {
    id: "ranking",
    name: "Ranking",
    question: "What are our top 5 products by bookings this year?",
    components: [
      {
        id: "root",
        component: "Ranking",
        title: "Top products by bookings, Jan–Nov 2026",
        data: [
          {
            product: "Core Platform",
            bookings: 15904200,
            previous_bookings: 13310500,
          },
          {
            product: "Analytics",
            bookings: 8402350,
            previous_bookings: 6880100,
          },
          {
            product: "Security Suite",
            bookings: 7180900,
            previous_bookings: 6012300,
          },
          {
            product: "Integrations",
            bookings: 6290400,
            previous_bookings: 5733900,
          },
          {
            product: "Support Plus",
            bookings: 4011500,
            previous_bookings: 4202600,
          },
          { product: "Training", bookings: 610200, previous_bookings: 540800 },
          {
            product: "Marketplace",
            bookings: 402300,
            previous_bookings: 380100,
          },
        ],
        labelKey: "product",
        valueKey: "bookings",
        previousKey: "previous_bookings",
        limit: 5,
        format: "currency",
      },
    ],
  },
  {
    id: "drivers",
    name: "Drivers",
    question: "Why did EMEA bookings drop in Q3 2026 compared with Q2?",
    components: [
      {
        id: "root",
        component: "Drivers",
        title: "What moved EMEA bookings",
        metric: "EMEA bookings",
        startLabel: "Q2 2026",
        start: 3204500,
        endLabel: "Q3 2026",
        end: 2482100,
        data: [
          { channel: "Outbound SDR", change: -612300 },
          { channel: "Direct", change: -148900 },
          { channel: "Partner", change: 71250 },
          { channel: "Self-serve", change: -32450 },
        ],
        labelKey: "channel",
        changeKey: "change",
        format: "currency",
      },
    ],
  },
  {
    id: "goal",
    name: "GoalProgress",
    question: "Are we on track to hit our Q4 2026 bookings target?",
    components: [
      {
        id: "root",
        component: "GoalProgress",
        label: "Q4 2026 bookings",
        value: 8411050,
        target: 12850000,
        format: "currency",
        start: "2026-10-01",
        end: "2026-12-31",
        asOf: "2026-11-30",
        caption: "December is usually the strongest month of the quarter.",
      },
    ],
  },
  {
    id: "breakdown",
    name: "Breakdown",
    question: "How is the 2026 marketing budget split? Let me adjust it.",
    components: [
      {
        id: "root",
        component: "Breakdown",
        items: { "@path": "/items" },
        currency: "USD",
        totalLabel: "2026 marketing budget",
      },
    ],
    data: {
      items: [
        { label: "Paid search", amount: 2419200 },
        { label: "Events", amount: 2203100 },
        { label: "Content", amount: 806400 },
        { label: "Partner marketing", amount: 1008000 },
        { label: "Brand", amount: 604800 },
      ],
    },
  },
  {
    id: "table",
    name: "DataTable",
    question: "Show every deal over $100k that closed in Q3 2026.",
    components: [
      {
        id: "root",
        component: "DataTable",
        title: "Deals over $100k, Q3 2026",
        data: [
          {
            closed_on: "2026-09-29",
            customer: "Bluefield Logistics",
            region: "NA",
            product: "Core Platform",
            amount: 312450,
          },
          {
            closed_on: "2026-09-18",
            customer: "Northgate Bank",
            region: "EMEA",
            product: "Security Suite",
            amount: 248900,
          },
          {
            closed_on: "2026-08-07",
            customer: "Silverpeak Health",
            region: "NA",
            product: "Analytics",
            amount: 187300,
          },
          {
            closed_on: "2026-07-22",
            customer: "Cedarwave Energy",
            region: "APAC",
            product: "Core Platform",
            amount: 164050,
          },
          {
            closed_on: "2026-09-02",
            customer: "Atlasforge Robotics",
            region: "NA",
            product: "Integrations",
            amount: 142800,
          },
          {
            closed_on: "2026-07-15",
            customer: "Harborline Freight",
            region: "LATAM",
            product: "Core Platform",
            amount: 131600,
          },
          {
            closed_on: "2026-08-26",
            customer: "Summitmark Insurance",
            region: "EMEA",
            product: "Analytics",
            amount: 118250,
          },
          {
            closed_on: "2026-09-11",
            customer: "Riverstack Media",
            region: "NA",
            product: "Support Plus",
            amount: 104900,
          },
        ],
        columns: [
          { key: "closed_on", label: "Closed", format: "date" },
          { key: "customer", label: "Customer", format: "text" },
          { key: "region", label: "Region", format: "text" },
          { key: "product", label: "Product", format: "text" },
          { key: "amount", label: "Amount (USD)", format: "currency" },
        ],
        sortBy: { key: "amount", direction: "desc" },
        totals: true,
        pageSize: 5,
      },
    ],
  },
  {
    id: "view",
    name: "DataView",
    question: "Show bookings by region for 2026 as a chart or a table.",
    components: [
      {
        id: "root",
        component: "DataView",
        title: "Bookings by region, Jan–Nov 2026",
        data: [
          { region: "NA", bookings: 19804300 },
          { region: "EMEA", bookings: 11310450 },
          { region: "APAC", bookings: 8602100 },
          { region: "LATAM", bookings: 2682500 },
        ],
        xKey: "region",
        series: [{ key: "bookings", label: "Bookings" }],
        layout: "horizontal",
        format: "currency",
      },
    ],
  },
  {
    id: "filters",
    name: "FilterBar + SourceNote",
    question:
      "Show bookings for Q3 2026 and let me filter by period or segment.",
    components: [
      {
        id: "root",
        component: "Column",
        children: ["filters", "kpi", "source"],
        gap: 4,
      },
      {
        id: "filters",
        component: "FilterBar",
        filters: [
          {
            id: "period",
            label: "Period",
            kind: "date",
            value: "2026-Q3",
            options: [
              { label: "Q2 2026", value: "2026-Q2" },
              { label: "Q3 2026", value: "2026-Q3" },
              { label: "Jan–Nov 2026", value: "2026" },
            ],
          },
          {
            id: "segment",
            label: "Segment",
            value: "All",
            options: [
              { label: "All", value: "All" },
              { label: "Enterprise", value: "Enterprise" },
              { label: "Mid-Market", value: "Mid-Market" },
              { label: "SMB", value: "SMB" },
            ],
          },
        ],
      },
      {
        id: "kpi",
        component: "KpiCard",
        label: "Bookings",
        value: 11052250,
        previous: 10593650,
        previousLabel: "vs Q2 2026",
        format: "currency",
        period: "Q3 2026",
      },
      SOURCE,
    ],
  },
  {
    id: "chart",
    name: "Chart (standard, fixed)",
    question: "Bookings by quarter",
    components: [
      {
        id: "root",
        component: "Chart",
        title:
          "Bookings by quarter (bars start at zero, $1.5M keeps its decimal)",
        chartType: "bar",
        data: [
          { quarter: "2026-Q1", NA: 5210400, EMEA: 3021500 },
          { quarter: "2026-Q2", NA: 5604300, EMEA: 3204500 },
          { quarter: "2026-Q3", NA: 5880900, EMEA: 2482100 },
        ],
        xKey: "quarter",
        series: ["NA", "EMEA"],
        format: "currency",
        showValueLabels: true,
      },
    ],
  },
];

/** The surface id of a sample. */
export const surfaceIdOf = (sample: Sample) => `gallery-${sample.id}`;

/** A sample as A2UI operations, the way the agent sends them. */
export function operationsOf(sample: Sample) {
  const surfaceId = surfaceIdOf(sample);
  const operations: unknown[] = [
    { version: "1.0", createSurface: { surfaceId, catalogId: BI_CATALOG } },
    {
      version: "1.0",
      updateComponents: { surfaceId, components: sample.components },
    },
  ];
  if (sample.data) {
    operations.push({
      version: "1.0",
      updateDataModel: { surfaceId, path: "/", value: sample.data },
    });
  }
  return operations;
}
