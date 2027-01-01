import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyEdit } from "../edit-evidence.mjs";

const head = { sha: "a".repeat(40), ref: "feature", repo: { id: 23 } };
const base = { sha: "b".repeat(40), ref: "main", repo: { id: 42 } };
const merge = "c".repeat(40);
const opened = "2026-12-31T12:00:00Z";
const ready = "2026-12-31T12:01:00Z";
const created = "2026-12-31T12:01:02Z";
const forkRef = "runtime-fork-ref-v1|refs/pull/9015/merge|6160321255";
const stamp = (action = "ready_for_review", time = ready, state = "ready") =>
  `runtime-v1|9015|${state}|${action}|${time}|${base.sha}|${merge}`;

function fixture() {
  const pr = {
    id: 6160321255,
    number: 9015,
    state: "open",
    draft: false,
    created_at: opened,
    merge_commit_sha: merge,
    head,
    base,
  };
  const run = {
    id: 72,
    event: "pull_request",
    path: ".github/workflows/intelligence-runtimes.yml",
    run_number: 10,
    run_attempt: 1,
    head_sha: head.sha,
    head_branch: head.ref,
    repository: base.repo,
    head_repository: head.repo,
    pull_requests: [pr],
    display_title: stamp(),
    created_at: created,
    status: "completed",
    conclusion: "success",
  };
  const completed = (name, ...steps) => ({
    name,
    run_id: run.id,
    run_attempt: run.run_attempt,
    head_sha: run.head_sha,
    status: "completed",
    conclusion: "success",
    steps: steps.map((name) => ({
      name,
      status: "completed",
      conclusion: "success",
    })),
  });
  const jobs = [
    completed(
      "Runtime change scope",
      `${stamp()}|true`,
      "Find runtime changes",
    ),
    completed(
      "Intelligence runtime conformance",
      "Require the full matrix for runtime changes",
    ),
    ...Object.entries({
      typescript: "TypeScript shared conformance",
      python: "Python shared conformance",
      go: "Go shared conformance",
      "ruby-rack": "Ruby Rack shared conformance",
      "ruby-rails": "Real Rails shared conformance",
      dotnet: ".NET shared conformance",
    }).map(([language, suite]) =>
      completed(
        `IntelligenceRunner / ${language}`,
        suite,
        "Require a shared conformance suite",
      ),
    ),
  ];
  const state = {
    live: structuredClone(pr),
    latest: run,
    event: {
      action: "edited",
      changes: { title: { from: "Before" } },
      pull_request: pr,
    },
    merge,
    currentRunId: 80,
    runs: [run],
    timeline: [{ event: "ready_for_review", created_at: ready }],
    jobs,
    async get(route) {
      if (route === "pulls/9015") return state.live;
      if (route === `actions/runs/${run.id}`) return state.latest;
      assert.equal(route, `git/commits/${merge}`);
      return { sha: merge, parents: [{ sha: base.sha }, { sha: head.sha }] };
    },
    async pages(route) {
      if (route === "issues/9015/timeline") return state.timeline;
      if (
        route ===
        `actions/workflows/intelligence-runtimes.yml/runs?event=pull_request&head_sha=${head.sha}`
      )
        return state.runs;
      assert.equal(
        route,
        `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`,
      );
      return state.jobs;
    },
    wait: async () => assert.fail("completed evidence does not poll"),
    timedOut: () => false,
  };
  return { state, run };
}

test("a read-only edit can follow the current pending validation to success", async () => {
  const { state, run } = fixture();
  run.status = "queued";
  run.conclusion = null;
  const phases = ["in_progress", "completed"];
  state.wait = async () => {
    run.status = phases.shift();
    if (run.status === "completed") run.conclusion = "success";
  };
  state.runs.unshift({ ...run, id: state.currentRunId, status: "in_progress" });
  state.runs.push({
    ...run,
    id: 79,
    display_title: stamp("metadata"),
    status: "in_progress",
  });
  assert.equal((await verifyEdit(state)).id, run.id);
  assert.deepEqual(phases, []);
});

test("the required edit gate blocks red and cancelled newest attempts", async () => {
  for (const result of ["failure", "cancelled", "skipped"]) {
    const { state, run } = fixture();
    state.runs.unshift({ ...run, id: 73, run_number: 11, conclusion: result });
    await assert.rejects(verifyEdit(state), new RegExp(`concluded ${result}`));
  }
  const { state, run } = fixture();
  state.runs.unshift({
    ...run,
    id: 73,
    run_number: 11,
    display_title: undefined,
  });
  await assert.rejects(verifyEdit(state), /missing an event stamp/);
});

