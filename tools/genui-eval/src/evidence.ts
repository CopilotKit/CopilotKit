import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadCases, loadCasesFile } from "./cases";
import type { EvalCase, Split } from "./cases";
import type { Transport } from "./config";
import type { AgentCost, SampleTiming } from "./harness";
import { RESULTS_DIR, readCases } from "./results";
import type { RunRecord, SampleRecord, TierRecord } from "./results";
import { percentile, wilson } from "./stats";
import type { Rate } from "./stats";

/** The version of report.json. A reader checks it before it reads the rest. */
export const EVIDENCE_SCHEMA = "genui-eval/report@1";

/**
 * The median, p95 and p99 of some times in ms. `n` counts the samples
 * that have a time; a sample with none (no UI) is left out. All three are
 * `null` when no sample has a time.
 */
export interface Spread {
  median: number | null;
  p95: number | null;
  p99: number | null;
  n: number;
}

/** The five measures of one setup, over its samples. */
export interface SetupMeasures {
  /** The reply parses, follows A2UI 1.0 and sends every component it references. */
  validOutput: Rate;
  /** Every surface rendered in jsdom with a root and no crash. */
  render: Rate;
  /** The fidelity tier: the expected components and props, no rejected operation, no invented figure. */
  rightComponent: Rate;
  /** When the first surface with a root could render (stream timing). */
  firstRenderMs: Spread;
  /** When the last surface changed (stream timing). */
  finalRenderMs: Spread;
  /**
   * What generative UI costs the developer's agent: the median of each
   * field over the samples that know it (tokens estimated as characters /
   * 4). `null` when no sample knows it.
   */
  agentCost: {
    tools: number | null;
    toolTokens: number | null;
    contextTokens: number | null;
    outputTokens: number | null;
  };
}

/**
 * One setup: a model entry of the config with one transport. It holds
 * training and held-out samples; `splits` says how many of each.
 */
export interface SetupSummary {
  /** `<model>/<transport>`, e.g. "claude/markdown". */
  id: string;
  /** The model id of the config, e.g. "claude". */
  model: string;
  /** The model string, e.g. "anthropic/claude-sonnet-4.5". */
  modelName: string;
  transport: Transport;
  /** All samples of the setup. */
  samples: number;
  /** Samples per split. Held-out samples count in the measures too. */
  splits: Record<Split, number>;
  /** A rate counts only graded samples (a reply cut at the token cap is not graded). */
  measures: SetupMeasures;
  /** The mean prompt and output tokens of the model itself. */
  modelTokens: { prompt: number; output: number };
  /** The cost of the model calls, without judging. */
  costUsd: number;
}

/** A pass, a fail, or `null` when the sample could not be graded. */
export type Verdict = boolean | null;

/** One sample of one case: what it did and why each measure passed or failed. */
export interface SampleEvidence {
  /** The id of its setup, `<model>/<transport>`. */
  setup: string;
  /** The sample number within its case and setup. */
  sample: number;
  split: Split;
  pass: { validOutput: Verdict; render: Verdict; rightComponent: Verdict };
  reasons: {
    validOutput: string[];
    render: string[];
    rightComponent: string[];
    judgement: string[];
    quality: string[];
  };
  /** The judgement tier and the judge's score. */
  judgement: { pass: Verdict; score: number | null };
  /** The quality tier and the judge's score. */
  quality: { pass: Verdict; score: number | null };
  /** `null` when the run did not record it (older runs). */
  timing: SampleTiming | null;
  /** `null` when the run did not record it (older runs). */
  agentCost: AgentCost | null;
  /** The reply as the user reads it. `null` when the run did not record it. */
  visibleText: string | null;
  /** The A2UI surfaces as the client received them. `null` when the run did not record them. */
  surfaceContent: NonNullable<SampleRecord["surfaceContent"]> | null;
  /** How each surface rendered in jsdom, with its DOM. `null` when the run did not record it. */
  renders: NonNullable<SampleRecord["renders"]> | null;
  /** The run error of the reply, if any. */
  error: string | null;
  /** The cost of the model call, without judging. */
  costUsd: number;
}

