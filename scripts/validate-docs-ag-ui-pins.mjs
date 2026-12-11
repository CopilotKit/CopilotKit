#!/usr/bin/env node
/**
 * Fail when docs install `@ag-ui/client` or `@ag-ui/core` outside what
 * `packages/runtime/package.json` declares (#8643). Channel snippets under
 * `showcase/integrations/*\/docs/setup/` pair with pinned `@copilotkit/runtime@1.73.3`
 * in `snippets/shared/channels/install.mdx` and are intentionally excluded.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..");
const CONTENT_ROOT = "showcase/shell-docs/src/content";
const RUNTIME_MANIFEST = "packages/runtime/package.json";

const INSTALL_COMMAND =
  /\b(?:(?:npm|pnpm|bun)\s+(?:install|i|add)|yarn\s+add)\b/;
const INLINE_CODE = /(?<![`\\])(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;
const AGENT_SIDE_CORE = /@ag-ui\/claude-agent-sdk\b/;
const RUNTIME_REF = /@copilotkit\/runtime\b/;
const VERSIONED_RUNTIME = /@copilotkit\/runtime@\d/;
const PKG_SPEC =
  /(?<=^|[\s"'`(,;])(@ag-ui\/(?:client|core))(?:@([^\s"'`;|&),]*))?(?=$|[\s"'`;|&),])/g;

function shellCommands(source) {
  const commands = [];
  let pending = null;
  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    const continues = /\\\s*$/.test(raw);
    const stripped = continues ? raw.replace(/\\\s*$/, "").trimEnd() : raw;
    pending = pending
      ? { line: pending.line, text: `${pending.text} ${stripped.trim()}` }
      : { line: index + 1, text: stripped };
    if (!continues) {
      commands.push(pending);
      pending = null;
    }
  }
  if (pending) commands.push(pending);
  return commands;
}

function readRuntimeRanges(repoRoot = REPO_ROOT) {
  const manifest = JSON.parse(
    readFileSync(path.join(repoRoot, RUNTIME_MANIFEST), "utf8"),
  );
  const ranges = {};
  for (const pkg of ["@ag-ui/client", "@ag-ui/core"]) {
    const range = manifest.dependencies?.[pkg];
    const valid = range && semver.validRange(range);
    if (!valid || valid === "*") {
      throw new Error(
        `${RUNTIME_MANIFEST} has unsupported ${pkg} range: ${range}`,
      );
    }
    ranges[pkg] = range;
  }
  return ranges;
}

function commandSegments(text) {
  const inline = [];
  const outside = text.replace(INLINE_CODE, (_, _ticks, code) => {
    inline.push(code);
    return " ";
  });
  return [...inline, outside];
}

export function findPinViolations(file, source, ranges) {
  const violations = [];
  for (const { line, text } of shellCommands(source)) {
    for (const segment of commandSegments(text)) {
      const cleaned = segment.replace(/(?:^|\s)#.*$/, "");
      for (const subcommand of cleaned.split(/\s*(?:&&|\|\||[;|])\s*/)) {
        const install = INSTALL_COMMAND.exec(subcommand);
        if (!install || VERSIONED_RUNTIME.test(subcommand)) continue;
        const args = subcommand.slice(install.index + install[0].length);
        const agentSideCore =
          AGENT_SIDE_CORE.test(subcommand) && !RUNTIME_REF.test(subcommand);
        for (const match of args.matchAll(PKG_SPEC)) {
          const [, pkg, version] = match;
          if (pkg === "@ag-ui/core" && agentSideCore) continue;
          if (
            !version ||
            semver.valid(version) !== version ||
            !semver.satisfies(version, ranges[pkg])
          ) {
            violations.push(
              `${file}:${line} installs ${match[0]}, expected exact ${pkg} in "${ranges[pkg]}"`,
            );
          }
        }
      }
    }
  }
  return violations;
}

function main() {
  const ranges = readRuntimeRanges();
  const root = path.join(REPO_ROOT, CONTENT_ROOT);
  const files = readdirSync(root, { recursive: true })
    .filter((file) => file.endsWith(".mdx"))
    .sort();
  if (files.length === 0) {
    throw new Error(`No .mdx files found under ${CONTENT_ROOT}`);
  }

  const violations = files.flatMap((rel) => {
    const relPosix = path.posix.join(
      CONTENT_ROOT,
      rel.split(path.sep).join("/"),
    );
    return findPinViolations(
      relPosix,
      readFileSync(path.join(root, rel), "utf8"),
      ranges,
    );
  });

  if (violations.length > 0) {
    console.error(
      `\nFound ${violations.length} docs @ag-ui version pin drift violation(s):\n`,
    );
    for (const violation of violations) console.error(`  ${violation}`);
    console.error(`\nUpdate docs pin(s) to match ${RUNTIME_MANIFEST}.\n`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `docs @ag-ui pins match ${RUNTIME_MANIFEST} (@ag-ui/client@${ranges["@ag-ui/client"]}, @ag-ui/core@${ranges["@ag-ui/core"]}) across ${files.length} files.`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