test("incomplete or contradictory newer GitHub rows cannot expose an older green run", async () => {
  for (const mutate of [
    (row) => {
      row.display_title = row.display_title.split("|").slice(0, -1).join("|");
    },
    (row) => {
      row.display_title = row.display_title.replace(merge, "d".repeat(40));
    },
    (row) => {
      row.display_title = row.display_title.replace("|9015|", "|9123|");
    },
    (row) => {
      row.display_title = undefined;
      row.head_repository = undefined;
    },
    (row) => {
      row.display_title = undefined;
      row.pull_requests = [];
      row.created_at = undefined;
    },
    (row, run) => {
      row.id = run.id;
      row.run_number = run.run_number;
      row.run_attempt = 2;
    },
  ]) {
    const { state, run } = fixture();
    const row = { ...run, id: 73, run_number: 11, conclusion: "failure" };
    mutate(row, run);
    state.runs.push(row);
    await assert.rejects(
      verifyEdit(state),
      /ambiguous|contradictory|missing an event stamp/i,
    );
  }
});

test("a successful metadata gate and an in-progress suite cannot supply validation", async () => {
  const { state, run } = fixture();
  state.runs.push({
    ...run,
    id: 73,
    run_number: 11,
    display_title: stamp("metadata"),
  });
  state.timeline.push({
    event: "reopened",
    created_at: "2026-12-31T12:03:00Z",
  });
  await assert.rejects(verifyEdit(state), /No runtime validation/);
  state.timeline.pop();
  const marker = state.jobs.at(-1).steps.at(-1);
  marker.status = "in_progress";
  await assert.rejects(verifyEdit(state), /lacks complete/);
  marker.status = "completed";
  state.jobs.at(-1).steps[0].status = "in_progress";
  await assert.rejects(verifyEdit(state), /lacks complete/);
  state.jobs.at(-1).steps.shift();
  await assert.rejects(verifyEdit(state), /lacks complete/);
});

test("an older pass never replaces current pending or failed work, even with a same-ref fork result", async () => {
  const { state, run } = fixture();
  const stale = { ...run, id: 71, run_number: 9 };
  const foreign = {
    ...run,
    id: 74,
    run_number: 12,
    head_repository: { id: 101 },
    pull_requests: [{ number: 3456 }],
    display_title: stamp().replace("|9015|", "|3456|"),
    conclusion: "failure",
  };
  state.runs.push(stale, foreign);
  run.status = "pending";
  run.conclusion = null;
  state.wait = async () => {
    run.status = "completed";
    run.conclusion = "failure";
  };
  await assert.rejects(verifyEdit(state), /concluded failure/);
  run.conclusion = "success";
  assert.equal((await verifyEdit(state)).id, run.id);
});

test("a later attempt from the authoritative endpoint defeats stale list and job results", async () => {
  const { state, run } = fixture();
  state.latest = { ...run, run_attempt: 2, conclusion: "failure" };
  await assert.rejects(verifyEdit(state), /latest result disagrees/);
  state.latest = { ...run, run_attempt: 2, status: "queued", conclusion: null };
  await assert.rejects(verifyEdit(state), /latest result disagrees/);
  state.latest = { ...run };
  const original = state.get;
  state.get = async (route) => {
    if (route === `actions/runs/${run.id}`) {
      state.timeline.push({
        event: "reopened",
        created_at: "2026-12-31T12:03:00Z",
      });
    }
    return original(route);
  };
  await assert.rejects(verifyEdit(state), /latest result disagrees/);
});

test("same-head readiness, reopen, and retarget invalidate earlier green runs", async () => {
  for (const event of [
    "convert_to_draft",
    "ready_for_review",
    "reopened",
    "base_ref_changed",
  ]) {
    const { state } = fixture();
    state.timeline.push({ event, created_at: "2026-12-31T12:03:00Z" });
    await assert.rejects(verifyEdit(state), /No runtime validation/);
  }
  const { state, run } = fixture();
  state.timeline.push({ event: "base_ref_changed", created_at: ready });
  await assert.rejects(verifyEdit(state), /Ambiguous runtime run evidence/);
  state.timeline = [{ event: "base_ref_changed", created_at: ready }];
  run.display_title = stamp("retarget");
  state.jobs[0].steps[0].name = `${run.display_title}|true`;
  assert.equal((await verifyEdit(state)).display_title, stamp("retarget"));
});

test("same-head validation from a draft supplies draft evidence only", async () => {
  const { state, run } = fixture();
  const converted = "2026-12-31T12:02:00Z";
  state.timeline.push({ event: "convert_to_draft", created_at: converted });
  state.event.pull_request.draft = true;
  state.live.draft = true;
  run.created_at = converted;
  run.display_title = stamp("converted_to_draft", converted, "draft");
  state.jobs[0].steps[0].name = `${run.display_title}|false`;
  state.jobs.splice(2);
  assert.equal((await verifyEdit(state)).id, run.id);
  state.event.pull_request.draft = false;
  state.live.draft = false;
  await assert.rejects(verifyEdit(state), /Ambiguous runtime run evidence/);
});

