import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const workflow = "intelligence-runtimes.yml";
const gateName = "Intelligence runtime conformance";
const scopeName = "Runtime change scope";
const suites = new Map([
  ["typescript", "TypeScript shared conformance"],
  ["python", "Python shared conformance"],
  ["go", "Go shared conformance"],
  ["ruby-rack", "Ruby Rack shared conformance"],
  ["ruby-rails", "Real Rails shared conformance"],
  ["dotnet", ".NET shared conformance"],
]);
const gitSha = /^[a-f0-9]{40}$/;
const pendingStatuses = new Set([
  "queued",
  "pending",
  "requested",
  "waiting",
  "in_progress",
]);
const transitions = new Map([
  ["ready_for_review", "ready_for_review"],
  ["convert_to_draft", "converted_to_draft"],
  ["reopened", "reopened"],
  ["closed", "closed"],
  ["base_ref_changed", "retarget"],
  ["automatic_base_change_succeeded", "retarget"],
  ["head_ref_force_pushed", "synchronize"],
  ["head_ref_restored", "synchronize"],
]);
const validationActions = new Set([
  "opened",
  "synchronize",
  "reopened",
  "ready_for_review",
  "converted_to_draft",
  "retarget",
]);

function timestamp(value) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error("Unreadable PR event timestamp");
  return time;
}

function validationBoundary(pr, timeline) {
  let time = timestamp(pr.created_at);
  let action = "opened";
  for (const event of timeline) {
    if (!transitions.has(event.event)) continue;
    const eventTime = timestamp(event.created_at);
    if (eventTime < time) continue;
    action = eventTime === time ? null : transitions.get(event.event);
    time = eventTime;
  }
  return { time, action };
}

function sameSide(left, right) {
  return (
    Boolean(right?.sha && right.ref && right.repo?.id) &&
    left?.sha === right.sha &&
    left?.ref === right.ref &&
    left?.repo?.id === right.repo.id
  );
}

function needsForkRef(run, pr) {
  return (
    pr.head.repo.id !== pr.base.repo.id &&
    Array.isArray(run.pull_requests) &&
    run.pull_requests.length === 0
  );
}

function hasRunIdentity(run, pr, associations) {
  return (
    run.event === "pull_request" &&
    run.path === `.github/workflows/${workflow}` &&
    run.head_sha === pr.head.sha &&
    run.head_branch === pr.head.ref &&
    run.head_repository?.id === pr.head.repo.id &&
    run.repository?.id === pr.base.repo.id &&
    Number.isSafeInteger(run.id) &&
    run.id > 0 &&
    Number.isSafeInteger(run.run_number) &&
    run.run_number > 0 &&
    Number.isSafeInteger(run.run_attempt) &&
    run.run_attempt > 0 &&
    ((associations.length === 1 &&
      sameSide(associations[0].head, pr.head) &&
      sameSide(associations[0].base, pr.base)) ||
      needsForkRef(run, pr))
  );
}

