import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { gatePassed } from "../../tools/runtime-conformance/gate.mjs";

const require = createRequire(
  new URL("../../showcase/scripts/package.json", import.meta.url),
);
const { parse } = require("yaml");
const read = (name) =>
  parse(
    readFileSync(
      new URL(`../../.github/workflows/${name}`, import.meta.url),
      "utf8",
    ),
  );
const files = [
  "lint-release-workflows.yml",
  "package-licenses.yml",
  "showcase_autoupdate_drift.yml",
  "static_check-binaries.yml",
];
const context = (workflow, overrides = {}) => ({
  workflow: workflow.name,
  event_name: "pull_request",
  run_attempt: 1,
  run_id: 10,
  ref: "refs/pull/9015/merge",
  sha: "merge-a",
  event: {
    action: "synchronize",
    pull_request: {
      number: 9015,
      draft: false,
      head: { sha: "a" },
      base: { ref: "main" },
    },
  },
  ...overrides,
});
const evaluate = (expression, github) =>
  Function(
    "github",
    "format",
    `return (${expression.replaceAll("github.event.changes.base", "github.event.changes?.base")});`,
  )(github, (template, ...values) =>
    template.replace(/\{(\d+)\}/g, (_, index) => values[Number(index)]),
  );
const group = (workflow, github) =>
  workflow.concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, expression) =>
    evaluate(expression, github),
  );
const cancels = (workflow, github) =>
  evaluate(
    workflow.concurrency["cancel-in-progress"].replace(
      /^\$\{\{\s*|\s*\}\}$/g,
      "",
    ),
    github,
  );
// Model admission to a native group in a specified order. This tests the
// grouping contract, not GitHub delivery ordering or check-result selection.
const supersedes = (workflow, previous, incoming) =>
  group(workflow, previous) === group(workflow, incoming) &&
  cancels(workflow, incoming);

for (const file of files) {
  const workflow = read(file);
  test(`${file}: ordinary new revisions supersede the complete old run`, () => {
    for (const draft of [true, false]) {
      const old = context(workflow);
      old.event.pull_request.draft = draft;
      const next = structuredClone(old);
      next.run_id = 11;
      next.sha = "unrelated-merge-b";
      next.event.pull_request.head.sha = "force-pushed-b";
      assert.equal(supersedes(workflow, old, next), true);
      next.event.action = "reopened";
      assert.equal(supersedes(workflow, old, next), true);
      next.event.pull_request.base.ref = "2.0.0";
      assert.equal(supersedes(workflow, old, next), true);
    }
    // State is deliberately absent from these retained checks' groups.
    const draft = context(workflow);
    draft.event.pull_request.draft = true;
    assert.equal(group(workflow, draft), group(workflow, context(workflow)));
  });
  test(`${file}: stale reruns cannot cancel running or pending normal work`, () => {
    const current = context(workflow, { run_id: 11 });
    for (const attempt of [2, "2", 3]) {
      const oldRerun = context(workflow, { run_attempt: attempt });
      assert.notEqual(group(workflow, current), group(workflow, oldRerun));
      assert.equal(supersedes(workflow, current, oldRerun), false);
      assert.equal(cancels(workflow, oldRerun), false);
      assert.notEqual(
        group(workflow, oldRerun),
        group(
          workflow,
          context(workflow, { run_id: 12, run_attempt: attempt }),
        ),
      );
    }
    assert.equal(
      cancels(workflow, context(workflow, { run_attempt: "1" })),
      true,
    );
  });
  test(`${file}: unrelated PRs and non-PR runs stay independent`, () => {
    const pr = context(workflow),
      other = structuredClone(pr);
    other.event.pull_request.number = 9016;
    assert.notEqual(group(workflow, pr), group(workflow, other));
    for (const event_name of [
      "push",
      "workflow_dispatch",
      "schedule",
      "workflow_run",
      "merge_group",
      "pull_request_target",
    ]) {
      const one = context(workflow, { event_name, run_id: 20, event: {} });
      const two = context(workflow, { event_name, run_id: 21, event: {} });
      assert.notEqual(group(workflow, pr), group(workflow, one));
      assert.notEqual(group(workflow, one), group(workflow, two));
      assert.equal(cancels(workflow, one), false);
    }
  });
  test(`${file}: grouping adds no guard jobs, API authority or per-matrix lock`, () => {
    assert.equal(
      workflow.on.pull_request.types,
      undefined,
      "keep existing event types",
    );
    assert.equal(workflow.on.pull_request_target, undefined);
    assert.equal(workflow.permissions?.actions, undefined);
    for (const job of Object.values(workflow.jobs)) {
      assert.equal(
        job.concurrency,
        undefined,
        "matrix legs share their workflow run",
      );
      assert.notEqual(job.permissions?.actions, "write");
    }
  });
}