/**
 * One case with the evidence of every sample that ran it. When the case
 * itself is not known (an older run whose cases file is gone), `history`,
 * `data` and `expected` are `null` and the request comes from a sample.
 */
export interface CaseEvidence {
  id: string;
  tags: string[];
  /** The user's message. `null` when neither the case nor a sample has it. */
  request: string | null;
  /** Earlier turns, oldest first. */
  history: NonNullable<EvalCase["history"]> | null;
  /** The context entries the app hands the agent: the test data. */
  data: NonNullable<EvalCase["context"]> | null;
  /** What a good answer does (`ui`, components, prop checks, `figuresFromData`). */
  expected: EvalCase["expect"] | null;
  /**
   * True when every sample passes valid output, and render and right
   * component do not fail (they are ungraded for a reply with no UI).
   */
  passed: boolean;
  samples: SampleEvidence[];
}

/** report.json: the measures per setup and the evidence per case of one run. */
export interface EvidenceReport {
  schema: typeof EVIDENCE_SCHEMA;
  /** When the report was built (ISO). */
  generatedAt: string;
  run: Pick<
    RunRecord,
    | "id"
    | "startedAt"
    | "finishedAt"
    | "gitSha"
    | "dirtyHash"
    | "preset"
    | "catalog"
    | "casesFile"
    | "spec"
    | "judge"
    | "stopped"
    | "skipped"
    | "totals"
  >;
  /** Where the surfaces rendered, and what that means for the results. */
  environment: { renderer: "jsdom"; note: string };
  /** One per model and transport, in the order they first appear in the samples. */
  setups: SetupSummary[];
  /**
   * One per training case, in the order of the run's cases (else of first
   * appearance). Held-out samples count in `setups` only.
   */
  cases: CaseEvidence[];
}

const ENVIRONMENT_NOTE =
  "Rendered in jsdom, a simulated browser, not a real one: no layout, no stylesheet, no paint. Times are stream timing, not browser paint.";

/** Validity reasons that belong to the render measure (see `scoreCode`). */
const RENDER_PREFIXES = ["render crash", "surface did not render"];

/** Why right component fails for a reply with no UI on a case that wants UI. */
const NO_UI_EXPECTED_UI = "no UI where the case expects UI";

const setupId = (s: SampleRecord) => `${s.model}/${s.transport}`;

/** The pass rate of some tier records, counting only the graded ones. */
function gradedRate(records: readonly TierRecord[]) {
  const graded = records.filter((r) => r.pass !== null);
  return wilson(graded.filter((r) => r.pass).length, graded.length);
}

function spread(values: readonly number[]) {
  const result: Spread = {
    median: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
    n: values.length,
  };
  return result;
}

/** The median of the known values, `null` when none is known. */
function medianOfKnown(values: ReadonlyArray<number | null | undefined>) {
  const known = values.filter((v): v is number => typeof v === "number");
  return percentile(known, 50);
}

