import type { EvalCase } from "./cases";
import type {
  CaseEvidence,
  EvidenceReport,
  SampleEvidence,
  SetupSummary,
  Spread,
  Verdict,
} from "./evidence";
import type { AgentCost, SampleTiming } from "./harness";
import type { Rate } from "./stats";

/** Shown wherever a run did not record a piece of evidence (older runs). */
const NOT_RECORDED = "not recorded in this run";

/** The request in a case's summary line is cut to this many characters. */
const REQUEST_PREVIEW = 120;

/** Escapes text for HTML content and for quoted attribute values. */
function escapeHtml(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const json = (value: unknown) =>
  escapeHtml(JSON.stringify(value, null, 2) ?? "undefined");

const notRecorded = () => `<p class="muted">${NOT_RECORDED}</p>`;

const percent = (x: number) => `${Math.round(x * 100)}%`;

const ms = (x: number) => `${Math.round(x)} ms`;

const usd = (x: number) => `$${x.toFixed(4)}`;

const known = (x: number | null) =>
  x === null ? "unknown" : String(Math.round(x));

const list = (items: readonly string[]) =>
  `<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>`;

/** "2026-12-09T10:00:00.000Z" as "2026-12-09 10:00 UTC". */
const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

function verdictBadge(verdict: Verdict) {
  if (verdict === null) return `<span class="badge none">NOT GRADED</span>`;
  return verdict
    ? `<span class="badge pass">PASS</span>`
    : `<span class="badge fail">FAIL</span>`;
}

function stoppedText(stopped: NonNullable<EvidenceReport["run"]["stopped"]>) {
  switch (stopped) {
    case "budget":
      return "The run stopped early: the next sample would have gone over the budget.";
    case "credits":
      return "The run stopped early: the provider refused calls for lack of credit.";
    case "unauthorized":
      return "The run stopped early: the provider refused calls that were not signed in.";
    default: {
      const unknown: never = stopped;
      return unknown;
    }
  }
}

function rateCell(rate: Rate) {
  if (rate.rate === null) return `<span class="muted">no graded samples</span>`;
  return `<strong>${percent(rate.rate)}</strong> <span class="nowrap">(${rate.passes}/${rate.total})</span><br><span class="muted nowrap">95% interval ${percent(rate.low)}-${percent(rate.high)}</span>`;
}

function spreadCell(spread: Spread) {
  if (spread.median === null || spread.p95 === null || spread.p99 === null)
    return `<span class="muted">no UI (n ${spread.n})</span>`;
  return `<span class="nowrap">${ms(spread.median)}</span><br><span class="muted nowrap">p95 ${ms(spread.p95)}, p99 ${ms(spread.p99)}</span><br><span class="muted">n ${spread.n}</span>`;
}

function setupRow(setup: SetupSummary) {
  const { measures, splits, modelTokens } = setup;
  const cost = measures.agentCost;
  return `<tr>
<th scope="row"><code>${escapeHtml(setup.id)}</code><br><span class="muted">${escapeHtml(setup.modelName)}</span></th>
<td>${setup.samples}<br><span class="muted nowrap">${splits.heldout} held out</span></td>
<td>${rateCell(measures.validOutput)}</td>
<td>${rateCell(measures.render)}</td>
<td>${rateCell(measures.rightComponent)}</td>
<td>${spreadCell(measures.firstRenderMs)}</td>
<td>${spreadCell(measures.finalRenderMs)}</td>
<td><span class="nowrap">tools ${known(cost.tools)}</span><br><span class="nowrap">tool tokens ${known(cost.toolTokens)}</span><br><span class="nowrap">context ${known(cost.contextTokens)}</span><br><span class="nowrap">output ${known(cost.outputTokens)}</span></td>
<td><span class="nowrap">prompt ${Math.round(modelTokens.prompt)}</span><br><span class="nowrap">output ${Math.round(modelTokens.output)}</span></td>
<td>${usd(setup.costUsd)}</td>
</tr>`;
}

function summarySection(report: EvidenceReport) {
  const rows = report.setups.map(setupRow).join("\n");
  return `<section aria-labelledby="summary-heading">
<h2 id="summary-heading">Summary</h2>
<div class="scroll" role="region" aria-labelledby="summary-caption" tabindex="0">
<table>
<caption id="summary-caption">The five measures for each setup (a model with one transport)</caption>
<thead><tr>
<th scope="col">Setup</th>
<th scope="col">Samples</th>
<th scope="col">Valid output</th>
<th scope="col">Render result</th>
<th scope="col">Right component</th>
<th scope="col">First render</th>
<th scope="col">Final render</th>
<th scope="col">Cost to your agent (estimated tokens)</th>
<th scope="col">Model tokens (mean)</th>
<th scope="col">Model cost</th>
</tr></thead>
<tbody>
${rows || `<tr><td colspan="10">This run has no samples.</td></tr>`}
</tbody>
</table>
</div>
<h3>What the measures mean</h3>
<dl class="legend">
<dt>Valid output</dt><dd>The reply parses, follows A2UI 1.0 and uses only components it sent.</dd>
<dt>Render result</dt><dd>Every surface rendered in jsdom with a root component and no crash. A reply with no UI is not graded here.</dd>
<dt>Right component</dt><dd>The reply used the expected components and props, had no rejected operation, and showed no figure that is not in the test data. A reply with no UI fails it when the case expects UI, and is not graded when the case expects prose.</dd>
<dt>First and final render</dt><dd>When the stream first held a surface that could render, and when a surface last changed, in ms after the request was sent. You see the median, p95 and p99. n counts the samples that showed UI.</dd>
<dt>Cost to your agent</dt><dd>What generative UI adds to your agent: its tools, the tokens of their definitions, the context it receives, and the UI it writes. Medians, in tokens estimated as characters / 4. "unknown" means the run could not see it.</dd>
</dl>
<p>Each rate comes with its 95% interval. When the intervals of two setups overlap, the difference between them may be luck. Run more samples to narrow them.</p>
</section>`;
}

function headerSection(report: EvidenceReport) {
  const { run } = report;
  const sha = `${run.gitSha.slice(0, 7)}${run.dirtyHash ? " with uncommitted changes" : ""}`;
  const ran = run.finishedAt
    ? `${when(run.startedAt)} to ${when(run.finishedAt)}`
    : `${when(run.startedAt)} (did not finish)`;
  const skipped = run.skipped?.length ?? 0;
  const facts: Array<[string, string]> = [
    ["Run", `<code>${escapeHtml(run.id)}</code>`],
    ["Ran", escapeHtml(ran)],
    ["Git commit", `<code>${escapeHtml(sha)}</code>`],
    ["Preset", escapeHtml(run.preset)],
    ["Catalog", escapeHtml(run.catalog ?? "standard")],
    ["Cases", escapeHtml(run.casesFile ?? "the tool's own cases")],
    ["Judge", escapeHtml(run.judge)],
    ["Samples", `${run.totals.samples}, model cost ${usd(run.totals.costUsd)}`],
    ["Skipped cases", String(skipped)],
  ];
  if (run.spec) facts.push(["Spec file", escapeHtml(run.spec)]);
  const stopped = run.stopped
    ? `<p class="warn" role="note">${escapeHtml(stoppedText(run.stopped))} The results cover only the samples that ran.</p>`
    : "";
  return `<header>
<h1>GenUI eval report</h1>
<dl class="facts">
${facts.map(([term, value]) => `<dt>${term}</dt><dd>${value}</dd>`).join("\n")}
</dl>
${stopped}
<div class="note" role="note">
<p><strong>Read this first.</strong> ${escapeHtml(report.environment.note)}</p>
<ul>
<li>jsdom is a simulated browser: it builds the DOM, but it has no layout, no styles and no paint.</li>
<li>A time is when the stream held a surface that could render, counted from when the request was sent. It is not when a browser painted it.</li>
<li>Token counts are estimates: characters / 4.</li>
</ul>
</div>
<p class="muted">Report built ${escapeHtml(when(report.generatedAt))}.</p>
</header>`;
}

function historyBlock(history: NonNullable<EvalCase["history"]>) {
  if (history.length === 0) return "";
  const turns = history
    .map(
      (turn) =>
        `<li><strong>${turn.role}</strong>: <span class="text">${escapeHtml(turn.content)}</span></li>`,
    )
    .join("");
  return `<p>Earlier turns, oldest first:</p><ol>${turns}</ol>`;
}

function requestBlock(evidence: CaseEvidence) {
  const request =
    evidence.request === null
      ? notRecorded()
      : `<p class="text">${escapeHtml(evidence.request)}</p>`;
  const history =
    evidence.history === null ? "" : historyBlock(evidence.history);
  return `<h3>Request</h3>${history}${request}`;
}

type PropCheck = NonNullable<EvalCase["expect"]["props"]>[number];

function propCheckText(check: PropCheck) {
  const target = `${check.component}.${check.path}`;
  if (check.oneOf !== undefined)
    return `${target} is one of ${JSON.stringify(check.oneOf)}`;
  if (check.exists !== undefined)
    return `${target} ${check.exists ? "is set" : "is not set"}`;
  if ("equals" in check)
    return `${target} equals ${JSON.stringify(check.equals)}`;
  return `${target} is checked`;
}

function expectedBlock(evidence: CaseEvidence) {
  const data =
    evidence.data === null
      ? notRecorded()
      : evidence.data.length === 0
        ? `<p class="muted">This case gives the agent no test data.</p>`
        : evidence.data
            .map(
              (entry) =>
                `<p>${escapeHtml(entry.description)}</p><pre>${json(entry.value)}</pre>`,
            )
            .join("");
  const expected = evidence.expected;
  const checks = expected
    ? list([
        `Shows UI: ${expected.ui ? "yes" : "no, prose alone is right"}`,
        ...(expected.components?.length
          ? [
              `Components: ${expected.components.map((c) => `<code>${escapeHtml(c)}</code>`).join(", ")}`,
            ]
          : []),
        ...(expected.props ?? []).map(
          (check) =>
            `Prop check: <code>${escapeHtml(propCheckText(check))}</code>`,
        ),
        ...(expected.figuresFromData
          ? ["Every figure must come from the test data."]
          : []),
      ])
    : notRecorded();
  return `<h3>Expected</h3><h4>Test data</h4>${data}<h4>What a good answer does</h4>${checks}`;
}

function measureItem(
  label: string,
  verdict: Verdict,
  reasons: readonly string[],
) {
  const why = reasons.length
    ? list(
        reasons.map(
          (reason) => `<span class="text">${escapeHtml(reason)}</span>`,
        ),
      )
    : "";
  return `<li>${verdictBadge(verdict)} ${label}${why}</li>`;
}

function scoredItem(
  label: string,
  tier: SampleEvidence["judgement"],
  reasons: readonly string[],
) {
  const score = tier.score === null ? "" : `, score ${tier.score}`;
  return measureItem(`${label}${score}`, tier.pass, reasons);
}

function timingText(timing: SampleTiming | null) {
  if (timing === null) return NOT_RECORDED;
  const total = `whole run ${ms(timing.totalMs)}`;
  if (timing.firstRenderMs === null || timing.finalRenderMs === null)
    return `no surface could render, ${total}`;
  return `first render ${ms(timing.firstRenderMs)}, final render ${ms(timing.finalRenderMs)}, ${total}`;
}

function agentCostText(cost: AgentCost | null) {
  if (cost === null) return NOT_RECORDED;
  return `tools ${known(cost.tools)}, tool tokens ${known(cost.toolTokens)}, context tokens ${known(cost.contextTokens)}, output tokens ${known(cost.outputTokens)} (estimated)`;
}

function rendersBlock(sample: SampleEvidence, caseId: string) {
  if (sample.renders === null) return notRecorded();
  if (sample.renders.length === 0)
    return `<p class="muted">No surface to render.</p>`;
  return sample.renders
    .map((render) => {
      const status = render.rendered
        ? "rendered"
        : `did not render${render.crash ? `. Crash: <span class="text">${escapeHtml(render.crash)}</span>` : ""}`;
      const line = `<p>Surface <code>${escapeHtml(render.surfaceId)}</code>: ${status}</p>`;
      if (!render.html) return line;
      const cut = render.html.endsWith("<!-- truncated -->")
        ? `<p class="muted">The DOM was cut at the size cap.</p>`
        : "";
      const title = `DOM of surface ${render.surfaceId} as jsdom rendered it, ${sample.setup} sample ${sample.sample}, case ${caseId}`;
      const doc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"></head><body>${render.html}</body></html>`;
      return `${line}${cut}<div class="frame"><iframe sandbox="" title="${escapeHtml(title)}" srcdoc="${escapeHtml(doc)}"></iframe></div>`;
    })
    .join("");
}

function sampleBlock(sample: SampleEvidence, caseId: string) {
  const heldOut = sample.split === "heldout" ? " (held out)" : "";
  const measures = [
    measureItem(
      "Valid output",
      sample.pass.validOutput,
      sample.reasons.validOutput,
    ),
    measureItem("Render result", sample.pass.render, sample.reasons.render),
    measureItem(
      "Right component",
      sample.pass.rightComponent,
      sample.reasons.rightComponent,
    ),
    scoredItem("Judgement", sample.judgement, sample.reasons.judgement),
    scoredItem("Quality", sample.quality, sample.reasons.quality),
  ].join("");
  const error = sample.error
    ? `<p><strong>Run error:</strong></p><pre>${escapeHtml(sample.error)}</pre>`
    : "";
  const reply =
    sample.visibleText === null
      ? notRecorded()
      : sample.visibleText === ""
        ? `<p class="muted">The reply has no text.</p>`
        : `<pre class="reply">${escapeHtml(sample.visibleText)}</pre>`;
  const surfaces =
    sample.surfaceContent === null
      ? notRecorded()
      : `<details><summary>A2UI surfaces (${sample.surfaceContent.length})</summary><pre>${json(sample.surfaceContent)}</pre></details>`;
  return `<section class="sample">
<h4><code>${escapeHtml(sample.setup)}</code>, sample ${sample.sample}${heldOut}</h4>
<ul class="measures" role="list">${measures}</ul>
<dl class="facts">
<dt>Timing</dt><dd>${escapeHtml(timingText(sample.timing))}</dd>
<dt>Cost to your agent</dt><dd>${escapeHtml(agentCostText(sample.agentCost))}</dd>
<dt>Model cost</dt><dd>${usd(sample.costUsd)}</dd>
</dl>
${error}
<h5>Reply the user reads</h5>
${reply}
<h5>Surfaces</h5>
${surfaces}
<h5>Rendered DOM</h5>
${rendersBlock(sample, caseId)}
</section>`;
}

function caseBlock(evidence: CaseEvidence) {
  const request = evidence.request ?? "(request not recorded)";
  const preview =
    request.length > REQUEST_PREVIEW
      ? `${request.slice(0, REQUEST_PREVIEW)}...`
      : request;
  const badge = evidence.passed
    ? `<span class="badge pass">PASSED</span>`
    : `<span class="badge fail">FAILED</span>`;
  const tags = evidence.tags.length
    ? ` <span class="muted">tags: ${escapeHtml(evidence.tags.join(", "))}</span>`
    : "";
  const samples = evidence.samples.length
    ? evidence.samples.map((s) => sampleBlock(s, evidence.id)).join("\n")
    : `<p class="muted">No sample ran this case.</p>`;
  return `<details class="case" data-passed="${evidence.passed}"${evidence.passed ? "" : " open"}>
<summary>${badge} <code>${escapeHtml(evidence.id)}</code> <span class="text">${escapeHtml(preview)}</span>${tags}</summary>
<div class="case-body">
${requestBlock(evidence)}
${expectedBlock(evidence)}
<h3>Actual</h3>
${samples}
</div>
</details>`;
}

function casesSection(report: EvidenceReport) {
  const failed = report.cases.filter((c) => !c.passed).length;
  return `<section id="cases" aria-labelledby="cases-heading" tabindex="-1">
<h2 id="cases-heading">Cases</h2>
<p>${report.cases.length} cases, ${failed} failed. A case passes when every sample passes valid output and fails neither render result nor right component. Failed cases start open. Open a case to see the request, what a good answer does, and what each sample did.</p>
<div id="case-tools" class="tools" hidden>
<label><input type="checkbox" id="failed-only"> Show failed cases only</label>
<button type="button" id="open-all">Open all cases</button>
<button type="button" id="close-all">Close all cases</button>
<p id="case-count" role="status" class="muted"></p>
</div>
${report.cases.map(caseBlock).join("\n")}
</section>`;
}

const STYLE = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #1a1a1a;
  --muted: #57606a;
  --surface: #f5f6f8;
  --border: #d0d7de;
  --pass-bg: #dafbe1;
  --pass-fg: #0a5a26;
  --fail-bg: #ffe1e1;
  --fail-fg: #8a1414;
  --none-bg: #eaeef2;
  --none-fg: #3d444d;
  --note-bg: #fff8e1;
  --note-border: #b58900;
  --focus: #0a58ca;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f1115;
    --fg: #e6e8eb;
    --muted: #a0a8b3;
    --surface: #181b21;
    --border: #3a414b;
    --pass-bg: #113a20;
    --pass-fg: #9be9a8;
    --fail-bg: #4a1414;
    --fail-fg: #ffb4b4;
    --none-bg: #2a2f37;
    --none-fg: #d0d6de;
    --note-bg: #2b2410;
    --note-border: #d4a72c;
    --focus: #79b8ff;
  }
}
* { box-sizing: border-box; }
html { font-size: 100%; }
body {
  margin: 0 auto;
  max-width: 72rem;
  padding: 1rem;
  background: var(--bg);
  color: var(--fg);
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 1rem;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
h1 { font-size: 1.75rem; margin: 0.5rem 0 1rem; }
h2 { font-size: 1.375rem; margin-top: 2rem; }
h3 { font-size: 1.125rem; margin: 1.25rem 0 0.5rem; }
h4 { font-size: 1rem; margin: 1rem 0 0.5rem; }
h5 { font-size: 0.9375rem; margin: 0.75rem 0 0.25rem; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.875rem; }
pre {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 0.375rem;
  padding: 0.5rem 0.75rem;
  overflow-x: auto;
  max-height: 24rem;
}
pre.reply { white-space: pre-wrap; }
.muted { color: var(--muted); }
.nowrap { white-space: nowrap; }
.text { white-space: pre-wrap; }
.skip { position: absolute; left: -999rem; }
.skip:focus { left: 1rem; top: 1rem; background: var(--bg); padding: 0.5rem; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
.facts { display: grid; grid-template-columns: max-content 1fr; gap: 0.25rem 1rem; margin: 0.5rem 0; }
.facts dt { font-weight: 600; }
.facts dd { margin: 0; }
.note, .warn {
  background: var(--note-bg);
  border-left: 0.25rem solid var(--note-border);
  padding: 0.5rem 1rem;
  margin: 1rem 0;
}
.note ul { margin: 0.25rem 0; padding-left: 1.25rem; }
.scroll { overflow-x: auto; border: 1px solid var(--border); border-radius: 0.375rem; }
table { border-collapse: collapse; width: 100%; font-size: 0.875rem; }
caption { text-align: left; padding: 0.5rem 0.75rem; color: var(--muted); }
th, td { border-top: 1px solid var(--border); padding: 0.5rem 0.75rem; text-align: left; vertical-align: top; overflow-wrap: normal; }
thead th { background: var(--surface); }
.legend dt { font-weight: 600; margin-top: 0.5rem; }
.legend dd { margin: 0; }
.badge {
  display: inline-block;
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.02em;
  padding: 0.0625rem 0.375rem;
  border-radius: 0.25rem;
  border: 1px solid currentColor;
}
.badge.pass { background: var(--pass-bg); color: var(--pass-fg); }
.badge.fail { background: var(--fail-bg); color: var(--fail-fg); }
.badge.none { background: var(--none-bg); color: var(--none-fg); }
.tools { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; align-items: center; margin: 1rem 0; }
.tools p { margin: 0; }
button {
  font: inherit;
  color: var(--fg);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 0.375rem;
  padding: 0.375rem 0.75rem;
  min-height: 2.75rem;
  cursor: pointer;
}
input[type="checkbox"] { width: 1.25rem; height: 1.25rem; vertical-align: middle; }
details.case { border: 1px solid var(--border); border-radius: 0.375rem; margin: 0.75rem 0; }
details.case > summary { padding: 0.75rem; cursor: pointer; background: var(--surface); border-radius: 0.375rem; }
details.case[open] > summary { border-bottom: 1px solid var(--border); border-radius: 0.375rem 0.375rem 0 0; }
.case-body { padding: 0 1rem 1rem; }
.sample { border-top: 1px dashed var(--border); margin-top: 1rem; }
.measures { list-style: none; padding: 0; margin: 0.5rem 0; }
.measures > li { margin: 0.25rem 0; }
.measures ul { margin: 0.25rem 0 0.5rem; padding-left: 1.5rem; }
.frame {
  resize: vertical;
  overflow: hidden;
  height: 16rem;
  min-height: 6rem;
  border: 1px solid var(--border);
  border-radius: 0.375rem;
  background: #ffffff;
}
.frame iframe { width: 100%; height: 100%; border: 0; display: block; }
@media (max-width: 40rem) {
  .facts { grid-template-columns: 1fr; }
  .facts dd { margin-bottom: 0.5rem; }
}
`;

const SCRIPT = `
(function () {
  var tools = document.getElementById("case-tools");
  var only = document.getElementById("failed-only");
  var count = document.getElementById("case-count");
  var cases = Array.prototype.slice.call(document.querySelectorAll("details.case"));
  if (!tools || !only || !count) return;
  tools.hidden = false;
  function update() {
    var shown = 0;
    cases.forEach(function (c) {
      c.hidden = only.checked && c.getAttribute("data-passed") === "true";
      if (!c.hidden) shown += 1;
    });
    count.textContent = "Showing " + shown + " of " + cases.length + " cases.";
  }
  function setOpen(open) {
    cases.forEach(function (c) { if (!c.hidden) c.open = open; });
  }
  only.addEventListener("change", update);
  document.getElementById("open-all").addEventListener("click", function () { setOpen(true); });
  document.getElementById("close-all").addEventListener("click", function () { setOpen(false); });
  update();
})();
`;

/**
 * Renders report.json as one self-contained HTML page that you can send
 * to a teammate: the run, the five measures per setup, and the evidence of
 * every case. The page loads nothing from the network. Its small script
 * only adds a "failed cases only" filter; with scripts off, everything
 * still reads.
 *
 * The DOM each surface rendered in jsdom is shown in an iframe with an
 * empty `sandbox`, so it cannot run scripts or reach the page.
 *
 * @param report - The report, as `buildEvidenceReport` returns it.
 *
 * @example
 * const report = buildEvidenceReport(readRun("latest"), { cases });
 * writeFileSync("report.html", renderReportHtml(report));
 */
export function renderReportHtml(report: EvidenceReport) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GenUI eval report ${escapeHtml(report.run.id)}</title>
<style>${STYLE}</style>
</head>
<body>
<a class="skip" href="#cases">Skip to cases</a>
${headerSection(report)}
<main>
${summarySection(report)}
${casesSection(report)}
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
