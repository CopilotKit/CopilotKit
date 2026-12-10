import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { POST } from "../src/app/api/copilotkit/[[...slug]]/route";
import {
  createOmnaraFixturePreview,
  omnaraD6ProfileError,
} from "../src/lib/d6-preflight";

const runtime = "http://localhost/api/copilotkit";
const agentId = "agentic_chat";
const idSuffix = "a".repeat(26);
const orgId = `org_${idSuffix}`;
const projectId = `proj_${idSuffix}`;
const configId = `acfg_${idSuffix}`;
const profileId = `aprf_${idSuffix}`;
const profilePath = `/v1/orgs/${orgId}/projects/${projectId}/agent-profiles`;
const aimockModel = { provider_config: "copilotkit-aimock", name: "aimock" };
const timestamp = "2026-12-03T00:00:00Z";

function profileSummary(name: string, model: typeof aimockModel) {
  return {
    id: profileId,
    org_id: orgId,
    project_id: projectId,
    name,
    current_config_id: configId,
    current_generation: 1,
    created_at: timestamp,
    updated_at: timestamp,
    current_config: {
      id: configId,
      org_id: orgId,
      project_id: projectId,
      effective_definition_hash: "test-hash",
      created_at: timestamp,
      model: {
        ...model,
        provider_model_slug: model.name,
        configured_model_id: `mdl_${idSuffix}`,
        current_revision_id: `mrev_${idSuffix}`,
        api_format: "openai-chat-completions",
        api_variant: "default",
        context_window_tokens: 1024,
        max_output_tokens: null,
        default_cache_retention: "none",
        supports_tools: true,
        supports_reasoning: false,
        default_reasoning_effort: "none",
        supported_reasoning_efforts: [],
        input_modalities: ["text"],
        output_modalities: ["text"],
      },
    },
  };
}

test("fixture preview reuses profile reads while D6 checks the current profile", async (t) => {
  const env = {
    OMNARA_API_KEY: "test-key",
    OMNARA_ORG_ID: orgId,
    OMNARA_PROJECT_ID: projectId,
    OMNARA_API_URL: "https://omnara.invalid/v1",
    OMNARA_PROFILE: "preview-profile",
  };
  let now = Date.parse(timestamp);
  let status = 503;
  let model = aimockModel;
  const fetchProfile = t.mock.method(globalThis, "fetch", async () => {
    if (status !== 200) return Response.json({}, { status });
    return Response.json({
      data: [profileSummary(env.OMNARA_PROFILE, model)],
      next_cursor: null,
    });
  });
  t.mock.method(Date, "now", () => now);
  const preview = createOmnaraFixturePreview(env);

  assert.equal(await preview(), false);
  assert.equal(await preview(), false);
  assert.equal(
    fetchProfile.mock.callCount(),
    1,
    "retry backoff on cold failure",
  );

  now += 10_000;
  status = 200;
  assert.deepEqual(await Promise.all([preview(), preview()]), [true, true]);
  assert.equal(fetchProfile.mock.callCount(), 2, "one concurrent refresh");

  now += 59_000;
  status = 503;
  assert.equal(await preview(), true);
  assert.equal(fetchProfile.mock.callCount(), 2, "fresh result is reused");
  assert.match((await omnaraD6ProfileError(env)) ?? "", /D6 preflight/);
  assert.equal(
    fetchProfile.mock.callCount(),
    3,
    "D6 ignores the preview cache",
  );

  now += 1_000;
  assert.equal(await preview(), true, "keep the last verified fixture mode");
  assert.equal(fetchProfile.mock.callCount(), 4);
  now += 240_000;
  assert.equal(await preview(), false, "expire a stale fixture result");

  now += 10_000;
  status = 200;
  assert.equal(await preview(), true);
  now += 60_000;
  model = { provider_config: "live-provider", name: "live-model" };
  assert.equal(
    await preview(),
    false,
    "a verified live profile clears fixture mode",
  );

  now += 60_000;
  model = aimockModel;
  assert.equal(await preview(), true);
  now += 60_000;
  status = 403;
  assert.equal(await preview(), false, "access denial clears fixture mode");
});

async function run(marked = true) {
  const session = await POST(
    new Request(`${runtime}/session`, {
      method: "POST",
      body: JSON.stringify({ agentId }),
    }),
  );
  assert.equal(session.status, 200);
  const { threadId, token } = await session.json();
  const response = await POST(
    new Request(`${runtime}/agent/${agentId}/run`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...(marked ? { "X-Test-Id": "d6-omnara-preflight-test" } : {}),
      },
      body: JSON.stringify({
        threadId,
        runId: randomUUID(),
        state: {},
        messages: [],
        tools: [],
        context: [],
        forwardedProps: {},
      }),
    }),
  );
  return { status: response.status, body: await response.text() };
}

