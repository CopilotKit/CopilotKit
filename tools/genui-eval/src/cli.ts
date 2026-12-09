import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkCasesFit, loadCases, loadCasesFile, selectCases } from "./cases";
import type { EvalCase } from "./cases";
import {
  appFunctions,
  catalogSource,
  isStandard,
  loadCatalog,
} from "./catalog";
import type { EvalConfig, Preset, Transport } from "./config";
import { resolvePlan, TRANSPORTS } from "./config";
import { estimateTokens } from "./cost";
import { buildEvidenceReport, resolveCases } from "./evidence";
import { renderedPrompts } from "./harness";
import { calibrate, readLabels } from "./judge";
import type { LabelRow } from "./judge";
import { buildReport, failures, formatReport } from "./report";
import { renderReportHtml } from "./report-html";
import { TIERS, readRun, runDir } from "./results";
import { defaultGenerativeUIPromptSpec } from "@copilotkit/shared";
import type { Tier } from "./results";
import { isComposeModel } from "./compose";
import { estimateRun, planTasks, runEval } from "./run";
import { loadSpec } from "./spec";

const TOOL_ROOT = fileURLToPath(new URL("../", import.meta.url));

const USAGE = `genui-eval: measure and improve the A2UI output of the generative UI prompts

  run        [--preset full] [--models a,b] [--judge model] [--effort low|medium|high|xhigh|max]
             [--agent url] [--catalog standard|bi|file.json] [--cases-file file.jsonl]
             [--codex-concurrency n] [--repair] [--cases all|tag:<t>] [--samples n]
             [--transports markdown,tool] [--split both|train|heldout]
             [--budget usd] [--spec file.json] [--estimate]
  report     <run|latest> [--base <run>] [--html [--out dir]]
             --html writes report.json and report.html to --out (default: the
             run's folder) and prints only their two paths, not the text report
  failures   <run|latest> [--model id] [--tier validity|fidelity|judgement|quality]
             [--case id] [--limit n]
  prompt     [--transport markdown|tool] [--spec file.json] [--export-spec]
             [--catalog standard|bi|file.json]
  optimize   disabled for now: the prompt is improved by hand (see AGENTS.md)
  label      <run|latest> [--n 20]       write samples to grade by hand
  calibrate  <labels.jsonl>              agreement of the judge with the hand labels

Every command takes --json and --config <file> (default eval.config.ts).
--models takes config ids or model strings: "codex:gpt-5.6-luna" runs through the
local Codex CLI (signed in with ChatGPT, captured in results/codex/); --codex-concurrency
sets how many codex calls run at once (default: codexConcurrency in the config, 1).
OpenRouter models need OPENROUTER_API_KEY; codex models and --preset offline need none.

--agent runs the cases against an agent endpoint instead of the built-in agent:
"<url>" or "agui:<url>" for any AG-UI agent, "runtime:<url>" for the agent run
route of a CopilotKit runtime (.../agent/<id>/run), "compose:<url>" for the
compose tool of a Compose MCP server (key: COMPOSE_API_KEY). It replaces the preset's
models; it needs no model key, but the judge does. --catalog offers another catalog
instead of the standard one: "bi" for the business-intelligence catalog (biUI, rendered
with its real components), or a catalog manifest (JSON, e.g. buildCatalogManifest(ui) or
Compose's toComposeCatalog(ui)); --cases-file gives the cases for it (JSONL, the format
of cases/train.jsonl without "catalog"; fixtures/catalogs/bi.cases.jsonl for "bi").`;

