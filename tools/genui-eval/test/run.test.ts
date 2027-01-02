import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadCases } from "../src/cases";
import type { EvalCase } from "../src/cases";
import { defineEvalConfig, resolvePlan } from "../src/config";
import {
  JUDGE_ATTEMPTS,
  MAX_JUDGE_TOKENS,
  MAX_OUTPUT_TOKENS,
  worstSampleCost,
} from "../src/cost";
import { readCases, readRun, writeRun } from "../src/results";
import type { RunRecord } from "../src/results";
import { interleaveSplits, runEval } from "../src/run";

const root = `${mkdtempSync(join(tmpdir(), "genui-eval-"))}/`;
afterAll(() => rmSync(root, { recursive: true, force: true }));

const config = defineEvalConfig({
  models: [{ id: "fake", model: "fake:offline" }],
  presets: {
    offline: {
      models: ["fake"],
      cases: "all",
      samples: 1,
      judge: "fake:judge",
      reflection: "fake:reflect",
    },
  },
  transports: ["markdown", "tool"],
  budgetUsd: 1,
  judge: { model: "fake:judge" },
  reflection: { model: "fake:reflect" },
  concurrency: 4,
});

describe("runEval", () => {
  it("persists effective generation parameters and raw and recovered validity", async () => {
    const plan = resolvePlan(config, "offline", { transports: ["markdown"] });
    plan.models = [
      {
        id: "fake",
        model: "fake:offline",
        params: { temperature: 0, maxOutputTokens: 1234 },
      },
    ];
    const run = await runEval({
      config,
      plan,
      split: "train",
      budgetUsd: 1,
      root,
      cases: [
        {
          split: "train",
          case: {
            id: "repaired",
            message: "Show a link",
            catalog: "standard",
            tags: ["probe"],
            expect: { ui: true, components: ["Button"] },
          },
        },
      ],
    });
    const stored = readRun(run.id, root);
    expect(stored.run.models[0].params).toEqual({
      temperature: 0,
      maxOutputTokens: 1234,
    });
    expect(stored.run.validityMode).toBe("raw");
    expect(stored.samples[0].tiers.validity.pass).toBe(false);
    expect(stored.samples[0].recoveredValidity?.pass).toBe(true);
  });

  it("runs every case on both transports and writes the run and one line per sample", async () => {
    const run = await runEval({
      config,
      plan: resolvePlan(config, "offline"),
      split: "both",
      budgetUsd: 1,
      root,
    });
    expect(run.stopped).toBeUndefined();
    expect(run.totals.samples).toBe(80);
    const { run: stored, samples } = readRun(run.id, root);
    expect(stored.finishedAt).toBeDefined();
    expect(stored.promptHashes.markdown).toMatch(/^[0-9a-f]{12}$/);
    expect(stored.promptSizes.markdown).toBeGreaterThan(1000);
    expect(samples).toHaveLength(80);
    const map = samples.find(
      (s) => s.case === "cafes-map" && s.transport === "markdown",
    );
    expect(map?.tiers.validity.pass).toBe(true);
    expect(map?.components).toContain("Map");
    expect(map?.tiers.judgement.score).toBe(0.8);
    const loan = samples.find(
      (s) => s.case === "loan-calculator" && s.transport === "markdown",
    );
    expect(loan?.tiers.fidelity.pass).toBe(false);
    expect(samples.filter((s) => s.split === "heldout")).toHaveLength(20);
  });

  it("stops at the budget and marks the run", async () => {
    const priced = defineEvalConfig({
      ...config,
      prices: { "fake:offline": { input: 1000, output: 1000 } },
    });
    const run = await runEval({
      config: priced,
      plan: resolvePlan(priced, "offline"),
      split: "train",
      budgetUsd: 0.01,
      root,
    });
    expect(run.stopped).toBe("budget");
    expect(run.totals.samples).toBe(0);
    const stored = JSON.parse(
      readFileSync(`${root}${run.id}/run.json`, "utf8"),
    );
    expect(stored.stopped).toBe("budget");
  });
});

describe("runEval with a provider out of credit", () => {
  it("stops the run and scores no sample as a model failure", async () => {
    const broke = defineEvalConfig({
      ...config,
      models: [...config.models, { id: "broke", model: "fake:no-credit" }],
      presets: {
        offline: {
          models: ["broke"],
          cases: "tag:smoke",
          samples: 1,
          judge: "fake:judge",
          reflection: "fake:reflect",
        },
      },
    });
    const run = await runEval({
      config: broke,
      plan: resolvePlan(broke, "offline"),
      split: "train",
      budgetUsd: 1,
      root,
    });
    expect(run.stopped).toBe("credits");
    expect(readRun(run.id, root).samples).toEqual([]);
  });
});