test("missing API fields, PR associations, workflow, or merge parents fail closed", async () => {
  for (const mutate of [
    (run) => {
      delete run.pull_requests;
    },
    (run) => {
      run.head_repository = { id: 888 };
    },
    (run) => {
      run.path = ".github/workflows/publish-commit.yml";
    },
    (run) => {
      run.run_attempt = undefined;
    },
  ]) {
    const { state, run } = fixture();
    mutate(run);
    await assert.rejects(verifyEdit(state), /Ambiguous runtime run evidence/);
  }
  const { state } = fixture();
  const get = state.get;
  state.get = async (route) =>
    route === `git/commits/${merge}` ? { sha: merge, parents: [] } : get(route);
  await assert.rejects(verifyEdit(state), /different merge parents/);
  state.live.head = { ...head, sha: "d".repeat(40) };
  await assert.rejects(verifyEdit(state), /merge inputs have changed/);
  delete state.event.changes;
  await assert.rejects(verifyEdit(state), /Missing text-edit event/);
});

test("a fork with empty REST associations can follow independently attributed validation", async () => {
  const { state, run } = fixture();
  run.pull_requests = [];
  run.status = "in_progress";
  run.conclusion = null;
  state.runs.push({
    ...run,
    id: 73,
    run_number: 11,
    display_title: stamp("metadata"),
  });
  state.jobs[0].steps.push({
    name: forkRef,
    status: "completed",
    conclusion: "success",
  });
  state.wait = async () => {
    run.status = "completed";
    run.conclusion = "success";
  };
  assert.equal((await verifyEdit(state)).id, run.id);
  state.latest = { ...run, run_attempt: 2, conclusion: "failure" };
  await assert.rejects(verifyEdit(state), /latest result disagrees/);
});

test("empty fork associations require an exact successful ref stamp in the selected attempt", async () => {
  for (const name of [
    undefined,
    forkRef.replace("9015", "9016"),
    forkRef.replace("6160321255", "6160321256"),
    forkRef.replace("/merge", "/head"),
    forkRef,
  ]) {
    const { state, run } = fixture();
    run.pull_requests = [];
    if (name)
      state.jobs[0].steps.push({
        name,
        status: "completed",
        conclusion: name === forkRef ? "skipped" : "success",
      });
    await assert.rejects(verifyEdit(state), /scope, matrix or gate evidence/);
  }
  const { state, run } = fixture();
  state.latest = { ...run, pull_requests: [] };
  await assert.rejects(verifyEdit(state), /scope, matrix or gate evidence/);
});

test("a fork ref stamp cannot replace a contradictory or same-repository association", async () => {
  for (const mutate of [
    (state, run) => {
      run.pull_requests = [{ number: 9016 }];
    },
    (state, run) => {
      state.event.pull_request.head = { ...head, repo: base.repo };
      state.live.head = state.event.pull_request.head;
      run.head_repository = base.repo;
    },
  ]) {
    const { state, run } = fixture();
    run.pull_requests = [];
    state.jobs[0].steps.push({
      name: forkRef,
      status: "completed",
      conclusion: "success",
    });
    mutate(state, run);
    await assert.rejects(verifyEdit(state), /Ambiguous runtime run evidence/);
  }
  const { state, run } = fixture();
  run.pull_requests = [];
  state.jobs[0].steps.push({
    name: forkRef,
    status: "completed",
    conclusion: "success",
  });
  state.live.id++;
  await assert.rejects(verifyEdit(state), /merge inputs have changed/);
});

test("a stamp without real scope and gate evidence, or a partial rerun, cannot pass", async () => {
  for (const mutate of [
    (state) => {
      state.jobs.shift();
    },
    (state) => {
      state.jobs[0].steps = [];
    },
    (state) => {
      state.jobs[1].steps[0].name =
        "Verify the current runtime run on a text edit";
    },
    (state) => {
      state.jobs.pop();
    },
    (state) => {
      state.jobs.at(-1).conclusion = "cancelled";
    },
    (state) => {
      state.jobs.at(-1).run_attempt = 2;
    },
  ]) {
    const { state } = fixture();
    mutate(state);
    await assert.rejects(verifyEdit(state), /lacks complete/);
  }
});

test("bounded wait stops and an API error cannot turn into success", async () => {
  const { state, run } = fixture();
  run.status = "pending";
  run.conclusion = null;
  state.timedOut = () => true;
  await assert.rejects(verifyEdit(state), /Timed out/);
  state.pages = async () => {
    throw new Error("GitHub API unavailable");
  };
  await assert.rejects(verifyEdit(state), /GitHub API unavailable/);
});
