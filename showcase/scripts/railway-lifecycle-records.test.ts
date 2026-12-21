import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRailwayLifecycleEvidence } from "../harness/src/shared/railway-lifecycle-records";
import { DISPOSABLE_LIFECYCLE_POLICY } from "./railway-envs";
import type {
  RailwayLifecyclePolicy,
  RunRecord,
} from "../harness/src/shared/railway-lifecycle";

const endpoint = "https://runner.example/registry";
const bytes = JSON.stringify({ schemaVersion: 1, runs: [] });
/** Hash the exact published bytes independently of the reader. */
function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
const headers = {
  "x-snapshot-sha256": sha256(bytes),
  "x-policy-sha256": sha256(JSON.stringify(DISPOSABLE_LIFECYCLE_POLICY)),
};
// The policy that the removed staging runner published.
const removedRunnerPolicySha256 =
  "4ded223bb02ea0cdf7ffed4fb8f78b70fbb50c9f74ae82d34addfc94f712c751";
const protectedNames = [
  "docs-preview",
  "showcase-openai-agents-python",
  "showcase-omnara",
  "showcase-cloudflare-agents",
];
const now = new Date("2026-11-05T12:20:00.000Z");
const recoveryRun: RunRecord = {
  runId: "policy-recovery-test",
  projectId: DISPOSABLE_LIFECYCLE_POLICY.projectId,
  environmentId: "disposable-env",
  startedAt: "2026-11-05T12:00:00.000Z",
  expiresAt: "2026-11-05T13:00:00.000Z",
  phase: "ready",
  services: [
    {
      name: "disposable-app",
      serviceId: "disposable-id",
      expectedImage: DISPOSABLE_LIFECYCLE_POLICY.approvedImages[0],
    },
  ],
  resources: [{ kind: "environment", id: "disposable-env" }],
};