describe("runEval with a failing judge", () => {
  it("leaves judgement ungraded instead of counting it as a pass", async () => {
    const broken = defineEvalConfig({
      ...config,
      presets: {
        offline: {
          models: ["fake"],
          cases: "tag:smoke",
          samples: 1,
          judge: "fake:no-judge",
          reflection: "fake:reflect",
        },
      },
      judge: { model: "fake:no-judge" },
    });
    const run = await runEval({
      config: broken,
      plan: resolvePlan(broken, "offline"),
      split: "train",
      budgetUsd: 1,
      root,
    });
    const { samples } = readRun(run.id, root);
    const map = samples.find(
      (s) => s.case === "cafes-map" && s.transport === "markdown",
    );
    expect(map?.tiers.judgement).toMatchObject({ pass: null, score: null });
    // A code-check fail is ungraded too, so the outage does not bias judgement down.
    const prose = samples.find(
      (s) => s.case === "team-plan-estimator" && s.transport === "markdown",
    );
    expect(prose?.tiers.judgement.pass).toBeNull();
    expect(samples.every((s) => s.tiers.judgement.pass === null)).toBe(true);
  });
});

describe("runEval with a judge out of credit", () => {
  it("stops the run like a model out of credit", async () => {
    const broke = defineEvalConfig({
      ...config,
      presets: {
        offline: {
          models: ["fake"],
          cases: "tag:smoke",
          samples: 1,
          judge: "fake:no-credit",
          reflection: "fake:reflect",
        },
      },
      judge: { model: "fake:no-credit" },
    });
    const run = await runEval({
      config: broke,
      plan: resolvePlan(broke, "offline"),
      split: "train",
      budgetUsd: 1,
      root,
    });
    expect(run.stopped).toBe("credits");
    expect(readRun(run.id, root).samples).toEqual([]);
  });
});

describe("interleaveSplits", () => {
  it("takes the splits in turn, so a budget stop does not cut held-out first", () => {
    const cases = [
      { id: "t1", split: "train" as const },
      { id: "t2", split: "train" as const },
      { id: "t3", split: "train" as const },
      { id: "h1", split: "heldout" as const },
    ];
    expect(interleaveSplits(cases).map((c) => c.id)).toEqual([
      "t1",
      "h1",
      "t2",
      "t3",
    ]);
  });
});

describe("worstSampleCost", () => {
  it("bounds a sample by the capped reply and every judge attempt", () => {
    const priced = defineEvalConfig({
      ...config,
      prices: {
        "fake:offline": { input: 1, output: 2 },
        "fake:judge": { input: 3, output: 4 },
      },
    });
    const cost = worstSampleCost(priced, "fake:offline", "fake:judge", 1000);
    const expected =
      (1000 * 1 + MAX_OUTPUT_TOKENS * 2) / 1e6 +
      (JUDGE_ATTEMPTS *
        (MAX_JUDGE_TOKENS.input * 3 + MAX_JUDGE_TOKENS.output * 4)) /
        1e6;
    expect(cost).toBeCloseTo(expected, 10);
  });
});

describe("runEval budget with concurrency", () => {
  const priced = () =>
    defineEvalConfig({
      ...config,
      presets: {
        offline: {
          models: ["fake"],
          cases: "tag:smoke",
          samples: 1,
          judge: "fake:judge",
          reflection: "fake:reflect",
        },
      },
      // The worst case of a sample (8000 output tokens) is about $0.04; real use is far less.
      prices: { "fake:offline": { input: 0.001, output: 5 } },
      concurrency: 4,
    });

  it("waits for in-flight samples to free their reservations instead of stopping", async () => {
    const c = priced();
    const run = await runEval({
      config: c,
      plan: resolvePlan(c, "offline"),
      split: "train",
      budgetUsd: 0.1,
      root,
    });
    expect(run.stopped).toBeUndefined();
    expect(run.totals.samples).toBe(10);
  });

  it("counts the conversation of a case in the reservation", async () => {
    const c = priced();
    const long = {
      ...loadCases("train")[0],
      history: [{ role: "user" as const, content: "x".repeat(400_000) }],
    };
    const pricedInput = defineEvalConfig({
      ...c,
      prices: { "fake:offline": { input: 1, output: 0 } },
    });
    const run = await runEval({
      config: pricedInput,
      plan: resolvePlan(pricedInput, "offline"),
      split: "train",
      budgetUsd: 0.05,
      root,
      cases: [{ case: long, split: "train" }],
    });
    expect(run.stopped).toBe("budget");
    expect(run.totals.samples).toBe(0);
  });
});

