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
// Branch protection's required names do not include these validation jobs.
const deferred = {
  "test_unit.yml": ["unit"],
  "test_smoke-starter.yml": ["release-gate"],
  "showcase_validate.yml": [
    "validate",
    "python-unit-tests",
    "shell-script-tests",
  ],
  "publish-commit.yml": ["build"],
  "publish-rubygems.yml": ["build"],
  "publish-nuget.yml": ["build"],
  "test_unit-python-sdk.yml": ["test"],
  "test_unit-mastra.yml": ["delegation-memory"],
  "test_claude-managed-starter.yml": ["starter"],
  "test_integration-docs.yml": ["validate-model-names", "doc-tests"],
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
  "static_quality.yml": ["package-quality", "check-types"],
  "showcase_lint_prod.yml": ["railway-tests"],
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
    "toJSON",
    "startsWith",
    "fromJSON",
    "always",
    "cancelled",
    `return (${expression.replace(/\bneeds\.([\w-]+)/g, 'needs["$1"]').replaceAll("github.event.changes.base", "github.event.changes?.base")});`,
  )(
    github,
    needs,
    (template, ...values) =>
      template.replace(/\{(\d+)\}/g, (_, index) => values[Number(index)]),
    JSON.stringify,
    (value = "", prefix) => value.startsWith(prefix),
    JSON.parse,
    () => true,
    () => false,
  );
}
function context(
  action,
  draft,
  event_name = "pull_request",
  sha = "head-a",
  base = "main",
  retarget = false,
) {
  return {
    workflow: "test",
    ref: event_name === "push" ? "refs/heads/main" : "refs/pull/1/merge",
    event_name,
    ref_protected: true,
    sha,
    run_id: "123",
    run_attempt: 1,
    event: {
      action,
      repository: { default_branch: "main", fork: false },
      ...(retarget && {
        changes: { base: { ref: { from: "previous" } }, body: {} },
      }),
      pull_request: { number: 1, draft, head: { sha }, base: { ref: base } },
    },
  };
}
function group(workflow, github) {
  return workflow.concurrency.group.replace(
    /\$\{\{([\s\S]*?)\}\}/g,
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
  "preview-plan": { result: "success", outputs: { publish: "true" } },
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
          Boolean(evaluate(condition, context(action, false), selected)),
          action !== "edited",
          `${job}: ready ${action} without a retarget`,
        );
      }
      const retarget = context(
        "edited",
        false,
        "pull_request",
        "head-a",
        "2.0.0",
        true,
      );
      assert.equal(
        Boolean(evaluate(condition, retarget, selected)),
        true,
        `${job}: retarget`,
      );
      retarget.event.pull_request.draft = true;
      assert.equal(
        evaluate(condition, retarget, selected),
        false,
        `${job}: draft retarget`,
      );
      const unknownDraft = context("synchronize", undefined);
      assert.equal(
        evaluate(condition, unknownDraft, selected),
        false,
        `${job}: unknown draft state`,
      );
      for (const event of [
        "push",
        "schedule",
        "workflow_dispatch",
        "merge_group",
        "workflow_call",
      ]) {
        if (!Object.hasOwn(workflow.on, event)) continue;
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
    const edit = { ...context("edited", false), run_id: "126" };
    assert.notEqual(
      group(workflow, edit),
      group(workflow, ready),
      "text edits cannot evict pending work",
    );
    assert.notEqual(group(workflow, draftPush), group(workflow, readyPush));
    assert.equal(group(workflow, ready), group(workflow, readyPush));
    assert.notEqual(group(workflow, rerun), group(workflow, readyPush));
    if (!["publish-nuget.yml", "publish-rubygems.yml"].includes(file))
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
  assert.equal(
    evaluate(workflow.jobs.scope.if, context("edited", false)),
    false,
  );
  assert.equal(
    evaluate(workflow.jobs.scope.if, context("converted_to_draft", true)),
    true,
  );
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

test("runtime scope records the platform merge ref and PR ID only for fork validation", () => {
  const { scope } = read("intelligence-runtimes.yml").jobs;
  const stamp = scope.steps.find(({ name }) =>
    name?.includes("runtime-fork-ref-v1"),
  );
  assert.ok(stamp);
  const fork = context("synchronize", false);
  Object.assign(fork.event.pull_request, {
    id: 6160321255,
    head: { repo: { id: 23 } },
    base: { repo: { id: 42 } },
  });
  assert.equal(evaluate(scope.if, fork), true);
  assert.equal(evaluate(stamp.if, fork), true);
  assert.equal(
    evaluate(stamp.name.slice(3, -2), fork),
    "runtime-fork-ref-v1|refs/pull/1/merge|6160321255",
  );
  assert.equal(stamp.run, 'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"');
  assert.equal(
    evaluate(scope.if, { ...fork, event: { ...fork.event, action: "edited" } }),
    false,
  );
  assert.equal(
    evaluate(stamp.if, { ...fork, event_name: "merge_group" }),
    false,
  );
  fork.event.pull_request.head.repo.id = 42;
  assert.equal(evaluate(stamp.if, fork), false);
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
    "showcase_validate-wiring.yml",
  ]) {
    for (const job of Object.values(read(file).jobs))
      assert.doesNotMatch(job.if ?? "", /draft/);
  }
  const quality = read("static_quality.yml");
  for (const job of ["format", "oxlint", "commitlint"])
    assert.doesNotMatch(quality.jobs[job].if ?? "", /draft/);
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
  assert.equal(evaluate(unit.if, context("synchronize", true)), false);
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

function matrixEntries(matrix, github, needs) {
  const expand = (value) =>
    typeof value === "string" && value.startsWith("${{")
      ? evaluate(value.slice(3, -2), github, needs)
      : value;
  matrix = expand(matrix);
  if (!matrix) return [{}];
  const { include = [], exclude = [], ...dimensions } = matrix;
  if (!Object.keys(dimensions).length) return include;
  const axes = Object.entries(dimensions);
  const matches = (item, fields) =>
    Object.entries(fields).every(([key, value]) => item[key] === value);
  const product = axes
    .reduce(
      (rows, [key, values]) =>
        rows.flatMap((row) =>
          expand(values).map((value) => ({ ...row, [key]: value })),
        ),
      [{}],
    )
    .filter((row) => !exclude.some((fields) => matches(row, fields)));
  const included = include.filter(
    (fields) =>
      !product.some((row) =>
        matches(
          row,
          Object.fromEntries(
            Object.entries(fields).filter(([key]) => key in dimensions),
          ),
        ),
      ),
  );
  return product
    .map((row) =>
      Object.assign(
        {},
        row,
        ...include.filter((fields) =>
          axes.every(([key]) => !(key in fields) || fields[key] === row[key]),
        ),
      ),
    )
    .concat(included);
}

function allocations(workflow, github, outputs, load = read) {
  const jobs = [];
  const needs = {};
  const visit = (id) => {
    if (id in needs) return;
    const job = workflow.jobs[id];
    const dependencies = [job.needs ?? []].flat();
    dependencies.forEach(visit);
    const condition = job.if ?? "true";
    const runs =
      (condition.includes("always()") ||
        condition.includes("cancelled()") ||
        dependencies.every(
          (dependency) => needs[dependency].result === "success",
        )) &&
      evaluate(condition, github, needs);
    needs[id] = { outputs: outputs[id], result: runs ? "success" : "skipped" };
    if (!runs) return;
    for (const matrix of matrixEntries(job.strategy?.matrix, github, needs)) {
      const remote =
        job.steps
          ?.filter((step) => step.uses?.startsWith("depot/build-push-action@"))
          .map((step) => step.uses) ?? [];
      jobs.push({ id, matrix, remote, caller: job.uses });
      if (job.uses?.startsWith("./.github/workflows/")) {
        jobs.push(
          ...allocations(
            load(job.uses.split("/").at(-1)),
            github,
            outputs,
            load,
          ),
        );
      }
    }
  };
  Object.keys(workflow.jobs).forEach(visit);
  return jobs;
}

const broadPlan = {
  "preview-plan": { publish: "true" },
  "release-gate": { proceed: "true" },
  scope: { required: "true" },
  "detect-production-starters": {
    has_changes: "true",
    matrix: JSON.stringify(["mastra", "langgraph-python"]),
  },
  "detect-changes": {
    has_changes: "true",
    needs_angular: "true",
    needs_vue: "true",
    matrix: JSON.stringify([
      { name: "shell" },
      { name: "mastra" },
      { name: "starter-agno" },
    ]),
  },
};

test("actual job and nested build allocation is invariant to runner labels", () => {
  const names = [
    "test_unit.yml",
    "test_integration-docs.yml",
    "showcase_validate.yml",
    "test_smoke-starter.yml",
    "showcase_build_check.yml",
    "publish-commit.yml",
  ];
  const expectedDraft = [
    [],
    ["draft-docs-policy"],
    ["draft-showcase-policy", "draft-shell-policy", "draft-python-locks"],
    [],
    [],
    [],
  ];
  const ready = context("ready_for_review", false);
  const timeline = [
    ...[
      "opened",
      "synchronize",
      "synchronize",
      "synchronize",
      "reopened",
      "edited",
      "converted_to_draft",
    ].map((action) => context(action, true)),
    context("edited", true, "pull_request", "head-a", "2.0.0", true),
  ];
  const readyEdits = [
    context("edited", false),
    context("edited", false, "pull_request", "head-a", "2.0.0", true),
    context("edited", false, "pull_request", "head-a", "main", true),
  ];
  for (const [index, name] of names.entries()) {
    const original = read(name);
    const baseline = allocations(original, ready, broadPlan);
    for (const label of [
      "ubuntu-latest",
      "depot-ubuntu-24.04-4",
      "luxor-linux",
      "unknown-1",
    ]) {
      const changed = structuredClone(original);
      for (const job of Object.values(changed.jobs)) {
        if (job["runs-on"]) job["runs-on"] = label;
      }
      for (const draft of timeline) {
        assert.deepEqual(
          allocations(changed, draft, broadPlan).map(({ id }) => id),
          draft.event.action === "edited" && !draft.event.changes
            ? []
            : expectedDraft[index],
          name,
        );
      }
      assert.deepEqual(
        allocations(changed, readyEdits[0], broadPlan),
        [],
        name,
      );
      for (const next of [
        ready,
        ...readyEdits.slice(1),
        context("synchronize", false, "pull_request", "head-b"),
        context("synchronize", false, "pull_request", "head-c"),
        context("reopened", false),
        context("opened", false),
      ])
        assert.deepEqual(allocations(changed, next, broadPlan), baseline, name);
    }
  }

  const unit = allocations(read("test_unit.yml"), ready, broadPlan);
  assert.deepEqual(
    unit.map(({ matrix }) => [
      matrix["node-version"],
      matrix["react-version"],
      matrix.react,
    ]),
    [
      ["20.x", "18", "18.3.1"],
      ["20.x", "19", "19.2.3"],
      ["22.x", "18", "18.3.1"],
      ["22.x", "19", "19.2.3"],
      ["24.x", "18", "18.3.1"],
      ["24.x", "19", "19.2.3"],
    ],
  );
  const showcase = allocations(
    read("showcase_build_check.yml"),
    ready,
    broadPlan,
  );
  assert.deepEqual(
    showcase
      .filter(({ remote }) => remote.length)
      .map(({ matrix }) => matrix.service.name),
    ["shell", "mastra", "starter-agno"],
  );
  const starters = read("test_smoke-starter.yml");
  const jobs = allocations(starters, ready, broadPlan);
  assert.equal(
    jobs.filter(({ id }) => id === "smoke-starter").length,
    starters.jobs["smoke-starter"].strategy.matrix.starter.length,
  );
  assert.equal(
    jobs.filter(({ id }) => id === "smoke-starter-production-image").length,
    2,
  );
});

test("an unknown-runner matrix leg or reusable builder cannot escape the draft assertion", () => {
  const showcase = read("showcase_build_check.yml");
  const draft = context("synchronize", true);
  const edited = context("edited", false);
  // Canary for the allocation checker: introducing an accidental runner
  // or invoking a builder through a reusable workflow must be detected.
  const terraform = {
    jobs: {
      terraform: {
        "runs-on": "unseen-future-provider",
        strategy: { matrix: { root: ["environment-a"] } },
      },
    },
  };
  const badMatrix = structuredClone(showcase);
  badMatrix.jobs.terraform = terraform.jobs.terraform;
  assert.throws(
    () => assert.deepEqual(allocations(badMatrix, draft, broadPlan), []),
    /terraform/,
  );
  const moved = structuredClone(showcase);
  const remoteBuilder = moved.jobs["build-check"];
  moved.jobs["build-check"] = {
    if: remoteBuilder.if,
    needs: remoteBuilder.needs,
    uses: "./.github/workflows/nested.yml",
  };
  const nested = {
    jobs: {
      remote: {
        "runs-on": "unseen-future-provider",
        steps: remoteBuilder.steps,
      },
    },
  };
  for (const deferredEvent of [draft, edited]) {
    const load = () => nested;
    assert.deepEqual(allocations(moved, deferredEvent, broadPlan, load), []);
    const badCaller = structuredClone(moved);
    badCaller.jobs["build-check"] = { uses: moved.jobs["build-check"].uses };
    const unexpected = allocations(badCaller, deferredEvent, broadPlan, load);
    assert.throws(() => assert.deepEqual(unexpected, []), /nested\.yml/);
    assert.ok(unexpected.some(({ remote }) => remote.length > 0));
  }
});

test("metadata isolation cannot cancel pending validation and preserves trust boundaries", () => {
  for (const name of [
    ...Object.keys(deferred),
    "intelligence-runtimes.yml",
    "static_breaking-changes.yml",
  ]) {
    const workflow = read(name);
    const ready = context("synchronize", false);
    const edited = { ...context("edited", false), run_id: 22 };
    const retarget = context(
      "edited",
      false,
      "pull_request",
      "head-a",
      "2.0.0",
      true,
    );
    assert.notEqual(group(workflow, ready), group(workflow, edited), name);
    assert.equal(group(workflow, ready), group(workflow, retarget), name);
    assert.equal(workflow.on.pull_request_target, undefined, name);
    assert.notEqual(workflow.permissions?.actions, "write", name);
    for (const job of Object.values(workflow.jobs)) {
      assert.notEqual(job.permissions?.actions, "write", name);
    }
  }
  const target = read("update-branch.yml");
  assert.deepEqual(target.on, { pull_request_target: { types: ["labeled"] } });
  assert.equal(
    Object.values(target.jobs)
      .flatMap(({ steps }) => steps)
      .some((step) => step.uses?.startsWith("actions/checkout@")),
    false,
  );
});

test("protected snapshot pushes, trusted release smoke and merge-group conformance retain coverage", () => {
  const publish = read("publish-commit.yml");
  const push = {
    ...context("", false, "push"),
    ref: "refs/heads/work/topic",
    event: { repository: { default_branch: "main", fork: false } },
  };
  for (const ref_protected of [true, false]) {
    assert.deepEqual(
      allocations(publish, { ...push, ref_protected }, broadPlan).map(
        ({ id }) => id,
      ),
      ["preview-plan", "build"],
    );
    assert.deepEqual(
      allocations(
        publish,
        { ...push, ref_protected },
        {
          ...broadPlan,
          "preview-plan": { publish: "false" },
        },
      ).map(({ id }) => id),
      ["preview-plan"],
    );
  }
  assert.deepEqual(
    allocations(publish, { ...push, ref: "refs/tags/preview" }, broadPlan).map(
      ({ id }) => id,
    ),
    ["build"],
  );
  assert.deepEqual(
    allocations(publish, { ...push, event: { deleted: true } }, broadPlan),
    [],
  );
  const starters = read("test_smoke-starter.yml");
  const release = context("", false, "workflow_run");
  release.event.workflow_run = {
    conclusion: "success",
    head_branch: "release/publish/test",
  };
  assert.ok(allocations(starters, release, broadPlan).length > 2);
  // A successful workflow whose upstream build skipped yields proceed=false.
  assert.deepEqual(
    allocations(starters, release, {
      ...broadPlan,
      "release-gate": { proceed: "false" },
    }).map(({ id }) => id),
    ["release-gate"],
  );
  release.event.workflow_run.conclusion = "failure";
  assert.deepEqual(allocations(starters, release, broadPlan), []);
  for (const event of ["schedule", "workflow_dispatch"])
    assert.ok(
      allocations(starters, context("", false, event), broadPlan).length > 2,
    );
  const runtime = read("intelligence-runtimes.yml");
  assert.equal(
    allocations(runtime, context("", false, "merge_group"), broadPlan).length,
    8,
  );
  for (const draft of [true, false])
    assert.deepEqual(
      allocations(runtime, context("edited", draft), broadPlan).map(
        ({ id }) => id,
      ),
      ["gate"],
    );
});

test("snapshot push guard matches the exact source and preserves release backmerges", async (t) => {
  const workflow = read("publish-commit.yml");
  const plan = workflow.jobs["preview-plan"];
  assert.deepEqual(plan.permissions, {
    contents: "read",
    "pull-requests": "read",
  });
  assert.equal(
    plan.steps.length,
    1,
    "preview routing never checks out or builds code",
  );
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const planner = new AsyncFunction(
    "github",
    "context",
    plan.steps[0].with.script,
  );
  const pr = (ref, repoId = 42, options = {}) => ({
    state: "open",
    draft: true,
    head: { repo: { id: repoId }, ref },
    base: { repo: { id: 42 }, ref: "main" },
    ...options,
  });
  const source = {
    id: 42,
    owner: { login: "CopilotKit" },
    default_branch: "main",
    fork: false,
  };
  const pushedSha = "a".repeat(40);
  async function select(
    branch,
    {
      rows = [],
      upstream = [],
      associated = [],
      repository = source,
      reject = false,
      protectedRef = false,
    } = {},
  ) {
    const context = {
      repo: { owner: repository.owner.login, repo: "CopilotKit" },
      ref: `refs/heads/${branch}`,
      sha: pushedSha,
      payload: { repository },
    };
    const jobs = allocations(
      workflow,
      {
        event_name: "push",
        ref: context.ref,
        ref_protected: protectedRef,
        event: context.payload,
      },
      { "preview-plan": { publish: "false" } },
    );
    if (!jobs.some(({ id }) => id === "preview-plan"))
      return jobs.some(({ id }) => id === "build");
    const list = Symbol("local PRs");
    const commits = Symbol("associated PRs");
    const github = {
      rest: {
        pulls: { list },
        repos: {
          listPullRequestsAssociatedWithCommit: commits,
          get: async () => ({
            data: {
              id: repository.id,
              parent: { full_name: "CopilotKit/CopilotKit" },
              source: { full_name: "CopilotKit/CopilotKit" },
            },
          }),
        },
      },
      paginate: {
        async *iterator(endpoint, params) {
          if (reject) throw new Error("API unavailable");
          if (endpoint === list) {
            assert.equal(params.head, `${repository.owner.login}:${branch}`);
            assert.equal(params.state, "open");
            if (params.owner === repository.owner.login) {
              for (const data of rows) yield { data };
            } else {
              assert.equal(params.owner, "CopilotKit");
              assert.equal(repository.fork, true);
              yield { data: upstream };
            }
          } else {
            assert.equal(endpoint, commits);
            assert.equal(params.commit_sha, pushedSha);
            assert.equal(repository.fork, true);
            yield { data: associated };
          }
        },
      },
    };
    return planner(github, context);
  }
  await t.test(
    "protected default-branch pushes bypass PR association lookup",
    async () => {
      const draftToRelease = pr("main", 42, {
        base: { repo: { id: 42 }, ref: "2.0.0" },
      });
      assert.equal(
        await select("main", { protectedRef: true, rows: [[draftToRelease]] }),
        true,
      );
      assert.equal(
        await select("main", { protectedRef: true, reject: true }),
        true,
      );
      assert.equal(
        await select("trunk", {
          protectedRef: true,
          repository: { ...source, default_branch: "trunk" },
          reject: true,
        }),
        true,
      );
      assert.equal(await select("main", { rows: [[draftToRelease]] }), false);
      assert.equal(
        await select("main", {
          protectedRef: true,
          repository: { ...source, fork: true },
          rows: [[draftToRelease]],
        }),
        false,
      );
    },
  );
  await t.test(
    "incomplete potentially matching PR associations block publishing",
    async () => {
      const branch = "ci/defer-draft-validation";
      const draft = pr(branch);
      assert.equal(await select(branch, { rows: [[draft]] }), false);
      assert.equal(
        await select(branch, { rows: [[pr(branch, 93), pr("other")]] }),
        true,
      );
      for (const row of [
        { ...draft, head: { ref: branch, repo: {} } },
        { ...draft, head: { repo: { id: 42 } } },
        { ...draft, state: undefined },
      ]) {
        await assert.rejects(
          select(branch, { rows: [[pr("other")], [row]] }),
          /complete PR associations/,
        );
      }
      assert.equal(
        await select(branch, {
          rows: [
            [
              { ...draft, head: { ref: "other" } },
              { ...draft, head: { repo: { id: 93 } } },
              { state: "closed" },
            ],
          ],
        }),
        true,
      );
      await assert.rejects(
        select(branch, {
          repository: {
            ...source,
            id: 93,
            owner: { login: "fork-user" },
            fork: true,
          },
          associated: [{ ...draft, head: { ref: branch, repo: {} } }],
        }),
        /complete PR associations/,
      );
    },
  );
  assert.equal(await select("work/topic"), true, "direct unprotected push");
  assert.equal(
    await select("work/topic", {
      rows: [[pr("work/topic", 93), pr("other")], [pr("work/topic")]],
    }),
    false,
  );
  assert.equal(
    await select("work/topic", { rows: [[pr("work/topic", 93), pr("other")]] }),
    true,
  );
  assert.equal(
    await select("work/topic", {
      rows: [[pr("work/topic", 42, { draft: false })]],
    }),
    false,
  );
  assert.equal(
    await select("2.0.0", { rows: [[pr("2.0.0")]] }),
    true,
    "observed draft backmerge policy",
  );
  assert.equal(
    await select("2.0.0", { rows: [[pr("2.0.0", 42, { draft: false })]] }),
    false,
  );
  assert.equal(
    await select("2.0.0", {
      rows: [[pr("2.0.0", 42, { base: { repo: { id: 42 }, ref: "release" } })]],
    }),
    false,
  );
  const fork = { ...source, id: 93, owner: { login: "fork-user" }, fork: true };
  assert.equal(
    await select("work/topic", {
      repository: fork,
      upstream: [pr("work/topic", 93)],
    }),
    false,
  );
  assert.equal(
    await select("2.0.0", { repository: fork, associated: [pr("2.0.0", 93)] }),
    false,
  );
  assert.equal(
    await select("2.0.0", {
      repository: fork,
      associated: [pr("2.0.0"), pr("other", 93)],
    }),
    true,
  );
  await assert.rejects(
    select("work/topic", { reject: true }),
    /API unavailable/,
  );
  await assert.rejects(
    select("work/topic", { rows: Array.from({ length: 11 }, () => []) }),
    /complete PR associations/,
  );
});

test("draft policy allocates neither the full Nx type graph nor the Railway suite", () => {
  const quality = read("static_quality.yml");
  const railway = read("showcase_lint_prod.yml");
  const defaults = JSON.parse(
    readFileSync(new URL("../../nx.json", import.meta.url), "utf8"),
  ).targetDefaults;
  assert.ok(defaults["check-types"].dependsOn.includes("^build"));
  assert.ok(defaults["graphql-codegen"].dependsOn.includes("^build"));
  // A patch touching both manifests exercises both triggers, even without
  // any packages or integrations filters selecting optional paths for us.
  assert.ok(
    railway.on.pull_request.paths.includes(
      ".github/workflows/showcase_lint_prod.yml",
    ),
  );
  assert.deepEqual(quality.on.pull_request["paths-ignore"], [
    "README.md",
    "examples/**",
  ]);
  for (const action of [
    "opened",
    "synchronize",
    "reopened",
    "converted_to_draft",
  ]) {
    const draft = context(action, true);
    assert.deepEqual(
      allocations(quality, draft, broadPlan).map(({ id }) => id),
      ["format", "oxlint", "commitlint"],
    );
    assert.deepEqual(
      allocations(railway, draft, broadPlan).map(({ id }) => id),
      ["lint-prod"],
    );
    assert.ok(
      railway.jobs["lint-prod"].steps.some((step) => step.id === "lint"),
    );
    assert.ok(
      !railway.jobs["lint-prod"].steps.some((step) =>
        step.run?.includes("spec/all_tests.rb"),
      ),
    );
  }
  const ready = context("ready_for_review", false);
  assert.ok(
    allocations(quality, ready, broadPlan).some(
      ({ id }) => id === "check-types",
    ),
  );
  assert.deepEqual(
    allocations(railway, ready, broadPlan).map(({ id }) => id),
    ["lint-prod", "railway-tests"],
  );
  const typeSteps = quality.jobs["check-types"].steps.map(({ run }) => run);
  assert.ok(
    typeSteps.includes(
      "npx nx run @copilotkit/runtime-client-gql:graphql-codegen",
    ),
  );
  assert.ok(typeSteps.includes("npx nx run-many -t check-types --parallel=1"));
  assert.ok(
    railway.jobs["railway-tests"].steps.some(({ run }) =>
      run?.includes("spec/all_tests.rb"),
    ),
  );
  for (const draft of [true, false]) {
    const edit = context("edited", draft);
    assert.deepEqual(allocations(quality, edit, broadPlan), []);
    assert.deepEqual(allocations(railway, edit, broadPlan), []);
  }
});

test("a delayed draft runtime event has no access to the ready group's pending or active work", () => {
  const runtime = read("intelligence-runtimes.yml");
  const ready = context("synchronize", false);
  const lateDraft = context("synchronize", true);
  assert.notEqual(group(runtime, lateDraft), group(runtime, ready));
  assert.notEqual(
    group(runtime, context("synchronize", undefined)),
    group(runtime, ready),
  );
  assert.equal(
    group(runtime, ready),
    group(runtime, context("ready_for_review", false)),
  );
  assert.equal(cancels(runtime, ready), true);
});