beforeEach(() => {
  vi.stubEnv("SHOWCASE_DISPOSABLE_RUN_RECORDS_TOKEN", "test-only-token");
  vi.stubEnv("SHOWCASE_REGISTRY_CONSUMER", "harness");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("returns a typed error for cyclic HTTPS policy metadata before any network request", async () => {
  const policy = { ...DISPOSABLE_LIFECYCLE_POLICY, metadata: {} };
  policy.metadata = policy;
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);

  await expect(
    readRailwayLifecycleEvidence(endpoint, policy, now),
  ).resolves.toMatchObject({
    status: "invalid",
    issues: [{ code: "records-unreadable" }],
  });
  expect(fetcher).not.toHaveBeenCalled();
});

it("returns the parser error for cyclic local-file policy metadata without network requests", async () => {
  const policy = { ...DISPOSABLE_LIFECYCLE_POLICY, metadata: {} };
  policy.metadata = policy;
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const directory = await mkdtemp(join(tmpdir(), "lifecycle-records-"));
  try {
    const filePath = join(directory, "records.json");
    await writeFile(filePath, bytes);

    await expect(
      readRailwayLifecycleEvidence(filePath, policy, now),
    ).resolves.toMatchObject({
      status: "invalid",
      issues: [{ code: "invalid-fields" }],
    });
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("authenticates a fresh snapshot and acknowledges its exact bytes and policy", async () => {
  const fetcher = vi.fn(async (_url: unknown, options?: RequestInit) =>
    options?.method === "POST"
      ? new Response("{}")
      : new Response(bytes, { headers }),
  );
  vi.stubGlobal("fetch", fetcher);
  await expect(
    readRailwayLifecycleEvidence(
      endpoint,
      DISPOSABLE_LIFECYCLE_POLICY,
      new Date(),
    ),
  ).resolves.toEqual({
    status: "valid",
    snapshot: { schemaVersion: 1, runs: [] },
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenNthCalledWith(
    1,
    new URL(endpoint),
    expect.objectContaining({
      headers: { authorization: "Bearer test-only-token" },
      redirect: "error",
    }),
  );
  expect(fetcher).toHaveBeenNthCalledWith(
    2,
    new URL("/consumers/harness", endpoint),
    expect.objectContaining({
      method: "POST",
      redirect: "error",
      body: JSON.stringify({
        reader: "railway-lifecycle-records-v1",
        recordsFile: endpoint,
        sha256: headers["x-snapshot-sha256"],
        policySha256: headers["x-policy-sha256"],
      }),
    }),
  );
});

it.each(
  protectedNames.flatMap((permanentName) => [
    [permanentName, "name", "permanent-collision"],
    [permanentName, "serviceId", "permanent-collision"],
    [permanentName, "image", "unapproved-image"],
    [permanentName, "environment", "forbidden-environment"],
  ]),
)("enforces %s %s protection", async (permanentName, collision, code) => {
  const permanent = DISPOSABLE_LIFECYCLE_POLICY.permanentServices.find(
    ({ name }) => name === permanentName,
  )!;
  expect(permanent).toBeDefined();
  const snapshot = JSON.stringify({
    schemaVersion: 1,
    runs: [
      {
        ...recoveryRun,
        environmentId:
          collision === "environment"
            ? DISPOSABLE_LIFECYCLE_POLICY.forbiddenEnvironmentIds[0]
            : "disposable-env",
        services: [
          {
            name: collision === "name" ? permanent.name : "disposable-app",
            serviceId:
              collision === "serviceId" ? permanent.serviceId : "disposable-id",
            expectedImage:
              collision === "image"
                ? `ghcr.io/copilotkit/unapproved@sha256:${"f".repeat(64)}`
                : DISPOSABLE_LIFECYCLE_POLICY.approvedImages[0],
          },
        ],
      },
    ],
  });
  const fetcher = vi.fn(
    async () =>
      new Response(snapshot, {
        headers: {
          ...headers,
          "x-snapshot-sha256": sha256(snapshot),
        },
      }),
  );
  vi.stubGlobal("fetch", fetcher);
  await expect(
    readRailwayLifecycleEvidence(
      endpoint,
      DISPOSABLE_LIFECYCLE_POLICY,
      new Date("2026-11-05T12:20:00.000Z"),
    ),
  ).resolves.toMatchObject({
    status: "invalid",
    issues: [expect.objectContaining({ code })],
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([
  {
    ...DISPOSABLE_LIFECYCLE_POLICY,
    approvedImages: [
      ...DISPOSABLE_LIFECYCLE_POLICY.approvedImages,
      `ghcr.io/copilotkit/other@sha256:${"f".repeat(64)}`,
    ],
  },
  { ...DISPOSABLE_LIFECYCLE_POLICY, forbiddenEnvironmentIds: [] },
  {
    ...DISPOSABLE_LIFECYCLE_POLICY,
    permanentServices: [
      ...DISPOSABLE_LIFECYCLE_POLICY.permanentServices,
      { name: "future-permanent", serviceId: "future-id" },
    ],
  },
] satisfies RailwayLifecyclePolicy[])(
  "refuses a publisher when the local policy changes: %#",
  async (policy) => {
    const fetcher = vi.fn(async () => new Response(bytes, { headers }));
    vi.stubGlobal("fetch", fetcher);
    await expect(
      readRailwayLifecycleEvidence(endpoint, policy, new Date()),
    ).resolves.toMatchObject({ status: "invalid" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  },
);

it("refuses the policy of the removed staging runner", async () => {
  const fetcher = vi.fn(
    async () =>
      new Response(bytes, {
        headers: { ...headers, "x-policy-sha256": removedRunnerPolicySha256 },
      }),
  );
  vi.stubGlobal("fetch", fetcher);
  await expect(
    readRailwayLifecycleEvidence(
      endpoint,
      DISPOSABLE_LIFECYCLE_POLICY,
      new Date(),
    ),
  ).resolves.toMatchObject({
    status: "invalid",
    issues: [{ code: "records-policy-mismatch" }],
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([
  [headers["x-policy-sha256"], "x-policy-sha256"],
  [headers["x-policy-sha256"], "x-snapshot-sha256"],
])(
  "refuses mismatched %s / %s without acknowledging",
  async (policySha256, header) => {
    const fetcher = vi.fn(
      async () =>
        new Response(bytes, {
          headers: {
            ...headers,
            "x-policy-sha256": policySha256,
            [header]: "wrong",
          },
        }),
    );
    vi.stubGlobal("fetch", fetcher);
    await expect(
      readRailwayLifecycleEvidence(
        endpoint,
        DISPOSABLE_LIFECYCLE_POLICY,
        new Date(),
      ),
    ).resolves.toMatchObject({
      status: "invalid",
      issues: [
        {
          code:
            header === "x-policy-sha256"
              ? "records-policy-mismatch"
              : "records-unreadable",
        },
      ],
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  },
);

it("refuses missing authentication before any network request", async () => {
  vi.stubEnv("SHOWCASE_DISPOSABLE_RUN_RECORDS_TOKEN", "");
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  await expect(
    readRailwayLifecycleEvidence(
      endpoint,
      DISPOSABLE_LIFECYCLE_POLICY,
      new Date(),
    ),
  ).resolves.toMatchObject({ status: "invalid" });
  expect(fetcher).not.toHaveBeenCalled();
});

it("fails closed when the acknowledgment is rejected", async () => {
  const fetcher = vi.fn(async (_url: unknown, options?: RequestInit) =>
    options?.method === "POST"
      ? new Response("", { status: 503 })
      : new Response(bytes, { headers }),
  );
  vi.stubGlobal("fetch", fetcher);
  await expect(
    readRailwayLifecycleEvidence(
      endpoint,
      DISPOSABLE_LIFECYCLE_POLICY,
      new Date(),
    ),
  ).resolves.toMatchObject({ status: "invalid" });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("cancels oversized response streams and never acknowledges them", async () => {
  const cancelled = vi.fn();
  const fetcher = vi.fn(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 1));
          },
          cancel: cancelled,
        }),
      ),
  );
  vi.stubGlobal("fetch", fetcher);
  await expect(
    readRailwayLifecycleEvidence(
      endpoint,
      DISPOSABLE_LIFECYCLE_POLICY,
      new Date(),
    ),
  ).resolves.toMatchObject({ status: "invalid" });
  expect(cancelled).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("does not reuse a prior successful read during a network failure", async () => {
  const fetcher = vi.fn(async (_url: unknown, options?: RequestInit) =>
    options?.method === "POST"
      ? new Response("{}")
      : new Response(bytes, { headers }),
  );
  vi.stubGlobal("fetch", fetcher);
  await expect(
    readRailwayLifecycleEvidence(
      endpoint,
      DISPOSABLE_LIFECYCLE_POLICY,
      new Date(),
    ),
  ).resolves.toMatchObject({ status: "valid" });
  fetcher.mockRejectedValue(new Error("offline"));
  await expect(
    readRailwayLifecycleEvidence(
      endpoint,
      DISPOSABLE_LIFECYCLE_POLICY,
      new Date(),
    ),
  ).resolves.toMatchObject({ status: "invalid" });
});
