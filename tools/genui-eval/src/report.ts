import type { Transport } from "./config";
import { TIERS } from "./results";
import type { RunRecord, SampleRecord, Tier } from "./results";
import { clearlyDifferent, wilson } from "./stats";
import type { Rate } from "./stats";

export type TierRates = Record<Tier, Rate>;

/** The pass rate of each tier over some samples. A sample a tier could not grade is left out of that tier. */
export function tierRates(samples: readonly SampleRecord[]): TierRates {
  return Object.fromEntries(
    TIERS.map((tier) => {
      const graded = samples.filter((s) => s.tiers[tier].pass !== null);
      return [
        tier,
        wilson(graded.filter((s) => s.tiers[tier].pass).length, graded.length),
      ];
    }),
  ) as TierRates;
}

/**
 * One number for a set of samples: the mean pass rate of validity, fidelity
 * and judgement. A tier with no graded sample is left out; `null` when none
 * has one.
 */
export function overallScore(rates: TierRates) {
  const graded = [rates.validity, rates.fidelity, rates.judgement]
    .map((r) => r.rate)
    .filter((r): r is number => r !== null);
  return graded.length ? mean(graded) : null;
}

/** A reason without the parts that differ per sample, so the same problem groups together. */
export function reasonKey(reason: string) {
  return reason
    .replace(/"[^"]{0,80}"/g, '"…"')
    .replace(/\b\d+(\.\d+)?\b/g, "N")
    .slice(0, 140);
}

export interface ModelReport {
  model: string;
  modelName: string;
  hosts: string[];
  /** Training samples, by tier. */
  train: TierRates;
  /** Training samples, by transport and tier. */
  byTransport: Partial<Record<Transport, TierRates>>;
  /** Held-out samples: totals only. */
  heldout?: TierRates;
  /** The most common failure reasons (training samples only). */
  topFailures: Array<{ reason: string; count: number }>;
  promptTokens: Partial<Record<Transport, number>>;
  /** Samples cut at the output token cap: their validity is ungraded. */
  cut: number;
  recoveredValidity: { train: Rate; heldout?: Rate; repairedLines: number };
  costUsd: number;
  costPerValidSurfaceUsd: number | null;
}

export interface Report {
  run: Pick<
    RunRecord,
    | "id"
    | "preset"
    | "gitSha"
    | "dirtyHash"
    | "promptHashes"
    | "promptSizes"
    | "stopped"
    | "spec"
    | "catalog"
    | "casesFile"
    | "skipped"
    | "judge"
    | "validityMode"
  >;
  models: ModelReport[];
  /** The weakest tags (training samples), by overall score. */
  weakestTags: Array<{ tag: string; score: number; samples: number }>;
  totals: {
    samples: number;
    costUsd: number;
    overall: number | null;
    heldoutOverall: number | null;
  };
  base?: {
    id: string;
    /** Rate differences, this run minus the base, per model and tier. */
    delta: Array<{
      model: string;
      split: "train" | "heldout";
      tier: Tier;
      delta: number;
      clear: boolean;
    }>;
    promptSizes: RunRecord["promptSizes"];
    /** Why the two runs may not compare like for like. */
    warnings: string[];
  };
}

const mean = (xs: number[]) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;

