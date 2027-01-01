import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopilotKitIntelligence } from "../client";
import { LearnedSkillsError } from "../learned-skills";
import type {
  LearnedSkillsSnapshotResult,
  LearnedSkillsSource,
} from "../learned-skills";
import {
  SkillRegistry,
  loadSkill,
  resolveRegistryConfig,
} from "../skill-registry";
import type { SkillRegistryOptions } from "../skill-registry";
import fixtures from "../../../../../../intelligence-delivery-core/conformance/snapshots.v1.json";

type Snapshot = Extract<LearnedSkillsSnapshotResult, { status: "snapshot" }>;

function response(name = "text-skill"): Snapshot {
  const fixture = fixtures.cases.find((entry) => entry.name === name)!;
  return {
    status: "snapshot",
    bytes: new Uint8Array(Buffer.from(fixture.archiveBase64, "base64")),
    revision: fixture.revision,
    etag: fixture.etag,
    contentType: "application/zip",
  };
}
function setup(options: Partial<SkillRegistryOptions> = {}) {
  const getSnapshot = vi
    .fn<LearnedSkillsSource["getSnapshot"]>()
    .mockResolvedValue(response());
  const registry = new SkillRegistry({
    source: { getSnapshot },
    containerId: "support",
    ...options,
  } as SkillRegistryOptions);
  return { registry, getSnapshot };
}

