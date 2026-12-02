import { describe, expect, it } from "vitest";
import {
  appendContributors,
  collectContributors,
  isBot,
  releaseTag,
  renderContributors,
} from "./contributors.js";
import type { ContributorLookup, PullRequestAuthor } from "./contributors.js";

function lookup(
  authors: Record<number, PullRequestAuthor | null>,
  merged: Record<string, number | null>,
): ContributorLookup {
  return {
    prAuthor: async (pr) => authors[pr] ?? null,
    mergedPrCount: async (login) => merged[login] ?? null,
  };
}

const user = (login: string): PullRequestAuthor => ({ login, type: "User" });

describe("isBot", () => {
  it("recognises bot accounts by type and by login", () => {
    expect(isBot({ login: "renovate", type: "Bot" })).toBe(true);
    expect(isBot({ login: "copilotkit-bot[bot]", type: "User" })).toBe(true);
    expect(isBot(user("ada"))).toBe(false);
  });
});

describe("collectContributors", () => {
  it("groups PRs by author, skips bots, and sorts by login", async () => {
    const result = await collectContributors(
      [8577, 8574, 8590, 8601, 8577],
      lookup(
        {
          8574: user("Zed"),
          8577: user("ada"),
          8590: { login: "renovate[bot]", type: "Bot" },
          8601: user("ada"),
        },
        { ada: 40, Zed: 12 },
      ),
    );

    expect(result).toEqual([
      { login: "ada", prs: [8577, 8601], firstTime: false },
      { login: "Zed", prs: [8574], firstTime: false },
    ]);
  });

  it("marks someone whose only merged PRs are in this release as new", async () => {
    const result = await collectContributors(
      [8610],
      lookup({ 8610: user("newcomer") }, { newcomer: 1 }),
    );
    expect(result[0].firstTime).toBe(true);
  });

  it("does not welcome anyone when their history can't be read", async () => {
    const result = await collectContributors(
      [8610],
      lookup({ 8610: user("newcomer") }, { newcomer: null }),
    );
    expect(result[0].firstTime).toBe(false);
  });

  it("skips PRs whose author can't be read", async () => {
    const result = await collectContributors(
      [1, 2],
      lookup({ 2: user("ada") }, { ada: 5 }),
    );
    expect(result.map((c) => c.login)).toEqual(["ada"]);
  });
});

describe("renderContributors", () => {
  const repo = "CopilotKit/CopilotKit";

  it("thanks everyone, welcomes newcomers, and links the full changelog", () => {
    const section = renderContributors(
      [
        { login: "ada", prs: [8577], firstTime: false },
        { login: "grace", prs: [8574], firstTime: false },
        { login: "newcomer", prs: [8611, 8610], firstTime: true },
      ],
      { repo, compare: { from: "v1.90.2", to: "v1.91.0" } },
    );

    expect(section).toBe(
      [
        "### ⭐️ Contributors",
        "",
        "Thanks to @ada, @grace and @newcomer.",
        "",
        "### ❤️ New Contributors",
        "",
        "* @newcomer made their first contribution in https://github.com/CopilotKit/CopilotKit/pull/8610",
        "",
        "**Full Changelog**: https://github.com/CopilotKit/CopilotKit/compare/v1.90.2...v1.91.0",
        "",
      ].join("\n"),
    );
  });

  it("leaves out New Contributors when nobody is new", () => {
    const section = renderContributors(
      [{ login: "ada", prs: [1], firstTime: false }],
      { repo },
    );
    expect(section).toBe("### ⭐️ Contributors\n\nThanks to @ada.\n");
  });

  it("still links the full changelog when there is nobody to credit", () => {
    expect(renderContributors([], { repo })).toBe("");
    expect(
      renderContributors([], {
        repo,
        compare: { from: "channels/v0.12.0", to: "channels/v0.13.0" },
      }),
    ).toBe(
      "**Full Changelog**: https://github.com/CopilotKit/CopilotKit/compare/channels/v0.12.0...channels/v0.13.0\n",
    );
  });
});

describe("releaseTag", () => {
  it("names monorepo tags vX.Y.Z and other lanes <scope>/vX.Y.Z", () => {
    expect(releaseTag("monorepo", "1.91.0")).toBe("v1.91.0");
    expect(releaseTag("channels", "0.13.0")).toBe("channels/v0.13.0");
  });
});

describe("appendContributors", () => {
  const section = [
    "### ⭐️ Contributors",
    "",
    "Thanks to @ada.",
    "",
    "### ❤️ New Contributors",
    "",
    "* @ada made their first contribution in https://github.com/o/r/pull/1",
    "",
    "**Full Changelog**: https://github.com/o/r/compare/v1.0.0...v1.1.0",
    "",
  ].join("\n");

  it("adds the section after the notes", () => {
    expect(appendContributors("Summary.\n\n### Fixes\n\n- a\n", section)).toBe(
      `Summary.\n\n### Fixes\n\n- a\n\n${section}`,
    );
  });

  it("replaces the section a previous run added", () => {
    const once = appendContributors("Summary.\n", section);
    const twice = appendContributors(once, section);
    expect(twice.match(/Contributors\n/g)).toHaveLength(2);
    expect(twice.match(/Full Changelog/g)).toHaveLength(1);
  });

  it("matches the notes' section level when they use `##`", () => {
    const result = appendContributors("Summary.\n\n## Fixes\n\n- a\n", section);
    expect(result).toContain("\n## ⭐️ Contributors\n");
    expect(result).toContain("\n## ❤️ New Contributors\n");
    expect(result).not.toContain("###");
  });

  it("uses ### when the notes have no headings", () => {
    expect(appendContributors("Summary.\n", section)).toContain(
      "### ⭐️ Contributors",
    );
  });

  it("leaves the notes alone when there is no section", () => {
    expect(appendContributors("Summary.\n", "")).toBe("Summary.\n");
  });
});