function modelReport(
  model: string,
  samples: SampleRecord[],
  transports: Transport[],
): ModelReport {
  const train = samples.filter((s) => s.split === "train");
  const heldout = samples.filter((s) => s.split === "heldout");
  const counts = new Map<string, number>();
  for (const s of train) {
    for (const tier of TIERS) {
      // An ungraded tier (judge failed, reply cut) keeps its reasons for the record only.
      if (s.tiers[tier].pass !== false) continue;
      for (const reason of s.tiers[tier].reasons) {
        const key = `${tier}: ${reasonKey(reason)}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  const valid = samples.filter((s) => s.surfaces > 0 && s.tiers.validity.pass);
  const validSurfaces = valid.reduce((sum, s) => sum + s.surfaces, 0);
  const cost = samples.reduce((sum, s) => sum + s.costUsd + s.judgeCostUsd, 0);
  const recoveredRate = (rows: SampleRecord[]) => {
    const graded = rows.flatMap((s) =>
      s.recoveredValidity?.pass == null ? [] : [s.recoveredValidity],
    );
    return wilson(graded.filter((tier) => tier.pass).length, graded.length);
  };
  return {
    model,
    modelName: samples[0]?.modelName ?? model,
    hosts: [
      ...new Set(samples.map((s) => s.host).filter((h): h is string => !!h)),
    ],
    train: tierRates(train),
    byTransport: Object.fromEntries(
      transports.map((t) => [
        t,
        tierRates(train.filter((s) => s.transport === t)),
      ]),
    ),
    ...(heldout.length > 0 ? { heldout: tierRates(heldout) } : {}),
    topFailures: [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([reason, count]) => ({ reason, count })),
    promptTokens: Object.fromEntries(
      transports.map((t) => [
        t,
        Math.round(
          mean(
            samples.filter((s) => s.transport === t).map((s) => s.promptTokens),
          ),
        ),
      ]),
    ),
    cut: samples.filter((s) => s.cut).length,
    recoveredValidity: {
      train: recoveredRate(train),
      ...(heldout.length ? { heldout: recoveredRate(heldout) } : {}),
      repairedLines: samples.reduce(
        (total, s) => total + (s.repairedLines ?? 0),
        0,
      ),
    },
    costUsd: cost,
    costPerValidSurfaceUsd: validSurfaces > 0 ? cost / validSurfaces : null,
  };
}

/**
 * The report of a run: per model, the pass rate of each tier with its
 * interval, the main failures, prompt tokens and cost. Held-out samples
 * appear only as totals. With a base run, the differences.
 */
export function buildReport(
  data: { run: RunRecord; samples: SampleRecord[] },
  base?: { run: RunRecord; samples: SampleRecord[] },
): Report {
  const { run, samples } = data;
  const ids = [...new Set(samples.map((s) => s.model))];
  const models = ids.map((id) =>
    modelReport(
      id,
      samples.filter((s) => s.model === id),
      run.transports,
    ),
  );
  const train = samples.filter((s) => s.split === "train");
  const heldout = samples.filter((s) => s.split === "heldout");
  const tags = [...new Set(train.flatMap((s) => s.tags))];
  const report: Report = {
    run: {
      id: run.id,
      preset: run.preset,
      gitSha: run.gitSha,
      ...(run.dirtyHash ? { dirtyHash: run.dirtyHash } : {}),
      promptHashes: run.promptHashes,
      promptSizes: run.promptSizes,
      ...(run.stopped ? { stopped: run.stopped } : {}),
      ...(run.spec ? { spec: run.spec } : {}),
      ...(run.catalog ? { catalog: run.catalog } : {}),
      ...(run.casesFile ? { casesFile: run.casesFile } : {}),
      ...(run.skipped?.length ? { skipped: run.skipped } : {}),
      judge: run.judge,
      ...(run.validityMode ? { validityMode: run.validityMode } : {}),
    },
    models,
    weakestTags: tags
      .flatMap((tag) => {
        const tagged = train.filter((s) => s.tags.includes(tag));
        const score = overallScore(tierRates(tagged));
        return score === null ? [] : [{ tag, score, samples: tagged.length }];
      })
      .sort((a, b) => a.score - b.score)
      .slice(0, 5),
    totals: {
      samples: samples.length,
      costUsd: samples.reduce((sum, s) => sum + s.costUsd + s.judgeCostUsd, 0),
      overall: overallScore(tierRates(train)),
      heldoutOverall: overallScore(tierRates(heldout)),
    },
  };
  if (base) {
    // Only the (model, split, case, transport) groups both runs have, so a
    // stopped run or another case selection does not change the mix.
    const group = (s: SampleRecord) =>
      `${s.model}|${s.split}|${s.case}|${s.transport}`;
    const theirGroups = new Set(base.samples.map(group));
    // A case id that names another case in the baseline (a cases file can
    // reuse an id) is not compared: its request or its content changed.
    const caseOf = (s: SampleRecord) => `${s.split}|${s.case}`;
    const contentOf = (xs: readonly SampleRecord[]) =>
      new Map(xs.map((s) => [caseOf(s), s] as const));
    const theirContent = contentOf(base.samples);
    const changedCases = new Set(
      [...contentOf(samples)].flatMap(([key, mine]) => {
        const theirs = theirContent.get(key);
        if (!theirs) return [];
        // The hash covers the whole case; older runs have the request only.
        const changed =
          mine.caseHash !== undefined && theirs.caseHash !== undefined
            ? mine.caseHash !== theirs.caseHash
            : mine.request !== undefined &&
              theirs.request !== undefined &&
              mine.request !== theirs.request;
        return changed ? [key] : [];
      }),
    );
    const shared = new Set(
      samples
        .filter((s) => !changedCases.has(caseOf(s)))
        .map(group)
        .filter((g) => theirGroups.has(g)),
    );
    const caseSet = (xs: readonly SampleRecord[]) =>
      new Set(xs.map((s) => `${s.split}|${s.case}`));
    const myCases = caseSet(samples);
    const theirCases = caseSet(base.samples);
    const warnings: string[] = [];
    if (changedCases.size) {
      warnings.push(
        `${changedCases.size} case(s) changed since the baseline (${[...changedCases].map((key) => key.split("|")[1]).join(", ")}); not compared`,
      );
    }
    const incompatible = new Set<string>();
    const unverified = new Set<string>();
    const parameters = (value: RunRecord["models"][number]["params"]) =>
      JSON.stringify(
        Object.entries(value ?? {}).sort(([a], [b]) => a.localeCompare(b)),
      );
    for (const id of ids) {
      const mine = run.models.find((m) => m.id === id);
      const theirs = base.run.models.find((m) => m.id === id);
      if (!mine || !theirs) continue;
      const names = (rows: SampleRecord[]) =>
        [
          ...new Set(
            rows.filter((s) => s.model === id).map((s) => s.modelName),
          ),
        ].sort();
      const changes = [
        ...(mine.model !== theirs.model ||
        JSON.stringify(names(samples)) !== JSON.stringify(names(base.samples))
          ? ["model"]
          : []),
        ...(mine.provider !== theirs.provider ? ["provider"] : []),
        ...(mine.params !== undefined &&
        theirs.params !== undefined &&
        parameters(mine.params) !== parameters(theirs.params)
          ? ["params"]
          : []),
      ];
      if (changes.length) {
        incompatible.add(id);
        warnings.push(
          `${id}: ${changes.join(", ")} differ; no baseline comparison`,
        );
      }
      if (mine.params === undefined || theirs.params === undefined) {
        unverified.add(id);
        warnings.push(
          `${id}: generation parameters were not recorded in one or both runs; differences are not marked clear`,
        );
      }
    }
    // A run without a catalog id used the standard catalog.
    const catalogs = [run, base.run].map((r) => r.catalog ?? "standard");
    const sameCatalog = catalogs[0] === catalogs[1];
    if (!sameCatalog) {
      warnings.push(
        `the runs used different catalogs (${catalogs[0]} vs ${catalogs[1]}); no baseline comparison`,
      );
    }
    const sameValidity = run.validityMode === base.run.validityMode;
    if (!sameValidity)
      warnings.push(
        "validity definitions differ (raw vs legacy post-repair); no validity comparison",
      );
    for (const r of [run, base.run]) {
      if (r.stopped) warnings.push(`run ${r.id} stopped early (${r.stopped})`);
    }
    if (run.judge !== base.run.judge) {
      warnings.push(
        `the runs used different judges (${run.judge} vs ${base.run.judge})`,
      );
    }
    const bothCases = [...myCases].filter((c) => theirCases.has(c));
    if (
      bothCases.length !== myCases.size ||
      bothCases.length !== theirCases.size
    ) {
      warnings.push(
        `the runs cover different cases: compared on the ${bothCases.length} both have`,
      );
    }
    const delta: NonNullable<Report["base"]>["delta"] = [];
    for (const id of sameCatalog ? ids : []) {
      if (incompatible.has(id)) continue;
      for (const split of ["train", "heldout"] as const) {
        const pick = (xs: readonly SampleRecord[]) =>
          xs.filter(
            (s) => s.model === id && s.split === split && shared.has(group(s)),
          );
        const mine = pick(samples);
        const theirs = pick(base.samples);
        if (mine.length === 0 || theirs.length === 0) continue;
        const a = tierRates(mine);
        const b = tierRates(theirs);
        for (const tier of TIERS) {
          if (tier === "validity" && !sameValidity) continue;
          const [ra, rb] = [a[tier].rate, b[tier].rate];
          // An empty tier on either side has nothing to compare.
          if (ra === null || rb === null) continue;
          delta.push({
            model: id,
            split,
            tier,
            delta: ra - rb,
            clear: !unverified.has(id) && clearlyDifferent(a[tier], b[tier]),
          });
        }
      }
    }
    report.base = {
      id: base.run.id,
      delta,
      promptSizes: base.run.promptSizes,
      warnings,
    };
  }
  return report;
}

const pct = (r: Rate) =>
  r.rate === null
    ? "   –      "
    : `${(r.rate * 100).toFixed(0).padStart(3)}% ±${(((r.high - r.low) / 2) * 100).toFixed(0).padStart(2)}`;

/** How many items have each key, in the order the keys first appear. */
function countBy<T>(items: T[], key: (item: T) => string) {
  const counts = new Map<string, number>();
  for (const item of items)
    counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return counts;
}

/** The report as text for a terminal. */
export function formatReport(report: Report): string {
  const lines: string[] = [];
  const r = report.run;
  lines.push(
    `run ${r.id}  preset ${r.preset}  git ${r.gitSha.slice(0, 10)}${r.dirtyHash ? ` (+changes ${r.dirtyHash})` : ""}${r.spec ? `  spec ${r.spec}` : ""}${r.catalog ? `  catalog ${r.catalog}` : ""}${r.casesFile ? `  cases ${r.casesFile}` : ""}${r.stopped ? `  STOPPED: ${r.stopped}` : ""}`,
  );
  for (const [reason, n] of countBy(
    r.skipped ?? [],
    (s) => `${s.model}: ${s.reason}`,
  )) {
    lines.push(`skipped ${n} case(s) for ${reason}`);
  }
  lines.push(
    `prompt tokens  ${Object.entries(r.promptSizes)
      .map(([t, n]) => `${t} ${n}`)
      .join("  ")}${
      report.base
        ? `   (base: ${Object.entries(report.base.promptSizes)
            .map(([t, n]) => `${t} ${n}`)
            .join("  ")})`
        : ""
    }`,
  );
  lines.push("");
  lines.push("training cases");
  lines.push(
    r.validityMode === "raw"
      ? "validity: raw model output; recovery reported separately"
      : "validity: legacy post-repair scoring",
  );
  lines.push(
    `${"model".padEnd(10)}${TIERS.map((t) => t.padEnd(12)).join("")}${"tokens md/tool".padEnd(16)}$/valid surface`,
  );
  for (const m of report.models) {
    const tokens = `${m.promptTokens.markdown ?? "–"}/${m.promptTokens.tool ?? "–"}`;
    lines.push(
      `${m.model.padEnd(10)}${TIERS.map((t) => pct(m.train[t]).padEnd(12)).join("")}${tokens.padEnd(16)}${m.costPerValidSurfaceUsd === null ? "–" : m.costPerValidSurfaceUsd.toFixed(4)}`,
    );
  }
  if (report.models.some((m) => m.heldout)) {
    lines.push("");
    lines.push("held-out cases (totals only)");
    for (const m of report.models) {
      if (!m.heldout) continue;
      lines.push(
        `${m.model.padEnd(10)}${TIERS.map((t) => pct(m.heldout![t]).padEnd(12)).join("")}`,
      );
    }
  }
  lines.push("");
  const share = (x: number | null) =>
    x === null ? "–" : `${(x * 100).toFixed(1)}%`;
  lines.push(
    `overall (train) ${share(report.totals.overall)}${report.totals.heldoutOverall === null ? "" : `   held-out ${share(report.totals.heldoutOverall)}`}   samples ${report.totals.samples}   cost $${report.totals.costUsd.toFixed(2)}`,
  );
  for (const m of report.models) {
    if (m.recoveredValidity.repairedLines > 0) {
      lines.push(
        `${m.model}: ${m.recoveredValidity.repairedLines} repaired lines; validity after recovery (train) ${share(m.recoveredValidity.train.rate)}${m.recoveredValidity.heldout ? `; held-out ${share(m.recoveredValidity.heldout.rate)}` : ""}`,
      );
    }
    if (m.cut > 0) {
      lines.push(
        `${m.model}: ${m.cut} replies cut at the output token cap (validity ungraded)`,
      );
    }
  }
  for (const m of report.models) {
    if (m.topFailures.length === 0) continue;
    lines.push("");
    lines.push(
      `top failures (${m.model}${m.hosts.length ? ` via ${m.hosts.join(", ")}` : ""}):`,
    );
    for (const f of m.topFailures)
      lines.push(`  ${String(f.count).padStart(3)}× ${f.reason}`);
  }
  if (report.weakestTags.length > 0) {
    lines.push("");
    lines.push(
      `weakest tags: ${report.weakestTags.map((t) => `${t.tag} ${(t.score * 100).toFixed(0)}%`).join(" · ")}`,
    );
  }
  if (report.base) {
    const changed = report.base.delta.filter((d) => Math.abs(d.delta) >= 0.005);
    lines.push("");
    lines.push(
      `vs base ${report.base.id}${changed.length === 0 ? ": no change" : ":"}`,
    );
    for (const w of report.base.warnings) lines.push(`  warning: ${w}`);
    for (const d of changed) {
      lines.push(
        `  ${d.model.padEnd(10)}${d.split.padEnd(9)}${d.tier.padEnd(11)}${d.delta > 0 ? "+" : ""}${(d.delta * 100).toFixed(1)} pts${d.clear ? "  (clear)" : ""}`,
      );
    }
  }
  return lines.join("\n");
}

export interface FailureFilters {
  model?: string;
  tier?: Tier;
  case?: string;
  limit?: number;
}

/**
 * The failing training samples, with what an agent needs to fix the prompt:
 * the request, the reasons, the reply. Held-out samples are never listed.
 */
export function failures(
  samples: readonly SampleRecord[],
  filters: FailureFilters = {},
) {
  return samples
    .filter((s) => s.split === "train")
    .filter((s) => !filters.model || s.model === filters.model)
    .filter((s) => !filters.case || s.case === filters.case)
    .map((s) => {
      const tiers = (filters.tier ? [filters.tier] : TIERS).filter(
        (t) => s.tiers[t].pass === false,
      );
      return { sample: s, tiers };
    })
    .filter(({ tiers }) => tiers.length > 0)
    .slice(0, filters.limit ?? 20)
    .map(({ sample, tiers }) => ({
      case: sample.case,
      ...(sample.request !== undefined ? { request: sample.request } : {}),
      model: sample.model,
      transport: sample.transport,
      sample: sample.sample,
      failed: Object.fromEntries(
        tiers.map((t) => [t, sample.tiers[t].reasons]),
      ),
      reply: sample.output.text.slice(0, 4000),
      toolCalls: sample.output.toolCalls,
      parseErrors: sample.output.parseErrors,
    }));
}
