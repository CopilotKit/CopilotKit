import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const workflows = new Map([
  [".github/workflows/test_e2e-dojo.yml", "test / e2e / dojo"],
  [".github/workflows/showcase_build_check.yml", "Showcase: Build Check (PR)"],
  [".github/workflows/static_quality.yml", "static / quality"],
]);

const sha = /^[0-9a-f]{40}$/;
const eligibleStatus = new Set([
  "queued",
  "pending",
  "in_progress",
  "waiting",
  "requested",
]);
const validId = (value) => Number.isSafeInteger(value) && value > 0;

function scope(run, repoId) {
  if (
    run?.event !== "pull_request" ||
    !workflows.has(run.path) ||
    run.run_attempt !== 1 ||
    run.repository?.id !== repoId ||
    run.head_repository?.id !== repoId ||
    !validId(run.id) ||
    !validId(run.workflow_id) ||
    !sha.test(run.head_sha) ||
    !Number.isFinite(Date.parse(run.created_at)) ||
    run.pull_requests?.length !== 1
  ) {
    return null;
  }
  const [pr] = run.pull_requests;
  return validId(pr?.number) &&
    pr.base?.repo?.id === repoId &&
    pr.head?.repo?.id === repoId &&
    pr.head.ref === run.head_branch &&
    typeof pr.base.ref === "string"
    ? pr
    : null;
}

function matchesLive(run, observed, live, repoId) {
  return (
    live?.number === observed.number &&
    live.state === "open" &&
    live.head?.repo?.id === repoId &&
    live.base?.repo?.id === repoId &&
    live.head.ref === run.head_branch &&
    live.head.sha === run.head_sha &&
    live.base.ref === observed.base.ref
  );
}

function olderRun(run, source, observed, repoId) {
  const candidate = scope(run, repoId);
  return (
    candidate?.number === observed.number &&
    candidate.base.ref === observed.base.ref &&
    run.path === source.path &&
    run.workflow_id === source.workflow_id &&
    run.head_branch === source.head_branch &&
    run.id < source.id &&
    Date.parse(run.created_at) < Date.parse(source.created_at) &&
    run.head_sha !== source.head_sha &&
    eligibleStatus.has(run.status)
  );
}

export async function supersede({
  source,
  repoId,
  readPull,
  listRuns,
  getRun,
  cancel,
}) {
  const observed = scope(source, repoId);
  if (!observed) return [];

  const readLive = () => readPull(observed.number);
  const first = await readLive();
  if (
    !matchesLive(source, observed, first, repoId) ||
    typeof first.draft !== "boolean"
  ) {
    return [];
  }
  const cancelled = [];
  for (const item of await listRuns(source.workflow_id, source.head_branch)) {
    if (!olderRun(item, source, observed, repoId)) continue;
    const candidate = await getRun(item.id);
    if (
      candidate?.id !== item.id ||
      !olderRun(candidate, source, observed, repoId)
    )
      continue;

    // An intervening push, retarget, or readiness transition invalidates this
    // observation. The target is always an older, different-head run ID.
    const live = await readLive();
    if (
      !matchesLive(source, observed, live, repoId) ||
      live.draft !== first.draft
    )
      break;
    await cancel(candidate.id);
    cancelled.push(candidate.id);
  }
  return cancelled;
}

async function main() {
  const event = JSON.parse(
    await readFile(process.env.GITHUB_EVENT_PATH, "utf8"),
  );
  if (!["requested", "completed"].includes(event.action)) return;
  const repo = event.repository.full_name;
  if (
    repo !== process.env.GITHUB_REPOSITORY ||
    !/^[\w.-]+\/[\w.-]+$/.test(repo)
  )
    return;
  const api = new URL(process.env.GITHUB_API_URL);
  if (api.origin !== "https://api.github.com") return;

  async function request(path, { publicRead = false, method = "GET" } = {}) {
    const response = await fetch(new URL(`/repos/${repo}/${path}`, api), {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        ...(!publicRead && { Authorization: `Bearer ${process.env.GH_TOKEN}` }),
      },
      signal: AbortSignal.timeout(8000),
      redirect: "error",
    });
    if (!response.ok)
      throw new Error(`GitHub ${method} ${path}: ${response.status}`);
    return method === "GET" ? response.json() : undefined;
  }

  await supersede({
    source: event.workflow_run,
    repoId: event.repository.id,
    // The repository is public. Pull reads need no added token permissions.
    readPull: (number) => request(`pulls/${number}`, { publicRead: true }),
    listRuns: async (workflowId, branch) => {
      const params = new URLSearchParams({
        branch,
        event: "pull_request",
        per_page: "100",
      });
      const result = await request(
        `actions/workflows/${workflowId}/runs?${params}`,
      );
      return result.workflow_runs;
    },
    getRun: (id) => request(`actions/runs/${id}`),
    cancel: (id) => request(`actions/runs/${id}/cancel`, { method: "POST" }),
  });
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  await main().catch((error) =>
    console.warn(`Optional PR cancellation stopped: ${error.message}`),
  );
}
