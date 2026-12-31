import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  supersede,
  workflows,
} from "../../.github/scripts/supersede-pr-validation.mjs";

const repoId = 655515393;
const sha = (digit) => digit.repeat(40);
const path = ".github/workflows/test_e2e-dojo.yml";
const association = (number = 9015, base = "main") => ({
  number,
  head: { ref: "head", sha: sha("f"), repo: { id: repoId } },
  base: { ref: base, repo: { id: repoId } },
});
const run = (id, head = "b", fields = {}) => ({
  id,
  workflow_id: 42,
  status: "in_progress",
  event: "pull_request",
  run_attempt: 1,
  head_sha: sha(head),
  head_branch: "head",
  repository: { id: repoId },
  head_repository: { id: repoId },
  pull_requests: [association()],
  created_at: new Date(id * 1000).toISOString(),
  path,
  ...fields,
});
const live = (draft, head = "b") => ({
  ...association(),
  state: "open",
  draft,
  head: { ...association().head, sha: sha(head) },
});

function fake({
  source = run(10),
  reads = [live(true)],
  listed = [],
  fresh = listed,
} = {}) {
  let index = 0;
  const writes = [];
  return {
    writes,
    execute: () =>
      supersede({
        source,
        repoId,
        readPull: async () => reads[Math.min(index++, reads.length - 1)],
        listRuns: async () => listed,
        getRun: async (id) => fresh.find((candidate) => candidate.id === id),
        cancel: async (id) => writes.push(id),
      }),
  };
}

test("draft and ordinary ready pushes cancel only earlier same-PR different-head work", async () => {
  for (const draft of [true, false]) {
    const fixture = fake({
      reads: [live(draft)],
      listed: [
        run(1, "a"),
        run(4, "a", { run_attempt: 2 }),
        run(2, "b"), // Same-head validation belongs to the current revision.
        run(3, "c", { pull_requests: [association(9999)] }),
        run(5, "c", { pull_requests: [] }),
        run(11, "c"), // Newer IDs are protected even with a different head.
      ],
    });
    assert.deepEqual(await fixture.execute(), [1]);
    assert.deepEqual(fixture.writes, [1]);
  }
});

test("late events, stale reruns, forks and non-PR sources cannot cancel anything", async () => {
  for (const source of [
    run(5, "c"),
    run(5, "b", { run_attempt: 2 }),
    run(5, "b", { head_repository: { id: 33 } }),
    run(5, "b", { event: "push" }),
    run(5, "b", { event: "workflow_dispatch" }),
    run(5, "b", { event: "merge_group" }),
    run(5, "b", { pull_requests: [association(9015, "2.0.0")] }),
  ]) {
    const fixture = fake({ source, listed: [run(1, "a")] });
    assert.deepEqual(await fixture.execute(), []);
    assert.deepEqual(fixture.writes, []);
  }
});

test("a same-head ready transition or changed live head after discovery aborts cancellation", async () => {
  for (const changed of [live(false), live(true, "c")]) {
    const fixture = fake({
      reads: [live(true), changed],
      listed: [run(1, "a")],
    });
    assert.deepEqual(await fixture.execute(), []);
  }
});

test("wrong-workflow, retargeted, unrelated and same-second candidates stay untouched", async () => {
  const fixture = fake({
    listed: [
      run(1, "a", { path: ".github/workflows/showcase_build_check.yml" }),
      run(2, "a", { pull_requests: [association(9015, "2.0.0")] }),
      run(3, "a", { created_at: run(10).created_at }),
      run(4, "a"),
    ],
    fresh: [run(4, "a", { pull_requests: [association(9999)] })],
  });
  assert.deepEqual(await fixture.execute(), []);
});

test("observer lookup failures leave native validation isolated", async () => {
  let writes = 0;
  for (const lookup of ["readPull", "listRuns", "getRun"]) {
    const dependencies = {
      readPull: async () => live(true),
      listRuns: async () => [run(1, "a")],
      getRun: async () => run(1, "a"),
      cancel: async () => {
        writes++;
      },
      [lookup]: async () => {
        throw new Error("observer unavailable");
      },
    };
    await assert.rejects(
      supersede({ source: run(5), repoId, ...dependencies }),
      /observer unavailable/,
    );
  }
  assert.equal(writes, 0);
});

test("observer skips forks, page misses and ambiguous associations", async () => {
  for (const listed of [
    [],
    [
      run(1, "a", { head_repository: { id: 33 } }),
      run(2, "a", { pull_requests: [association(), association(9123)] }),
      run(3, "a", { pull_requests: [] }),
    ],
  ]) {
    const fixture = fake({ listed });
    assert.deepEqual(await fixture.execute(), []);
  }
});

test("cancellation uses the existing cleanup permissions and trusted default-branch checkout", () => {
  const require = createRequire(
    new URL("../../showcase/scripts/package.json", import.meta.url),
  );
  const { parse } = require("yaml");
  const workflow = parse(
    readFileSync(
      new URL("../../.github/workflows/cleanup_pr-caches.yml", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(workflow.on.workflow_run.workflows, [...workflows.values()]);
  assert.deepEqual(workflow.jobs["pr-caches"].permissions, {
    contents: "read",
    actions: "write",
  });
  const [checkout, cancellation, cache] = workflow.jobs["pr-caches"].steps;
  assert.equal(checkout.with.ref, "${{ github.sha }}");
  assert.equal(checkout.with["persist-credentials"], false);
  assert.equal(cancellation.if, "github.event_name == 'workflow_run'");
  assert.equal(cache.if, "github.event_name == 'pull_request'");
});