test("Omnara D6 validates the selected profile before any hosted run", async (t) => {
  t.mock.property(process, "env", {
    ...process.env,
    OMNARA_API_KEY: "secret-test-key",
    OMNARA_ORG_ID: orgId,
    OMNARA_PROJECT_ID: projectId,
    OMNARA_API_URL: "https://omnara.invalid/v1",
  });
  const calls: { method: string; path: string; name: string | null }[] = [];
  let model = aimockModel;
  let profileStatus = 200;
  let profileExists = true;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const request = input instanceof Request ? input : new Request(input);
    const url = new URL(request.url);
    assert.equal(url.origin, "https://omnara.invalid");
    const name = url.searchParams.get("name");
    calls.push({ method: request.method, path: url.pathname, name });
    if (
      url.pathname === profilePath ||
      url.pathname === `${profilePath}/${profileId}`
    ) {
      if (profileStatus !== 200)
        return Response.json(
          { error: "private-profile-detail" },
          { status: profileStatus },
        );
      const profile = profileSummary(name ?? "renamed-test-profile", model);
      if (url.pathname !== profilePath) {
        return Response.json({
          ...profile,
          current_config: {
            ...profile.current_config,
            compiled_definition: {
              instruction: "Test the launch boundary.",
              model: { configured_model_id: `mdl_${idSuffix}` },
            },
          },
        });
      }
      return Response.json({
        data: profileExists ? [profile] : [],
        next_cursor: null,
      });
    }
    return Response.json({ error: "test launch boundary" }, { status: 400 });
  });

  for (const scenario of [
    { name: "missing profile", profile: undefined, allowedReads: [] },
    { name: "blank profile", profile: " ", allowedReads: [] },
    {
      name: "interactive model",
      profile: "copilotkit-assistant",
      model: { provider_config: "live-provider", name: "live-model" },
      allowedReads: [profilePath],
    },
    {
      name: "aimock-looking profile with unexpected provider",
      profile: "copilotkit-showcase-aimock",
      model: { ...aimockModel, provider_config: "live-provider" },
      allowedReads: [profilePath],
    },
    {
      name: "unexpected model on the fixture provider",
      profile: "renamed-test-profile",
      model: { ...aimockModel, name: "unexpected-model" },
      allowedReads: [profilePath],
    },
    {
      name: "profile lookup failed",
      profile: "test",
      profileStatus: 403,
      allowedReads: [profilePath],
    },
    {
      name: "profile not found",
      profile: "test",
      profileExists: false,
      allowedReads: [profilePath],
    },
    {
      name: "profile ID lookup failed",
      profile: profileId,
      profileStatus: 503,
      allowedReads: [`${profilePath}/${profileId}`],
    },
  ]) {
    if (scenario.profile === undefined) delete process.env.OMNARA_PROFILE;
    else process.env.OMNARA_PROFILE = scenario.profile;
    model = scenario.model ?? aimockModel;
    profileStatus = scenario.profileStatus ?? 200;
    profileExists = scenario.profileExists ?? true;
    calls.length = 0;

    const result = await run();
    assert.equal(result.status, 503, scenario.name);
    assert.match(result.body, /Omnara D6 preflight/, scenario.name);
    assert.doesNotMatch(
      result.body,
      /secret-test-key|private-profile-detail|omnara\.invalid/,
    );
    assert.deepEqual(
      calls.map(({ method, path }) => [method, path]),
      scenario.allowedReads.map((path) => ["GET", path]),
      scenario.name,
    );
  }

  profileStatus = 200;
  for (const lookup of [
    { path: profilePath, name: "renamed-test-profile" },
    { path: `${profilePath}/${profileId}`, name: null },
  ]) {
    process.env.OMNARA_PROFILE = lookup.name ?? profileId;
    calls.length = 0;
    assert.equal((await run()).status, 200);
    const read = { method: "GET", ...lookup };
    assert.deepEqual(calls.slice(0, 2), [read, read]);
    assert.ok(calls.slice(2).some(({ method }) => method === "POST"));
  }

  delete process.env.OMNARA_PROFILE;
  calls.length = 0;
  assert.equal((await run(false)).status, 200);
  assert.ok(calls.some(({ method }) => method === "POST"));
  assert.deepEqual(
    calls.filter(({ method }) => method === "GET"),
    [{ method: "GET", path: profilePath, name: "copilotkit-assistant" }],
  );
});
