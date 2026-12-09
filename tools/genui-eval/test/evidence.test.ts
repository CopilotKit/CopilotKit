import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EvalCase } from "../src/cases";
import { buildEvidenceReport, resolveCases } from "../src/evidence";
import type { AgentCost, SampleTiming } from "../src/harness";
import { writeCases } from "../src/results";
import type { RunRecord, SampleRecord, TierRecord } from "../src/results";

const passed: TierRecord = { pass: true, reasons: [] };
const ungraded: TierRecord = { pass: null, reasons: [] };
const failed = (...reasons: string[]): TierRecord => ({ pass: false, reasons });

/** A sample of the current format: every measure passes, all evidence recorded. */
function sample(over: Partial<SampleRecord> = {}): SampleRecord {
  return {
    case: "c1",
    request: "show my plans",
    split: "train",
    tags: ["table"],
    model: "m",
    modelName: "vendor/m",
    transport: "markdown",
    sample: 0,
    tiers: {
      validity: passed,
      fidelity: passed,
      judgement: { pass: true, reasons: [], score: 4 },
      quality: { pass: true, reasons: [], score: 5 },
    },
    promptTokens: 1000,
    outputTokens: 200,
    costUsd: 0.01,
    judgeCostUsd: 0.001,
    components: ["Table"],
    surfaces: 1,
    measures: { validOutput: passed, render: passed },
    timing: { firstRenderMs: 100, finalRenderMs: 400, totalMs: 500 },
    agentCost: {
      tools: 0,
      toolTokens: 0,
      contextTokens: 3000,
      outputTokens: 50,
    },
    visibleText: "Here are your plans.",
    surfaceContent: [],
    renders: [{ surfaceId: "s1", rendered: true, html: "<div>plans</div>" }],
    output: { text: "reply", toolCalls: [], parseErrors: [] },
    ...over,
  };
}

/** A sample written before runs recorded measures and evidence. */
function legacySample(validity: TierRecord) {
  const current = sample();
  return sample({
    tiers: { ...current.tiers, validity },
    measures: undefined,
    timing: undefined,
    agentCost: undefined,
    visibleText: undefined,
    surfaceContent: undefined,
    renders: undefined,
  });
}

const timing = (
  firstRenderMs: number | null,
  finalRenderMs: number | null,
): SampleTiming => ({ firstRenderMs, finalRenderMs, totalMs: 1000 });

const cost = (over: Partial<AgentCost>): AgentCost => ({
  tools: 1,
  toolTokens: 100,
  contextTokens: 0,
  outputTokens: 10,
  ...over,
});

function evalCase(id: string, over: Partial<EvalCase> = {}): EvalCase {
  return {
    id,
    message: `request of ${id}`,
    tags: ["chart"],
    expect: { ui: true, components: ["BarChart"], figuresFromData: true },
    context: [{ description: "sales", value: [1, 2, 3] }],
    ...over,
  };
}

const run: RunRecord = {
  id: "run-1",
  kind: "run",
  startedAt: "2026-12-09T10:00:00.000Z",
  finishedAt: "2026-12-09T10:05:00.000Z",
  gitSha: "abcdef1234567",
  promptHashes: {},
  promptSizes: {},
  preset: "test",
  models: [{ id: "m", model: "vendor/m" }],
  validityMode: "raw",
  transports: ["markdown", "tool"],
  split: "both",
  samplesPerCase: 1,
  judge: "fake:judge",
  budgetUsd: 1,
  estimatedCostUsd: 0,
  totals: { samples: 0, costUsd: 0 },
};

const report = (samples: SampleRecord[], cases?: EvalCase[]) =>
  buildEvidenceReport({ run, samples }, { cases });

const onlySetup = (samples: SampleRecord[]) => report(samples).setups[0];

