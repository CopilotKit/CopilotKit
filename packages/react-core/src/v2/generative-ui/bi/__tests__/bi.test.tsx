import { describe, expect, it } from "vitest";
import { act, fireEvent, within } from "@testing-library/react";
import {
  BI_CATALOG_ID,
  GenerativeUIError,
  biDeclarations,
  makeFormatter,
} from "@copilotkit/shared/generative-ui";
import { SURFACE_ID, renderSurface } from "../../standard/__tests__/render";
import { valueDomain } from "../../standard/Chart";
import { biUI } from "../index";
import { toCsv, totalsOf, columnsOf } from "../DataTable";
import { driversOf } from "../Drivers";
import { goalFigures } from "../GoalProgress";
import { kpiFigures } from "../KpiCard";
import { rankItems } from "../Ranking";
import { groupedBy } from "../parts";
import { chartRows, inTimeOrder, isolatedDot } from "../TrendChart";

const render = (
  ...args: Parameters<typeof renderSurface> extends [unknown, ...infer Rest]
    ? Rest
    : never
) => renderSurface(biUI, ...args);

const bi = (name: string) =>
  document.querySelector(`[data-bi="${name}"]`) as HTMLElement;

describe("biUI", () => {
  it("is the standard catalog plus the ten BI components, each described", () => {
    expect(biUI.id).toBe(BI_CATALOG_ID);
    const names = Object.keys(biDeclarations);
    expect(names).toEqual([
      "KpiCard",
      "FilterBar",
      "SourceNote",
      "Breakdown",
      "TrendChart",
      "Ranking",
      "Drivers",
      "GoalProgress",
      "DataTable",
      "DataView",
    ]);
    for (const name of [...names, "Chart", "Table", "Column", "Text"]) {
      expect(biUI.manifestComponents[name]?.description).toMatch(/\S/);
    }
    expect(biUI.manifestComponents.FilterBar.events).toHaveProperty("onChange");
    expect(biUI.manifestComponents.Ranking.events).toHaveProperty("onSelect");
  });
});