const options = {
  json: { type: "boolean" },
  config: { type: "string" },
  preset: { type: "string" },
  models: { type: "string" },
  agent: { type: "string" },
  catalog: { type: "string" },
  "cases-file": { type: "string" },
  judge: { type: "string" },
  effort: { type: "string" },
  "codex-concurrency": { type: "string" },
  repair: { type: "boolean" },
  cases: { type: "string" },
  samples: { type: "string" },
  transports: { type: "string" },
  transport: { type: "string" },
  split: { type: "string" },
  budget: { type: "string" },
  spec: { type: "string" },
  estimate: { type: "boolean" },
  "export-spec": { type: "boolean" },
  base: { type: "string" },
  html: { type: "boolean" },
  out: { type: "string" },
  model: { type: "string" },
  tier: { type: "string" },
  case: { type: "string" },
  limit: { type: "string" },
  rounds: { type: "string" },
  batch: { type: "string" },
  from: { type: "string" },
  n: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

type Flag = keyof typeof options;

/** The flags each command reads, besides --json, --config and --help. */
const COMMAND_FLAGS: Record<string, readonly Flag[]> = {
  run: [
    "preset",
    "models",
    "agent",
    "catalog",
    "cases-file",
    "judge",
    "effort",
    "codex-concurrency",
    "repair",
    "cases",
    "samples",
    "transports",
    "split",
    "budget",
    "spec",
    "estimate",
  ],
  report: ["base", "html", "out"],
  failures: ["model", "tier", "case", "limit"],
  prompt: ["transport", "spec", "export-spec", "catalog"],
  // optimize is left out: it is disabled and refuses any call.
  label: ["n"],
  calibrate: [],
};

/**
 * Throws on a flag the command does not read: the commands share one flag
 * table, so `run --case x` would otherwise run everything.
 */
export function checkFlags(command: string, values: Partial<Values>) {
  const allowed = COMMAND_FLAGS[command];
  if (!allowed) return;
  for (const flag of Object.keys(values) as Flag[]) {
    if (["json", "config", "help"].includes(flag) || allowed.includes(flag))
      continue;
    if (command === "run" && flag === "transport") {
      throw new Error(
        "run does not take --transport: it measures markdown only for now; --transports markdown,tool adds the tool transport",
      );
    }
    throw new Error(
      `${command} does not take --${flag} (it takes ${allowed.map((f) => `--${f}`).join(", ") || "no flags"})`,
    );
  }
}

type Values = ReturnType<
  typeof parseArgs<{ options: typeof options; allowPositionals: true }>
>["values"];

async function loadConfig(file?: string): Promise<EvalConfig> {
  const path = resolve(file ?? `${TOOL_ROOT}eval.config.ts`);
  const module = (await import(pathToFileURL(path).href)) as {
    default: EvalConfig;
  };
  return module.default;
}

const list = (value?: string) =>
  value
    ? value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
/** A non-negative number from a flag, or undefined when the flag is not set. Throws on anything else. */
export const num = (value: string | undefined, name: string) => {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0)
    throw new Error(`--${name} must be a number, got "${value}"`);
  return n;
};

