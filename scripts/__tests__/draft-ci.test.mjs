import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  gatePassed,
  requiresConformance,
} from "../../tools/runtime-conformance/gate.mjs";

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
// Only independent, non-required jobs may be deferred. Changes to required
// status contexts must be reviewed against this list before changing rules.
const deferred = {
  "test_unit-python-sdk.yml": ["test"],
  "test_unit-mastra.yml": ["delegation-memory"],
  "test_claude-managed-starter.yml": ["starter"],
  "test_integration-docs.yml": ["doc-tests"],
  "test_omnara-starter.yml": ["starter"],
  "test_e2e-public-examples.yml": ["catalog", "examples"],
  "test_community.yml": ["detect", "gates"],
  "test_starter-clean-install.yml": ["detect", "clean-install"],
  "test_unit-showcase.yml": ["harness", "dashboard"],
  "test_unit-shell-docs.yml": ["docs"],
  "test_e2e-dojo.yml": ["detect-changes", "dojo"],
  "test_reskinnable-demo.yml": ["gates", "agent-resolve"],
  "test_integration-runtime.yml": ["node", "bun"],
  "test_claude-managed-flutter-starter.yml": ["template"],
  "test_unit-showcase-integrations.yml": ["showcase-integrations-unit"],
  "test_visual-angular.yml": ["visual"],
  "test_unit-spring-ai.yml": ["spring-ai-unit"],
  "test_ms-agent-dotnet-starter-regression.yml": ["regression"],
  "test_genui-eval.yml": ["offline"],
  "showcase_build_check.yml": [
    "detect-changes",
    "build-angular",
    "build-vue",
    "build-check",
  ],
  "showcase_mastra_remote_a2ui.yml": ["remote-a2ui"],
  "intelligence-skill-adapters.yml": [
    "python-core",
    "python-framework",
    "dotnet-framework",
    "typescript-framework",
    "builtin-agent",
  ],
  "intelligence-smoke.yml": ["smoke"],
  "static_bundle_size.yml": ["bundle-size", "copilotchat-import-size"],
  "static_compat.yml": ["compat-check"],
  "static_quality.yml": ["package-quality"],
};
const actions = [
  "opened",
  "synchronize",
  "reopened",
  "ready_for_review",
  "converted_to_draft",
  "edited",
];

// Evaluate the small expression subset used here, using only local workflow
// definitions. Job dependencies retain GitHub's implicit success() requirement.
function evaluate(expression, github, needs = {}) {
  return Function(
    "github",
    "needs",
    "format",
    `return (${expression.replace(/\bneeds\.([\w-]+)/g, 'needs["$1"]')});`,
  )(github, needs, (template, ...values) =>
    template.replace(/\{(\d+)\}/g, (_, index) => values[Number(index)]),
  );
}
function context(
  action,
  draft,
  event_name = "pull_request",
  sha = "head-a",
  base = "main",
) {
  return {
    workflow: "test",
    ref: "refs/pull/1/merge",
    event_name,
    sha,
    run_id: "123",
    run_attempt: 1,
    event: {
      action,
      pull_request: { number: 1, draft, head: { sha }, base: { ref: base } },
    },
  };
}
function group(workflow, github) {
  return workflow.concurrency.group.replace(
    /\$\{\{(.*?)\}\}/g,
    (_, expression) => evaluate(expression, github),
  );
}
function cancels(workflow, github) {
  const expression = workflow.concurrency["cancel-in-progress"];
  return typeof expression === "boolean"
    ? expression
    : evaluate(expression.slice(3, -2), github);
}

const selected = {
  "detect-changes": {
    result: "success",
    outputs: { has_changes: "true", needs_angular: "true", needs_vue: "true" },
  },
  detect: {
    result: "success",
    outputs: { packages: '["example"]', any: "true" },
  },
};
for (const [file, jobs] of Object.entries(deferred)) {
  const workflow = read(file);
  test(`${file}: draft/ready transitions preserve selected jobs`, () => {
    assert.deepEqual(workflow.on.pull_request.types, actions);
    for (const job of jobs) {
      const condition = workflow.jobs[job].if;
      for (const action of actions) {
        assert.equal(
          evaluate(condition, context(action, true), selected),
          false,
          `${job}: draft ${action}`,
        );
        assert.equal(
          evaluate(condition, context(action, false), selected),
          true,
          `${job}: ready ${action}`,
        );
      }
      for (const event of [
        "push",
        "schedule",
        "workflow_dispatch",
        "merge_group",
        "workflow_call",
      ]) {
        assert.equal(
          evaluate(condition, context("", true, event), selected),
          true,
          `${job}: ${event}`,
        );
      }
    }
  });
  test(`${file}: deferred lifecycle concurrency is scoped`, () => {
    const ready = context("ready_for_review", false);
    const draftPush = { ...context("synchronize", true), run_id: "124" };
    const readyPush = {
      ...context("synchronize", false, "pull_request", "head-b"),
      run_id: "125",
    };
    const rerun = { ...ready, run_attempt: 2 };
    assert.notEqual(group(workflow, draftPush), group(workflow, readyPush));
    assert.equal(group(workflow, ready), group(workflow, readyPush));
    assert.notEqual(group(workflow, rerun), group(workflow, readyPush));
    assert.equal(cancels(workflow, readyPush), true);
  });
}

