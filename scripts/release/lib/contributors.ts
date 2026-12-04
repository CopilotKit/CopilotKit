/**
 * The "Contributors" section of a release's notes: who authored the PRs that
 * shipped in it, with a welcome for anyone contributing for the first time.
 *
 * Built from GitHub data rather than written by the model, so every handle is
 * a real PR author and nobody is left out or invented.
 */

export interface PullRequestAuthor {
  login: string;
  /** GitHub's account type: "User", "Bot" or "Organization". */
  type: string;
}

export interface ContributorLookup {
  /** The author of a PR, or null when it can't be read. */
  prAuthor(pr: number): Promise<PullRequestAuthor | null>;
  /** How many merged PRs this login has in the repo, or null when unknown. */
  mergedPrCount(login: string): Promise<number | null>;
}

export interface Contributor {
  login: string;
  prs: number[];
  /** True only when every merged PR they have is in this release. */
  firstTime: boolean;
}

export function isBot(author: PullRequestAuthor): boolean {
  return author.type === "Bot" || author.login.endsWith("[bot]");
}

export async function collectContributors(
  prs: number[],
  lookup: ContributorLookup,
): Promise<Contributor[]> {
  const byLogin = new Map<string, number[]>();

  for (const pr of [...new Set(prs)].sort((a, b) => a - b)) {
    const author = await lookup.prAuthor(pr);
    if (!author || isBot(author)) continue;
    const list = byLogin.get(author.login) ?? [];
    list.push(pr);
    byLogin.set(author.login, list);
  }

  const contributors: Contributor[] = [];
  for (const [login, authored] of byLogin) {
    const merged = await lookup.mergedPrCount(login);
    contributors.push({
      login,
      prs: authored,
      // An unknown count never marks someone as new: a wrong welcome is
      // worse than a missing one.
      firstTime: merged !== null && merged <= authored.length,
    });
  }

  return contributors.sort((a, b) =>
    a.login.toLowerCase().localeCompare(b.login.toLowerCase()),
  );
}

function joinList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * Hidden markers around the generated block. They render as nothing on GitHub,
 * and they let a re-run replace exactly the block it added, never text that
 * merely looks like it.
 */
export const BLOCK_START = "<!-- release-contributors:start -->";
export const BLOCK_END = "<!-- release-contributors:end -->";

/** The git tag a lane's release is published under. */
export function releaseTag(scope: string, version: string): string {
  return scope === "monorepo" ? `v${version}` : `${scope}/v${version}`;
}

export interface RenderOptions {
  /** owner/repo, for PR and compare links. */
  repo: string;
  /** Previous and new tag, for the Full Changelog link. Omitted when unknown. */
  compare?: { from: string; to: string };
}

/**
 * The Contributors, New Contributors and Full Changelog block as markdown.
 *
 * Laid out like GitHub's own generated notes, so a release reads the way
 * people expect: one thank-you line for everyone, then a line per newcomer
 * linking the PR they made their first contribution in.
 */
export function renderContributors(
  contributors: Contributor[],
  { repo, compare }: RenderOptions,
): string {
  const blocks: string[] = [];

  if (contributors.length > 0) {
    blocks.push(
      `### ⭐️ Contributors\n\nThanks to ${joinList(contributors.map((c) => `@${c.login}`))}.`,
    );

    const newcomers = contributors.filter((c) => c.firstTime);
    if (newcomers.length > 0) {
      const lines = newcomers.map(
        (c) =>
          `* @${c.login} made their first contribution in https://github.com/${repo}/pull/${Math.min(...c.prs)}`,
      );
      blocks.push(`### ❤️ New Contributors\n\n${lines.join("\n")}`);
    }
  }

  if (compare) {
    blocks.push(
      `**Full Changelog**: https://github.com/${repo}/compare/${compare.from}...${compare.to}`,
    );
  }

  if (blocks.length === 0) return "";
  return `${BLOCK_START}\n${blocks.join("\n\n")}\n${BLOCK_END}\n`;
}

/**
 * The level of the notes' top section headings, so Contributors sits beside
 * Features and Fixes rather than under one of them. Code fences are skipped,
 * and notes with no headings get `###`, the level the changelog nests under
 * its `## <version>` headings.
 */
function sectionLevel(notes: string): number {
  let fenced = false;
  let level = 0;
  for (const line of notes.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const match = /^(#{2,6})\s+\S/.exec(line);
    if (match && (level === 0 || match[1].length < level)) {
      level = match[1].length;
    }
  }
  return level || 3;
}

/** Append the block to the notes, replacing one a previous run added. */
export function appendContributors(notes: string, section: string): string {
  const start = notes.indexOf(BLOCK_START);
  const end = start === -1 ? -1 : notes.indexOf(BLOCK_END, start);
  const withoutOld =
    start === -1 || end === -1
      ? notes
      : `${notes.slice(0, start).trimEnd()}\n\n${notes.slice(end + BLOCK_END.length).trimStart()}`;

  if (!section) return `${withoutOld.trimEnd()}\n`;
  const heading = "#".repeat(sectionLevel(withoutOld));
  return `${withoutOld.trimEnd()}\n\n${section.replace(/^#{2,6} /gm, `${heading} `)}`;
}