/** The model string of an --agent value: a bare URL is an AG-UI agent. */
export function agentModel(value: string) {
  if (/^(agui|runtime|compose):/.test(value)) return value;
  if (/^https?:\/\//.test(value)) return `agui:${value}`;
  throw new Error(
    `--agent must be an http(s) URL, "agui:<url>", "runtime:<url>" or "compose:<url>", got "${value}"`,
  );
}

/**
 * The cases of a run: those of --cases-file (all in one split, "train"),
 * or the tool's own cases of the chosen splits.
 */
function runCases(
  values: Values,
  selector: Preset["cases"],
  splits: Array<"train" | "heldout">,
): Array<{ case: EvalCase; split: "train" | "heldout" }> {
  if (values["cases-file"]) {
    return selectCases(loadCasesFile(values["cases-file"]), selector).map(
      (c) => ({ case: c, split: "train" as const }),
    );
  }
  return splits.flatMap((split) =>
    selectCases(loadCases(split), selector).map((c) => ({ case: c, split })),
  );
}

function planOf(config: EvalConfig, values: Values) {
  const transports = list(values.transports) as Transport[] | undefined;
  for (const t of transports ?? []) {
    if (!TRANSPORTS.includes(t)) throw new Error(`Unknown transport "${t}"`);
  }
  const efforts = ["low", "medium", "high", "xhigh", "max"] as const;
  const effort = values.effort as (typeof efforts)[number] | undefined;
  if (effort && !efforts.includes(effort)) {
    throw new Error(
      `--effort must be one of ${efforts.join(", ")}, got "${effort}"`,
    );
  }
  if (values.agent && values.models) {
    throw new Error(
      "--agent replaces the models: pass --agent or --models, not both",
    );
  }
  const plan = resolvePlan(config, values.preset ?? "full", {
    models: values.agent ? [agentModel(values.agent)] : list(values.models),
    judge: values.judge,
    reasoningEffort: effort,
    cases: values.cases as Preset["cases"] | undefined,
    samples: num(values.samples, "samples"),
    transports,
  });
  // The report and --model name the endpoint "agent" (or "compose"); the URL
  // stays its model name.
  if (values.agent)
    plan.models = plan.models.map((m) => ({
      ...m,
      id: isComposeModel(m.model) ? "compose" : "agent",
    }));
  return plan;
}

function print(values: Values, json: unknown, text: string) {
  process.stdout.write(
    values.json ? `${JSON.stringify(json, null, 2)}\n` : `${text}\n`,
  );
}

async function commandRun(config: EvalConfig, values: Values) {
  const plan = planOf(config, values);
  const split = (values.split ?? "both") as "both" | "train" | "heldout";
  if (!["both", "train", "heldout"].includes(split))
    throw new Error(`--split must be both, train or heldout`);
  const spec = values.spec ? loadSpec(values.spec) : undefined;
  const budgetUsd = num(values.budget, "budget") ?? config.budgetUsd;
  const splits: Array<"train" | "heldout"> =
    split === "both" ? ["train", "heldout"] : [split];
  if (values["cases-file"] && values.split) {
    throw new Error(
      "--split picks the tool's own cases; a --cases-file has no splits",
    );
  }
  const cases = runCases(values, plan.cases, splits);
  if (cases.length === 0) throw new Error("no cases match");
  const caseCount = cases.length;
  const catalog = loadCatalog(catalogSource(values.catalog));
  checkCasesFit(
    cases.map((c) => c.case),
    { id: catalog.id, standard: isStandard(catalog) },
  );
  const { tasks, skipped } = planTasks(cases, plan);
  const estimate = estimateRun({
    config,
    plan,
    spec,
    catalog,
    caseCount,
    tasks,
  });
  const samples = tasks.length;
  process.stderr.write(
    `${samples} samples (${caseCount} cases × ${plan.models.length} models × ${plan.transports.length} transports × ${plan.samples}${skipped.length ? `, ${skipped.length} skipped` : ""}), estimated $${estimate.toFixed(2)}, budget $${budgetUsd.toFixed(2)}\n`,
  );
  for (const s of skipped) {
    process.stderr.write(`  skip ${s.case} for ${s.model}: ${s.reason}\n`);
  }
  if (values.estimate)
    return print(
      values,
      { samples, estimatedCostUsd: estimate, budgetUsd },
      "",
    );
  const run = await runEval({
    config,
    plan,
    split: values["cases-file"] ? "train" : split,
    budgetUsd,
    spec,
    specFile: values.spec,
    catalog,
    cases,
    ...(values["cases-file"]
      ? { casesFile: resolve(values["cases-file"]) }
      : {}),
    repair: values.repair,
    onProgress: values.json
      ? undefined
      : (done, total, s) =>
          process.stderr.write(
            `\r${done}/${total}  ${s.model} ${s.transport} ${s.case}`.padEnd(
              70,
            ),
          ),
  });
  if (!values.json) process.stderr.write("\n");
  const data = readRun(run.id);
  // The tiers count only graded samples, so a failing judge hides behind
  // wide intervals: say how many it could not grade.
  const ungraded = data.samples.filter(
    (sample) => sample.tiers.quality.pass === null,
  ).length;
  if (ungraded > 0) {
    process.stderr.write(
      `warning: the judge could not grade ${ungraded} of ${data.samples.length} samples; judgement and quality cover the others only\n`,
    );
  }
  const report = buildReport(data);
  print(values, report, formatReport(report));
}

function commandReport(values: Values, positionals: string[]) {
  if (values.out && !values.html) throw new Error("--out goes with --html");
  if (values.html && values.base)
    throw new Error(
      "--html reports one run: drop --base, or drop --html to compare two runs",
    );
  const data = readRun(positionals[0] ?? "latest");
  if (values.html) return writeHtmlReport(values, data);
  const base = values.base ? readRun(values.base) : undefined;
  const report = buildReport(data, base);
  print(values, report, formatReport(report));
}

/**
 * Writes report.json and report.html of a run to --out (default: the run's
 * folder) and prints their absolute paths.
 */
function writeHtmlReport(values: Values, data: ReturnType<typeof readRun>) {
  const report = buildEvidenceReport(data, { cases: resolveCases(data.run) });
  const dir = resolve(values.out ?? runDir(data.run.id));
  mkdirSync(dir, { recursive: true });
  const paths = {
    json: resolve(dir, "report.json"),
    html: resolve(dir, "report.html"),
  };
  writeFileSync(paths.json, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(paths.html, renderReportHtml(report));
  print(values, paths, `${paths.json}\n${paths.html}`);
}

/**
 * The request of a case of an older run, by case id: from its cases file, or
 * the training cases. A newer run keeps the request of each sample, so the
 * cases are read only the first time a sample without one asks, and a cases
 * file changed since never blocks reading a newer run.
 */
function caseMessages(run: { casesFile?: string }) {
  let messages: Record<string, string> | undefined;
  return (id: string): string | undefined => {
    if (!messages) {
      const cases =
        run.casesFile && existsSync(resolve(run.casesFile))
          ? loadCasesFile(run.casesFile)
          : loadCases("train");
      messages = Object.fromEntries(cases.map((c) => [c.id, c.message]));
    }
    return messages[id];
  };
}

function commandFailures(values: Values, positionals: string[]) {
  const { run, samples } = readRun(positionals[0] ?? "latest");
  if (values.tier && !TIERS.includes(values.tier as Tier))
    throw new Error(`Unknown tier "${values.tier}"`);
  const messageOf = caseMessages(run);
  const rows = failures(samples, {
    model: values.model,
    tier: values.tier as Tier | undefined,
    case: values.case,
    limit: num(values.limit, "limit"),
  }).map(({ request, ...row }) => ({
    ...row,
    message: request ?? messageOf(row.case),
  }));
  const text = rows
    .map(
      (r) =>
        `── ${r.case} · ${r.model} · ${r.transport} #${r.sample}\nrequest: ${r.message}\n${Object.entries(
          r.failed,
        )
          .map(
            ([tier, reasons]) => `${tier}: ${(reasons as string[]).join("; ")}`,
          )
          .join(
            "\n",
          )}\nreply:\n${r.reply || JSON.stringify(r.toolCalls).slice(0, 2000)}\n`,
    )
    .join("\n");
  print(values, rows, text || "no failing training samples");
}

function commandPrompt(values: Values) {
  const spec = values.spec ? loadSpec(values.spec) : undefined;
  // The spec itself, to edit and pass back with --spec.
  if (values["export-spec"]) {
    process.stdout.write(
      `${JSON.stringify(spec ?? defaultGenerativeUIPromptSpec(), null, 2)}\n`,
    );
    return;
  }
  const catalog = loadCatalog(catalogSource(values.catalog));
  const prompts = renderedPrompts(spec, catalog.ui, appFunctions(catalog));
  const transport = values.transport as Transport | undefined;
  if (transport && !TRANSPORTS.includes(transport))
    throw new Error(`Unknown transport "${transport}"`);
  const shown: Record<string, string> = transport
    ? { [transport]: prompts[transport] }
    : prompts;
  print(
    values,
    shown,
    Object.entries(shown)
      .map(
        ([t, text]) =>
          `===== ${t} (~${estimateTokens(text)} tokens) =====\n${text}`,
      )
      .join("\n"),
  );
}

function commandLabel(values: Values, positionals: string[]) {
  const { run, samples } = readRun(positionals[0] ?? "latest");
  const n = num(values.n, "n") ?? 20;
  // Training samples the judge graded, spread over the judge's scores.
  const graded = samples
    .filter((s) => s.split === "train" && s.tiers.judgement.score != null)
    .sort(
      (a, b) => (a.tiers.judgement.score ?? 0) - (b.tiers.judgement.score ?? 0),
    );
  const step = Math.max(1, Math.floor(graded.length / n));
  const picked = graded.filter((_, i) => i % step === 0).slice(0, n);
  const messageOf = caseMessages(run);
  const rows: LabelRow[] = picked.map((s) => ({
    key: `${s.case}|${s.model}|${s.transport}|${s.sample}`,
    case: s.case,
    message: s.request ?? messageOf(s.case) ?? "",
    reply: s.output.text,
    surfaces: s.output.toolCalls.length
      ? JSON.stringify(s.output.toolCalls)
      : "",
    judge: {
      judgement: s.tiers.judgement.score ?? null,
      quality: s.tiers.quality.score ?? null,
    },
    human: { judgement: null, quality: null },
  }));
  const dir = `${TOOL_ROOT}labels/`;
  mkdirSync(dir, { recursive: true });
  const file = `${dir}${run.id}.jsonl`;
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  print(
    values,
    { file, rows: rows.length },
    `wrote ${rows.length} samples to ${file}\nset "human" to 0 or 1 for judgement and quality, then: genui-eval calibrate ${file}`,
  );
}

function commandCalibrate(values: Values, positionals: string[]) {
  if (!positionals[0]) throw new Error("calibrate needs a labels file");
  const result = calibrate(readLabels(positionals[0]));
  const line = (tier: "judgement" | "quality") => {
    const r = result[tier];
    return r.agreement === null
      ? `${tier}: no labels`
      : `${tier}: ${(r.agreement * 100).toFixed(0)}% agreement over ${r.labelled} labels ${r.agreement >= 0.8 ? "(ok)" : "(below 80%: refine the rubric before trusting the judge)"}`;
  };
  print(values, result, `${line("judgement")}\n${line("quality")}`);
}

export async function main(argv = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({
    args: argv,
    options,
    allowPositionals: true,
  });
  const [command, ...rest] = positionals;
  if (!command || values.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  checkFlags(command, values);
  const loaded = await loadConfig(values.config);
  const codexConcurrency = num(
    values["codex-concurrency"],
    "codex-concurrency",
  );
  if (
    codexConcurrency !== undefined &&
    (!Number.isInteger(codexConcurrency) || codexConcurrency < 1)
  ) {
    throw new Error("--codex-concurrency must be a whole number of at least 1");
  }
  const config = codexConcurrency ? { ...loaded, codexConcurrency } : loaded;
  switch (command) {
    case "run":
      return commandRun(config, values);
    case "report":
      return commandReport(values, rest);
    case "failures":
      return commandFailures(values, rest);
    case "prompt":
      return commandPrompt(values);
    case "label":
      return commandLabel(values, rest);
    case "calibrate":
      return commandCalibrate(values, rest);
    case "optimize":
      // The search is kept but switched off: for now we improve the prompt by
      // hand, reading the failures of each run (see AGENTS.md).
      throw new Error(
        "optimize is disabled for now: improve the prompt by hand with the loop in AGENTS.md.",
      );
    default:
      throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
  }
}

/**
 * Keys from tools/genui-eval/.env (git-ignored), one KEY=value per line.
 * They win over the shell, so the key kept for the eval is the one used.
 */
function loadDotEnv() {
  const file = `${TOOL_ROOT}.env`;
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) process.env[match[1]] = match[2];
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  loadDotEnv();
  main().catch((error: unknown) => {
    process.stderr.write(`genui-eval: ${(error as Error).message}\n`);
    process.exit(1);
  });
}

export type { Values };
