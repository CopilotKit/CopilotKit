import { afterEach, describe, expect, it, vi } from "vitest";
import { installFixtureSessionAuth } from "./fixture-session-auth.js";
import type { ProbeBrowserPage } from "./fixture-session-auth.js";

const origin = "https://showcase-omnara.example.com";
const endpoint = `${origin}/api/copilotkit/session`;
const key = "a".repeat(64);

describe("fixture session authentication", () => {
  afterEach(() => vi.restoreAllMocks());
  it("sends the key only to the configured session endpoint and forbids redirects", async () => {
    const page = {
      route: vi
        .fn<NonNullable<ProbeBrowserPage["route"]>>()
        .mockResolvedValue(undefined),
    };
    await installFixtureSessionAuth(page, JSON.stringify({ [origin]: key }));
    const [matches, handle] = page.route.mock.calls[0]!;
    expect(matches.test(endpoint)).toBe(true);
    for (const url of [
      `${origin}/api/copilotkit`,
      `${origin}.evil.example/api/copilotkit/session`,
      `${endpoint}?redirect=1`,
    ]) {
      expect(matches.test(url)).toBe(false);
    }

    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ token: "session-token" }));
    const headers = {
      "content-type": "application/json",
      "x-test-id": "d6-example",
      cookie: "unrelated-cookie",
    };
    const request = {
      method: () => "POST",
      url: () => endpoint,
      headers: () => headers,
      postData: () => "{}",
    };
    const route = {
      continue: vi.fn().mockResolvedValue(undefined),
      fulfill: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
    };
    const handleRequest = () => handle(route, request);
    await handleRequest();
    expect(fetch).toHaveBeenCalledWith(endpoint, {
      method: "POST",
      body: "{}",
      headers: new Headers({
        "content-type": "application/json",
        "x-test-id": "d6-example",
        "x-showcase-fixture-key": key,
      }),
      redirect: "manual",
      signal: expect.any(AbortSignal),
    });
    expect(route.fulfill).toHaveBeenCalledWith({
      status: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
      body: Buffer.from('{"token":"session-token"}'),
    });

    fetch.mockResolvedValueOnce(new Response(null, { status: 307 }));
    await handleRequest();
    fetch.mockRejectedValueOnce(new Error("private transport error"));
    await handleRequest();
    expect(route.abort).toHaveBeenCalledTimes(2);
    expect(route.fulfill).toHaveBeenCalledOnce();
  });

  it("leaves ordinary probes alone and rejects invalid configured origins", async () => {
    const page = { route: vi.fn() };
    await installFixtureSessionAuth(page, undefined);
    expect(page.route).not.toHaveBeenCalled();
    await expect(
      installFixtureSessionAuth(
        page,
        JSON.stringify({ [`${origin}/path`]: key }),
      ),
    ).rejects.toThrow("SHOWCASE_FIXTURE_SESSION_KEYS");
    expect(page.route).not.toHaveBeenCalled();
  });
});
