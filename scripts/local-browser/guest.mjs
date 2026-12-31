import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const file = "showcase/harness/test/integration/sse-counter.test.ts";
const titles = [
  "initializes window.__hk_runsFinished to 0 before any RUN_FINISHED arrives",
  "increments window.__hk_runsFinished on each RUN_FINISHED event on a matched SSE stream",
  "resets per-stream tracking state on mainFrame framenavigated so a post-reload SSE request is captured",
  "invalidates the page handle cache after stop() so a second attach instruments a fresh stream (r6f1)",
  "increments __hk_runsFinished against the production single-route URL shape (no trailing slash, no /agent/<id>/run suffix)",
];
assert.equal(process.platform, "linux");
assert.notEqual(process.getuid(), 0);
assert.deepEqual(process.argv.slice(2), ["showcase-sse"]);

const result = spawnSync(
  process.execPath,
  [
    "node_modules/vitest/vitest.mjs",
    "run",
    file,
    "--maxWorkers=1",
    "--minWorkers=1",
    "--no-file-parallelism",
    "--retry=0",
    "--testTimeout=30000",
    "--reporter=verbose",
    "--reporter=json",
    "--outputFile.json=/tmp/results.json",
  ],
  { stdio: "inherit" },
);
if (result.error) throw result.error;
assert.equal(result.status, 0, "selected browser tests must exit successfully");

const report = JSON.parse(readFileSync("/tmp/results.json", "utf8"));
assert.equal(report.success, true);
assert.equal(report.testResults.length, 1);
const [suite] = report.testResults;
assert.equal(suite.name, `/suite/${file}`);
assert.deepEqual(
  suite.assertionResults.map(({ title, status }) => [title, status]).sort(),
  titles.map((title) => [title, "passed"]).sort(),
);
console.log("Verified the five named Showcase SSE Chromium outcomes.");