function newestRun(runs, pr, boundary, currentRunId, merge) {
  const candidates = [];
  let ambiguousSince = -Infinity;

  for (const run of runs) {
    if (run.id === currentRunId) continue;
    const parts =
      typeof run.display_title === "string" ? run.display_title.split("|") : [];
    const [version, number, state, action, updated, base, mergeSha] = parts;
    const associations = Array.isArray(run.pull_requests)
      ? run.pull_requests
      : [];
    const matchingPr = associations.filter(
      (association) => association?.number === pr.number,
    );
    const stampedForPr =
      version === "runtime-v1" && number === String(pr.number);

    // Exclude an unrelated run only when its identity is affirmative and
    // neither the GitHub association nor our stamp points at this PR.
    if (
      !matchingPr.length &&
      !stampedForPr &&
      (associations.some((association) =>
        Number.isSafeInteger(association?.number),
      ) ||
        (run.head_sha && run.head_sha !== pr.head.sha) ||
        (run.head_branch && run.head_branch !== pr.head.ref) ||
        (run.head_repository?.id &&
          run.head_repository.id !== pr.head.repo.id) ||
        (run.repository?.id && run.repository.id !== pr.base.repo.id))
    )
      continue;

    const created = Date.parse(run.created_at);
    const time = Date.parse(updated);
    const knownState = state === "draft" || state === "ready";
    const validStamp =
      parts.length === 7 &&
      stampedForPr &&
      knownState &&
      (action === "metadata" || validationActions.has(action)) &&
      (action !== "ready_for_review" || state === "ready") &&
      (action !== "converted_to_draft" || state === "draft") &&
      gitSha.test(base) &&
      gitSha.test(mergeSha) &&
      Number.isFinite(created) &&
      Number.isFinite(time) &&
      time <= created;

    if (validStamp && time < boundary.time) continue;
    if (
      validStamp &&
      action === "metadata" &&
      hasRunIdentity(run, pr, matchingPr) &&
      (!needsForkRef(run, pr) ||
        (state === (pr.draft ? "draft" : "ready") &&
          base === pr.base.sha &&
          mergeSha === merge))
    )
      continue;
    if (
      !validStamp &&
      Number.isFinite(created) &&
      created < boundary.time &&
      (!Number.isFinite(time) || time < boundary.time)
    )
      continue;

    if (
      !validStamp ||
      state !== (pr.draft ? "draft" : "ready") ||
      action === "metadata" ||
      (time === boundary.time && action !== boundary.action) ||
      base !== pr.base.sha ||
      mergeSha !== merge ||
      !hasRunIdentity(run, pr, matchingPr)
    ) {
      // Creation is an upper bound for the event time of an incomplete row.
      // Missing ordering data cannot prove that the row predates a green run.
      ambiguousSince = Math.max(
        ambiguousSince,
        Number.isFinite(created)
          ? Math.max(created, Number.isFinite(time) ? time : created)
          : Infinity,
      );
      continue;
    }
    candidates.push({ run, time });
  }

  candidates.sort(
    (a, b) => b.time - a.time || b.run.run_number - a.run.run_number,
  );
  const newest = candidates[0];
  if (
    ambiguousSince >= (newest?.time ?? boundary.time) ||
    (newest &&
      (runs.filter(({ id }) => id === newest.run.id).length !== 1 ||
        candidates
          .slice(1)
          .some(({ run }) => run.run_number === newest.run.run_number)))
  ) {
    throw new Error(
      "Ambiguous runtime run evidence: missing an event stamp or contradictory PR, merge, or attempt data",
    );
  }
  return newest?.run;
}

function completedStep(job, name) {
  const matches = job?.steps?.filter((step) => step.name === name);
  return (
    matches?.length === 1 &&
    matches[0].status === "completed" &&
    matches[0].conclusion === "success"
  );
}

function validateJobs(run, jobs, forkRef) {
  const matching = (name) => {
    const matches = jobs.filter((job) => job.name === name);
    if (matches.length !== 1) return;
    const [job] = matches;
    if (
      job.run_id === run.id &&
      job.run_attempt === run.run_attempt &&
      job.head_sha === run.head_sha &&
      job.status === "completed" &&
      job.conclusion === "success"
    )
      return job;
  };
  const scope = matching(scopeName);
  const gate = matching(gateName);
  if (
    !completedStep(gate, "Require the full matrix for runtime changes") ||
    !completedStep(scope, "Find runtime changes") ||
    (forkRef && !completedStep(scope, forkRef))
  )
    return false;

  const stamp = `${run.display_title}|`;
  const stamps = scope.steps.filter((step) => step.name.startsWith(stamp));
  if (stamps.length !== 1 || !completedStep(scope, stamps[0].name))
    return false;
  const required = stamps[0].name.slice(stamp.length);
  if (required === "false")
    return !jobs.some(
      (job) =>
        job.name.startsWith("IntelligenceRunner / ") &&
        (job.status !== "completed" || job.conclusion !== "skipped"),
    );
  return (
    required === "true" &&
    [...suites].every(([language, suite]) => {
      const leg = matching(`IntelligenceRunner / ${language}`);
      return (
        completedStep(leg, suite) &&
        completedStep(leg, "Require a shared conformance suite")
      );
    })
  );
}

