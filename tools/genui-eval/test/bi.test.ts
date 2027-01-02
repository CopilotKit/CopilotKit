import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { loadCasesFile, parseCases } from "../src/cases";
import type { EvalCase } from "../src/cases";
import { BI_SOURCE, catalogSource, loadCatalog, uiOf } from "../src/catalog";
import { biUI, standardUI } from "../src/engine";
import { failedPropChecks, inventedFigures, numbersIn } from "../src/expect";
import type { Instance } from "../src/expect";
import { createFakeModel } from "../src/fake";
import { runSample } from "../src/harness";
import { RenderChecker } from "../src/render-check";
import { scoreCode } from "../src/score";

const CASES_FILE = fileURLToPath(
  new URL("../fixtures/catalogs/bi.cases.jsonl", import.meta.url),
);
const SCRIPTS = fileURLToPath(new URL("./fixtures/", import.meta.url));
const cases = Object.fromEntries(
  loadCasesFile(CASES_FILE).map((c) => [c.id, c]),
);
const catalog = loadCatalog(BI_SOURCE);
const checker = new RenderChecker(BI_SOURCE);
afterAll(() => checker.close());

/** Runs a case through the markdown path with the scripted reply of `reply` (a file in fixtures/bi). */
async function score(c: EvalCase) {
  const out = await runSample({
    case: c,
    transport: "markdown",
    entry: { model: "fake:bi" },
    model: createFakeModel("fake:bi", SCRIPTS),
    catalog,
  });
  const checks = await checker.check(out.surfaces);
  return { out, checks, scores: scoreCode(c, out, checks) };
}

const BI_COMPONENTS = [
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
];

describe("the bi catalog source", () => {
  it("is biUI: the standard components plus the ten BI components", () => {
    expect(catalogSource("bi")).toEqual({ kind: "bi" });
    expect(uiOf(BI_SOURCE)).toBe(biUI);
    expect(catalog.id).toBe("copilotkit/bi@1");
    const names = Object.keys(catalog.ui.manifestComponents);
    for (const name of BI_COMPONENTS) expect(names).toContain(name);
    for (const name of Object.keys(standardUI.manifestComponents)) {
      expect(names).toContain(name);
    }
  });

  it("parses every BI case, all for another catalog than the standard one", () => {
    expect(Object.keys(cases).length).toBeGreaterThanOrEqual(20);
    for (const c of Object.values(cases)) {
      expect(c.catalog).toBeUndefined();
      for (const entry of c.expect.components ?? []) {
        for (const name of entry.split("|")) {
          expect(names()).toContain(name.split(".")[0]);
        }
      }
      for (const check of c.expect.props ?? []) {
        expect(names()).toContain(check.component);
      }
    }
  });

  it("renders the real components: their schemas reject what a placeholder would take", async () => {
    const { scores } = await score({
      ...cases["bi-bookings-headline"],
      id: "bi-bookings-bad-prop",
    });
    expect(scores.fidelity.pass).toBe(false);
    expect(scores.fidelity.reasons.join("\n")).toMatch(/value/);
  });
});

function names() {
  return Object.keys(catalog.ui.manifestComponents);
}

