import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import type { GenerativeUISurfaceContent } from "@copilotkit/shared";
import type { EvalCase, Split } from "./cases";
import type { ModelEntry, Transport } from "./config";
import type { AgentCost, SampleTiming } from "./harness";
import type { SurfaceCheck } from "./render-check";

/** Where runs are written: results/ next to the tool, or $GENUI_EVAL_RESULTS. */
export const RESULTS_DIR = process.env.GENUI_EVAL_RESULTS
  ? `${process.env.GENUI_EVAL_RESULTS.replace(/\/$/, "")}/`
  : fileURLToPath(new URL("../results/", import.meta.url));

/** The four tiers, in order of importance. */
export const TIERS = ["validity", "fidelity", "judgement", "quality"] as const;
export type Tier = (typeof TIERS)[number];

/** One tier of one sample. `pass: null` when it could not be graded (the judge failed). */
export interface TierRecord {
  pass: boolean | null;
  reasons: string[];
  /** The judge's score, for judgement and quality. */
  score?: number | null;
}

/** One line of samples.jsonl. */
export interface SampleRecord {
  case: string;
  /** The request of the case as the sample ran it; absent in older runs. */
  request?: string;
  /** A hash of the whole case (request, context, history, expectations); absent in older runs. */
  caseHash?: string;
  split: Split;
  tags: string[];
  /** The model id of the config, e.g. "claude". */
  model: string;
  /** The model string, e.g. "anthropic/claude-sonnet-4.5". */
  modelName: string;
  /** The host that answered (OpenRouter). */
  host?: string;
  /** Where the model call was captured (the codex backend). */
  log?: string;
  /** Fence lines that were repaired before parsing (a run with `repair`). */
  repairedLines?: number;
  /** True when the reply was cut at the output token cap: validity is then ungraded. */
  cut?: boolean;
  transport: Transport;
  sample: number;
  tiers: Record<Tier, TierRecord>;
  /** Validity after recovery; absent in legacy results. */
  recoveredValidity?: TierRecord;
  promptTokens: number;
  outputTokens: number;
  /** Cost of the model call. */
  costUsd: number;
  /** Cost of judging it. */
  judgeCostUsd: number;
  /** Components the reply used. */
  components: string[];
  /** Number of surfaces. */
  surfaces: number;
  /**
   * The two parts of validity: the reply parses, follows A2UI and sends
   * every component it references (`validOutput`), and every surface
   * renders with a root and no crash (`render`). Absent in older runs.
   */
  measures?: { validOutput: TierRecord; render: TierRecord };
  /**
   * The case expects UI. Kept on the sample so the report can grade a
   * held-out reply with no UI without reading the held-out case. Absent in
   * older runs.
   */
  expectsUI?: boolean;
  /** When the UI could first and last render (stream timing). Absent in older runs. */
  timing?: SampleTiming;
  /** What generative UI cost the developer's agent. Absent in older runs. */
  agentCost?: AgentCost;
  /** The reply as the user reads it. Absent in older runs. */
  visibleText?: string;
  /** The A2UI surfaces as the client received them. Absent in older runs. */
  surfaceContent?: GenerativeUISurfaceContent[];
  /**
   * How each surface rendered in jsdom, with its DOM (capped) when it
   * rendered. Absent in older runs.
   */
  renders?: Array<
    Pick<SurfaceCheck, "surfaceId" | "rendered" | "crash" | "html">
  >;
  /** The reply, for `failures`. */
  output: {
    text: string;
    toolCalls: unknown[];
    parseErrors: string[];
    error?: string;
  };
}

