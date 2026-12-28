import { describe, expect, it } from "vitest";
import {
  LOOKUP_BUDGET_MS,
  SEARCH_SPACING_MS,
  createGitHubLookup,
  parseMergedCount,
} from "./github-lookup.js";

/** A fake clock that only moves when the lookup sleeps. */
function clock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

function respond(status: number, body: unknown = {}, retryAfter?: string) {
  return new Response(JSON.stringify(body), {
    status,
    headers: retryAfter ? { "retry-after": retryAfter } : {},
  });
}

describe("parseMergedCount", () => {
  it("returns the count from a complete search", () => {
    expect(
      parseMergedCount({ total_count: 3, incomplete_results: false }),
    ).toBe(3);
  });

  it("treats an incomplete search as unknown", () => {
    // A timed-out search can under-count, which would welcome a regular
    // contributor as new.
    expect(
      parseMergedCount({ total_count: 1, incomplete_results: true }),
    ).toBeNull();
  });

  it("treats a response without the completeness flag as unknown", () => {
    expect(parseMergedCount({ total_count: 1 })).toBeNull();
    expect(parseMergedCount(null)).toBeNull();
  });
});

describe("createGitHubLookup", () => {
  it("reads PR authors and complete merged counts", async () => {
    const time = clock();
    const lookup = createGitHubLookup({
      token: "t",
      repo: "o/r",
      ...time,
      fetch: async (url) =>
        String(url).includes("/pulls/")
          ? respond(200, { user: { login: "ada", type: "User" } })
          : respond(200, { total_count: 4, incomplete_results: false }),
    });

    expect(await lookup.prAuthor(1)).toEqual({ login: "ada", type: "User" });
    expect(await lookup.mergedPrCount("ada")).toBe(4);
    expect(lookup.failures).toEqual({ authors: 0, counts: 0 });
  });

  it("counts an incomplete search as a failed count", async () => {
    const lookup = createGitHubLookup({
      token: "t",
      repo: "o/r",
      ...clock(),
      fetch: async () =>
        respond(200, { total_count: 1, incomplete_results: true }),
    });
    expect(await lookup.mergedPrCount("ada")).toBeNull();
    expect(lookup.failures.counts).toBe(1);
  });

  it("retries once after a rate limit, waiting as long as GitHub asks", async () => {
    const time = clock();
    const calls: number[] = [];
    const lookup = createGitHubLookup({
      token: "t",
      repo: "o/r",
      ...time,
      fetch: async () => {
        calls.push(time.now());
        return calls.length === 1
          ? respond(429, {}, "5")
          : respond(200, { user: { login: "ada", type: "User" } });
      },
    });

    expect(await lookup.prAuthor(1)).toEqual({ login: "ada", type: "User" });
    expect(calls).toEqual([0, 5_000]);
  });

  it("stops every later lookup once a retry is rate limited too", async () => {
    let fetches = 0;
    const lookup = createGitHubLookup({
      token: "t",
      repo: "o/r",
      ...clock(),
      fetch: async () => {
        fetches += 1;
        return respond(403, {}, "1");
      },
    });

    expect(await lookup.prAuthor(1)).toBeNull();
    expect(await lookup.prAuthor(2)).toBeNull();
    expect(await lookup.mergedPrCount("ada")).toBeNull();
    expect(fetches).toBe(2);
    expect(lookup.failures).toEqual({ authors: 2, counts: 1 });
  });

  it("does not wait past the time budget", async () => {
    const time = clock();
    let fetches = 0;
    const lookup = createGitHubLookup({
      token: "t",
      repo: "o/r",
      ...time,
      budgetMs: 30_000,
      fetch: async () => {
        fetches += 1;
        return respond(429); // no retry-after: GitHub's wait would be 60s
      },
    });

    expect(await lookup.prAuthor(1)).toBeNull();
    expect(fetches).toBe(1);
    expect(time.now()).toBe(0);
  });

  it("makes no requests once the budget is spent", async () => {
    const time = clock();
    let fetches = 0;
    const lookup = createGitHubLookup({
      token: "t",
      repo: "o/r",
      ...time,
      fetch: async () => {
        fetches += 1;
        return respond(200, { user: { login: "ada", type: "User" } });
      },
    });

    time.advance(LOOKUP_BUDGET_MS);
    expect(await lookup.prAuthor(1)).toBeNull();
    expect(await lookup.mergedPrCount("ada")).toBeNull();
    expect(fetches).toBe(0);
  });

  it("spaces search requests to stay inside GitHub's search limit", async () => {
    const time = clock();
    const searchTimes: number[] = [];
    const lookup = createGitHubLookup({
      token: "t",
      repo: "o/r",
      ...time,
      fetch: async () => {
        searchTimes.push(time.now());
        return respond(200, { total_count: 2, incomplete_results: false });
      },
    });

    await lookup.mergedPrCount("a");
    await lookup.mergedPrCount("b");
    expect(searchTimes[1] - searchTimes[0]).toBe(SEARCH_SPACING_MS);
  });
});
