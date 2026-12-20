import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import os from "node:os";
import {
  transformHarnessResponse,
  loadBaseline,
  saveBaseline,
  captureBaseline,
  pullBaseline,
  BaselineAuthError,
  BaselineConfigError,
} from "./baseline.js";
import type { EvalBaseline } from "./baseline.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "baseline-test-"));
}

// ---------------------------------------------------------------------------
// transformHarnessResponse
// ---------------------------------------------------------------------------

describe("transformHarnessResponse", () => {
  it("converts API probe list with services to slug-keyed baseline format", () => {
    const response = {
      probes: [
        {
          id: "e2e-deep",
          kind: "e2e",
          lastRun: {
            startedAt: "2025-06-01T00:00:00.000Z",
            finishedAt: "2025-06-01T00:05:00.000Z",
            durationMs: 300_000,
            state: "completed" as const,
            summary: {
              total: 10,
              passed: 8,
              failed: 2,
              services: [
                {
                  slug: "e2e-deep:showcase-mastra",
                  result: "green",
                  state: "completed",
                },
                {
                  slug: "e2e-deep:showcase-langgraph-python",
                  result: "red",
                  state: "completed",
                },
              ],
            },
          },
        },
        {
          id: "smoke-quick",
          kind: "smoke",
          lastRun: {
            startedAt: "2025-06-01T00:00:00.000Z",
            finishedAt: "2025-06-01T00:01:00.000Z",
            durationMs: 60_000,
            state: "completed" as const,
            summary: {
              total: 5,
              passed: 5,
              failed: 0,
              services: [
                {
                  slug: "smoke-quick:showcase-built-in-agent",
                  result: "green",
                  state: "completed",
                },
              ],
            },
          },
        },
      ],
    };

    const baseline = transformHarnessResponse(response);

    expect(baseline.version).toBe(1);
    expect(baseline.source).toBe("harness-prod");
    expect(baseline.timestamp).toBeTruthy();

    // Results keyed by integration slug with _status sub-key
    expect(baseline.results["mastra"]).toBeDefined();
    expect(baseline.results["mastra"]["_status"]).toEqual({
      status: "pass",
    });
    expect(baseline.results["langgraph-python"]).toBeDefined();
    expect(baseline.results["langgraph-python"]["_status"]).toEqual({
      status: "fail",
    });
    expect(baseline.results["built-in-agent"]).toBeDefined();
    expect(baseline.results["built-in-agent"]["_status"]).toEqual({
      status: "pass",
    });

    // No probe-keyed results
    expect(baseline.results["e2e-deep"]).toBeUndefined();
    expect(baseline.results["smoke-quick"]).toBeUndefined();

    expect(baseline.summary).toEqual({
      total: 3,
      pass: 2,
      fail: 1,
      skip: 0,
    });
  });

  it("skips probes with null lastRun", () => {
    const response = {
      probes: [
        {
          id: "never-ran",
          kind: "e2e",
          lastRun: null,
        },
        {
          id: "did-run",
          kind: "smoke",
          lastRun: {
            startedAt: "2025-06-01T00:00:00.000Z",
            finishedAt: "2025-06-01T00:01:00.000Z",
            durationMs: 60_000,
            state: "completed" as const,
            summary: {
              total: 3,
              passed: 3,
              failed: 0,
              services: [
                {
                  slug: "did-run:showcase-mastra",
                  result: "green",
                  state: "completed",
                },
              ],
            },
          },
        },
      ],
    };

    const baseline = transformHarnessResponse(response);

    expect(baseline.results["mastra"]).toBeDefined();
    expect(baseline.results["mastra"]["_status"]).toEqual({
      status: "pass",
    });
    expect(baseline.summary.total).toBe(1);
    expect(baseline.summary.skip).toBe(0);
  });

  it("skips probes with null summary", () => {
    const response = {
      probes: [
        {
          id: "no-summary",
          kind: "e2e",
          lastRun: {
            startedAt: "2025-06-01T00:00:00.000Z",
            finishedAt: "2025-06-01T00:01:00.000Z",
            durationMs: 60_000,
            state: "completed" as const,
            summary: null,
          },
        },
        {
          id: "has-summary",
          kind: "smoke",
          lastRun: {
            startedAt: "2025-06-01T00:00:00.000Z",
            finishedAt: "2025-06-01T00:01:00.000Z",
            durationMs: 60_000,
            state: "completed" as const,
            summary: {
              total: 2,
              passed: 2,
              failed: 0,
              services: [
                {
                  slug: "has-summary:showcase-agno",
                  result: "green",
                  state: "completed",
                },
              ],
            },
          },
        },
      ],
    };

    const baseline = transformHarnessResponse(response);

    expect(baseline.results["agno"]).toBeDefined();
    expect(baseline.results["agno"]["_status"]).toEqual({
      status: "pass",
    });
    expect(baseline.summary.total).toBe(1);
  });

  it("skips probes without services array gracefully", () => {
    const response = {
      probes: [
        {
          id: "legacy-probe",
          kind: "e2e",
          lastRun: {
            startedAt: "2025-06-01T00:00:00.000Z",
            finishedAt: "2025-06-01T00:05:00.000Z",
            durationMs: 300_000,
            state: "completed" as const,
            summary: {
              total: 10,
              passed: 8,
              failed: 2,
              // no services array
            },
          },
        },
        {
          id: "new-probe",
          kind: "e2e",
          lastRun: {
            startedAt: "2025-06-01T00:00:00.000Z",
            finishedAt: "2025-06-01T00:05:00.000Z",
            durationMs: 300_000,
            state: "completed" as const,
            summary: {
              total: 5,
              passed: 5,
              failed: 0,
              services: [
                {
                  slug: "new-probe:showcase-crewai-crews",
                  result: "green",
                  state: "completed",
                },
              ],
            },
          },
        },
      ],
    };

    const baseline = transformHarnessResponse(response);

    // legacy-probe has no services — should be skipped entirely
    expect(baseline.results["legacy-probe"]).toBeUndefined();
    // new-probe's services should be captured
    expect(baseline.results["crewai-crews"]).toBeDefined();
    expect(baseline.results["crewai-crews"]["_status"]).toEqual({
      status: "pass",
    });
    expect(baseline.summary).toEqual({
      total: 1,
      pass: 1,
      fail: 0,
      skip: 0,
    });
  });

  it("keeps worst status when same slug appears in multiple probes", () => {
    const response = {
      probes: [
        {
          id: "e2e-deep",
          kind: "e2e",
          lastRun: {
            startedAt: "2025-06-01T00:00:00.000Z",
            finishedAt: "2025-06-01T00:05:00.000Z",
            durationMs: 300_000,
            state: "completed" as const,
            summary: {
              total: 5,
              passed: 5,
              failed: 0,
              services: [
                {
                  slug: "e2e-deep:showcase-mastra",
                  result: "green",
                  state: "completed",
                },
                {
                  slug: "e2e-deep:showcase-langgraph-python",
                  result: "green",
                  state: "completed",
                },
              ],
            },
          },
        },
        {
          id: "e2e-demos",
          kind: "e2e",
          lastRun: {
            startedAt: "2025-06-01T00:00:00.000Z",
            finishedAt: "2025-06-01T00:03:00.000Z",
            durationMs: 180_000,
            state: "completed" as const,
            summary: {
              total: 5,
              passed: 3,
              failed: 2,
              services: [
                {
                  slug: "e2e-demos:showcase-mastra",
                  result: "red",
                  state: "completed",
                },
                {
                  slug: "e2e-demos:showcase-langgraph-python",
                  result: "green",
                  state: "completed",
                },
              ],
            },
          },
        },
      ],
    };

    const baseline = transformHarnessResponse(response);

    // mastra: green in e2e-deep, red in e2e-demos -> worst = fail
    expect(baseline.results["mastra"]["_status"]).toEqual({
      status: "fail",
    });
    // langgraph-python: green in both -> pass
    expect(baseline.results["langgraph-python"]["_status"]).toEqual({
      status: "pass",
    });

    expect(baseline.summary).toEqual({
      total: 2,
      pass: 1,
      fail: 1,
      skip: 0,
    });
  });

  it("skips service slugs that do not contain :showcase- separator", () => {
    const response = {
      probes: [
        {
          id: "custom-probe",
          kind: "e2e",
          lastRun: {
            startedAt: "2025-06-01T00:00:00.000Z",
            finishedAt: "2025-06-01T00:05:00.000Z",
            durationMs: 300_000,
            state: "completed" as const,
            summary: {
              total: 3,
              passed: 3,
              failed: 0,
              services: [
                {
                  slug: "malformed-slug-no-separator",
                  result: "green",
                  state: "completed",
                },
                {
                  slug: "custom-probe:showcase-mastra",
                  result: "green",
                  state: "completed",
                },
              ],
            },
          },
        },
      ],
    };

    const baseline = transformHarnessResponse(response);

    // Malformed slug should be skipped
    expect(Object.keys(baseline.results)).toEqual(["mastra"]);
    expect(baseline.summary.total).toBe(1);
  });

  it("returns empty results for response with no probes", () => {
    const response = { probes: [] };
    const baseline = transformHarnessResponse(response);

    expect(baseline.results).toEqual({});
    expect(baseline.summary).toEqual({
      total: 0,
      pass: 0,
      fail: 0,
      skip: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// loadBaseline
// ---------------------------------------------------------------------------

describe("loadBaseline", () => {
  let dir: string;

  beforeEach(() => {
    dir = tmpDir();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("returns null when file does not exist", () => {
    const result = loadBaseline(path.join(dir, "nonexistent.json"));
    expect(result).toBeNull();
  });

  it("reads valid JSON from disk", () => {
    const baseline: EvalBaseline = {
      version: 1,
      timestamp: "2025-06-01T00:00:00.000Z",
      source: "harness-prod",
      branch: "",
      base: "",
      level: "deep",
      results: {
        mastra: {
          _status: { status: "pass" },
        },
      },
      summary: { total: 1, pass: 1, fail: 0, skip: 0 },
    };
    const filePath = path.join(dir, "baseline.json");
    fs.writeFileSync(filePath, JSON.stringify(baseline));

    const loaded = loadBaseline(filePath);
    expect(loaded).toEqual(baseline);
  });
});

// ---------------------------------------------------------------------------
// saveBaseline
// ---------------------------------------------------------------------------

describe("saveBaseline", () => {
  let dir: string;

  beforeEach(() => {
    dir = tmpDir();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("writes valid JSON to disk", () => {
    const baseline: EvalBaseline = {
      version: 1,
      timestamp: "2025-06-01T00:00:00.000Z",
      source: "local-capture",
      branch: "main",
      base: "",
      level: "deep",
      results: {
        "built-in-agent": {
          _status: { status: "pass" },
        },
      },
      summary: { total: 1, pass: 1, fail: 0, skip: 0 },
    };
    const filePath = path.join(dir, "out.json");

    saveBaseline(baseline, filePath);

    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    expect(parsed).toEqual(baseline);
  });
});

// ---------------------------------------------------------------------------
// captureBaseline
// ---------------------------------------------------------------------------

describe("captureBaseline", () => {
  let dir: string;
  let outDir: string;

  beforeEach(() => {
    dir = tmpDir();
    outDir = tmpDir();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("copies latest eval result as baseline with source: local-capture", () => {
    // Write two fake eval results — captureBaseline should pick the most
    // recently modified one.
    const older: EvalBaseline = {
      version: 1,
      timestamp: "2025-05-01T00:00:00.000Z",
      source: "harness-prod",
      branch: "old",
      base: "",
      level: "deep",
      results: {},
      summary: { total: 0, pass: 0, fail: 0, skip: 0 },
    };
    const newer: EvalBaseline = {
      version: 1,
      timestamp: "2025-06-01T00:00:00.000Z",
      source: "harness-prod",
      branch: "new",
      base: "",
      level: "deep",
      results: {
        mastra: {
          _status: { status: "pass" },
        },
      },
      summary: { total: 1, pass: 1, fail: 0, skip: 0 },
    };

    const olderPath = path.join(dir, "eval-2025-05-01.json");
    const newerPath = path.join(dir, "eval-2025-06-01.json");
    fs.writeFileSync(olderPath, JSON.stringify(older));
    // Ensure newer file has a later mtime
    const futureTime = new Date(Date.now() + 2000);
    fs.writeFileSync(newerPath, JSON.stringify(newer));
    fs.utimesSync(newerPath, futureTime, futureTime);

    const baselinePath = path.join(outDir, "baseline.json");
    captureBaseline(dir, baselinePath);

    const captured = JSON.parse(fs.readFileSync(baselinePath, "utf-8"));
    expect(captured.source).toBe("local-capture");
    expect(captured.branch).toBe("new");
    expect(captured.results).toEqual(newer.results);
  });
});

// ---------------------------------------------------------------------------
// pullBaseline — read-token handling against a real local HTTP server
// ---------------------------------------------------------------------------

describe("pullBaseline", () => {
  const TOKEN = "test-read-token-abc";
  let dir: string;
  let server: http.Server;
  let port: number;
  let seenAuth: (string | undefined)[];
  let status: number;

  beforeEach(async () => {
    dir = tmpDir();
    seenAuth = [];
    status = 200;
    server = http.createServer((req, res) => {
      seenAuth.push(req.headers["authorization"]);
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(
        status === 200
          ? JSON.stringify({ probes: [] })
          : JSON.stringify({ error: "unauthorized" }),
      );
    });
    // Bind 127.0.0.1 explicitly: a wildcard (::) listener can share its port
    // number with another process's 127.0.0.1-only listener, and then
    // requests to 127.0.0.1 reach the wrong server.
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sends Authorization: Bearer <OPS_READ_TOKEN> when the variable is set", async () => {
    vi.stubEnv("OPS_READ_TOKEN", `  ${TOKEN}  `);
    await pullBaseline(`http://127.0.0.1:${port}`, path.join(dir, "b.json"));
    expect(seenAuth).toEqual([`Bearer ${TOKEN}`]);
  });

  it("sends no Authorization header when OPS_READ_TOKEN is unset", async () => {
    vi.stubEnv("OPS_READ_TOKEN", undefined);
    await pullBaseline(`http://127.0.0.1:${port}`, path.join(dir, "b.json"));
    expect(seenAuth).toEqual([undefined]);
  });

  it("throws BaselineAuthError naming OPS_READ_TOKEN on 401 when the variable is unset", async () => {
    vi.stubEnv("OPS_READ_TOKEN", undefined);
    status = 401;
    const err = await pullBaseline(
      `http://127.0.0.1:${port}`,
      path.join(dir, "b.json"),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BaselineAuthError);
    expect((err as Error).message).toMatch(/OPS_READ_TOKEN is not set/);
    expect((err as Error).message).toMatch(/401/);
  });

  it("throws BaselineAuthError naming OPS_READ_TOKEN (without its value) on 401/403 when the variable is set", async () => {
    vi.stubEnv("OPS_READ_TOKEN", TOKEN);
    for (const code of [401, 403]) {
      status = code;
      const err = await pullBaseline(
        `http://127.0.0.1:${port}`,
        path.join(dir, "b.json"),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BaselineAuthError);
      expect((err as Error).message).toMatch(/OPS_READ_TOKEN was rejected/);
      expect((err as Error).message).toContain(String(code));
      expect((err as Error).message).not.toContain(TOKEN);
    }
  });

  it("keeps non-auth HTTP failures as a plain Error (not BaselineAuthError)", async () => {
    vi.stubEnv("OPS_READ_TOKEN", TOKEN);
    status = 503;
    const err = await pullBaseline(
      `http://127.0.0.1:${port}`,
      path.join(dir, "b.json"),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(BaselineAuthError);
    expect((err as Error).message).toMatch(/503/);
  });

  it("says the token is blank (not unset) on 401 when OPS_READ_TOKEN is only whitespace", async () => {
    vi.stubEnv("OPS_READ_TOKEN", "   ");
    status = 401;
    const err = await pullBaseline(
      `http://127.0.0.1:${port}`,
      path.join(dir, "b.json"),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BaselineAuthError);
    expect((err as Error).message).toMatch(/holds only whitespace/);
    expect((err as Error).message).not.toMatch(/is not set/);
    expect(seenAuth).toEqual([undefined]);
  });

  it("sends the token over https:// to a non-loopback host", async () => {
    vi.stubEnv("OPS_READ_TOKEN", TOKEN);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(JSON.stringify({ probes: [] }), { status: 200 }),
      );
    try {
      await pullBaseline(
        "https://harness.example.com/",
        path.join(dir, "b.json"),
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(
        "https://harness.example.com/api/probes",
      );
      expect(fetchSpy.mock.calls[0]?.[1]?.headers).toEqual({
        Authorization: `Bearer ${TOKEN}`,
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.each(["", "   "])(
    "falls back to the default harness URL when SHOWCASE_HARNESS_URL is %j",
    async (value) => {
      vi.stubEnv("SHOWCASE_HARNESS_URL", value);
      vi.stubEnv("OPS_READ_TOKEN", TOKEN);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(
          new Response(JSON.stringify({ probes: [] }), { status: 200 }),
        );
      try {
        await pullBaseline(undefined, path.join(dir, "b.json"));
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy.mock.calls[0]?.[0]).toBe(
          "https://showcase-harness-production.up.railway.app/api/probes",
        );
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it.each(["http://[not-a-host", "not a url", "ftp://harness.example.com"])(
    "throws BaselineConfigError naming SHOWCASE_HARNESS_URL for %j",
    async (bad) => {
      vi.stubEnv("SHOWCASE_HARNESS_URL", bad);
      vi.stubEnv("OPS_READ_TOKEN", TOKEN);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("fetch must not be called"));
      try {
        const err = await pullBaseline(
          undefined,
          path.join(dir, "b.json"),
        ).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(BaselineConfigError);
        expect((err as Error).message).toMatch(/SHOWCASE_HARNESS_URL/);
        expect((err as Error).message).not.toContain(TOKEN);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it.each(["secret-tök€n-value", "secret-line1\nline2", "secret with space"])(
    "throws BaselineConfigError (without the value) when OPS_READ_TOKEN is not a valid header value: %j",
    async (badToken) => {
      vi.stubEnv("OPS_READ_TOKEN", badToken);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("fetch must not be called"));
      try {
        const err = await pullBaseline(
          `http://127.0.0.1:${port}`,
          path.join(dir, "b.json"),
        ).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(BaselineConfigError);
        expect((err as Error).message).toMatch(/OPS_READ_TOKEN/);
        expect((err as Error).message).not.toContain("secret");
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it("refuses to send the token over plain http:// to a non-loopback host", async () => {
    vi.stubEnv("OPS_READ_TOKEN", TOKEN);
    // Reject, so a regression that does call fetch cannot reach the network.
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("fetch must not be called"));
    try {
      const err = await pullBaseline(
        "http://harness.example.com",
        path.join(dir, "b.json"),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BaselineAuthError);
      expect((err as Error).message).toMatch(/OPS_READ_TOKEN/);
      expect((err as Error).message).toMatch(/http:\/\//);
      expect((err as Error).message).toContain("harness.example.com");
      expect((err as Error).message).not.toContain(TOKEN);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("allows the token over plain http:// to loopback host 127.0.0.1", async () => {
    vi.stubEnv("OPS_READ_TOKEN", TOKEN);
    await pullBaseline(`http://127.0.0.1:${port}`, path.join(dir, "b.json"));
    expect(seenAuth).toEqual([`Bearer ${TOKEN}`]);
  });

  // localhost and ::1 may resolve to a different stack than the 127.0.0.1
  // test server, so check the allow decision at the fetch boundary.
  it.each(["localhost", "[::1]"])(
    "allows the token over plain http:// to loopback host %s",
    async (host) => {
      vi.stubEnv("OPS_READ_TOKEN", TOKEN);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(
          new Response(JSON.stringify({ probes: [] }), { status: 200 }),
        );
      try {
        await pullBaseline(`http://${host}:1234`, path.join(dir, "b.json"));
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        const init = fetchSpy.mock.calls[0]?.[1];
        expect(init?.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );
});