for (const file of [
  "test_e2e-dojo.yml",
  "showcase_build_check.yml",
  "static_quality.yml",
]) {
  const workflow = read(file);
  const workflowName = workflow.name;
  test(`${file}: native cancellation is confined to the matching PR and draft state`, () => {
    const pr = (action, draft, runId, overrides = {}) => ({
      ...context(action, draft),
      workflow: workflowName,
      run_id: runId,
      ...overrides,
    });
    const nativeSupersedes = (older, newer) =>
      group(workflow, older) === group(workflow, newer) &&
      cancels(workflow, newer);

    for (const draft of [true, false]) {
      const olderPush = pr("synchronize", draft, "100", { sha: "head-old" });
      const newerPush = pr("synchronize", draft, "101", { sha: "head-new" });
      assert.equal(nativeSupersedes(olderPush, newerPush), true);

      const fork = pr("synchronize", draft, "102");
      fork.event.pull_request.head.repo = { id: 99999, fork: true };
      assert.equal(nativeSupersedes(newerPush, fork), true);
      fork.event.pull_request.number = 2;
      assert.equal(nativeSupersedes(newerPush, fork), false);

      const staleRerun = { ...olderPush, run_attempt: "2" };
      assert.equal(nativeSupersedes(newerPush, staleRerun), false);
      assert.notEqual(group(workflow, newerPush), group(workflow, staleRerun));
      assert.notEqual(
        group(workflow, staleRerun),
        group(workflow, { ...staleRerun, run_attempt: 3 }),
      );
      // First attempts use arrival order even if the original event is late.
      assert.equal(nativeSupersedes(newerPush, olderPush), true);
    }

    const ready = pr("ready_for_review", false, "103");
    const convert = pr("converted_to_draft", true, "104");
    const draftPush = pr("synchronize", true, "105", { sha: "draft-next" });
    assert.equal(ready.sha, convert.sha);
    assert.equal(nativeSupersedes(ready, convert), false);
    assert.equal(nativeSupersedes(convert, ready), false);
    assert.equal(nativeSupersedes(ready, draftPush), false);
    assert.equal(nativeSupersedes(convert, draftPush), true);
    assert.equal(
      nativeSupersedes(ready, pr("synchronize", false, "106")),
      true,
    );

    for (const event_name of ["push", "workflow_dispatch", "merge_group"]) {
      const nonPr = { ...ready, event_name, ref: "refs/heads/main", event: {} };
      const prefix =
        file === "showcase_build_check.yml"
          ? "showcase-build-check"
          : workflowName;
      assert.equal(group(workflow, nonPr), `${prefix}-refs/heads/main-non-pr`);
      assert.equal(nativeSupersedes(ready, nonPr), false);
      assert.equal(nativeSupersedes(nonPr, { ...nonPr, run_attempt: 2 }), true);
    }
    assert.ok(
      Object.values(workflow.jobs).every(
        (job) => !JSON.stringify(job.needs ?? []).includes("pr-caches"),
      ),
    );
  });
}

test("cache cleanup uses its write token only on PR closure", () => {
  const cleanup = read("cleanup_pr-caches.yml");
  assert.deepEqual(cleanup.on, { pull_request: { types: ["closed"] } });
  assert.deepEqual(cleanup.permissions, { contents: "read" });
  assert.deepEqual(cleanup.jobs["pr-caches"].permissions, {
    contents: "read",
    actions: "write",
  });
});

