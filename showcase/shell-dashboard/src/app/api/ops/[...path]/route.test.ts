/**
 * Unit tests for the runtime /api/ops proxy Route Handler.
 *
 * These lock in the behaviors the production overlay depends on:
 *   - OPS_BASE_URL is read at REQUEST time (per-call), not frozen — the
 *     whole reason this handler exists instead of a next.config rewrite.
 *   - The path mapping `/api/ops/<segments>` → `${OPS_BASE_URL}/api/<segments>`
 *     (single `/api`, never doubled/dropped) plus the original query string.
 *   - Upstream status + body are relayed through.
 *   - A missing OPS_BASE_URL yields a clear 503, not a throw/500.
 *   - The server read token goes only to allowlisted GET/HEAD paths whose
 *     segments map one-to-one to harness segments; a missing, blank, or
 *     invalid OPS_READ_TOKEN yields a 503 and one log line, never the value.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MockInstance } from "vitest";
import { NextRequest } from "next/server";
import { GET, POST, PUT } from "./route";
import type * as RouteModule from "./route";

const ORIGINAL_OPS_BASE_URL = process.env.OPS_BASE_URL;
const ORIGINAL_OPS_READ_TOKEN = process.env.OPS_READ_TOKEN;

let fetchSpy: ReturnType<typeof vi.fn>;

function makeRequest(url: string, init?: RequestInit): NextRequest {
  return new NextRequest(new Request(url, init));
}

function ctx(path: string[]): { params: Promise<{ path: string[] }> } {
  return { params: Promise.resolve({ path }) };
}

function restoreEnv(key: string, original: string | undefined): void {
  if (original === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = original;
  }
}

beforeEach(() => {
  fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  // Allowlisted reads need a configured read token, or the proxy answers 503
  // without calling upstream. Tests about a missing token delete it.
  process.env.OPS_READ_TOKEN = "server-read-token";
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  restoreEnv("OPS_BASE_URL", ORIGINAL_OPS_BASE_URL);
  restoreEnv("OPS_READ_TOKEN", ORIGINAL_OPS_READ_TOKEN);
});

describe("/api/ops proxy Route Handler", () => {
  it("proxies GET /api/ops/probes → ${OPS_BASE_URL}/api/probes", async () => {
    process.env.OPS_BASE_URL = "https://harness.example.com";
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ probes: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await GET(
      makeRequest("http://dashboard.local/api/ops/probes"),
      ctx(["probes"]),
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const calledUrl = String(fetchSpy.mock.calls[0]![0]);
    expect(calledUrl).toBe("https://harness.example.com/api/probes");
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ probes: [] });
  });

  it("forwards the query string and nested path segments", async () => {
    process.env.OPS_BASE_URL = "https://harness.example.com/";
    fetchSpy.mockResolvedValue(new Response("{}", { status: 200 }));

    await GET(
      makeRequest("http://dashboard.local/api/ops/probes/abc?limit=5"),
      ctx(["probes", "abc"]),
    );

    const calledUrl = String(fetchSpy.mock.calls[0]![0]);
    // Trailing slash on base normalized away; single /api; query preserved.
    expect(calledUrl).toBe(
      "https://harness.example.com/api/probes/abc?limit=5",
    );
  });

  it("reads OPS_BASE_URL at REQUEST time, not at module load", async () => {
    fetchSpy.mockResolvedValue(new Response("{}", { status: 200 }));

    process.env.OPS_BASE_URL = "https://first.example.com";
    await GET(
      makeRequest("http://dashboard.local/api/ops/probes"),
      ctx(["probes"]),
    );
    expect(String(fetchSpy.mock.calls[0]![0])).toBe(
      "https://first.example.com/api/probes",
    );

    // Change the env between requests — the second call must pick up the
    // new value, proving per-request resolution (no build/module freeze).
    process.env.OPS_BASE_URL = "https://second.example.com";
    await GET(
      makeRequest("http://dashboard.local/api/ops/probes"),
      ctx(["probes"]),
    );
    expect(String(fetchSpy.mock.calls[1]![0])).toBe(
      "https://second.example.com/api/probes",
    );
  });

  it("relays the upstream non-2xx status and body through", async () => {
    process.env.OPS_BASE_URL = "https://harness.example.com";
    fetchSpy.mockResolvedValue(
      new Response("boom", { status: 502, statusText: "Bad Gateway" }),
    );

    const res = await GET(
      makeRequest("http://dashboard.local/api/ops/probes"),
      ctx(["probes"]),
    );

    expect(res.status).toBe(502);
    await expect(res.text()).resolves.toBe("boom");
  });

  it("forwards POST method + body to the harness", async () => {
    process.env.OPS_BASE_URL = "https://harness.example.com";
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ runId: "r1" }), { status: 200 }),
    );

    await POST(
      makeRequest("http://dashboard.local/api/ops/probes/smoke/trigger", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slugs: ["a"] }),
      }),
      ctx(["probes", "smoke", "trigger"]),
    );

    const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
    expect(String(calledUrl)).toBe(
      "https://harness.example.com/api/probes/smoke/trigger",
    );
    expect((calledInit as RequestInit).method).toBe("POST");
    expect((calledInit as RequestInit).body).toBeDefined();
  });

  it("returns 503 (not a throw/500) when OPS_BASE_URL is unset", async () => {
    delete process.env.OPS_BASE_URL;

    const res = await GET(
      makeRequest("http://dashboard.local/api/ops/probes"),
      ctx(["probes"]),
    );

    expect(res.status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/OPS_BASE_URL/);
  });

  it("returns 502 when the upstream fetch rejects (harness unreachable)", async () => {
    process.env.OPS_BASE_URL = "https://harness.example.com";
    fetchSpy.mockRejectedValue(new Error("ENOTFOUND"));

    const res = await GET(
      makeRequest("http://dashboard.local/api/ops/probes"),
      ctx(["probes"]),
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/ENOTFOUND/);
  });
});

describe("/api/ops proxy read token", () => {
  beforeEach(() => {
    process.env.OPS_BASE_URL = "https://harness.example.com";
    fetchSpy.mockResolvedValue(new Response("{}", { status: 200 }));
  });

  function sentAuthorization(): string | null {
    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    return new Headers(init.headers).get("authorization");
  }

  it.each([
    [["probes"]],
    [["probes", "probe:smoke"]],
    [["runs"]],
    [["runs", "d6"]],
    [["runs", "d6", "frun_abc"]],
    [["compatibility"]],
  ])("attaches the server read token on GET %j", async (path) => {
    await GET(
      makeRequest(`http://dashboard.local/api/ops/${path.join("/")}`),
      ctx(path),
    );
    expect(sentAuthorization()).toBe("Bearer server-read-token");
  });

  it("attaches the server read token on GET /api/ops/probes/:id with a query", async () => {
    await GET(
      makeRequest("http://dashboard.local/api/ops/probes/probe%3Asmoke?x=1"),
      ctx(["probes", "probe:smoke"]),
    );
    expect(String(fetchSpy.mock.calls[0]![0])).toBe(
      "https://harness.example.com/api/probes/probe%3Asmoke?x=1",
    );
    expect(sentAuthorization()).toBe("Bearer server-read-token");
  });

  // A literal `%` in an id is sent as `%25`; Next decodes it once, so the
  // segment arrives holding `%`. It cannot decode to a separator or a dot,
  // so it keeps the token and is re-encoded as `%25` upstream.
  it.each([
    ["probes/load-50%25", ["probes", "load-50%"], "probes/load-50%25"],
    ["runs/d6/frun%25abc", ["runs", "d6", "frun%abc"], "runs/d6/frun%25abc"],
    ["probes/%25E0%25A4%25A", ["probes", "%E0%A4%A"], "probes/%25E0%25A4%25A"],
    ["runs/%2525", ["runs", "%25"], "runs/%2525"],
  ])(
    "attaches the read token on GET /api/ops/%s (literal %% in an id)",
    async (urlPath, path, upstreamPath) => {
      await GET(
        makeRequest(`http://dashboard.local/api/ops/${urlPath}`),
        ctx(path),
      );
      expect(String(fetchSpy.mock.calls[0]![0])).toBe(
        `https://harness.example.com/api/${upstreamPath}`,
      );
      expect(sentAuthorization()).toBe("Bearer server-read-token");
    },
  );

  it("trims a padded OPS_READ_TOKEN before sending it", async () => {
    process.env.OPS_READ_TOKEN = "  server-read-token\n";
    await GET(
      makeRequest("http://dashboard.local/api/ops/probes"),
      ctx(["probes"]),
    );
    expect(sentAuthorization()).toBe("Bearer server-read-token");
  });

  // Each case pairs the URL a browser sends with the `[...path]` params real
  // Next.js derives from it (the catch-all is decoded once, so `%2F` inside
  // a segment becomes a literal `/` in that ONE segment).
  it.each([
    ["matrix", ["matrix"]],
    ["probes/a/b", ["probes", "a", "b"]],
    ["runs/a/b/c", ["runs", "a", "b", "c"]],
    ["Probes", ["Probes"]],
    ["runs/..%2Fmatrix", ["runs", "../matrix"]],
    ["runs/%2E%2E%2Fmatrix", ["runs", "../matrix"]],
    ["runs/d6%2Fx", ["runs", "d6/x"]],
    ["runs/a%5Cb", ["runs", "a\\b"]],
    ["probes/..%5Cmatrix", ["probes", "..\\matrix"]],
    ["runs/d6%252Fx", ["runs", "d6%2Fx"]],
    ["runs/d6%255cx", ["runs", "d6%5cx"]],
  ])(
    "does not attach the read token on GET /api/ops/%s",
    async (urlPath, path) => {
      await GET(
        makeRequest(`http://dashboard.local/api/ops/${urlPath}`, {
          headers: { authorization: "Bearer from-browser" },
        }),
        ctx(path),
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(sentAuthorization()).toBeNull();
    },
  );

  it.each([["matrix"], ["probes"]])(
    "drops a client-sent Authorization on GET /api/ops/%s",
    async (segment) => {
      // A browser credential is never relayed: "matrix" (not allowlisted)
      // goes out with no Authorization, and "probes" (allowlisted) gets the
      // server token in place of the browser one.
      await GET(
        makeRequest(`http://dashboard.local/api/ops/${segment}`, {
          headers: { authorization: "Bearer from-browser" },
        }),
        ctx([segment]),
      );
      expect(sentAuthorization()).toBe(
        segment === "probes" ? "Bearer server-read-token" : null,
      );
    },
  );

  it("attaches the read token on HEAD to an allowlisted path and drops the browser one", async () => {
    // Next has no HEAD export here; it routes HEAD to GET with method HEAD.
    await GET(
      makeRequest("http://dashboard.local/api/ops/probes", {
        method: "HEAD",
        headers: { authorization: "Bearer from-browser" },
      }),
      ctx(["probes"]),
    );
    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe("HEAD");
    expect(init.body).toBeUndefined();
    expect(sentAuthorization()).toBe("Bearer server-read-token");
  });

  it("sends no Authorization on HEAD to a non-allowlisted path", async () => {
    await GET(
      makeRequest("http://dashboard.local/api/ops/matrix", {
        method: "HEAD",
        headers: { authorization: "Bearer from-browser" },
      }),
      ctx(["matrix"]),
    );
    expect(sentAuthorization()).toBeNull();
  });

  it("keeps the caller's Authorization on PUT and never adds the read token", async () => {
    await PUT(
      makeRequest("http://dashboard.local/api/ops/probes", {
        method: "PUT",
        headers: { authorization: "Bearer caller-token" },
        body: "{}",
      }),
      ctx(["probes"]),
    );
    expect((fetchSpy.mock.calls[0]![1] as RequestInit).method).toBe("PUT");
    expect(sentAuthorization()).toBe("Bearer caller-token");
  });

  it("sends no Authorization on PUT to an allowlisted path without a caller token", async () => {
    await PUT(
      makeRequest("http://dashboard.local/api/ops/probes", {
        method: "PUT",
        body: "{}",
      }),
      ctx(["probes"]),
    );
    expect(sentAuthorization()).toBeNull();
  });

  it("never gives the read token to a POST that carries no Authorization", async () => {
    await POST(
      makeRequest("http://dashboard.local/api/ops/probes/smoke/trigger", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      ctx(["probes", "smoke", "trigger"]),
    );
    expect(sentAuthorization()).toBeNull();
  });

  it("never gives the read token to a POST on an allowlisted path", async () => {
    await POST(
      makeRequest("http://dashboard.local/api/ops/probes", {
        method: "POST",
        body: "{}",
      }),
      ctx(["probes"]),
    );
    expect(sentAuthorization()).toBeNull();
  });

  it("forwards a non-allowlisted GET with no token even when OPS_READ_TOKEN is unset", async () => {
    delete process.env.OPS_READ_TOKEN;
    const res = await GET(
      makeRequest("http://dashboard.local/api/ops/matrix"),
      ctx(["matrix"]),
    );
    expect(res.status).toBe(200);
    expect(sentAuthorization()).toBeNull();
  });

  it("keeps the caller's Authorization on POST (trigger) and never adds the read token", async () => {
    await POST(
      makeRequest("http://dashboard.local/api/ops/probes/smoke/trigger", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer trigger-token",
        },
        body: "{}",
      }),
      ctx(["probes", "smoke", "trigger"]),
    );
    expect(sentAuthorization()).toBe("Bearer trigger-token");
  });
});

describe("/api/ops proxy dot segments", () => {
  beforeEach(() => {
    process.env.OPS_BASE_URL = "https://harness.example.com";
    fetchSpy.mockResolvedValue(new Response("{}", { status: 200 }));
  });

  // These params do not come from real Next for the plain forms (it resolves
  // `.`/`..` and `%2E%2E` before routing; see the real-decoding tests), so
  // the 400 is a second line of defense. `%2e%2e` does reach the handler:
  // Next turns `%252e%252e` into it.
  const DOT_PATHS: string[][] = [
    ["..", "webhooks", "deploy"],
    ["probes", "..", "..", "webhooks", "deploy"],
    [".", "probes"],
    ["probes", "."],
    ["runs", "", "x"],
    ["%2E%2E", "webhooks", "deploy"],
    ["runs", "%2e%2e", "matrix"],
    ["runs", "%2E.", "matrix"],
  ];

  it.each(DOT_PATHS.map((path) => [path]))(
    "answers 400 and never calls upstream for POST %j",
    async (path) => {
      const res = await POST(
        makeRequest("http://dashboard.local/api/ops/x", {
          method: "POST",
          headers: { authorization: "Bearer trigger-token" },
          body: "{}",
        }),
        ctx(path),
      );
      expect(res.status).toBe(400);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it.each(DOT_PATHS.map((path) => [path]))(
    "answers 400 and never calls upstream for GET %j",
    async (path) => {
      const res = await GET(
        makeRequest("http://dashboard.local/api/ops/x"),
        ctx(path),
      );
      expect(res.status).toBe(400);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it("answers 400 for PUT with a dot segment", async () => {
    const res = await PUT(
      makeRequest("http://dashboard.local/api/ops/x", {
        method: "PUT",
        body: "{}",
      }),
      ctx(["..", "metrics"]),
    );
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("still proxies a write whose segment only contains dots", async () => {
    await POST(
      makeRequest("http://dashboard.local/api/ops/probes/a..b/trigger", {
        method: "POST",
        body: "{}",
      }),
      ctx(["probes", "a..b", "trigger"]),
    );
    expect(String(fetchSpy.mock.calls[0]![0])).toBe(
      "https://harness.example.com/api/probes/a..b/trigger",
    );
  });
});

describe("/api/ops proxy read token misconfiguration", () => {
  let errorSpy: MockInstance<typeof console.error>;
  // A fresh module per test: the "log once" memory is module state.
  let route: typeof RouteModule;

  beforeEach(async () => {
    process.env.OPS_BASE_URL = "https://harness.example.com";
    fetchSpy.mockImplementation(
      async () => new Response("{}", { status: 200 }),
    );
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.resetModules();
    route = await import("./route");
  });

  async function getProbes(): Promise<Response> {
    return route.GET(
      makeRequest("http://dashboard.local/api/ops/probes"),
      ctx(["probes"]),
    );
  }

  function loggedLines(): string[] {
    return errorSpy.mock.calls.map((call) => call.map(String).join(" "));
  }

  it.each([
    ["unset", undefined, /OPS_READ_TOKEN is unset/],
    ["empty", "", /OPS_READ_TOKEN is set but blank/],
    ["whitespace", "  \t ", /OPS_READ_TOKEN is set but blank/],
    ["above 0xFF", "tok€n", /OPS_READ_TOKEN is not a valid HTTP header/],
    ["inner LF", "tok\nsecretish", /OPS_READ_TOKEN is not a valid HTTP header/],
    ["inner CR", "tok\rsecretish", /OPS_READ_TOKEN is not a valid HTTP header/],
    // No inner-NUL case: a process env value cannot carry NUL (Node cuts it
    // there), so that state is unreachable through OPS_READ_TOKEN.
  ])(
    "answers an allowlisted read with 503 and logs once when the token is %s",
    async (_label, value, problem) => {
      if (value === undefined) {
        delete process.env.OPS_READ_TOKEN;
      } else {
        process.env.OPS_READ_TOKEN = value;
      }

      const first = await getProbes();
      const second = await getProbes();

      expect(fetchSpy).not.toHaveBeenCalled();
      for (const res of [first, second]) {
        expect(res.status).toBe(503);
        const body = (await res.json()) as { error: string };
        expect(body.error).toMatch(problem);
        expect(body.error).not.toMatch(/secretish|€/);
      }
      const lines = loggedLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(problem);
      expect(lines[0]).toMatch(/^\[shell-dashboard ops-proxy\] FATAL-CONFIG:/);
      expect(lines[0]).not.toMatch(/secretish|€/);
    },
  );

  it("logs unset and blank as distinct problems", async () => {
    delete process.env.OPS_READ_TOKEN;
    await getProbes();
    process.env.OPS_READ_TOKEN = " ";
    await getProbes();
    const lines = loggedLines();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/OPS_READ_TOKEN is unset/);
    expect(lines[1]).toMatch(/OPS_READ_TOKEN is set but blank/);
  });

  it("does not 503 or log for non-allowlisted reads or writes", async () => {
    delete process.env.OPS_READ_TOKEN;
    const read = await route.GET(
      makeRequest("http://dashboard.local/api/ops/matrix"),
      ctx(["matrix"]),
    );
    const write = await route.POST(
      makeRequest("http://dashboard.local/api/ops/probes/smoke/trigger", {
        method: "POST",
        headers: { authorization: "Bearer trigger-token" },
        body: "{}",
      }),
      ctx(["probes", "smoke", "trigger"]),
    );
    expect(read.status).toBe(200);
    expect(write.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