export async function verifyEdit({
  event,
  merge,
  currentRunId,
  get,
  pages,
  wait,
  timedOut,
}) {
  const pr = event.pull_request;
  if (
    event.action !== "edited" ||
    event.changes?.base != null ||
    !(event.changes?.title || event.changes?.body) ||
    !Number.isSafeInteger(pr?.number) ||
    !Number.isSafeInteger(pr.id) ||
    pr.id <= 0 ||
    typeof pr.draft !== "boolean" ||
    !sameSide(pr.head, pr.head) ||
    !sameSide(pr.base, pr.base) ||
    !gitSha.test(merge) ||
    !Number.isSafeInteger(currentRunId)
  )
    throw new Error("Missing text-edit event identity or merge inputs");

  const checkCurrent = async () => {
    const live = await get(`pulls/${pr.number}`);
    if (
      live.state !== "open" ||
      live.number !== pr.number ||
      live.id !== pr.id ||
      live.draft !== pr.draft ||
      !sameSide(live.head, pr.head) ||
      !sameSide(live.base, pr.base) ||
      live.merge_commit_sha !== merge
    )
      throw new Error("PR readiness or merge inputs have changed");
  };
  const readBoundary = async () =>
    validationBoundary(pr, await pages(`issues/${pr.number}/timeline`));
  const selector = `actions/workflows/${workflow}/runs?event=pull_request&head_sha=${pr.head.sha}`;

  do {
    await checkCurrent();
    const boundary = await readBoundary();
    const runs = await pages(selector, "workflow_runs");
    const run = newestRun(runs, pr, boundary, currentRunId, merge);
    if (run?.status === "completed") {
      if (run.conclusion !== "success")
        throw new Error(
          `Current runtime validation concluded ${run.conclusion}`,
        );
      const jobs = await pages(
        `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`,
        "jobs",
      );
      const commit = await get(`git/commits/${merge}`);
      if (
        commit.sha !== merge ||
        commit.parents?.length !== 2 ||
        commit.parents[0].sha !== pr.base.sha ||
        commit.parents[1].sha !== pr.head.sha
      )
        throw new Error("Runtime validation used different merge parents");
      const confirmed = newestRun(
        await pages(selector, "workflow_runs"),
        pr,
        await readBoundary(),
        currentRunId,
        merge,
      );
      await checkCurrent();
      if (
        confirmed?.id === run.id &&
        confirmed.run_attempt === run.run_attempt &&
        confirmed.display_title === run.display_title &&
        confirmed.status === "completed" &&
        confirmed.conclusion === "success"
      ) {
        // Lists can lag behind reruns. Reconcile the selected result with the
        // workflow run endpoint, which reports the latest attempt.
        const current = await get(`actions/runs/${run.id}`);
        const latest = newestRun(
          [current],
          pr,
          await readBoundary(),
          currentRunId,
          merge,
        );
        if (
          latest?.id !== run.id ||
          latest.run_number !== run.run_number ||
          latest.run_attempt !== run.run_attempt ||
          latest.display_title !== run.display_title ||
          latest.status !== "completed" ||
          latest.conclusion !== "success"
        ) {
          throw new Error(
            "Ambiguous runtime attempt: the latest result disagrees with the run listing",
          );
        }
        // GitHub may omit fork associations from REST. Only the selected
        // attempt's successful scope job can establish its event ref.
        const forkRef = [run, confirmed, latest].some((row) =>
          needsForkRef(row, pr),
        )
          ? `runtime-fork-ref-v1|refs/pull/${pr.number}/merge|${pr.id}`
          : undefined;
        if (!validateJobs(run, jobs, forkRef))
          throw new Error(
            "Runtime attempt lacks complete scope, matrix or gate evidence. Re-run all jobs to refresh coverage.",
          );
        await checkCurrent();
        return run;
      }
    } else if (!run) {
      throw new Error(
        "No runtime validation matches the current PR lifecycle and merge inputs",
      );
    } else if (!pendingStatuses.has(run.status) || run.conclusion != null) {
      throw new Error("Ambiguous runtime attempt status");
    }
    if (!timedOut()) await wait();
  } while (!timedOut());
  throw new Error("Timed out waiting for current runtime validation");
}

async function main() {
  const {
    GH_TOKEN,
    GITHUB_API_URL,
    GITHUB_EVENT_PATH,
    GITHUB_REPOSITORY,
    GITHUB_RUN_ID,
    GITHUB_SHA,
  } = process.env;
  async function request(route) {
    const response = await fetch(
      `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${route}`,
      {
        headers: {
          Authorization: `Bearer ${GH_TOKEN}`,
          Accept: "application/vnd.github+json",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok)
      throw new Error(
        `GitHub evidence lookup returned HTTP ${response.status}`,
      );
    return {
      body: await response.json(),
      more: response.headers.get("link")?.includes('rel="next"'),
    };
  }
  async function pages(route, key) {
    const result = [];
    for (let page = 1; page <= 10; page++) {
      const delimiter = route.includes("?") ? "&" : "?";
      const { body, more } = await request(
        `${route}${delimiter}per_page=100&page=${page}`,
      );
      const items = key ? body[key] : body;
      if (!Array.isArray(items))
        throw new Error("Incomplete GitHub evidence response");
      result.push(...items);
      if (!more) {
        if (key && body.total_count !== result.length)
          throw new Error("Truncated GitHub evidence");
        return result;
      }
    }
    throw new Error("GitHub evidence exceeded its page limit");
  }
  const deadline = Date.now() + 40 * 60_000;
  const run = await verifyEdit({
    event: JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8")),
    merge: GITHUB_SHA,
    currentRunId: Number(GITHUB_RUN_ID),
    get: async (route) => (await request(route)).body,
    pages,
    wait: () => sleep(30_000),
    timedOut: () => Date.now() >= deadline,
  });
  console.log(
    `Verified runtime validation run ${run.id}, attempt ${run.run_attempt}`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