/** run.json */
export interface RunRecord {
  id: string;
  kind: "run" | "optimize-candidate";
  startedAt: string;
  finishedAt?: string;
  gitSha: string;
  /** A hash of the uncommitted changes, when there are any. */
  dirtyHash?: string;
  /** A short hash of each rendered system prompt, by transport. */
  promptHashes: Partial<Record<Transport, string>>;
  /** Prompt tokens of each rendered system prompt, by transport (estimate: characters / 4). */
  promptSizes: Partial<Record<Transport, number>>;
  /** A spec file, when the run used one. */
  spec?: string;
  /** True when broken fence lines were repaired before parsing. */
  repair?: boolean;
  /** Description overrides that name no component or prop. */
  unknownDescriptions?: string[];
  /** The catalog id, when the run did not use the standard catalog. */
  catalog?: string;
  /** The catalog manifest file of a run with another catalog. */
  catalogFile?: string;
  /** The cases file, when the run did not use the tool's own cases. */
  casesFile?: string;
  /** Cases a model did not run, and why (a Compose server skips the cases that expect no UI). */
  skipped?: Array<{ case: string; model: string; reason: string }>;
  preset: string;
  models: Array<Pick<ModelEntry, "id" | "model" | "provider" | "params">>;
  /** Absent in legacy runs, whose validity includes client recovery. */
  validityMode?: "raw";
  transports: Transport[];
  split: Split | "both";
  samplesPerCase: number;
  judge: string;
  budgetUsd: number;
  estimatedCostUsd: number;
  /**
   * Set when the run stopped early: before a sample the budget could not
   * cover, or when the provider refused calls for lack of credit or
   * because the call was not signed in.
   */
  stopped?: "budget" | "credits" | "unauthorized";
  totals: { samples: number; costUsd: number };
}

export function runDir(id: string, root = RESULTS_DIR) {
  return `${root}${id}/`;
}

/** A sortable run id: the start time plus a short random part. */
export function newRunId(now = new Date()) {
  const stamp = now
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "_")
    .slice(0, 19);
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

export function writeRun(run: RunRecord, root = RESULTS_DIR) {
  const dir = runDir(run.id, root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}run.json`, `${JSON.stringify(run, null, 2)}\n`);
}

export function appendSample(
  id: string,
  sample: SampleRecord,
  root = RESULTS_DIR,
) {
  const dir = runDir(id, root);
  mkdirSync(dir, { recursive: true });
  appendFileSync(`${dir}samples.jsonl`, `${JSON.stringify(sample)}\n`);
}

/** Writes the cases of a run to cases.jsonl, one case per line. */
export function writeCases(id: string, cases: EvalCase[], root = RESULTS_DIR) {
  const dir = runDir(id, root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    `${dir}cases.jsonl`,
    cases.map((c) => `${JSON.stringify(c)}\n`).join(""),
  );
}

/**
 * The cases a run copied at its start (cases.jsonl). Undefined for a run
 * written before runs copied their cases.
 */
export function readCases(id: string, root = RESULTS_DIR) {
  const file = `${runDir(id, root)}cases.jsonl`;
  if (!existsSync(file)) return undefined;
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as EvalCase);
}

/** Reads a run and its samples. `id` may be "latest". */
export function readRun(
  id: string,
  root = RESULTS_DIR,
): { run: RunRecord; samples: SampleRecord[] } {
  const resolved = id === "latest" ? latestRunId(root) : id;
  if (!resolved) throw new Error(`No runs in ${root}`);
  const dir = runDir(resolved, root);
  if (!existsSync(`${dir}run.json`))
    throw new Error(`No run "${resolved}" in ${root}`);
  const run = JSON.parse(readFileSync(`${dir}run.json`, "utf8")) as RunRecord;
  const file = `${dir}samples.jsonl`;
  const samples = existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as SampleRecord)
    : [];
  return { run, samples };
}

/** The newest plain run (not an optimizer candidate). */
export function latestRunId(root = RESULTS_DIR): string | undefined {
  if (!existsSync(root)) return undefined;
  // By the recorded start time: ids of runs started in the same second do not sort.
  return readdirSync(root)
    .filter((name) => existsSync(`${root}${name}/run.json`))
    .map(
      (name) =>
        JSON.parse(
          readFileSync(`${root}${name}/run.json`, "utf8"),
        ) as RunRecord,
    )
    .filter((run) => run.kind === "run")
    .sort(
      (a, b) =>
        a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id),
    )
    .at(-1)?.id;
}
