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
import { createGitHubLookup } from "./lib/github-lookup.js";

function warn(message: string): void {
  console.log(`::warning title=Release contributors::${message}`);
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
    const lookup = createGitHubLookup({ token, repo, warn });
    let contributors = await collectContributors(prs, lookup);

    // A thank-you that silently leaves someone out is worse than none, and so
    // is a welcome list that misses a newcomer. Drop what can't be complete.
    if (lookup.failures.authors > 0) {
      warn(
        `${lookup.failures.authors} PR author(s) couldn't be read, so the ` +
          `Contributors list is left out.`,
      );
      contributors = [];
    } else if (lookup.failures.counts > 0) {
      warn(
        `${lookup.failures.counts} contribution history lookup(s) failed, so ` +
          `New Contributors is left out.`,
      );
      contributors = contributors.map((c) => ({ ...c, firstTime: false }));
    }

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
