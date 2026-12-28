import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createFixtureAgentRetention } from "../src/lib/fixture-agent-retention";
import {
  aimockModel,
  orgId,
  profileId,
  profilePath,
  profileSummary,
  projectId,
} from "./omnara-profile-fixture";

const env = {
  OMNARA_API_KEY: "secret-test-key",
  OMNARA_ORG_ID: orgId,
  OMNARA_PROJECT_ID: projectId,
  OMNARA_API_URL: "https://omnara.invalid/v1",
};
const agentsPath = profilePath.replace("agent-profiles", "agents");
const start = Date.parse("2026-12-28T12:00:00Z");
const MINUTE = 60_000;
const timestamp = new Date(start).toISOString();

// The SDK checks the ID format. "x" pads names and numbers map to letters.
function agentId(name: string | number) {
  const letters = String(name).replace(/\d/g, (d) => "abcdefghij"[Number(d)]);
  return `agt_${letters.padEnd(26, "x")}`;
}

function agent(
  name: string | number,
  quietMinutes: number,
  { state = "idle", profile = profileId } = {},
) {
  return {
    id: agentId(name),
    org_id: orgId,
    project_id: projectId,
    agent_profile_id: profile,
    state: "active",
    name: "fixture agent",
    created_at: timestamp,
    updated_at: timestamp,
    activity: {
      state,
      last_activity_at: new Date(start - quietMinutes * MINUTE).toISOString(),
    },
  };
}

function setup(t: TestContext, pages: ReturnType<typeof agent>[][]) {
  const clock = { now: start };
  const server = { archiveStatus: 200, profileReads: 0 };
  const archived: string[] = [];
  const errors: unknown[][] = [];
  t.mock.method(Date, "now", () => clock.now);
  t.mock.method(console, "error", (...args: unknown[]) => {
    errors.push(args);
  });
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const request = input instanceof Request ? input : new Request(input);
    const url = new URL(request.url);
    if (url.pathname === profilePath) {
      server.profileReads++;
      return Response.json({
        data: [profileSummary("fixture", aimockModel)],
        next_cursor: null,
      });
    }
    if (url.pathname === agentsPath) {
      assert.equal(url.searchParams.get("agent_profile_id"), profileId);
      const index = Number(url.searchParams.get("cursor") ?? 0);
      return Response.json({
        data: pages[index],
        next_cursor: index + 1 < pages.length ? String(index + 1) : null,
      });
    }
    const id = /\/agents\/([^/]+)\/archive$/.exec(url.pathname)?.[1];
    assert.ok(id && request.method === "POST", `unexpected ${url.pathname}`);
    if (server.archiveStatus !== 200)
      return Response.json(
        { error: "private-detail" },
        { status: server.archiveStatus },
      );
    archived.push(id);
    return Response.json({ agent: { ...agent("done", 0), id } });
  });
  return { clock, server, archived, errors };
}

test("archives only idle fixture agents that have been quiet for an hour", async (t) => {
  const { archived, errors } = setup(t, [
    [
      agent("recent", 59),
      agent("running", 120, { state: "running" }),
      agent("live", 120, { profile: `aprf_${"b".repeat(26)}` }),
      agent("old", 61),
    ],
    [agent("older", 600)],
  ]);
  await createFixtureAgentRetention(env, "fixture")();
  assert.deepEqual(archived, [agentId("old"), agentId("older")]);
  assert.deepEqual(errors, []);
});

test("sweeps at most once per interval", async (t) => {
  const { clock, server } = setup(t, [[]]);
  const sweep = createFixtureAgentRetention(env, "fixture");
  await Promise.all([sweep(), sweep()]);
  clock.now += 14 * MINUTE;
  await sweep();
  assert.equal(server.profileReads, 1);
  clock.now += MINUTE;
  await sweep();
  assert.equal(server.profileReads, 2);
});

test("limits one sweep to the 100 oldest agents", async (t) => {
  const agents = Array.from({ length: 130 }, (_, i) => agent(i, 100 + i));
  const { archived } = setup(t, [agents.slice(0, 100), agents.slice(100)]);
  await createFixtureAgentRetention(env, "fixture")();
  assert.equal(archived.length, 100);
  assert.equal(archived[0], agentId(30));
  assert.equal(archived.at(-1), agentId(129));
});

test("a failure stops the sweep without throwing or logging details", async (t) => {
  const { server, archived, errors } = setup(t, [
    [agent("a", 120), agent("b", 120)],
  ]);
  server.archiveStatus = 403;
  await createFixtureAgentRetention(env, "fixture")();
  assert.deepEqual(archived, []);
  assert.deepEqual(errors, [
    ["[omnara] Fixture agent cleanup stopped after 0 archived."],
  ]);
});