describe("buildEvidenceReport", () => {
  it("stamps the schema, the time and the jsdom environment", () => {
    const built = buildEvidenceReport(
      { run, samples: [sample()] },
      { now: new Date("2026-12-09T12:00:00.000Z") },
    );
    expect(built.schema).toBe("genui-eval/report@1");
    expect(built.generatedAt).toBe("2026-12-09T12:00:00.000Z");
    expect(built.environment.renderer).toBe("jsdom");
    expect(built.run).toMatchObject({
      id: "run-1",
      finishedAt: "2026-12-09T10:05:00.000Z",
      judge: "fake:judge",
    });
  });

  it("makes one setup per model and transport, counting held-out samples by split", () => {
    const { setups } = report([
      sample({ model: "a", transport: "markdown" }),
      sample({ model: "a", transport: "tool" }),
      sample({ model: "b", modelName: "vendor/b", transport: "markdown" }),
      sample({ model: "a", transport: "markdown", split: "heldout" }),
    ]);
    expect(
      setups.map(({ id, modelName, samples, splits }) => ({
        id,
        modelName,
        samples,
        splits,
      })),
    ).toEqual([
      {
        id: "a/markdown",
        modelName: "vendor/m",
        samples: 2,
        splits: { train: 1, heldout: 1 },
      },
      {
        id: "a/tool",
        modelName: "vendor/m",
        samples: 1,
        splits: { train: 1, heldout: 0 },
      },
      {
        id: "b/markdown",
        modelName: "vendor/b",
        samples: 1,
        splits: { train: 1, heldout: 0 },
      },
    ]);
  });

  it("counts only graded samples in a rate", () => {
    const { measures } = onlySetup([
      sample(),
      sample({
        measures: { validOutput: failed("parse error"), render: ungraded },
        tiers: { ...sample().tiers, fidelity: ungraded },
      }),
    ]);
    expect(measures.validOutput).toMatchObject({ passes: 1, total: 2 });
    expect(measures.render).toMatchObject({ passes: 1, total: 1 });
    expect(measures.rightComponent).toMatchObject({ passes: 1, total: 1 });
  });

  it("takes render percentiles over the samples with a time", () => {
    const { measures } = onlySetup([
      sample({ timing: timing(300, 900) }),
      sample({ timing: timing(100, 700) }),
      sample({ timing: timing(200, 800) }),
      sample({ timing: timing(null, null) }),
      legacySample(passed),
    ]);
    expect(measures.firstRenderMs).toEqual({
      median: 200,
      p95: 300,
      p99: 300,
      n: 3,
    });
    expect(measures.finalRenderMs).toEqual({
      median: 800,
      p95: 900,
      p99: 900,
      n: 3,
    });
  });

  it("gives null render times when no sample has one", () => {
    const { measures } = onlySetup([legacySample(passed)]);
    expect(measures.firstRenderMs).toEqual({
      median: null,
      p95: null,
      p99: null,
      n: 0,
    });
  });

  it("takes the median agent cost of the samples that know it", () => {
    const { measures } = onlySetup([
      sample({
        agentCost: cost({ tools: null, toolTokens: 30, outputTokens: 9 }),
      }),
      sample({
        agentCost: cost({ tools: null, toolTokens: null, outputTokens: 5 }),
      }),
      sample({
        agentCost: cost({ tools: null, toolTokens: 10, outputTokens: 7 }),
      }),
      legacySample(passed),
    ]);
    expect(measures.agentCost).toEqual({
      tools: null,
      toolTokens: 10,
      contextTokens: 0,
      outputTokens: 7,
    });
  });

  it("gives the mean model tokens and the summed model cost", () => {
    const setup = onlySetup([
      sample({ promptTokens: 1000, outputTokens: 100, costUsd: 0.01 }),
      sample({ promptTokens: 3000, outputTokens: 300, costUsd: 0.03 }),
    ]);
    expect(setup.modelTokens).toEqual({ prompt: 2000, output: 200 });
    expect(setup.costUsd).toBeCloseTo(0.04, 10);
  });

  it("splits the validity reasons of an older sample into valid output and render", () => {
    const legacy = legacySample(
      failed(
        "render crash: boom",
        'missing component: "x" is referenced but never sent',
        "repaired fence line",
      ),
    );
    const evidence = report([legacy]).cases[0].samples[0];
    expect(evidence.pass).toEqual({
      validOutput: false,
      render: false,
      rightComponent: true,
    });
    expect(evidence.reasons.render).toEqual(["render crash: boom"]);
    expect(evidence.reasons.validOutput).toEqual([
      'missing component: "x" is referenced but never sent',
      "repaired fence line",
    ]);
    expect(evidence).toMatchObject({
      timing: null,
      agentCost: null,
      visibleText: null,
      surfaceContent: null,
      renders: null,
    });
  });

  it("passes the valid output of an older sample that only failed to render", () => {
    const evidence = report([
      legacySample(failed("surface did not render (no root)")),
    ]).cases[0].samples[0];
    expect(evidence.pass.validOutput).toBe(true);
    expect(evidence.pass.render).toBe(false);
  });

  it("leaves both measures ungraded when an older sample's validity was", () => {
    const evidence = report([
      legacySample({ pass: null, reasons: ["cut at the output token cap"] }),
    ]).cases[0].samples[0];
    expect(evidence.pass.validOutput).toBeNull();
    expect(evidence.pass.render).toBeNull();
  });

  it("keeps the recorded evidence of a current sample", () => {
    const evidence = report([
      sample({
        output: { text: "", toolCalls: [], parseErrors: [], error: "timeout" },
      }),
    ]).cases[0].samples[0];
    expect(evidence).toMatchObject({
      setup: "m/markdown",
      visibleText: "Here are your plans.",
      renders: [{ surfaceId: "s1", rendered: true, html: "<div>plans</div>" }],
      judgement: { pass: true, score: 4 },
      quality: { pass: true, score: 5 },
      error: "timeout",
    });
  });

  it("orders cases as given and fills in what each expects", () => {
    const { cases } = report(
      [
        sample({ case: "a" }),
        sample({ case: "b" }),
        sample({ case: "gone", request: "an old request", tags: ["old"] }),
      ],
      [evalCase("b"), evalCase("a"), evalCase("not-run")],
    );
    expect(cases.map((c) => c.id)).toEqual(["b", "a", "gone"]);
    expect(cases[0]).toMatchObject({
      request: "request of b",
      tags: ["chart"],
      history: [],
      data: [{ description: "sales", value: [1, 2, 3] }],
      expected: { ui: true, components: ["BarChart"], figuresFromData: true },
    });
  });

  it("shows a case it cannot find with the sample's request and no expectations", () => {
    const [gone] = report(
      [sample({ case: "gone", request: "an old request", tags: ["old"] })],
      [evalCase("a")],
    ).cases;
    expect(gone).toMatchObject({
      id: "gone",
      request: "an old request",
      tags: ["old"],
      history: null,
      data: null,
      expected: null,
    });
    expect(gone.samples).toHaveLength(1);
  });

  it("orders cases by first appearance without the run's cases", () => {
    const { cases } = report([
      sample({ case: "z" }),
      sample({ case: "y" }),
      sample({ case: "z", sample: 1 }),
    ]);
    expect(cases.map((c) => [c.id, c.samples.length])).toEqual([
      ["z", 2],
      ["y", 1],
    ]);
  });

  it("passes a case only when every sample passes the three measures", () => {
    const { cases } = report([
      sample({ case: "good" }),
      sample({ case: "good", sample: 1 }),
      sample({ case: "wrong" }),
      sample({
        case: "wrong",
        sample: 1,
        tiers: {
          ...sample().tiers,
          fidelity: failed("expected component not used: Table"),
        },
      }),
      sample({
        case: "cut",
        measures: { validOutput: ungraded, render: ungraded },
      }),
    ]);
    expect(cases.map((c) => [c.id, c.passed])).toEqual([
      ["good", true],
      ["wrong", false],
      ["cut", false],
    ]);
  });

  it("keeps held-out samples out of the case details but in the setup totals", () => {
    const built = report([
      sample({ case: "seen" }),
      sample({ case: "exam", split: "heldout", request: "held-out request" }),
    ]);
    expect(built.cases.map((c) => c.id)).toEqual(["seen"]);
    expect(JSON.stringify(built.cases)).not.toContain("held-out request");
    expect(built.setups[0]).toMatchObject({
      samples: 2,
      splits: { train: 1, heldout: 1 },
    });
  });

  describe("a reply with no UI", () => {
    const noUI = (caseId: string) =>
      sample({ case: caseId, surfaces: 0, components: [], renders: [] });
    const cases = [
      evalCase("wants-ui"),
      evalCase("wants-prose", { expect: { ui: false } }),
    ];

    it("fails right component and leaves render ungraded when the case expects UI", () => {
      const [built] = report([noUI("wants-ui")], cases).cases;
      expect(built.samples[0].pass).toEqual({
        validOutput: true,
        render: null,
        rightComponent: false,
      });
      expect(built.samples[0].reasons.rightComponent).toEqual([
        "no UI where the case expects UI",
      ]);
      expect(built.passed).toBe(false);
    });

    it("leaves render and right component ungraded when the case expects prose", () => {
      const [built] = report([noUI("wants-prose")], cases).cases;
      expect(built.samples[0].pass).toEqual({
        validOutput: true,
        render: null,
        rightComponent: null,
      });
      expect(built.passed).toBe(true);
    });

    it("keeps a fidelity failure, such as a rejected surface, on a case that expects prose", () => {
      const rejected = sample({
        case: "wants-prose",
        surfaces: 0,
        renders: [],
        tiers: {
          ...sample().tiers,
          fidelity: failed('surface "s" targets "side", which is not mounted'),
        },
      });
      const [built] = report([rejected], cases).cases;
      expect(built.samples[0].pass.rightComponent).toBe(false);
      expect(built.samples[0].reasons.rightComponent).toEqual([
        'surface "s" targets "side", which is not mounted',
      ]);
      expect(built.passed).toBe(false);
    });

    it("fails right component for a held-out reply with no UI from what the sample records", () => {
      const heldOut = sample({
        ...noUI("exam"),
        split: "heldout",
        expectsUI: true,
      });
      const [setup] = report([sample({ case: "seen" }), heldOut]).setups;
      expect(setup.measures.rightComponent).toMatchObject({
        passes: 1,
        total: 2,
      });
    });

    it("counts in the setup rates only where it was graded", () => {
      const [setup] = report(
        [
          noUI("wants-ui"),
          noUI("wants-prose"),
          sample({ case: "wants-ui", sample: 1 }),
        ],
        cases,
      ).setups;
      expect(setup.measures.render).toMatchObject({ passes: 1, total: 1 });
      expect(setup.measures.rightComponent).toMatchObject({
        passes: 1,
        total: 2,
      });
    });
  });
});

describe("resolveCases", () => {
  let root = "";
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });
  const tempRoot = () => {
    root = `${mkdtempSync(join(tmpdir(), "genui-evidence-"))}/`;
    return root;
  };

  it("returns the cases the run copied at its start", () => {
    const dir = tempRoot();
    writeCases(run.id, [evalCase("copied")], dir);
    expect(resolveCases(run, dir).map((c) => c.id)).toEqual(["copied"]);
  });

  it("returns no cases when the run's cases file is gone", () => {
    const dir = tempRoot();
    expect(
      resolveCases({ ...run, casesFile: join(dir, "missing.jsonl") }, dir),
    ).toEqual([]);
  });
});
