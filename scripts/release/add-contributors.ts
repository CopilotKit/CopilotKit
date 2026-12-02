/**
 * Add a "Contributors" section to release-notes.md, crediting the authors of
 * the PRs in this release lane and welcoming first-time contributors.
 *
 * Runs in the "create release PR" workflow, after generate-ai-release-notes.ts
 * and before write-changelog.ts records the notes in the lane's CHANGELOG.md.
 *
 * Credit is a nice-to-have, so this never fails the release: when GitHub can't
 * be reached, the notes go out without the section and a warning says why.
 *
 * Env vars:
 *   GITHUB_TOKEN      — to read PR authors (skipped with a warning if missing)
 *   GITHUB_REPOSITORY — owner/repo, defaults to CopilotKit/CopilotKit
 *
 * Usage: tsx scripts/release/add-contributors.ts <version> <scope>
 */

import fs from "fs";
import path from "path";
import { ROOT, loadConfig } from "./lib/config.js";
import type { ReleaseScope } from "./lib/config.js";
import {
  getCommitsSinceLastRelease,
  getLastReleaseTag,
  isNoiseCommit,
} from "./lib/changes.js";
import {
  appendContributors,
  collectContributors,
  releaseTag,
  renderContributors,
} from "./lib/contributors.js";
import type { ContributorLookup } from "./lib/contributors.js";

function warn(message: string): void {
  console.log(`::warning title=Release contributors::${message}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** GitHub allows 30 search requests a minute, so space them out. */
const SEARCH_SPACING_MS = 2_100;

function githubLookup(token: string, repo: string): ContributorLookup {
  const get = async (url: string, attempt = 1): Promise<any | null> => {
    const response = await fetch(`https://api.github.com${url}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    // Rate limited: wait as long as GitHub asks (a minute if it doesn't say)
    // and try once more.
    if ((response.status === 403 || response.status === 429) && attempt === 1) {
      const retryAfter = Number(response.headers.get("retry-after"));
      await sleep((retryAfter > 0 ? retryAfter : 60) * 1000);
      return get(url, attempt + 1);
    }
    if (!response.ok) {
      warn(`GET ${url} returned ${response.status}.`);
      return null;
    }
    return response.json();
  };

  return {
    async prAuthor(pr) {
      const data = await get(`/repos/${repo}/pulls/${pr}`);
      return data?.user
        ? { login: data.user.login, type: data.user.type }
        : null;
    },
    async mergedPrCount(login) {
      const q = encodeURIComponent(
        `repo:${repo} is:pr is:merged author:${login}`,
      );
      await sleep(SEARCH_SPACING_MS);
      const data = await get(`/search/issues?q=${q}&per_page=1`);
      return typeof data?.total_count === "number" ? data.total_count : null;
    },
  };
}

async function main() {
  const version = process.argv[2];
  const scope = process.argv[3] as ReleaseScope | undefined;
  const validScopes = Object.keys(loadConfig().scopes);

  if (!version || !scope || !validScopes.includes(scope)) {
    console.error(
      `Usage: add-contributors.ts <version> <scope>\n` +
        `Valid scopes: ${validScopes.join(", ")}`,
    );
    process.exit(1);
  }

  const notesPath = path.join(ROOT, "release-notes.md");
  if (!fs.existsSync(notesPath)) {
    console.error("release-notes.md not found. Run prepare-release.ts first.");
    process.exit(1);
  }

  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    warn(
      "No GITHUB_TOKEN, so the notes go out without a Contributors section.",
    );
    return;
  }
  const repo = process.env.GITHUB_REPOSITORY || "CopilotKit/CopilotKit";

  const prs = getCommitsSinceLastRelease(scope)
    .filter((commit) => !isNoiseCommit(commit.subject))
    .map((commit) => commit.pr)
    .filter((pr): pr is number => pr !== null);

  try {
    const contributors = await collectContributors(
      prs,
      githubLookup(token, repo),
    );
    const notes = fs.readFileSync(notesPath, "utf8");
    const previous = getLastReleaseTag(scope);
    const section = renderContributors(contributors, {
      repo,
      compare: previous
        ? { from: previous, to: releaseTag(scope, version) }
        : undefined,
    });
    fs.writeFileSync(notesPath, appendContributors(notes, section));
    console.log(
      `Credited ${contributors.length} contributor(s) from ${prs.length} PR(s) in ${scope} v${version}`,
    );
  } catch (error: any) {
    warn(`${error.message}. The notes go out without a Contributors section.`);
  }
}

main();
