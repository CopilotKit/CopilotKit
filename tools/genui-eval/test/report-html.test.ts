import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { GenerativeUISurfaceContent } from "@copilotkit/shared";
import type {
  CaseEvidence,
  EvidenceReport,
  SampleEvidence,
  SetupSummary,
} from "../src/evidence";
import { renderReportHtml } from "../src/report-html";

// jsdom is not a dependency of this package; load it from react-core's
// location, the way src/render-worker.ts does.
const reactCoreRequire = createRequire(
  fileURLToPath(
    new URL("../../../packages/react-core/package.json", import.meta.url),
  ),
);
interface JsdomModule {
  JSDOM: new (html: string) => { window: { document: Document } };
}
const { JSDOM }: JsdomModule = reactCoreRequire("jsdom");

const INJECTED = "<script>alert(1)</script>";
const INJECTED_ATTRIBUTE = `<div title="x"onload=alert(1)>chart</div>${INJECTED}`;

function surface(surfaceId: string): GenerativeUISurfaceContent {
  return {
    surfaceId,
    target: "chat",
    catalogId: "copilotkit://standard",
    status: "ready",
    rejected: [],
    operations: [{ version: "1.0", createSurface: { surfaceId } }],
  };
}

/** A sample that passes every measure with all evidence recorded. */
function sampleEvidence(over: Partial<SampleEvidence> = {}): SampleEvidence {
  return {
    setup: "claude/markdown",
    sample: 0,
    split: "train",
    pass: { validOutput: true, render: true, rightComponent: true },
    reasons: {
      validOutput: [],
      render: [],
      rightComponent: [],
      judgement: [],
      quality: [],
    },
    judgement: { pass: true, score: 4 },
    quality: { pass: true, score: 5 },
    timing: { firstRenderMs: 120, finalRenderMs: 480, totalMs: 900 },
    agentCost: {
      tools: 0,
      toolTokens: 0,
      contextTokens: 3000,
      outputTokens: 50,
    },
    visibleText: "Here are your plans.",
    surfaceContent: [surface("plans")],
    renders: [{ surfaceId: "plans", rendered: true, html: "<div>plans</div>" }],
    error: null,
    costUsd: 0.01,
    ...over,
  };
}

/** A sample of an older run: no evidence beyond pass and reasons. */
const legacySample = () =>
  sampleEvidence({
    timing: null,
    agentCost: null,
    visibleText: null,
    surfaceContent: null,
    renders: null,
  });

function caseEvidence(over: Partial<CaseEvidence> = {}): CaseEvidence {
  return {
    id: "plans-table",
    tags: ["table"],
    request: "show my plans",
    history: [],
    data: [{ description: "plans", value: [{ name: "Pro", price: 20 }] }],
    expected: { ui: true, components: ["Table"], figuresFromData: true },
    passed: true,
    samples: [sampleEvidence()],
    ...over,
  };
}

function setupSummary(over: Partial<SetupSummary> = {}): SetupSummary {
  return {
    id: "claude/markdown",
    model: "claude",
    modelName: "anthropic/claude-sonnet-4.5",
    transport: "markdown",
    samples: 5,
    splits: { train: 4, heldout: 1 },
    measures: {
      validOutput: { passes: 4, total: 5, rate: 0.8, low: 0.376, high: 0.964 },
      render: { passes: 5, total: 5, rate: 1, low: 0.566, high: 1 },
      rightComponent: { passes: 0, total: 0, rate: null, low: 0, high: 1 },
      firstRenderMs: { median: 120, p95: 300, p99: 310, n: 4 },
      finalRenderMs: { median: null, p95: null, p99: null, n: 0 },
      agentCost: {
        tools: null,
        toolTokens: null,
        contextTokens: 3000,
        outputTokens: 50,
      },
    },
    modelTokens: { prompt: 1000, output: 200 },
    costUsd: 0.05,
    ...over,
  };
}

function evidenceReport(over: Partial<EvidenceReport> = {}): EvidenceReport {
  return {
    schema: "genui-eval/report@1",
    generatedAt: "2026-12-09T12:00:00.000Z",
    run: {
      id: "run-1",
      startedAt: "2026-12-09T10:00:00.000Z",
      finishedAt: "2026-12-09T10:05:00.000Z",
      gitSha: "abcdef1234567",
      dirtyHash: "d1rty",
      preset: "test",
      judge: "fake:judge",
      skipped: [{ case: "c9", model: "compose", reason: "no UI" }],
      totals: { samples: 5, costUsd: 0.05 },
    },
    environment: {
      renderer: "jsdom",
      note: "Rendered in jsdom, a simulated browser, not a real one.",
    },
    setups: [setupSummary()],
    cases: [caseEvidence()],
    ...over,
  };
}

/** A report with one failing case whose evidence holds injected markup. */
const failingCase = caseEvidence({
  id: "kpi-invented",
  request: `revenue ${INJECTED}`,
  passed: false,
  samples: [
    sampleEvidence({
      pass: { validOutput: true, render: true, rightComponent: false },
      reasons: {
        validOutput: [],
        render: [],
        rightComponent: [`invented figure 42 ${INJECTED}`],
        judgement: [],
        quality: [],
      },
      visibleText: `Your revenue ${INJECTED}`,
      renders: [{ surfaceId: "kpi", rendered: true, html: INJECTED_ATTRIBUTE }],
    }),
  ],
});