describe("KpiCard", () => {
  it("writes the figure short and works out the change itself", async () => {
    render([
      {
        id: "root",
        component: "KpiCard",
        label: "Bookings",
        value: 23052500,
        previous: 20934500,
        previousLabel: "vs Q2 2026",
        period: "Q3 2026",
        format: "currency",
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const card = bi("KpiCard");
    expect(card.textContent).toContain("$23.1M");
    expect(card.textContent).toContain("$23,052,500");
    expect(card.textContent).toContain("+10.1%");
    expect(card.textContent).toContain("vs Q2 2026 · +$2.1M");
    expect(
      card.querySelector("[data-bi-change]")?.getAttribute("data-bi-change"),
    ).toBe("positive");
  });

  it("adds up rows itself, so a total is never the model's arithmetic", () => {
    const data = [
      { month: "2026-07", revenue: 100, lastYear: 80 },
      { month: "2026-08", revenue: 150, lastYear: 100 },
      { month: "2026-09", revenue: 250, lastYear: 220 },
    ];
    expect(
      kpiFigures({ data, valueKey: "revenue", previousKey: "lastYear" }),
    ).toMatchObject({ value: 500, changeText: "+25%" });
    // A cost per lead across rows: the sum of spend over the sum of leads.
    expect(
      kpiFigures({
        data: [
          { spend: 300, leads: 10 },
          { spend: 100, leads: 30 },
        ],
        numeratorKey: "spend",
        denominatorKey: "leads",
        format: "currency",
        currency: "USD",
      }),
    ).toMatchObject({ value: 10, short: "$10.00", counts: "400 of 40" });
    expect(
      kpiFigures({ data, valueKey: "revenue", aggregate: "last" }),
    ).toMatchObject({ value: 250 });
    expect(
      kpiFigures({ data, valueKey: "revenue", aggregate: "average" }),
    ).toMatchObject({ value: 500 / 3 });
    const v = render([
      {
        id: "root",
        component: "KpiCard",
        label: "Revenue",
        data,
        valueKey: "revenue",
      },
    ]);
    expect(v.container.querySelector("[data-bi-sparkline]")).not.toBeNull();
    expect(v.container.textContent).toContain("500");
  });

  it("colours a rise red when down is good, and gives a rate's change in points", () => {
    expect(
      kpiFigures({ value: 0.031, previous: 0.024, format: "percent" }),
    ).toMatchObject({
      short: "3.1%",
      changeText: "+0.7 pts",
    });
    const rate = kpiFigures({
      label: "Win rate",
      numerator: 27,
      denominator: 100,
    });
    expect(rate).toMatchObject({ short: "27%", counts: "27 of 100" });
    const churn = render([
      {
        id: "root",
        component: "KpiCard",
        label: "Churn",
        value: 0.031,
        previous: 0.024,
        format: "percent",
        goodWhen: "down",
        sparkline: [0.02, 0.022, 0.024, 0.031],
      },
    ]);
    expect(
      churn.container
        .querySelector("[data-bi-change]")
        ?.getAttribute("data-bi-change"),
    ).toBe("negative");
    expect(churn.container.querySelector("[data-bi-sparkline]")).not.toBeNull();
  });
});

describe("FilterBar", () => {
  it("shows each filter's value and sends every value when one changes", async () => {
    const v = render([
      {
        id: "root",
        component: "FilterBar",
        filters: [
          {
            id: "period",
            label: "Period",
            kind: "date",
            value: "7d",
            options: [
              { label: "Last 7 days", value: "7d" },
              { label: "Last 30 days", value: "30d" },
            ],
          },
          {
            id: "region",
            label: "Region",
            value: "all",
            options: [
              { label: "All", value: "all" },
              { label: "EMEA", value: "emea" },
            ],
          },
        ],
        onChange: { event: { name: "filter" } },
      },
    ]);
    const period = (await v.findByLabelText("Period")) as HTMLSelectElement;
    expect(period.value).toBe("7d");
    fireEvent.change(period, { target: { value: "30d" } });
    expect(period.value).toBe("30d");
    const event = v.forwardEvent.mock.calls[0][0];
    expect(event.name).toBe("filter");
    expect(event.context).toMatchObject({
      filter: "period",
      value: "30d",
      label: "Last 30 days",
      filters: { period: "30d", region: "all" },
    });
  });
});

describe("SourceNote", () => {
  it("names the source, dates, units and filters, marks sample data and shows the query", async () => {
    const v = render([
      {
        id: "root",
        component: "SourceNote",
        source: "revops.bookings",
        dateRange: "1 Jul – 30 Sep 2026",
        units: "USD",
        filters: [{ label: "Region", value: "EMEA" }],
        sample: true,
        query: "SELECT SUM(amount) FROM bookings WHERE region = 'EMEA'",
      },
    ]);
    await v.findByText(/revops\.bookings/);
    const note = bi("SourceNote");
    expect(note.textContent).toContain("1 Jul – 30 Sep 2026");
    expect(note.textContent).toContain("Region: EMEA");
    expect(note.querySelector("[data-bi-sample]")).not.toBeNull();
    expect(note.querySelector("[data-bi-query]")?.textContent).toContain(
      "SELECT SUM(amount)",
    );
  });
});

describe("Breakdown", () => {
  it("sums the parts and writes the user's edit to the data model", async () => {
    const v = render(
      [
        {
          id: "root",
          component: "Breakdown",
          items: { "@path": "/items" },
          currency: "USD",
          totalLabel: "Marketing budget",
        },
      ],
      {
        items: [
          { label: "Events", amount: 40000 },
          { label: "Paid search", amount: 60000 },
        ],
      },
    );
    await v.findByText("Marketing budget");
    expect(bi("Breakdown").querySelector("[data-bi-total]")?.textContent).toBe(
      "$100,000",
    );
    fireEvent.change(v.getByRole("spinbutton", { name: "Events" }), {
      target: { value: "50000" },
    });
    expect(v.dataAt("/items")).toEqual([
      { label: "Events", amount: 50000 },
      { label: "Paid search", amount: 60000 },
    ]);
    expect(bi("Breakdown").querySelector("[data-bi-total]")?.textContent).toBe(
      "$110,000",
    );
  });

  it("takes query rows as they came back, and an edit keeps the row's fields", async () => {
    const v = render(
      [
        {
          id: "root",
          component: "Breakdown",
          items: { "@path": "/rows" },
          labelKey: "line",
          amountKey: "marketing_spend",
          currency: "USD",
        },
      ],
      {
        rows: [
          { line: "Paid search", marketing_spend: 2385900 },
          { line: "Events", marketing_spend: 1915900 },
        ],
      },
    );
    await v.findByText("Paid search");
    expect(bi("Breakdown").querySelector("[data-bi-total]")?.textContent).toBe(
      "$4,301,800",
    );
    fireEvent.change(v.getByRole("spinbutton", { name: "Events" }), {
      target: { value: "2000000" },
    });
    expect(v.dataAt("/rows")).toEqual([
      { line: "Paid search", marketing_spend: 2385900 },
      { line: "Events", marketing_spend: 2000000 },
    ]);
  });

  it("only shows the split when readOnly", async () => {
    const v = render([
      {
        id: "root",
        component: "Breakdown",
        readOnly: true,
        items: [
          { label: "Enterprise", amount: 3 },
          { label: "SMB", amount: 1 },
        ],
      },
    ]);
    await v.findByText("Enterprise");
    expect(v.queryByRole("spinbutton")).toBeNull();
    expect(bi("Breakdown").textContent).toContain("75%");
  });
});

describe("TrendChart", () => {
  const rows = [
    { month: "2026-03-01", bookings: 300, lastYear: 250, low: 280, high: 320 },
    { month: "2026-01-01", bookings: 100, lastYear: 90, low: 90, high: 110 },
    { month: "2026-02-01", bookings: 200, lastYear: 150, low: 190, high: 210 },
  ];

  it("puts the periods in time order and splits the line at the forecast", () => {
    const ordered = inTimeOrder(rows, "month");
    expect(ordered.map((row) => row.month)).toEqual([
      "2026-01-01",
      "2026-02-01",
      "2026-03-01",
    ]);
    const lines = [{ key: "bookings", label: "Bookings", color: "x" }];
    const drawn = chartRows(
      {
        xKey: "month",
        forecastFrom: "2026-03-01",
        band: { lowerKey: "low", upperKey: "high" },
      },
      ordered,
      lines,
    );
    expect(drawn.map((row) => row["bookings::actual"])).toEqual([
      100,
      200,
      undefined,
    ]);
    expect(drawn.map((row) => row["bookings::forecast"])).toEqual([
      undefined,
      200,
      300,
    ]);
    expect(drawn[0]["::band"]).toEqual([90, 110]);
  });

  it("keeps the given order when the periods are not days", () => {
    const quarters = [{ q: "Q2" }, { q: "Q1" }];
    expect(inTimeOrder(quarters, "q")).toBe(quarters);
  });

  it("gives screen readers the values as a table", async () => {
    const v = render([
      {
        id: "root",
        component: "TrendChart",
        title: "Bookings",
        data: rows,
        xKey: "month",
        series: [{ key: "bookings", label: "Bookings" }],
        comparison: { key: "lastYear", label: "Last year" },
        format: "currency",
      },
    ]);
    await v.findByText("Bookings", { selector: "figcaption *" });
    const table = bi("TrendChart").querySelector("table")!;
    const cells = within(table)
      .getAllByRole("rowheader")
      .map((cell) => cell.textContent);
    expect(cells).toEqual(["2026-01-01", "2026-02-01", "2026-03-01"]);
    expect(table.textContent).toContain("Last year");
    expect(table.textContent).toContain("$300");
  });
});

describe("Ranking", () => {
  const data = [
    { product: "Analytics", revenue: 120, last: 100 },
    { product: "Storage", revenue: 300, last: 330 },
    { product: "Compute", revenue: 200, last: 150 },
    { product: "Support", revenue: 50, last: 40 },
    { product: "Edge", revenue: 30, last: 20 },
  ];

  it("ranks largest first, sums the rest into Other and works out each change", async () => {
    expect(
      rankItems({
        data,
        labelKey: "product",
        valueKey: "revenue",
        previousKey: "last",
        limit: 3,
      }),
    ).toEqual([
      { label: "Storage", value: 300, previous: 330 },
      { label: "Compute", value: 200, previous: 150 },
      { label: "Analytics", value: 120, previous: 100 },
      { label: "Other (2)", value: 80, previous: 60, other: true },
    ]);
    const v = render([
      {
        id: "root",
        component: "Ranking",
        title: "Top products",
        data,
        labelKey: "product",
        valueKey: "revenue",
        previousKey: "last",
        limit: 3,
        onSelect: { event: { name: "drill" } },
      },
    ]);
    await v.findByText("Top products");
    const labels = [
      ...bi("Ranking").querySelectorAll("[data-bi-rank-label]"),
    ].map((node) => node.textContent);
    expect(labels).toEqual(["Storage", "Compute", "Analytics", "Other (2)"]);
    expect(bi("Ranking").textContent).toContain("−9.1%");
    fireEvent.click(v.getByRole("button", { name: /Compute/ }));
    expect(v.forwardEvent.mock.calls[0][0].context).toMatchObject({
      label: "Compute",
    });
  });

  it('ranks smallest first for "bottom" and leaves out rows without a number', () => {
    const items = rankItems({
      data: [...data, { product: "Beta", revenue: null }],
      labelKey: "product",
      valueKey: "revenue",
      order: "bottom",
      showOther: false,
      limit: 2,
    });
    expect(items.map((item) => item.label)).toEqual(["Edge", "Support"]);
  });
});

describe("Drivers", () => {
  it("orders the drivers by size and shows what they leave unexplained", async () => {
    const props = {
      metric: "Bookings",
      startLabel: "Q2",
      start: 1000,
      endLabel: "Q3",
      end: 900,
      data: [
        { region: "NA", change: 40 },
        { region: "EMEA", change: -150 },
        { region: "APAC", change: 20 },
      ],
      labelKey: "region",
      changeKey: "change",
    };
    expect(driversOf(props)).toEqual([
      { label: "EMEA", change: -150 },
      { label: "NA", change: 40 },
      { label: "APAC", change: 20 },
      { label: "Everything else", change: -10, rest: true },
    ]);
    expect(driversOf({ ...props, end: 910 }).map((d) => d.label)).not.toContain(
      "Everything else",
    );
    const v = render([
      { id: "root", component: "Drivers", ...props, format: "currency" },
    ]);
    await v.findByText("EMEA");
    expect(
      bi("Drivers").querySelector('[data-bi-driver="negative"]')?.textContent,
    ).toContain("−$150");
    expect(bi("Drivers").textContent).toContain("−10%");
  });
});

describe("GoalProgress", () => {
  const quarter = {
    start: "2026-10-01",
    end: "2026-12-31",
    asOf: "2026-11-15",
  };

  it("works out the share and the pace", async () => {
    const goal = goalFigures({
      value: 6_000_000,
      target: 10_000_000,
      ...quarter,
    });
    expect(goal.share).toBeCloseTo(0.6);
    expect(goal.elapsed).toBeCloseTo(46 / 92);
    expect(goal.projected).toBeCloseTo(12_000_000);
    expect(goal.status).toEqual({ text: "On pace", tone: "positive" });
    expect(
      goalFigures({ value: 3_000_000, target: 10_000_000, ...quarter }).status,
    ).toEqual({
      text: "Behind pace",
      tone: "negative",
    });
    expect(goalFigures({ value: 11, target: 10 }).status?.text).toBe(
      "Target reached",
    );
    expect(
      goalFigures({ value: 7, target: 10, goodWhen: "down", ...quarter })
        .status,
    ).toEqual({ text: "Over pace", tone: "negative" });
    const v = render([
      {
        id: "root",
        component: "GoalProgress",
        label: "Q4 bookings",
        value: 6_000_000,
        target: 10_000_000,
        format: "currency",
        ...quarter,
      },
    ]);
    await v.findByText("Q4 bookings");
    expect(bi("GoalProgress").textContent).toContain("$6M");
    expect(bi("GoalProgress").textContent).toContain("60%");
    expect(bi("GoalProgress").textContent).toContain("On pace");
    expect(
      bi("GoalProgress").querySelector("[data-bi-projected]")?.textContent,
    ).toContain("$12M");
  });
});

describe("DataTable", () => {
  const data = [
    { account: "Globex", amount: 120000, closed: "2026-11-03", stage: "Won" },
    { account: "Initech", amount: 80000, closed: "2026-10-21", stage: "Won" },
    { account: "Umbrella", amount: 250000, closed: "2026-11-20", stage: "Won" },
  ];
  const columns = [
    { key: "account", label: "Account" },
    { key: "amount", label: "Amount (USD)", format: "currency" as const },
    { key: "closed", label: "Closed", format: "date" as const },
  ];

  it("formats, sorts by a clicked header, sums a Total row and pages", async () => {
    const v = render([
      {
        id: "root",
        component: "DataTable",
        title: "Deals",
        data,
        columns,
        sortBy: { key: "amount" },
        totals: true,
        pageSize: 2,
        onRowSelect: { event: { name: "open_deal" } },
      },
    ]);
    await v.findByText("Deals");
    const accounts = () =>
      [...bi("DataTable").querySelectorAll("[data-bi-row] td:first-child")].map(
        (cell) => cell.textContent,
      );
    expect(accounts()).toEqual(["Umbrella", "Globex"]);
    expect(
      bi("DataTable").querySelector("[data-bi-total]")?.textContent,
    ).toContain("$450,000");
    fireEvent.click(v.getByRole("button", { name: "Next" }));
    expect(accounts()).toEqual(["Initech"]);
    // A new sort starts again from the first page.
    fireEvent.click(v.getByRole("button", { name: /Account/ }));
    expect(accounts()).toEqual(["Umbrella", "Initech"]);
    fireEvent.click(v.getByRole("button", { name: "Next" }));
    expect(accounts()).toEqual(["Globex"]);
    fireEvent.click(v.getByRole("button", { name: "Previous" }));
    fireEvent.click(v.getByText("Umbrella"));
    expect(v.forwardEvent.mock.calls[0][0].context).toMatchObject({
      row: { account: "Umbrella" },
    });
  });

  it("defaults the columns to the fields of the rows and writes raw CSV", () => {
    const cols = columnsOf({}, data);
    expect(cols.map((column) => [column.key, column.format])).toEqual([
      ["account", "text"],
      ["amount", "number"],
      ["closed", "text"],
      ["stage", "text"],
    ]);
    expect(totalsOf(data, cols)).toEqual({ amount: 450000 });
    expect(
      toCsv([{ account: 'Acme, "Inc"', amount: 5 }], cols.slice(0, 2)),
    ).toBe('account,amount\n"Acme, ""Inc""",5');
  });
});

describe("DataView", () => {
  it("switches the same rows between the chart and the table", async () => {
    const v = render([
      {
        id: "root",
        component: "DataView",
        title: "Bookings by region",
        data: [
          { region: "NA", bookings: 5_000_000 },
          { region: "EMEA", bookings: 3_000_000 },
        ],
        xKey: "region",
        series: ["bookings"],
        format: "currency",
      },
    ]);
    await v.findByText("Bookings by region");
    expect(bi("DataView").querySelector('[data-bi="DataTable"]')).toBeNull();
    fireEvent.click(v.getByRole("tab", { name: "Table" }));
    const table = bi("DataView").querySelector('[data-bi="DataTable"]')!;
    expect(table.textContent).toContain("$5,000,000");
    expect(
      v.getByRole("tab", { name: "Table" }).getAttribute("aria-selected"),
    ).toBe("true");
  });
});

describe("seriesKey", () => {
  // As a query grouped by month and region returns them.
  const long = [
    { period: "2026-01", region: "NA", bookings: 100 },
    { period: "2026-01", region: "EMEA", bookings: 80 },
    { period: "2026-02", region: "NA", bookings: 120 },
    { period: "2026-02", region: "EMEA", bookings: 90 },
    { period: "2026-02", region: "EMEA", bookings: 10 },
    { period: "2026-03", region: "U.S. Gov", bookings: 5 },
  ];

  it("makes rows by period and group into one series per group", () => {
    const grouped = groupedBy({
      data: long,
      xKey: "period",
      seriesKey: "region",
      series: ["bookings"],
    });
    expect(grouped.series).toEqual([
      { key: "group:0", label: "NA" },
      { key: "group:1", label: "EMEA" },
      { key: "group:2", label: "U.S. Gov" },
    ]);
    // A group seen twice at one period adds up; a dot in a group is safe.
    expect(grouped.data).toEqual([
      { period: "2026-01", "group:0": 100, "group:1": 80 },
      { period: "2026-02", "group:0": 120, "group:1": 100 },
      { period: "2026-03", "group:2": 5 },
    ]);
    expect(grouped.seriesKey).toBeUndefined();
  });

  it("finds the value field when no series is given, and leaves other props alone", () => {
    const grouped = groupedBy({
      data: long,
      xKey: "period",
      seriesKey: "region",
    });
    expect(grouped.series?.length).toBe(3);
    const plain = { data: long, xKey: "period" };
    expect(groupedBy(plain)).toBe(plain);
  });

  it("shows a column per group in DataView's table", async () => {
    const v = render([
      {
        id: "root",
        component: "DataView",
        title: "Bookings by region",
        data: long,
        xKey: "period",
        seriesKey: "region",
        series: ["bookings"],
        view: "table",
        format: "currency",
      },
    ]);
    await v.findByText("Bookings by region");
    const table = bi("DataView").querySelector('[data-bi="DataTable"]')!;
    const headers = [...table.querySelectorAll("th")].map(
      (th) => th.textContent,
    );
    expect(headers.join("|")).toMatch(/NA.*EMEA.*U\.S\. Gov/);
    expect(table.querySelectorAll("tbody tr").length).toBe(3);
  });
});

describe("standard Chart fixes", () => {
  const series = [{ key: "v", label: "v", color: "x" }];

  it("starts a bar or area axis at zero, and a line where its data does", () => {
    const data = [
      { x: "a", v: 1200 },
      { x: "b", v: 1500 },
    ];
    expect(valueDomain({ chartType: "bar" }, data, series)).toEqual([
      0,
      "auto",
    ]);
    expect(
      valueDomain({ chartType: "area", yAxis: { min: 1000 } }, data, series),
    ).toEqual([0, "auto"]);
    expect(valueDomain({ chartType: "line" }, data, series)).toEqual([
      "auto",
      "auto",
    ]);
    expect(valueDomain({}, [{ x: "a", v: -5 }], series)).toEqual([
      "auto",
      "auto",
    ]);
  });

  it("keeps one decimal in compact figures", () => {
    expect(makeFormatter("currency", "USD")!(1_500_000)).toBe("$1.5M");
    expect(makeFormatter("number", undefined)!(4_580_000)).toBe("4.6M");
  });
});

describe("review fixes", () => {
  const regions = {
    id: "region",
    label: "Region",
    value: "all",
    options: [
      { label: "All", value: "all" },
      { label: "Enterprise", value: "ent" },
    ],
  };

  it("FilterBar takes back a pick the runtime did not send", async () => {
    const v = render([
      {
        id: "root",
        component: "FilterBar",
        filters: [regions],
        onChange: { event: { name: "filter" } },
      },
    ]);
    const select = (await v.findByLabelText("Region")) as HTMLSelectElement;
    v.forwardEvent.mockResolvedValueOnce({
      ok: false,
      error: new GenerativeUIError("agent_busy", "busy"),
    });
    await act(async () => {
      fireEvent.change(select, { target: { value: "ent" } });
    });
    expect(select.value).toBe("all");
    // A pick that was sent stays until the model answers.
    await act(async () => {
      fireEvent.change(select, { target: { value: "ent" } });
    });
    expect(select.value).toBe("ent");
  });

  it("FilterBar takes back a pick whose send fails after a later pick was refused", async () => {
    const segments = {
      ...regions,
      options: [...regions.options, { label: "SMB", value: "smb" }],
    };
    const v = render([
      {
        id: "root",
        component: "FilterBar",
        filters: [segments],
        onChange: { event: { name: "filter" } },
      },
    ]);
    const select = (await v.findByLabelText("Region")) as HTMLSelectElement;
    let failFirst = () => {};
    v.forwardEvent
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            failFirst = () =>
              resolve({
                ok: false,
                error: new GenerativeUIError("event_forward_failed", "x"),
              });
          }),
      )
      .mockResolvedValueOnce({
        ok: false,
        error: new GenerativeUIError("agent_busy", "busy"),
      });
    // Pick A is sent and still running.
    await act(async () => {
      fireEvent.change(select, { target: { value: "ent" } });
    });
    expect(select.value).toBe("ent");
    // Pick B is refused: the bar shows A again.
    await act(async () => {
      fireEvent.change(select, { target: { value: "smb" } });
    });
    expect(select.value).toBe("ent");
    // A fails later: the bar shows the model's value.
    await act(async () => {
      failFirst();
    });
    expect(select.value).toBe("all");
  });

  it("FilterBar shows the model's filters when it sends them again, even unchanged", async () => {
    const component = {
      id: "root",
      component: "FilterBar",
      filters: [regions],
      onChange: { event: { name: "filter" } },
    };
    const v = render([component]);
    const select = (await v.findByLabelText("Region")) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(select, { target: { value: "ent" } });
    });
    expect(select.value).toBe("ent");
    act(() =>
      v.update({
        version: "1.0",
        updateComponents: {
          surfaceId: SURFACE_ID,
          components: [{ ...component, filters: [{ ...regions }] }],
        },
      }),
    );
    expect(select.value).toBe("all");
  });

  it("FilterBar only shows when no event is bound, and keeps one control per id", async () => {
    const v = render([
      {
        id: "root",
        component: "FilterBar",
        filters: [regions, { ...regions, label: "Again", value: "ent" }],
      },
    ]);
    const select = (await v.findByLabelText("Region")) as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.value).toBe("all");
    expect(bi("FilterBar").querySelectorAll("select").length).toBe(1);
  });

  it("DataTable opens a row from the keyboard, once per click", async () => {
    const v = render([
      {
        id: "root",
        component: "DataTable",
        title: "Deals",
        data: [{ account: "Globex", amount: 5 }],
        onRowSelect: { event: { name: "open_deal" } },
      },
    ]);
    await v.findByText("Deals");
    const open = v.getByRole("button", { name: "Globex" });
    expect(open.closest("td")).not.toBeNull();
    fireEvent.click(open);
    expect(v.forwardEvent).toHaveBeenCalledTimes(1);
    expect(v.forwardEvent.mock.calls[0][0].context).toMatchObject({
      row: { account: "Globex" },
    });
    // The row still opens on a click anywhere in it.
    fireEvent.click(v.getByText("5"));
    expect(v.forwardEvent).toHaveBeenCalledTimes(2);
  });

  it("DataTable's CSV never runs a formula and quotes a carriage return", () => {
    const cols = columnsOf({}, [{ name: "", amount: 0 }]);
    expect(
      toCsv(
        [
          { name: "=HYPERLINK(1)", amount: -5 },
          { name: "@SUM(A1)", amount: "-12.5" },
          { name: "+1+1", amount: "a\rb" },
        ],
        cols,
      ),
    ).toBe("name,amount\n'=HYPERLINK(1),-5\n'@SUM(A1),-12.5\n'+1+1,\"a\rb\"");
    expect(toCsv([], [{ key: "x", label: "-cmd", format: "text" }])).toBe(
      "'-cmd",
    );
    // A line feed first, and the full-width forms some spreadsheets read as
    // formulas.
    expect(
      toCsv(
        [{ name: "\n=1+1" }, { name: "＝1+1" }, { name: "＠SUM(A1)" }],
        [{ key: "name", label: "＋x", format: "text" }],
      ),
    ).toBe("'＋x\n\"'\n=1+1\"\n'＝1+1\n'＠SUM(A1)");
  });

  it("DataTable sorts mixed numbers and text in one order, totals only its own sums, and pages at least one row", async () => {
    const v = render([
      {
        id: "root",
        component: "DataTable",
        title: "Mixed",
        data: [
          { id: 2, toString: "a" },
          { id: "15", toString: "b" },
          { id: 10, toString: "c" },
        ],
        columns: [{ key: "id" }, { key: "toString", format: "text" }],
        sortBy: { key: "id", direction: "asc" },
        totals: true,
        pageSize: 0.5,
      },
    ]);
    await v.findByText("Mixed");
    const ids = () =>
      [...bi("DataTable").querySelectorAll("[data-bi-row] td:first-child")].map(
        (cell) => cell.textContent,
      );
    expect(ids()).toEqual(["2"]);
    fireEvent.click(v.getByRole("button", { name: "Next" }));
    expect(ids()).toEqual(["10"]);
    fireEvent.click(v.getByRole("button", { name: "Next" }));
    expect(ids()).toEqual(["15"]);
    const total = bi("DataTable").querySelector("[data-bi-total]")!;
    expect(total.textContent).not.toContain("function");
  });

  it("keeps grouped series apart from an xKey that looks like one", () => {
    const grouped = groupedBy({
      data: [{ "group:0": "2026-01", region: "NA", revenue: 100 }],
      xKey: "group:0",
      seriesKey: "region",
      series: ["revenue"],
    });
    expect(grouped.data).toEqual([{ "group:0": "2026-01", "series:0": 100 }]);
    expect(grouped.series).toEqual([{ key: "series:0", label: "NA" }]);
  });

  it("KpiCard takes the final row for last, and shows the amount moved from zero", async () => {
    expect(
      kpiFigures({
        data: [
          { month: "2026-08", headcount: 100 },
          { month: "2026-09", headcount: null },
        ],
        valueKey: "headcount",
        aggregate: "last",
      }).value,
    ).toBeUndefined();
    const figures = kpiFigures({ value: 150, previous: 0, format: "currency" });
    expect(figures.changeText).toBeUndefined();
    expect(figures.amount).toBe("+$150");
    const v = render([
      {
        id: "root",
        component: "KpiCard",
        label: "New revenue",
        value: 150,
        previous: 0,
        previousLabel: "vs last month",
        format: "currency",
      },
    ]);
    await v.findByText("New revenue");
    expect(bi("KpiCard").textContent).toContain("vs last month · +$150");
    expect(bi("KpiCard").querySelector("[data-bi-change]")).toBeNull();
  });

  it("DataView's tabs are one tab stop the arrow keys move along, over a labelled panel", async () => {
    const v = render([
      {
        id: "root",
        component: "DataView",
        title: "Win rate",
        data: [
          { region: "NA", rate: 0.42 },
          { region: "EMEA", rate: 0.3 },
        ],
        xKey: "region",
        format: "percent",
      },
    ]);
    await v.findByText("Win rate");
    const chart = v.getByRole("tab", { name: "Chart" });
    const table = v.getByRole("tab", { name: "Table" });
    expect(chart.tabIndex).toBe(0);
    expect(table.tabIndex).toBe(-1);
    chart.focus();
    fireEvent.keyDown(chart, { key: "ArrowRight" });
    expect(table.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(table);
    const panel = v.getByRole("tabpanel");
    expect(panel.getAttribute("aria-labelledby")).toBe(table.id);
    // With no series, the table formats the measure as the chart does.
    expect(panel.textContent).toContain("42%");
    expect(panel.textContent).not.toContain("0.42");
    fireEvent.keyDown(table, { key: "Home" });
    expect(chart.getAttribute("aria-selected")).toBe("true");
  });

  it("Drivers shows a material gap on a large metric, and a rate's drivers in points", async () => {
    const big = driversOf({
      start: 10_000_000,
      end: 10_010_000,
      data: [{ region: "NA", change: 6_000 }],
      labelKey: "region",
      changeKey: "change",
    });
    expect(big.at(-1)).toEqual({
      label: "Everything else",
      change: 4_000,
      rest: true,
    });
    // Rounding noise still stays out.
    expect(
      driversOf({
        start: 10_000_000,
        end: 10_010_000.01,
        data: [{ region: "NA", change: 10_000 }],
        labelKey: "region",
        changeKey: "change",
      }).map((driver) => driver.label),
    ).toEqual(["NA"]);
    const v = render([
      {
        id: "root",
        component: "Drivers",
        metric: "Win rate",
        startLabel: "Q2",
        start: 0.24,
        endLabel: "Q3",
        end: 0.27,
        data: [{ segment: "SMB", change: 0.03 }],
        labelKey: "segment",
        changeKey: "change",
        format: "percent",
      },
    ]);
    await v.findByText("SMB");
    expect(
      bi("Drivers").querySelector("[data-bi-driver-change]")?.textContent,
    ).toBe("+3 pts");
  });

  it("GoalProgress handles a one-day period, a zero target and a negative target", () => {
    expect(
      goalFigures({
        value: 5,
        target: 10,
        start: "2026-10-01",
        end: "2026-10-01",
        asOf: "2026-10-01",
      }).status,
    ).toEqual({ text: "Target missed", tone: "negative" });
    const incidents = goalFigures({ value: 1, target: 0, goodWhen: "down" });
    expect(incidents.target).toBe(0);
    expect(incidents.share).toBeUndefined();
    expect(incidents.status).toEqual({ text: "Over target", tone: "negative" });
    const loss = goalFigures({ value: -20, target: -10 });
    expect(loss.share).toBeUndefined();
    expect(loss.status).toBeUndefined();
    expect(goalFigures({ value: -5, target: -10 }).status?.text).toBe(
      "Target reached",
    );
  });

  it("SourceNote names a link whose source is blank", async () => {
    const v = render([
      {
        id: "root",
        component: "SourceNote",
        source: "  ",
        url: "https://example.com/dash",
      },
    ]);
    const link = await v.findByRole("link");
    expect(link.textContent).toBe("example.com");
  });

  it("Ranking shows at least one row for a fractional limit", () => {
    expect(
      rankItems({
        data: [
          { p: "A", v: 2 },
          { p: "B", v: 1 },
        ],
        labelKey: "p",
        valueKey: "v",
        limit: 0.5,
        showOther: false,
      }).map((item) => item.label),
    ).toEqual(["A"]);
  });

  it("TrendChart dots only the values no line can reach", () => {
    const data = [
      { "a::actual": 1, "b::actual": undefined },
      { "a::actual": 2, "b::actual": undefined },
      { "a::actual": 3, "b::actual": 5 },
    ];
    expect(isolatedDot(data, "a::actual", "red")).toBe(false);
    const dot = isolatedDot(data, "b::actual", "red");
    expect(typeof dot).toBe("function");
    if (typeof dot !== "function") return;
    expect(dot({ index: 0, cx: 1, cy: 1 })).toBeNull();
    expect(dot({ index: 2, cx: 1, cy: 1 })).not.toBeNull();
  });
});
