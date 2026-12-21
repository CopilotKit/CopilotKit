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
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MockInstance } from "vitest";
import { NextRequest } from "next/server";
import { getRouteMatcher } from "next/dist/shared/lib/router/utils/route-matcher";
import { getRouteRegex } from "next/dist/shared/lib/router/utils/route-regex";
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

function logLines(spy: MockInstance<(...args: unknown[]) => void>): string[] {
  return spy.mock.calls.map((call) => call.map(String).join(" "));
}

const matchOpsRoute = getRouteMatcher(getRouteRegex("/api/ops/[...path]"));

/**
 * The `[...path]` params Next itself derives for a request URL, or `null`
 * when Next would not route the URL to this handler. Next parses the URL
 * with the WHATWG parser, which resolves `.`, `..`, `%2e%2e` and `.%2E`
 * segments (observed on `next dev` 15.5.29: `/api/ops/%2E%2E/x` is a 404
 * page, never this route), then its route matcher splits the catch-all on
 * `/` and decodes each segment once.
 */
function nextParams(url: string): string[] | null {
  const params = matchOpsRoute(new URL(url).pathname);
  if (!params) return null;
  const path = params.path;
  return Array.isArray(path) ? path : null;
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

  // Each allowlist pattern is anchored at both ends: a longer or prefixed
  // first segment, or an extra trailing segment, gets no token.
  it.each([
    [["compatibility-x"]],
    [["compatibilityx"]],
    [["xcompatibility"]],
    [["compatibility", "x"]],
    [["probesx"]],
    [["xprobes"]],
    [["probes-x", "a"]],
    [["runsx"]],
    [["xruns"]],
    [["runs-x", "d6"]],
    [["runs-x", "d6", "r1"]],
    [["runs", "d6", "r1", "x"]],
    [["probes", "a", "trigger"]],
  ])(
    "does not attach the read token on GET %j (anchored allowlist)",
    async (path) => {
      await GET(
        makeRequest(`http://dashboard.local/api/ops/${path.join("/")}`),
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

describe("/api/ops proxy with params derived by Next's own router", () => {
  beforeEach(() => {
    process.env.OPS_BASE_URL = "https://harness.example.com";
    fetchSpy.mockResolvedValue(new Response("{}", { status: 200 }));
  });

  function sentAuthorization(): string | null {
    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    return new Headers(init.headers).get("authorization");
  }

  it.each([
    "/api/ops/%2E%2E/metrics",
    "/api/ops/%2e%2e/webhooks/deploy",
    "/api/ops/.%2E/webhooks/deploy",
    "/api/ops/runs/../../metrics",
    "/api/ops/probes/..",
  ])("Next never routes %s to this handler", (urlPath) => {
    expect(nextParams(`http://dashboard.local${urlPath}`)).toBeNull();
  });

  it.each([
    // [url path, upstream path the harness sees]
    ["/api/ops/runs/..%2Fmatrix", "/api/runs/..%2Fmatrix"],
    ["/api/ops/runs/%2E%2E%2Fmatrix", "/api/runs/..%2Fmatrix"],
    ["/api/ops/runs/d6%2Fx", "/api/runs/d6%2Fx"],
    ["/api/ops/runs/a%5Cb", "/api/runs/a%5Cb"],
    ["/api/ops/runs/d6%252Fx", "/api/runs/d6%252Fx"],
    ["/api/ops/runs/..", null],
    ["/api/ops/runs/../matrix", "/api/matrix"],
  ])(
    "GET %s reaches upstream at %s with no read token",
    async (urlPath, upstreamPath) => {
      const url = `http://dashboard.local${urlPath}`;
      const path = nextParams(url);
      if (upstreamPath === null) {
        // `runs/..` resolves to `/api/ops`, which the catch-all does not match.
        expect(path).toBeNull();
        return;
      }
      expect(path).not.toBeNull();
      await GET(
        makeRequest(url, { headers: { authorization: "Bearer from-browser" } }),
        ctx(path!),
      );
      expect(String(fetchSpy.mock.calls[0]![0])).toBe(
        `https://harness.example.com${upstreamPath}`,
      );
      expect(sentAuthorization()).toBeNull();
    },
  );

  it("answers 400 for a double-encoded dot segment Next passes through", async () => {
    const url = "http://dashboard.local/api/ops/runs/%252e%252e/matrix";
    const path = nextParams(url);
    expect(path).toEqual(["runs", "%2e%2e", "matrix"]);
    const res = await POST(
      makeRequest(url, { method: "POST", body: "{}" }),
      ctx(path!),
    );
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["/api/ops/probes/load-50%25", "/api/probes/load-50%25"],
    ["/api/ops/probes/probe%3Asmoke", "/api/probes/probe%3Asmoke"],
    ["/api/ops/runs/d6/frun_abc", "/api/runs/d6/frun_abc"],
  ])(
    "GET %s keeps the read token on the way to %s",
    async (urlPath, upstreamPath) => {
      const url = `http://dashboard.local${urlPath}`;
      const path = nextParams(url);
      expect(path).not.toBeNull();
      await GET(makeRequest(url), ctx(path!));
      expect(String(fetchSpy.mock.calls[0]![0])).toBe(
        `https://harness.example.com${upstreamPath}`,
      );
      expect(sentAuthorization()).toBe("Bearer server-read-token");
    },
  );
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
    ["above 0xFF", "tok€n", /OPS_READ_TOKEN is invalid/],
    ["inner LF", "tok\nsecretish", /OPS_READ_TOKEN is invalid/],
    ["inner CR", "tok\rsecretish", /OPS_READ_TOKEN is invalid/],
    ["Latin-1", "tokésecretish", /OPS_READ_TOKEN is invalid/],
    ["inner space", "tok secretish", /OPS_READ_TOKEN is invalid/],
    ["inner TAB", "tok\tsecretish", /OPS_READ_TOKEN is invalid/],
    ["inner DEL", "tok\u007fsecretish", /OPS_READ_TOKEN is invalid/],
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

  it.each([
    ["GET", ["probes", "probe:smoke"]],
    ["GET", ["runs"]],
    ["GET", ["runs", "d6"]],
    ["GET", ["runs", "d6", "frun_abc"]],
    ["GET", ["compatibility"]],
    ["HEAD", ["probes"]],
    ["HEAD", ["runs", "d6", "frun_abc"]],
    ["HEAD", ["compatibility"]],
  ])(
    "answers %s %j with 503 and no upstream call when the token is unset",
    async (method, path) => {
      delete process.env.OPS_READ_TOKEN;
      const res = await route.GET(
        makeRequest(`http://dashboard.local/api/ops/${path.join("/")}`, {
          method,
        }),
        ctx(path),
      );
      expect(res.status).toBe(503);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it("logs once across HEAD and the deeper allowlisted paths", async () => {
    process.env.OPS_READ_TOKEN = "tok\nsecretish";
    const reads: [string, string[]][] = [
      ["GET", ["probes"]],
      ["HEAD", ["probes"]],
      ["GET", ["runs", "d6", "frun_abc"]],
      ["HEAD", ["runs", "d6", "frun_abc"]],
      ["GET", ["compatibility"]],
      ["HEAD", ["compatibility"]],
    ];
    for (const [method, path] of reads) {
      const res = await route.GET(
        makeRequest(`http://dashboard.local/api/ops/${path.join("/")}`, {
          method,
        }),
        ctx(path),
      );
      expect(res.status).toBe(503);
    }
    const lines = loggedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/OPS_READ_TOKEN is invalid/);
    expect(lines[0]).not.toMatch(/secretish/);
  });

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

  it("does not 503 or log an error for non-allowlisted reads or writes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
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

  it("tells a local run how to fix the token, not only a Railway deploy", async () => {
    delete process.env.OPS_READ_TOKEN;
    const body = (await (await getProbes()).json()) as { error: string };
    expect(body.error).toMatch(/Railway service variable/);
    expect(body.error).toMatch(/docker-compose\.local\.yml/);
    expect(body.error).not.toMatch(/on this deploy/);
    expect(loggedLines()[0]).toMatch(/docker-compose\.local\.yml/);
  });
});

/**
 * Cross-surface token contract, dashboard side.
 *
 * COPY of the token table in showcase/harness/src/orchestrator.test.ts
 * ("cross-surface token contract"); keep the two in step. `accepted` is the
 * harness boot verdict (isVisibleAsciiToken in harness/src/http/auth.ts). A
 * row the harness refuses must get the 503 "invalid" (or "blank") answer
 * here, never a 401 or a 502. Unlike the tests above, this drives the real
 * route with the real undici `fetch` against a loopback stub harness, so
 * undici's send-time header check runs too.
 */
const TOKEN_CONTRACT: readonly [
  label: string,
  value: string,
  accepted: boolean,
][] = [
  ["valid", "good-token", true],
  ["padded", "  good-token  ", true],
  ["blank", "   ", false],
  ["inner SP", "SECRETHEAD SECRETTAIL", false],
  ["inner TAB", "SECRETHEAD\tSECRETTAIL", false],
  ["LF", "SECRETHEAD\nSECRETTAIL", false],
  ["CR", "SECRETHEAD\rSECRETTAIL", false],
  ["0x01", "SECRETHEAD\u0001SECRETTAIL", false],
  ["DEL", "SECRETHEAD\u007fSECRETTAIL", false],
  ["Latin-1 é", "SECRETHEADéSECRETTAIL", false],
  ["NEL U+0085", "SECRETHEAD\u0085SECRETTAIL", false],
  ["above 0xFF €", "SECRETHEAD€SECRETTAIL", false],
  // No NUL row: a process env value cannot carry NUL (Node cuts it there).
];

describe("/api/ops proxy cross-surface token contract (real fetch)", () => {
  let server: http.Server;
  let route: typeof RouteModule;

  beforeEach(async () => {
    // Real fetch: undo the file-wide stub for this block.
    vi.unstubAllGlobals();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    server = http.createServer((req, res) => {
      const ok = req.headers.authorization === "Bearer good-token";
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      res.end(ok ? '{"probes":[]}' : '{"error":"unauthorized"}');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const { port } = server.address() as AddressInfo;
    process.env.OPS_BASE_URL = `http://127.0.0.1:${port}`;
    vi.resetModules();
    route = await import("./route");
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it.each(TOKEN_CONTRACT)(
    "%s: agrees with the harness boot verdict",
    async (_label, value, accepted) => {
      process.env.OPS_READ_TOKEN = value;
      const res = await route.GET(
        makeRequest("http://dashboard.local/api/ops/probes"),
        ctx(["probes"]),
      );
      const body = (await res.json()) as { error?: string };
      if (accepted) {
        expect(res.status).toBe(200);
        return;
      }
      expect(res.status).toBe(503);
      expect(body.error).toMatch(/OPS_READ_TOKEN is (invalid|set but blank)/);
      expect(body.error).not.toMatch(/SECRETHEAD|SECRETTAIL/);
    },
  );
});

describe("/api/ops proxy diagnostics for relayed 401s", () => {
  let errorSpy: MockInstance<typeof console.error>;
  let warnSpy: MockInstance<typeof console.warn>;
  let route: typeof RouteModule;

  beforeEach(async () => {
    process.env.OPS_BASE_URL = "https://harness.example.com";
    process.env.OPS_READ_TOKEN = "dash-secret-token";
    fetchSpy.mockImplementation(
      async () =>
        new Response('{"error":"unauthorized"}', {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    );
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.resetModules();
    route = await import("./route");
  });

  it("relays the harness 401 on an allowlisted read and logs the token mismatch once", async () => {
    const first = await route.GET(
      makeRequest("http://dashboard.local/api/ops/probes"),
      ctx(["probes"]),
    );
    const second = await route.GET(
      makeRequest("http://dashboard.local/api/ops/runs/d6"),
      ctx(["runs", "d6"]),
    );
    expect(first.status).toBe(401);
    expect(second.status).toBe(401);
    const logged = logLines(errorSpy);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(
      /^\[shell-dashboard ops-proxy\] FATAL-CONFIG: the harness answered 401 to the dashboard's OPS_READ_TOKEN/,
    );
    expect(logged[0]).toMatch(/"probes"/);
    expect(logged[0]).not.toMatch(/dash-secret-token/);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("logs the token mismatch on HEAD too", async () => {
    await route.GET(
      makeRequest("http://dashboard.local/api/ops/compatibility", {
        method: "HEAD",
      }),
      ctx(["compatibility"]),
    );
    expect(logLines(errorSpy)).toHaveLength(1);
    expect(logLines(errorSpy)[0]).toMatch(/HEAD \/api\/ops\/"compatibility"/);
  });

  it("says a non-allowlisted read is not on the allowlist, once, not a token mismatch", async () => {
    const first = await route.GET(
      makeRequest("http://dashboard.local/api/ops/matrix"),
      ctx(["matrix"]),
    );
    await route.GET(
      makeRequest("http://dashboard.local/api/ops/metrics-x"),
      ctx(["metrics-x"]),
    );
    expect(first.status).toBe(401);
    const warned = logLines(warnSpy);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(
      /^\[shell-dashboard ops-proxy\] GET \/api\/ops\/"matrix" is not on the read allowlist/,
    );
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("escapes an attacker-chosen path in the allowlist log", async () => {
    await route.GET(
      makeRequest("http://dashboard.local/api/ops/a%0Afake"),
      ctx(["a\nfake"]),
    );
    expect(logLines(warnSpy)[0]).toContain('"a\\nfake"');
    expect(logLines(warnSpy)[0]).not.toContain("a\nfake");
  });

  it("does not call a 401 on a write a token mismatch", async () => {
    await route.POST(
      makeRequest("http://dashboard.local/api/ops/probes/smoke/trigger", {
        method: "POST",
        headers: { authorization: "Bearer trigger-token" },
        body: "{}",
      }),
      ctx(["probes", "smoke", "trigger"]),
    );
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