const render = (report = evidenceReport()) => renderReportHtml(report);

const parse = (html: string) => new JSDOM(html).window.document;

function caseDetails(doc: Document, id: string) {
  const details = [...doc.querySelectorAll("details.case")].find(
    (d) => d.querySelector("summary code")?.textContent === id,
  );
  if (!details) throw new Error(`no case ${id} in the page`);
  return details;
}

describe("renderReportHtml", () => {
  it("is a complete document with the run in its title and header", () => {
    const html = render();
    const doc = parse(html);
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(doc.title).toBe("GenUI eval report run-1");
    const header = doc.querySelector("header")?.textContent ?? "";
    expect(header).toContain("abcdef1 with uncommitted changes");
    expect(header).toContain("Skipped cases1");
  });

  it("says the surfaces rendered in jsdom and that tokens are estimates", () => {
    const note = parse(render()).querySelector(".note")?.textContent ?? "";
    expect(note).toContain(
      "Rendered in jsdom, a simulated browser, not a real one.",
    );
    expect(note).toContain("no layout, no styles and no paint");
    expect(note).toContain("characters / 4");
  });

  it("loads nothing from the network", () => {
    const report = evidenceReport({
      cases: [
        caseEvidence({
          samples: [
            sampleEvidence({
              renders: [
                {
                  surfaceId: "photo",
                  rendered: true,
                  html: '<img src="https://example.com/a.png">',
                },
              ],
            }),
          ],
        }),
      ],
    });
    const doc = parse(render(report));
    const links = [...doc.querySelectorAll("[src], [href]")].map(
      (el) => el.getAttribute("src") ?? el.getAttribute("href"),
    );
    expect(links).toEqual(["#cases"]);
    expect(doc.querySelectorAll("link, script[src]")).toHaveLength(0);
  });

  it("escapes the request, the reasons, the reply and the rendered DOM", () => {
    const html = render(evidenceReport({ cases: [failingCase] }));
    expect(html).not.toContain(INJECTED);
    expect(html).not.toContain('"onload=');
    const doc = parse(html);
    expect(doc.querySelectorAll("script")).toHaveLength(1);
    const details = caseDetails(doc, "kpi-invented");
    expect(details.querySelector(".reply")?.textContent).toBe(
      `Your revenue ${INJECTED}`,
    );
    expect(details.querySelector("iframe")?.getAttribute("srcdoc")).toContain(
      INJECTED_ATTRIBUTE,
    );
  });

  it("shows every rendered DOM in an iframe with an empty sandbox", () => {
    const html = render(
      evidenceReport({ cases: [caseEvidence(), failingCase] }),
    );
    const iframes = [...parse(html).querySelectorAll("iframe")];
    expect(iframes).toHaveLength(2);
    for (const iframe of iframes) {
      expect(iframe.getAttribute("sandbox")).toBe("");
      expect(iframe.getAttribute("title")).toMatch(/^DOM of surface /);
    }
    const tags = html.match(/<iframe[^>]*>/g) ?? [];
    expect(tags.every((tag) => tag.includes(' sandbox="" '))).toBe(true);
  });

  it("opens a failed case and shows why it failed; a passed case stays closed", () => {
    const doc = parse(
      render(evidenceReport({ cases: [caseEvidence(), failingCase] })),
    );
    const failed = caseDetails(doc, "kpi-invented");
    expect(failed.hasAttribute("open")).toBe(true);
    expect(failed.querySelector("summary")?.textContent).toContain("FAILED");
    expect(failed.textContent).toContain(`invented figure 42 ${INJECTED}`);
    const passed = caseDetails(doc, "plans-table");
    expect(passed.hasAttribute("open")).toBe(false);
    expect(passed.querySelector("summary")?.textContent).toContain("PASSED");
  });

  it("says what an older run did not record", () => {
    const doc = parse(
      render(
        evidenceReport({
          cases: [
            caseEvidence({
              id: "old-case",
              history: null,
              data: null,
              expected: null,
              samples: [legacySample()],
            }),
          ],
        }),
      ),
    );
    const text = caseDetails(doc, "old-case").textContent ?? "";
    // Test data, expected, timing, agent cost, reply, surfaces, rendered DOM.
    expect(text.match(/not recorded in this run/g)).toHaveLength(7);
  });

  it("shows each measure of a setup as a rate with its passes and interval", () => {
    const row = parse(render()).querySelector("tbody tr");
    const cells = [...(row?.querySelectorAll("th, td") ?? [])].map(
      (cell) => cell.textContent ?? "",
    );
    expect(cells[1]).toBe("51 held out");
    expect(cells[2]).toBe("80% (4/5)95% interval 38%-96%");
    expect(cells[3]).toBe("100% (5/5)95% interval 57%-100%");
    expect(cells[4]).toBe("no graded samples");
    expect(cells[5]).toBe("120 msp95 300 ms, p99 310 msn 4");
    expect(cells[6]).toBe("no UI (n 0)");
    expect(cells[7]).toBe(
      "tools unknowntool tokens unknowncontext 3000output 50",
    );
  });
});