test("new cancellation groups cannot target required/runtime/unit/type workflows", () => {
  const names = new Set(files.map((file) => read(file).name));
  assert.equal(names.size, files.length);
  for (const file of files) {
    const workflow = read(file);
    for (const protectedFile of [
      "intelligence-runtimes.yml",
      "test_unit.yml",
      "static_quality.yml",
    ]) {
      const protectedWorkflow = read(protectedFile);
      assert.notEqual(
        group(workflow, context(workflow)),
        group(protectedWorkflow, context(protectedWorkflow)),
      );
    }
  }
  const runtime = read("intelligence-runtimes.yml");
  assert.equal(runtime.jobs.gate.if, "always()");
  assert.deepEqual(runtime.jobs.gate.needs, ["scope", "conformance"]);
  assert.equal(runtime.jobs.gate.name, "Intelligence runtime conformance");
  assert.equal(gatePassed("success", "true", "success"), true);
  for (const result of ["cancelled", "failure", "skipped", undefined])
    assert.equal(gatePassed("success", "true", result), false);
  assert.equal(gatePassed("cancelled", "", "cancelled"), false);
});

test("starter release gating and matrix dependency selection remain fail-closed", () => {
  const workflow = read("test_smoke-starter.yml");
  assert.deepEqual(workflow.on.workflow_run, {
    workflows: ["release / publish"],
    types: ["completed"],
  });
  assert.deepEqual(workflow.on.schedule, [{ cron: "0 */6 * * *" }]);
  assert.deepEqual(workflow.jobs["release-gate"].permissions, {
    actions: "read",
  });
  for (const job of ["detect-production-starters", "smoke-starter"]) {
    assert.equal(workflow.jobs[job].needs, "release-gate");
    assert.equal(
      workflow.jobs[job].if,
      "needs.release-gate.outputs.proceed == 'true'",
    );
  }
  assert.equal(
    workflow.jobs["smoke-starter-production-image"].needs,
    "detect-production-starters",
  );
  assert.ok(workflow.jobs["smoke-starter"].strategy.matrix);
  assert.ok(workflow.jobs["smoke-starter-production-image"].strategy.matrix);
});

test("document native arrival-order and filtered-event limits without weakening gates", () => {
  const workflow = read("test_smoke-starter.yml");
  const old = context(workflow),
    latest = context(workflow, { run_id: 11, sha: "merge-b" });
  // A delayed ORIGINAL event still has attempt 1: native concurrency cannot
  // distinguish this order. No latest-head guarantee is claimed by this test.
  assert.equal(supersedes(workflow, latest, old), true);
  assert.ok(
    workflow.on.pull_request.paths.includes("examples/integrations/**"),
  );
  assert.equal(workflow.on.pull_request.paths.includes("README.md"), false);
  const guide = readFileSync(
    new URL("../../.github/draft-ci.md", import.meta.url),
    "utf8",
  );
  assert.match(guide, /delayed original event/);
  assert.match(guide, /path or branch\nfilters cannot cancel/);
  assert.match(guide, /Reruns use separate groups/);
});