describe("prop checks and figures from data", () => {
  it("passes a reply that draws the case's figures with the expected props", async () => {
    const { checks, scores } = await score(cases["bi-bookings-headline"]);
    expect(checks[0].errors).toEqual([]);
    expect(scores.validity).toEqual({ pass: true, reasons: [] });
    expect(scores.fidelity).toEqual({ pass: true, reasons: [] });
  });

  it("names the failed prop checks and the invented figure", async () => {
    const { scores } = await score({
      ...cases["bi-bookings-headline"],
      id: "bi-bookings-invented",
    });
    expect(scores.validity.pass).toBe(true);
    expect(scores.fidelity.reasons).toEqual([
      "prop check: KpiCard.previous = 24945500 (got 24000000)",
      'prop check: KpiCard.format = "currency" (got "number")',
      "invented figure: KpiCard.previous 24000000",
    ]);
  });

  it("checks the props and the rows of a component bound to the data model", async () => {
    const { scores } = await score(cases["bi-top-products"]);
    expect(scores.fidelity).toEqual({ pass: true, reasons: [] });
  });

  it("reads oneOf, exists and dot paths, and names a missing component", () => {
    const instances: Instance[] = [
      {
        id: "r",
        component: "Ranking",
        props: { data: [{ a: 1 }], order: "top", band: { lowerKey: "lo" } },
      },
    ];
    expect(
      failedPropChecks(
        [
          { component: "Ranking", path: "order", oneOf: [null, "top"] },
          { component: "Ranking", path: "limit", oneOf: [null, 10] },
          { component: "Ranking", path: "band.lowerKey", equals: "lo" },
          { component: "Ranking", path: "data.0.a", exists: true },
          { component: "Ranking", path: "limit", exists: false },
        ],
        instances,
      ),
    ).toEqual([]);
    expect(
      failedPropChecks(
        [
          { component: "Ranking", path: "order", equals: "bottom" },
          { component: "Drivers", path: "start" },
        ],
        instances,
      ),
    ).toEqual([
      'prop check: Ranking.order = "bottom" (got "top")',
      "prop check: Drivers.start set (no Drivers)",
    ]);
  });

  it("takes a figure written as a percent of a data fraction, and flags a sum of rows", () => {
    const context = [{ rows: [{ v: 10 }, { v: 32 }], rate: 0.112, n: "7" }];
    expect([...numbersIn(context)].sort()).toEqual([0.112, 10, 32, 7].sort());
    const kpi = (props: Record<string, unknown>): Instance => ({
      id: "k",
      component: "KpiCard",
      props,
    });
    expect(inventedFigures(context, [kpi({ value: 11.2 })])).toEqual([]);
    expect(inventedFigures(context, [kpi({ value: 42 })])).toEqual([
      "invented figure: KpiCard.value 42",
    ]);
    expect(
      inventedFigures(context, [
        {
          id: "t",
          component: "DataTable",
          props: { data: [{ v: 10, share: 0.24 }], pageSize: 25 },
        },
      ]),
    ).toEqual(["invented figure: DataTable.data.0.share 0.24"]);
  });

  it("checks the rows a KpiCard adds up, not their total", () => {
    const context = [{ rows: [{ revenue: 10 }, { revenue: 32 }] }];
    const kpi = (data: unknown[]): Instance => ({
      id: "k",
      component: "KpiCard",
      props: { data, valueKey: "revenue" },
    });
    expect(
      inventedFigures(context, [kpi([{ revenue: 10 }, { revenue: 32 }])]),
    ).toEqual([]);
    expect(inventedFigures(context, [kpi([{ revenue: 999 }])])).toEqual([
      "invented figure: KpiCard.data.0.revenue 999",
    ]);
  });

  it("reads the Breakdown amounts from amountKey", () => {
    const context = { spend: [40, 60] };
    const breakdown = (props: Record<string, unknown>): Instance => ({
      id: "b",
      component: "Breakdown",
      props,
    });
    expect(
      inventedFigures(context, [
        breakdown({
          items: [
            { label: "Ads", spend: 40 },
            { label: "Events", spend: 75 },
          ],
          amountKey: "spend",
        }),
      ]),
    ).toEqual(["invented figure: Breakdown.items.1.spend 75"]);
    expect(
      inventedFigures(context, [breakdown({ items: [{ amount: 99 }] })]),
    ).toEqual(["invented figure: Breakdown.items.0.amount 99"]);
  });

  it("rejects a prop check with two kinds of expectation", () => {
    const line = JSON.stringify({
      id: "x",
      message: "m",
      tags: ["t"],
      expect: {
        ui: true,
        props: [{ component: "A", path: "b", equals: 1, exists: true }],
      },
    });
    expect(() => parseCases(line, "x.jsonl")).toThrow(
      "give at most one of equals, oneOf, exists",
    );
  });
});