const httpFetch = vi.fn();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  vi.stubGlobal("fetch", httpFetch);
  for (const name of [
    "CPK_INTELLIGENCE_API_KEY",
    "INTELLIGENCE_API_URL",
    "CPK_INTELLIGENCE_LEARNING_CONTAINER_ID",
    "CPK_INTELLIGENCE_SKILLS_REVISION",
  ])
    vi.stubEnv(name, undefined);
});
afterEach(() => {
  // No custom source test may reach Intelligence.
  expect(httpFetch).not.toHaveBeenCalled();
  httpFetch.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("custom learned-skill source", () => {
  it("delivers skills without Intelligence credentials", async () => {
    const { registry, getSnapshot } = setup();
    const snapshot = await registry.acquireSnapshot();
    expect(loadSkill(snapshot, "refund-policy")).toContain(
      "published refund policy",
    );
    expect(getSnapshot).toHaveBeenCalledExactlyOnceWith({
      containerId: "support",
      signal: expect.any(AbortSignal),
    });
    expect(registry.status).toMatchObject({
      initialized: true,
      revision: "r1",
      mode: "latest",
    });
  });

  it("calls the source as a method, so a class instance works", async () => {
    class Store implements LearnedSkillsSource {
      readonly #snapshot = response();
      async getSnapshot() {
        return this.#snapshot;
      }
    }
    const registry = new SkillRegistry({
      source: new Store(),
      containerId: "support",
    });
    expect((await registry.acquireSnapshot()).skills).toHaveLength(1);
  });

  it("caches within the freshness window, then sends the ETag", async () => {
    const { registry, getSnapshot } = setup();
    const first = await registry.acquireSnapshot();
    await vi.advanceTimersByTimeAsync(4999);
    expect(await registry.acquireSnapshot()).toBe(first);
    expect(getSnapshot).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    getSnapshot.mockResolvedValueOnce({
      status: "unchanged",
      revision: first.revision,
      etag: first.etag,
    });
    expect(await registry.acquireSnapshot()).toBe(first);
    expect(getSnapshot.mock.calls[1][0].ifNoneMatch).toBe(first.etag);

    await vi.advanceTimersByTimeAsync(5000);
    getSnapshot.mockResolvedValueOnce(response("empty-r2"));
    expect((await registry.acquireSnapshot()).revision).toBe("r2");
  });

  it("passes the revision pin and rejects any other revision", async () => {
    const { registry, getSnapshot } = setup({ revision: "r1" });
    await registry.acquireSnapshot();
    expect(getSnapshot.mock.calls[0][0].revision).toBe("r1");
    expect(registry.status.mode).toBe("pinned");

    const other = setup({ revision: "r9" });
    await expect(other.registry.acquireSnapshot()).rejects.toMatchObject({
      code: "INVALID_SNAPSHOT",
    });
  });

  it.each<[string, () => unknown]>([
    [
      "a digest mismatch",
      () => ({ ...response(), etag: `"${"0".repeat(64)}"` }),
    ],
    [
      "bytes that are not a ZIP",
      () => ({ ...response(), bytes: new Uint8Array(3) }),
    ],
    [
      "another content type",
      () => ({ ...response(), contentType: "text/html" }),
    ],
    [
      "an unchanged result with no cache",
      () => ({ ...response(), status: "unchanged" }),
    ],
    ["no result", () => undefined],
  ])("rejects %s", async (_name, result) => {
    const { registry, getSnapshot } = setup();
    getSnapshot.mockResolvedValue(result() as LearnedSkillsSnapshotResult);
    await expect(registry.acquireSnapshot()).rejects.toMatchObject({
      code: "INVALID_SNAPSHOT",
    });
    expect(registry.status.initialized).toBe(false);
  });

  it("keeps the loaded snapshot when the store fails", async () => {
    const { registry, getSnapshot } = setup({ freshnessWindowMs: 0 });
    const first = await registry.acquireSnapshot();
    getSnapshot.mockImplementationOnce(() => {
      throw new Error("store offline");
    });
    expect(await registry.acquireSnapshot()).toBe(first);
    expect(registry.status).toMatchObject({
      stale: true,
      lastError: { code: "NETWORK_ERROR", retryable: true },
    });
  });

  it("blocks new invocations when the store revokes the revision", async () => {
    const { registry, getSnapshot } = setup({ freshnessWindowMs: 0 });
    await registry.acquireSnapshot();
    const denial = new LearnedSkillsError("REVISION_REVOKED", false);
    getSnapshot.mockRejectedValueOnce(denial);
    await expect(registry.acquireSnapshot()).rejects.toBe(denial);
    getSnapshot.mockRejectedValueOnce(new Error("store offline"));
    await expect(registry.acquireSnapshot()).rejects.toBe(denial);
  });

  it("aborts the request signal at the timeout", async () => {
    const { registry, getSnapshot } = setup({ requestTimeoutMs: 100 });
    getSnapshot.mockReturnValue(new Promise(() => {}));
    const rejection = expect(registry.acquireSnapshot()).rejects.toMatchObject({
      code: "TIMEOUT",
    });
    await vi.advanceTimersByTimeAsync(101);
    await rejection;
    expect(getSnapshot.mock.calls[0][0].signal?.aborted).toBe(true);
  });

  it("loads several containers with one call for each", async () => {
    const { registry, getSnapshot } = setup({
      containerId: undefined,
      containers: [{ id: "support", revision: "r1" }, { id: "company" }],
    } as Partial<SkillRegistryOptions>);
    const [snapshot] = await Promise.all([
      registry.acquireSnapshot(),
      registry.acquireSnapshot(),
    ]);
    expect(snapshot.skills.map((skill) => skill.name)).toEqual([
      "support/refund-policy",
      "company/refund-policy",
    ]);
    expect(
      getSnapshot.mock.calls.map(([request]) => [
        request.containerId,
        request.revision,
      ]),
    ).toEqual([
      ["support", "r1"],
      ["company", undefined],
    ]);
  });

  it("does not use the Intelligence environment", () => {
    const environment = {
      CPK_INTELLIGENCE_API_KEY: "key",
      CPK_INTELLIGENCE_LEARNING_CONTAINER_ID: "environment-container",
      CPK_INTELLIGENCE_SKILLS_REVISION: "environment-revision",
    };
    const source = { getSnapshot: vi.fn() };
    const config = resolveRegistryConfig(
      { source, containerId: "support" },
      environment,
    );
    expect(config.source).toBe(source);
    expect(config).not.toHaveProperty("client");
    expect(config.containerId).toBe("support");
    expect(config.revision).toBeUndefined();
    expect(() =>
      resolveRegistryConfig({ source } as SkillRegistryOptions, environment),
    ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
  });

  it.each([
    ["null", { source: null }],
    ["a source without getSnapshot", { source: {} }],
    ["a client", { client: new CopilotKitIntelligence({ apiKey: "key" }) }],
    ["an API key", { apiKey: "key" }],
    ["an API URL", { apiUrl: "https://intelligence.example.com" }],
  ])("rejects a source configuration with %s", (_name, override) => {
    expect(() =>
      resolveRegistryConfig(
        {
          source: { getSnapshot: vi.fn() },
          containerId: "support",
          ...override,
        } as SkillRegistryOptions,
        { CPK_INTELLIGENCE_API_KEY: "key" },
      ),
    ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
  });
});

// The public configuration rejects ambiguous connections at compile time.
const source: LearnedSkillsSource = { getSnapshot: async () => response() };
const single: SkillRegistryOptions = { source, containerId: "a" };
const multiple: SkillRegistryOptions = { source, containers: [{ id: "a" }] };
// @ts-expect-error A custom source replaces the Intelligence connection.
const mixed: SkillRegistryOptions = { source, containerId: "a", apiKey: "key" };
// @ts-expect-error A custom source has no default container.
const missing: SkillRegistryOptions = { source };
void [single, multiple, mixed, missing];
