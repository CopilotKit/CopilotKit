/**
 * The GitHub side of the Contributors block: PR authors and merged-PR counts.
 *
 * The lookups run inside the release PR job, so they get a fixed time budget
 * and give up for good at the first rate limit that a retry doesn't clear. The
 * job always has time left to record the notes and open the release PR.
 */

import type { ContributorLookup } from "./contributors.js";

/** GitHub allows 30 search requests a minute, so space them out. */
export const SEARCH_SPACING_MS = 2_100;

/** Total time the lookups may take, waits included. */
export const LOOKUP_BUDGET_MS = 3 * 60_000;

export interface GitHubLookupOptions {
  token: string;
  repo: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  budgetMs?: number;
  warn?: (message: string) => void;
}

export interface GitHubLookup extends ContributorLookup {
  /** Lookups that returned nothing usable, by kind. */
  failures: { authors: number; counts: number };
}

/**
 * A merged-PR count only when GitHub says the search is complete. A timed-out
 * search can under-count, and an under-count would welcome a regular
 * contributor as new.
 */
export function parseMergedCount(data: unknown): number | null {
  if (!data || typeof data !== "object") return null;
  const { total_count, incomplete_results } = data as {
    total_count?: unknown;
    incomplete_results?: unknown;
  };
  if (incomplete_results !== false) return null;
  return typeof total_count === "number" ? total_count : null;
}

export function createGitHubLookup(options: GitHubLookupOptions): GitHubLookup {
  const doFetch = options.fetch ?? fetch;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const warn = options.warn ?? (() => {});
  const deadline = now() + (options.budgetMs ?? LOOKUP_BUDGET_MS);

  let stopped = false;
  const stop = (reason: string) => {
    if (!stopped) warn(`${reason} Skipping the remaining contributor lookups.`);
    stopped = true;
  };

  /** Wait, unless that would run past the budget. */
  const waitWithinBudget = async (ms: number): Promise<boolean> => {
    if (now() + ms > deadline) {
      stop("Contributor lookups ran out of time.");
      return false;
    }
    await sleep(ms);
    return true;
  };

  const get = async (url: string): Promise<unknown | null> => {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (stopped) return null;
      if (now() >= deadline) {
        stop("Contributor lookups ran out of time.");
        return null;
      }

      const response = await doFetch(`https://api.github.com${url}`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${options.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });

      if (response.status === 403 || response.status === 429) {
        if (attempt === 2) {
          stop(`GitHub is still rate limiting after a retry (${url}).`);
          return null;
        }
        // Wait as long as GitHub asks, or a minute if it doesn't say.
        const retryAfter = Number(response.headers.get("retry-after"));
        const waitMs = (retryAfter > 0 ? retryAfter : 60) * 1000;
        if (!(await waitWithinBudget(waitMs))) return null;
        continue;
      }

      if (!response.ok) {
        warn(`GET ${url} returned ${response.status}.`);
        return null;
      }
      return response.json();
    }
    return null;
  };

  const failures = { authors: 0, counts: 0 };

  return {
    failures,
    async prAuthor(pr) {
      const data = (await get(`/repos/${options.repo}/pulls/${pr}`)) as {
        user?: { login?: string; type?: string };
      } | null;
      if (data?.user?.login && data.user.type) {
        return { login: data.user.login, type: data.user.type };
      }
      failures.authors += 1;
      return null;
    },
    async mergedPrCount(login) {
      const q = encodeURIComponent(
        `repo:${options.repo} is:pr is:merged author:${login}`,
      );
      if (stopped || !(await waitWithinBudget(SEARCH_SPACING_MS))) {
        failures.counts += 1;
        return null;
      }
      const count = parseMergedCount(
        await get(`/search/issues?q=${q}&per_page=1`),
      );
      if (count === null) failures.counts += 1;
      return count;
    },
  };
}
