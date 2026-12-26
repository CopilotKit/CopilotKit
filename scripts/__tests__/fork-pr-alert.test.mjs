import assert from "node:assert/strict";
import test from "node:test";

import { createApi, run } from "../../.github/scripts/fork-pr-alert.mjs";

const REPO = "acme/widgets";
const NOW = new Date("2026-01-10T12:00:00Z");
const SHA = "a".repeat(40);
const NASTY = '$(touch pwned) `id` "; exit 1 # ${{ secrets.GITHUB_TOKEN }}';

function pull(overrides = {}) {
  return {
    number: 1,
    title: "a change",
    user: { login: "someone" },
    created_at: "2026-01-09T12:00:00Z",
    updated_at: "2026-01-10T11:55:00Z",
    closed_at: null,
    merged_at: null,
    head: { sha: SHA, repo: { full_name: "someone/widgets" } },
    ...overrides,
  };
}

// Fakes GitHub at the HTTP level, so the real request code runs.
async function scan({
  prs = [pull()],
  message = "a change",
  files = [{ filename: "a.ts", status: "added", additions: 3 }],
  comments = [],
  runs = [],
  failOn,
  env = {},
} = {}) {
  const posted = [];
  const logs = [];
  const requested = [];
  const fetchImpl = async (url, { method, body }) => {
    const { pathname, searchParams } = new URL(url);
    requested.push(`${method} ${pathname}`);
    if (failOn?.test(pathname)) return new Response("{}", { status: 500 });
    if (method === "POST") {
      posted.push({ pathname, body: JSON.parse(body).body });
      return Response.json({});
    }
    if (pathname.endsWith("/runs")) {
      assert.equal(searchParams.get("event"), "schedule");
      assert.equal(searchParams.get("status"), "success");
      return Response.json({ workflow_runs: runs });
    }
    if (pathname.endsWith("/pulls")) return Response.json(prs);
    if (pathname.endsWith("/commits")) {
      return Response.json([{ sha: SHA, commit: { message } }]);
    }
    if (pathname.endsWith("/files")) return Response.json(files);
    if (pathname.endsWith("/comments")) return Response.json(comments);
    return Response.json({ changed_files: files.length });
  };
  const result = run({
    api: createApi({ token: "test", fetchImpl }),
    env: {
      GITHUB_REPOSITORY: REPO,
      GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/alert.yml@refs/heads/main`,
      ...env,
    },
    now: NOW,
    log: (line) => logs.push(line),
  });
  const error = await result.then(
    () => null,
    (e) => e,
  );
  return { posted, logs, requested, error };
}

test("alerts on a suspicious fork PR", async () => {
  const { posted, error } = await scan({ message: "x [skip ci]" });
  assert.equal(error, null);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].pathname, `/repos/${REPO}/issues/1/comments`);
  assert.match(posted[0].body, /\[skip ci\] detected/);
});

test("alerts on zero files, large files and a rapid close", async () => {
  assert.match((await scan({ files: [] })).posted[0].body, /Zero-file/);
  const large = [{ filename: "b.js", status: "added", additions: 5001 }];
  assert.match((await scan({ files: large })).posted[0].body, /Large files/);
  const closed = pull({
    created_at: "2026-01-10T11:40:00Z",
    closed_at: "2026-01-10T11:50:00Z",
  });
  assert.match((await scan({ prs: [closed] })).posted[0].body, /10 minutes/);
});

test("stays quiet on a harmless fork PR", async () => {
  const { posted, error } = await scan();
  assert.equal(error, null);
  assert.equal(posted.length, 0);
});

test("ignores a PR from the same repository, checks one from a deleted fork", async () => {
  const same = pull({ head: { sha: SHA, repo: { full_name: REPO } } });
  const ignored = await scan({ prs: [same], message: "[skip ci]" });
  assert.equal(ignored.posted.length, 0);
  assert.ok(!ignored.requested.some((r) => r.includes("/pulls/1")));

  const deleted = pull({ head: { sha: SHA, repo: null } });
  const checked = await scan({ prs: [deleted], message: "[skip ci]" });
  assert.equal(checked.posted.length, 1);
});

test("treats shell and expression text as plain data", async () => {
  const { posted, logs } = await scan({
    prs: [pull({ title: NASTY })],
    message: `${NASTY} [skip ci]`,
    files: [{ filename: `${NASTY}\n@all`, status: "added", additions: 9000 }],
  });
  assert.equal(posted.length, 1);
  // The file name stays on one line inside a code span with a longer fence.
  assert.ok(posted[0].body.includes(`\`\` ${NASTY}\\n@all \`\` (9000 lines)`));
  assert.ok(!logs.join("\n").includes("pwned"));
});

test("alerts once per head commit and check", async () => {
  const first = await scan({ message: "[skip ci]" });
  const own = {
    user: { login: "github-actions[bot]" },
    body: first.posted[0].body,
  };
  const again = await scan({ message: "[skip ci]", comments: [own] });
  assert.equal(again.posted.length, 0);

  const newCheck = await scan({
    message: "[skip ci]",
    files: [],
    comments: [own],
  });
  assert.equal(newCheck.posted.length, 1);
  assert.doesNotMatch(newCheck.posted[0].body, /skip ci/);

  const pushed = pull({ head: { sha: "b".repeat(40), repo: null } });
  const newHead = await scan({
    prs: [pushed],
    message: "[skip ci]",
    comments: [own],
  });
  assert.equal(newHead.posted.length, 1);
});

test("a marker written by someone else does not silence an alert", async () => {
  const body = `<!-- fork-pr-alert head=${SHA} checks=skip-ci -->`;
  const { posted } = await scan({
    message: "[skip ci]",
    comments: [
      { user: { login: "someone" }, body },
      { user: { login: "github-actions[bot]" }, body: `quoted: ${body}` },
    ],
  });
  assert.equal(posted.length, 1);
});

test("the first run skips old PRs, later runs reach back past the last success", async () => {
  const prs = [pull({ updated_at: "2026-01-10T08:30:00Z" })];
  const first = await scan({ prs, message: "[skip ci]" });
  assert.equal(first.posted.length, 0);

  const runs = [{ created_at: "2026-01-10T09:00:00Z" }];
  const later = await scan({ prs, message: "[skip ci]", runs });
  assert.equal(later.posted.length, 1);
});

test("activity on a PR closed before the window is not an alert", async () => {
  const prs = [
    pull({
      created_at: "2026-01-01T10:00:00Z",
      closed_at: "2026-01-01T10:05:00Z",
    }),
  ];
  const { posted } = await scan({ prs, message: "[skip ci]" });
  assert.equal(posted.length, 0);
});

test("a dry run posts nothing", async () => {
  const { posted, logs } = await scan({
    message: "[skip ci]",
    env: { DRY_RUN: "true" },
  });
  assert.equal(posted.length, 0);
  assert.match(logs[0], /^would alert: #1 by someone at a+: skip-ci$/);
});

test("API failures fail the run without hiding other PRs", async () => {
  const listing = await scan({ failOn: /\/pulls$/ });
  assert.match(listing.error.message, /returned 500/);

  const one = await scan({
    prs: [pull({ number: 1 }), pull({ number: 2 })],
    message: "[skip ci]",
    failOn: /\/pulls\/1\/commits$/,
  });
  assert.match(one.error.message, /could not check fork PR\(s\): 1$/);
  assert.equal(one.posted.length, 1);

  const post = await scan({
    message: "[skip ci]",
    failOn: /\/issues\/1\/comments$/,
  });
  assert.ok(post.error);
});