test("change-selection dependencies still fail closed and select the same work", () => {
  const dojo = read("test_e2e-dojo.yml");
  assert.equal(dojo.jobs.dojo.needs, "detect-changes");
  assert.equal(
    read("test_integration-docs.yml").jobs["doc-tests"].needs,
    "validate-model-names",
  );
  for (const [file, job] of [
    ["test_community.yml", "gates"],
    ["test_starter-clean-install.yml", "clean-install"],
  ]) {
    const workflow = read(file);
    assert.equal(workflow.jobs[job].needs, "detect");
    assert.equal(
      evaluate(workflow.jobs[job].if, context("ready_for_review", false), {
        detect: { outputs: { packages: "[]", any: "false" } },
      }),
      false,
    );
    assert.doesNotMatch(workflow.jobs[job].if, /always\(|cancelled\(/);
  }
  const showcase = read("showcase_build_check.yml");
  assert.deepEqual(showcase.jobs["build-check"].needs, [
    "detect-changes",
    "build-angular",
    "build-vue",
  ]);
  for (const job of ["build-angular", "build-vue", "build-check"]) {
    assert.doesNotMatch(showcase.jobs[job].if, /always\(|cancelled\(/);
    assert.equal(
      evaluate(showcase.jobs[job].if, context("ready_for_review", false), {
        "detect-changes": {
          outputs: {
            has_changes: "false",
            needs_angular: "false",
            needs_vue: "false",
          },
        },
      }),
      false,
    );
  }
});

test("required runtime gate is never deferred or green on a missing matrix", () => {
  const workflow = read("intelligence-runtimes.yml");
  assert.deepEqual(workflow.on.pull_request.types, actions);
  assert.equal(workflow.on.pull_request.paths, undefined);
  assert.deepEqual(workflow.on.merge_group, { types: ["checks_requested"] });
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(workflow.jobs.scope.if, undefined);
  assert.equal(
    workflow.jobs.conformance.if,
    "needs.scope.outputs.required == 'true'",
  );
  assert.equal(workflow.jobs.gate.name, "Intelligence runtime conformance");
  assert.equal(workflow.jobs.gate.if, "always()");
  assert.deepEqual(workflow.jobs.gate.needs, ["scope", "conformance"]);
  const step = workflow.jobs.gate.steps.find((candidate) => candidate.run);
  assert.equal(step.run, "node tools/runtime-conformance/gate.mjs check");
  assert.deepEqual(step.env, {
    SCOPE_RESULT: "${{ needs.scope.result }}",
    CONFORMANCE_REQUIRED: "${{ needs.scope.outputs.required }}",
    MATRIX_RESULT: "${{ needs.conformance.result }}",
  });
  for (const scope of [
    "success",
    "failure",
    "cancelled",
    "skipped",
    undefined,
  ]) {
    for (const matrix of [
      "success",
      "failure",
      "cancelled",
      "skipped",
      undefined,
    ]) {
      for (const required of ["true", "false", "", undefined]) {
        assert.equal(
          gatePassed(scope, required, matrix),
          scope === "success" &&
            ((required === "true" && matrix === "success") ||
              (required === "false" && matrix === "skipped")),
        );
      }
    }
  }
});

test("security, policy, and mixed validation jobs retain draft coverage", () => {
  for (const file of [
    "security_zizmor.yml",
    "static_check-binaries.yml",
    "static_danger.yml",
    "static_starter-deps.yml",
    "static_channels-zod.yml",
    "static_retired-anthropic-models.yml",
    "static_intelligence-env-names.yml",
    "package-licenses.yml",
    "showcase_validate.yml",
    "showcase_validate-wiring.yml",
    "test_smoke-starter.yml",
  ]) {
    for (const job of Object.values(read(file).jobs))
      assert.doesNotMatch(job.if ?? "", /draft/);
  }
  const quality = read("static_quality.yml");
  for (const job of ["format", "oxlint", "commitlint", "check-types"])
    assert.doesNotMatch(quality.jobs[job].if ?? "", /draft/);
  assert.equal(
    read("test_integration-docs.yml").jobs["validate-model-names"].if,
    undefined,
  );
});

test("ready selection retains global, SDK, docs, and example inputs", () => {
  const examples = read("test_e2e-public-examples.yml").on.pull_request.paths;
  for (const path of [
    "pnpm-lock.yaml",
    "package.json",
    "pnpm-workspace.yaml",
    "nx.json",
    "patches/**",
    "examples/**",
    "packages/core/**",
  ])
    assert.ok(examples.includes(path), path);
  assert.ok(
    read("test_e2e-dojo.yml").on.pull_request.paths.includes("sdk-python/**"),
  );
  assert.ok(
    read("test_unit-python-sdk.yml").on.pull_request.paths.includes(
      "sdk-python/**",
    ),
  );
  assert.ok(
    read("test_integration-docs.yml").on.pull_request.paths.includes(
      "showcase/shell-docs/src/content/**",
    ),
  );
  for (const path of [
    "pnpm-lock.yaml",
    "nx.json",
    "packages/runtime/src/index.ts",
    "packages/core/src/index.ts",
    "packages/new/package.json",
  ])
    assert.equal(requiresConformance([path]), true, path);
  assert.equal(requiresConformance(["README.md"]), false);
  const unitWorkflow = read("test_unit.yml");
  assert.deepEqual(unitWorkflow.on.pull_request.types, actions);
  const unit = unitWorkflow.jobs.unit;
  assert.equal(unit.if, undefined, "retain potentially required unit coverage");
  assert.equal(
    read("static_quality.yml").jobs["check-types"].if,
    undefined,
    "retain potentially required type coverage",
  );
  assert.deepEqual(unit.strategy.matrix["react-version"], ["18", "19"]);
  assert.deepEqual(unit.strategy.matrix["node-version"], [
    "20.x",
    "22.x",
    "24.x",
  ]);
  const selection = unit.steps.find((step) => step.id === "select").run;
  assert.match(
    selection,
    /nx show projects --affected --base="\$NX_BASE" --head="\$NX_HEAD"/,
  );
  assert.match(selection, /test_unit\.yml/);
  assert.match(
    unit.steps.find((step) => step.name === "Build and test affected packages")
      .run,
    /nx run-many -t build,test/,
  );
});