function mean(values: readonly number[]) {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/**
 * The validOutput and render measures of a sample. An older sample has
 * only validity: its render and no-root reasons are the render measure, the
 * rest is valid output. Both are ungraded when validity was.
 */
function measuresOf(s: SampleRecord) {
  if (s.measures) return s.measures;
  const { pass, reasons } = s.tiers.validity;
  const isRender = (reason: string) =>
    RENDER_PREFIXES.some((prefix) => reason.startsWith(prefix));
  const render = reasons.filter(isRender);
  const validOutput = reasons.filter((reason) => !isRender(reason));
  const derive = (own: string[]): TierRecord => ({
    pass: pass === null ? null : own.length === 0,
    reasons: own,
  });
  return { validOutput: derive(validOutput), render: derive(render) };
}

/**
 * The three pass or fail measures of a sample. A reply with no UI has
 * nothing to render or to check against the catalog, so it does not pass
 * them by default:
 *
 * - render is ungraded;
 * - right component fails when the case expects UI. When it does not (or
 *   the case is unknown) it keeps a fidelity failure, such as a surface
 *   rejected for a target that is not mounted, and is otherwise ungraded.
 */
function gradedMeasures(s: SampleRecord, known: EvalCase | undefined) {
  const { validOutput, render } = measuresOf(s);
  const fidelity = s.tiers.fidelity;
  if (s.surfaces > 0) return { validOutput, render, rightComponent: fidelity };
  const expectsUI = (s.expectsUI ?? known?.expect.ui) === true;
  return {
    validOutput,
    render: { pass: null, reasons: ["no UI to render"] },
    rightComponent: expectsUI
      ? { pass: false, reasons: [NO_UI_EXPECTED_UI, ...fidelity.reasons] }
      : fidelity.pass === false
        ? fidelity
        : { pass: null, reasons: [] },
  } satisfies Record<string, TierRecord>;
}

function setupSummary(
  rows: readonly SampleRecord[],
  known: ReadonlyMap<string, EvalCase>,
) {
  const first = rows[0];
  const measures = rows.map((s) => gradedMeasures(s, known.get(s.case)));
  const timings = rows.flatMap((s) => (s.timing ? [s.timing] : []));
  const costs = rows.flatMap((s) => (s.agentCost ? [s.agentCost] : []));
  const summary: SetupSummary = {
    id: setupId(first),
    model: first.model,
    modelName: first.modelName,
    transport: first.transport,
    samples: rows.length,
    splits: {
      train: rows.filter((s) => s.split === "train").length,
      heldout: rows.filter((s) => s.split === "heldout").length,
    },
    measures: {
      validOutput: gradedRate(measures.map((m) => m.validOutput)),
      render: gradedRate(measures.map((m) => m.render)),
      rightComponent: gradedRate(measures.map((m) => m.rightComponent)),
      firstRenderMs: spread(
        timings.flatMap((t) =>
          t.firstRenderMs === null ? [] : [t.firstRenderMs],
        ),
      ),
      finalRenderMs: spread(
        timings.flatMap((t) =>
          t.finalRenderMs === null ? [] : [t.finalRenderMs],
        ),
      ),
      agentCost: {
        tools: medianOfKnown(costs.map((c) => c.tools)),
        toolTokens: medianOfKnown(costs.map((c) => c.toolTokens)),
        contextTokens: medianOfKnown(costs.map((c) => c.contextTokens)),
        outputTokens: medianOfKnown(costs.map((c) => c.outputTokens)),
      },
    },
    modelTokens: {
      prompt: mean(rows.map((s) => s.promptTokens)),
      output: mean(rows.map((s) => s.outputTokens)),
    },
    costUsd: rows.reduce((sum, s) => sum + s.costUsd, 0),
  };
  return summary;
}

function sampleEvidence(s: SampleRecord, known: EvalCase | undefined) {
  const { validOutput, render, rightComponent } = gradedMeasures(s, known);
  const { judgement, quality } = s.tiers;
  const evidence: SampleEvidence = {
    setup: setupId(s),
    sample: s.sample,
    split: s.split,
    pass: {
      validOutput: validOutput.pass,
      render: render.pass,
      rightComponent: rightComponent.pass,
    },
    reasons: {
      validOutput: validOutput.reasons,
      render: render.reasons,
      rightComponent: rightComponent.reasons,
      judgement: judgement.reasons,
      quality: quality.reasons,
    },
    judgement: { pass: judgement.pass, score: judgement.score ?? null },
    quality: { pass: quality.pass, score: quality.score ?? null },
    timing: s.timing ?? null,
    agentCost: s.agentCost ?? null,
    visibleText: s.visibleText ?? null,
    surfaceContent: s.surfaceContent ?? null,
    renders: s.renders ?? null,
    error: s.output.error ?? null,
    costUsd: s.costUsd,
  };
  return evidence;
}

function caseEvidence(
  id: string,
  rows: readonly SampleRecord[],
  known: EvalCase | undefined,
) {
  const samples = rows.map((s) => sampleEvidence(s, known));
  // Valid output must pass; render and right component must not fail (they
  // are ungraded for a reply that rightly shows no UI).
  const passed = samples.every(
    ({ pass }) =>
      pass.validOutput === true &&
      pass.render !== false &&
      pass.rightComponent !== false,
  );
  const evidence: CaseEvidence = known
    ? {
        id,
        tags: known.tags,
        request: known.message,
        history: known.history ?? [],
        data: known.context ?? [],
        expected: known.expect,
        passed,
        samples,
      }
    : {
        id,
        tags: rows[0].tags,
        request: rows.find((s) => s.request !== undefined)?.request ?? null,
        history: null,
        data: null,
        expected: null,
        passed,
        samples,
      };
  return evidence;
}

/** Groups items by a key, in the order the keys first appear. */
function groupBy<T>(items: readonly T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

/**
 * Builds report.json for a run: the five measures per setup (model and
 * transport) and the evidence of every sample, case by case. It reads no
 * file; pass the run's cases (see `resolveCases`).
 *
 * Samples of older runs have no `measures`: valid output and render are
 * then split out of their validity reasons, and timing, agent cost, reply
 * text, surfaces and renders are `null` (not recorded).
 *
 * @param data - The run and its samples, as `readRun` returns them.
 * @param options - `cases`: the run's cases, for the order of the cases
 *   and what each expects. A case not among them gets `expected: null`.
 *   `now`: the time to stamp as `generatedAt` (default: now).
 *
 * @example
 * const data = readRun("latest");
 * const report = buildEvidenceReport(data, { cases: resolveCases(data.run) });
 */
export function buildEvidenceReport(
  data: { run: RunRecord; samples: SampleRecord[] },
  options: { cases?: EvalCase[]; now?: Date } = {},
) {
  const { run, samples } = data;
  const known = new Map((options.cases ?? []).map((c) => [c.id, c]));
  // Held-out samples count in the setup totals only: their details would
  // show the exam to whoever tunes the prompt (see AGENTS.md).
  const byCase = groupBy(
    samples.filter((s) => s.split === "train"),
    (s) => s.case,
  );
  const caseOrder = [
    ...(options.cases ?? []).map((c) => c.id).filter((id) => byCase.has(id)),
    ...[...byCase.keys()].filter((id) => !known.has(id)),
  ];
  const setups = groupBy(samples, setupId);
  const report: EvidenceReport = {
    schema: EVIDENCE_SCHEMA,
    generatedAt: (options.now ?? new Date()).toISOString(),
    run: {
      id: run.id,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      gitSha: run.gitSha,
      dirtyHash: run.dirtyHash,
      preset: run.preset,
      catalog: run.catalog,
      casesFile: run.casesFile,
      spec: run.spec,
      judge: run.judge,
      stopped: run.stopped,
      skipped: run.skipped,
      totals: run.totals,
    },
    environment: { renderer: "jsdom", note: ENVIRONMENT_NOTE },
    setups: [...setups.values()].map((rows) => setupSummary(rows, known)),
    cases: caseOrder.map((id) =>
      caseEvidence(id, byCase.get(id) ?? [], known.get(id)),
    ),
  };
  return report;
}

/**
 * The cases of a run, for `buildEvidenceReport`: the copy the run made at
 * its start (cases.jsonl). A run without that copy falls back to its cases
 * file, else to the tool's own train and held-out cases. When the run used
 * a cases file that is gone, the result is empty: a case of the tool's own
 * set with the same id may expect something else.
 *
 * @param run - The run, as `readRun` returns it.
 * @param root - The results folder (default: `RESULTS_DIR`).
 */
export function resolveCases(run: RunRecord, root = RESULTS_DIR) {
  const copied = readCases(run.id, root);
  if (copied) return copied;
  if (run.casesFile === undefined)
    return [...loadCases("train"), ...loadCases("heldout")];
  if (!existsSync(resolve(run.casesFile))) return [];
  return loadCasesFile(run.casesFile);
}