describe("runEval evidence", () => {
  const prose: EvalCase = {
    id: "prose-only",
    message: "What is a flat white?",
    catalog: "standard",
    tags: ["probe"],
    expect: { ui: false },
  };
  let cafesMap: EvalCase;
  let stored: ReturnType<typeof readRun>;

  // One offline run on both transports, shared by the tests below.
  beforeAll(async () => {
    const found = loadCases("train").find((c) => c.id === "cafes-map");
    if (!found) throw new Error("cafes-map is missing from the train cases");
    cafesMap = found;
    const run = await runEval({
      config,
      plan: resolvePlan(config, "offline"),
      split: "train",
      budgetUsd: 1,
      root,
      cases: [cafesMap, prose].map((c) => ({
        case: c,
        split: "train" as const,
      })),
    });
    stored = readRun(run.id, root);
  });

  const sampleOf = (id: string) =>
    stored.samples.find((s) => s.case === id && s.transport === "markdown");

  it("copies each planned case once into cases.jsonl", () => {
    // Two transports plan each case twice; the copy holds it once.
    expect(readCases(stored.run.id, root)).toEqual([cafesMap, prose]);
  });

  it("leaves held-out cases out of cases.jsonl", async () => {
    const run = await runEval({
      config,
      plan: resolvePlan(config, "offline"),
      split: "both",
      budgetUsd: 1,
      root,
      cases: [
        { case: cafesMap, split: "train" as const },
        { case: prose, split: "heldout" as const },
      ],
    });
    expect(readCases(run.id, root)).toEqual([cafesMap]);
    // The held-out sample still records whether its case expects UI.
    const heldOut = readRun(run.id, root).samples.filter(
      (s) => s.case === prose.id,
    );
    expect(heldOut.length).toBeGreaterThan(0);
    expect(heldOut.every((s) => s.expectsUI === false)).toBe(true);
  });

  it("stores the measures, timing, agent cost, reply and rendered DOM of a sample", () => {
    const map = sampleOf("cafes-map");
    expect(map?.measures).toEqual({
      validOutput: { pass: true, reasons: [] },
      render: { pass: true, reasons: [] },
    });
    expect(map?.timing).toEqual({
      firstRenderMs: expect.any(Number),
      finalRenderMs: expect.any(Number),
      totalMs: expect.any(Number),
    });
    expect(map?.agentCost).toMatchObject({ tools: 0, toolTokens: 0 });
    expect(map?.agentCost?.outputTokens).toBeGreaterThan(0);
    expect(map?.visibleText).toContain(
      "Here are four classic Viennese coffee houses.",
    );
    expect(map?.surfaceContent?.map((s) => s.surfaceId)).toEqual(["cafes"]);
    expect(map?.renders).toEqual([
      {
        surfaceId: "cafes",
        rendered: true,
        html: expect.stringContaining("Caf%C3%A9_Diglas_Interior.jpg"),
      },
    ]);
  });

  it("stores no surfaces, renders or render times for a prose reply", () => {
    const reply = sampleOf("prose-only");
    expect(reply?.surfaceContent).toEqual([]);
    expect(reply?.renders).toEqual([]);
    expect(reply?.timing).toMatchObject({
      firstRenderMs: null,
      finalRenderMs: null,
    });
  });

  it("reads a run written before samples carried evidence", () => {
    const legacy: RunRecord = {
      id: "legacy-run",
      kind: "run",
      startedAt: "2026-01-01T00:00:00.000Z",
      gitSha: "abc",
      promptHashes: {},
      promptSizes: {},
      preset: "offline",
      models: [{ id: "fake", model: "fake:offline" }],
      transports: ["markdown"],
      split: "train",
      samplesPerCase: 1,
      judge: "fake:judge",
      budgetUsd: 1,
      estimatedCostUsd: 0,
      totals: { samples: 1, costUsd: 0 },
    };
    writeRun(legacy, root);
    const line = {
      case: "cafes-map",
      split: "train",
      tags: ["smoke"],
      model: "fake",
      modelName: "fake:offline",
      transport: "markdown",
      sample: 0,
      tiers: {
        validity: { pass: true, reasons: [] },
        fidelity: { pass: true, reasons: [] },
        judgement: { pass: true, reasons: [], score: 0.8 },
        quality: { pass: true, reasons: [], score: 0.8 },
      },
      promptTokens: 10,
      outputTokens: 5,
      costUsd: 0,
      judgeCostUsd: 0,
      components: ["Map"],
      surfaces: 1,
      output: { text: "ok", toolCalls: [], parseErrors: [] },
    };
    writeFileSync(
      `${root}legacy-run/samples.jsonl`,
      `${JSON.stringify(line)}\n`,
    );
    const { samples } = readRun("legacy-run", root);
    expect(samples).toEqual([line]);
    expect(readCases("legacy-run", root)).toBeUndefined();
  });
});
