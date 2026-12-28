import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import {
  aimockModel,
  orgId,
  projectId,
  profileId,
  profileSummary,
} from "./omnara-profile-fixture";
import { POST } from "../src/app/api/copilotkit/[[...slug]]/route";

const runtime = "http://localhost/api/copilotkit";
const agentId = "agentic_chat";
const key = "a".repeat(64);
const fixtureHeader = "X-Showcase-Fixture-Key";

function start(headers: Record<string, string> = {}, token?: string) {
  return POST(
    new Request(`${runtime}/session`, {
      method: "POST",
      headers: {
        ...headers,
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({ agentId, profile: "probe-profile" }),
    }),
  );
}

function run(session: { token: string; threadId: string }, headers = {}) {
  return POST(
    new Request(`${runtime}/agent/${agentId}/run`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${session.token}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...headers,
      },
      body: JSON.stringify({
        threadId: session.threadId,
        runId: randomUUID(),
        messages: [],
        state: {},
        tools: [],
        context: [],
        forwardedProps: {},
      }),
    }),
  );
}

test("only authenticated fixture sessions use the fixture profile on a dual-profile instance", async (t) => {
  t.mock.property(process, "env", {
    ...process.env,
    OMNARA_API_KEY: "server-only-key",
    OMNARA_ORG_ID: orgId,
    OMNARA_PROJECT_ID: projectId,
    OMNARA_API_URL: "https://omnara.invalid/v1",
    OMNARA_PROFILE: "visitor-profile",
    OMNARA_FIXTURE_PROFILE: "probe-profile",
  });

  assert.equal((await start()).status, 503, "partial fixture configuration");
  process.env.SHOWCASE_FIXTURE_SESSION_KEY = key;

  const requestedProfiles: (string | null)[] = [];
  const launchedProfiles: string[] = [];
  const liveProfileId = `aprf_${"b".repeat(26)}`;
  let fixtureAvailable = false;
  let cleanupLists = 0;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const request = input instanceof Request ? input : new Request(input);
    const name = new URL(request.url).searchParams.get("name");
    assert.equal(request.headers.get(fixtureHeader), null);
    assert.equal(
      request.headers.get("authorization"),
      "Bearer server-only-key",
    );
    if (request.method === "POST") {
      launchedProfiles.push((await request.json()).profile);
      return Response.json({ error: "test launch boundary" }, { status: 400 });
    }
    if (new URL(request.url).pathname.endsWith("/agents")) {
      cleanupLists++;
      return Response.json({ data: [], next_cursor: null });
    }
    requestedProfiles.push(name);
    if (name === "probe-profile" && !fixtureAvailable) {
      return Response.json({ error: "test lookup failure" }, { status: 403 });
    }
    const profile =
      name === "probe-profile"
        ? profileSummary(name, aimockModel)
        : profileSummary(
            name ?? "",
            { provider_config: "live-provider", name: "live-model" },
            liveProfileId,
          );
    return Response.json({ data: [profile], next_cursor: null });
  });
  t.mock.method(console, "error", () => {});

  for (const family of ["d4", "d6"]) {
    const headers = { "X-Test-Id": `${family}-omnara-test` };
    assert.equal((await start(headers)).status, 403);
    assert.equal(
      (await start({ ...headers, [fixtureHeader]: "b".repeat(64) })).status,
      403,
    );
  }
  const visitorResponse = await start();
  assert.equal(visitorResponse.status, 200);
  const visitor = await visitorResponse.json();
  assert.equal(
    (await start({}, visitor.token.replace(".default.", ".fixture."))).status,
    401,
  );
  assert.equal(
    (await run(visitor, { "X-Test-Id": "d4-omnara-test" })).status,
    403,
  );
  const visitorRun = await run(visitor, { [fixtureHeader]: key });
  assert.equal(visitorRun.status, 200);
  await visitorRun.text();
  assert.deepEqual(requestedProfiles.splice(0), ["visitor-profile"]);
  assert.deepEqual(launchedProfiles, [liveProfileId]);

  const fixtureResponse = await start({
    "X-Test-Id": "d6-omnara-test",
    [fixtureHeader]: key,
  });
  assert.equal(fixtureResponse.status, 200);
  const fixture = await fixtureResponse.json();
  const resumed = await start({}, fixture.token);
  assert.deepEqual(await resumed.json(), fixture);
  const fixtureRun = await run(fixture);
  assert.equal(fixtureRun.status, 503);
  assert.deepEqual(requestedProfiles.splice(0), ["probe-profile"]);
  assert.deepEqual(launchedProfiles, [liveProfileId]);
  assert.equal(cleanupLists, 0, "only a valid fixture run starts the cleanup");

  fixtureAvailable = true;
  const validFixture = await run(fixture);
  assert.equal(validFixture.status, 200);
  await validFixture.text();
  for (let i = 0; i < 100 && cleanupLists === 0; i++) await setImmediate();
  assert.equal(cleanupLists, 1);
  // Preflight, launch, and the background cleanup of old fixture agents.
  assert.deepEqual(requestedProfiles, [
    "probe-profile",
    "probe-profile",
    "probe-profile",
  ]);
  assert.deepEqual(launchedProfiles, [liveProfileId, profileId]);
});
