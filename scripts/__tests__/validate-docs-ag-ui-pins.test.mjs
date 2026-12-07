import assert from "node:assert/strict";
import { test } from "node:test";
import { findPinViolations } from "../validate-docs-ag-ui-pins.mjs";

const RANGES = {
  "@ag-ui/client": "1.0.5",
  "@ag-ui/core": "1.0.5",
};

test("accepts matching exact pins, non-install commands, and valid exemptions", () => {
  const doc = [
    "npm install @copilotkit/runtime @ag-ui/client@1.0.5",
    "pnpm add @copilotkit/runtime @ag-ui/client@1.0.5 @ag-ui/core@1.0.5",
    "yarn add @copilotkit/runtime @ag-ui/client@1.0.5",
    'bun add "@ag-ui/client@1.0.5"',
    "npm install @copilotkit/runtime @ag-ui/client@1.0.5 && npm ls @ag-ui/client # comment",
    "npm install @ag-ui/client-extra",
    "Run `npm install @copilotkit/runtime @ag-ui/client@1.0.5` so `@ag-ui/client` matches.",
    "Run `npm install @copilotkit/runtime`, then `npm install @ag-ui/client@1.0.5`.",
    "Run `npm install @copilotkit/runtime && npm install @ag-ui/client@1.0.5` so `@ag-ui/client` matches.",
    "Use `@copilotkit/runtime` with `npm install @ag-ui/claude-agent-sdk @ag-ui/core`.",
    "We upgraded from `@ag-ui/client@1.0.2` to `@ag-ui/client@1.0.5`.",
    "pnpm add @copilotkit/runtime@1.79.0 @ag-ui/client@1.0.2",
    "npm install @ag-ui/claude-agent-sdk @ag-ui/core @ag-ui/encoder",
  ].join("\n");

  assert.deepEqual(findPinViolations("ok.mdx", doc, RANGES), []);
});

test("flags drifted, unpinned, floating, range, continued, and non-exempt installs", () => {
  const doc = [
    "npm install @copilotkit/runtime @ag-ui/client@1.0.2",
    'npm install @copilotkit/runtime "@ag-ui/client"',
    "npm install @copilotkit/runtime @ag-ui/client@latest",
    "npm install @copilotkit/runtime @ag-ui/client@^1.0.5",
    "npm install @copilotkit/runtime @ag-ui/client@1.0.05",
    "npm install @copilotkit/runtime @ag-ui/core@1.0.2",
    "npm install \\",
    "  @copilotkit/runtime \\",
    "  @ag-ui/client@1.0.2",
    "npm install @copilotkit/runtime@1.79.0 && npm install @ag-ui/client@1.0.2",
    "npm install @ag-ui/claude-agent-sdk @ag-ui/client@0.0.1",
    "npm install @copilotkit/runtime @ag-ui/claude-agent-sdk @ag-ui/core",
    "Run `npm install @copilotkit/runtime`, then `npm install @ag-ui/client@1.0.2`.",
    "Run `npm install @copilotkit/runtime@1.79.0`, then `npm install @ag-ui/client@1.0.2`.",
    "Run `npm install @ag-ui/claude-agent-sdk`, then `npm install @ag-ui/core`.",
    "Run `npm install @copilotkit/runtime && npm install @ag-ui/client@1.0.2` so `@ag-ui/client` matches.",
    "See #8643: run `npm install @ag-ui/client@1.0.2`.",
  ].join("\n");

  assert.deepEqual(
    findPinViolations("bad.mdx", doc, RANGES).map((v) => v.split(",")[0]),
    [
      "bad.mdx:1 installs @ag-ui/client@1.0.2",
      "bad.mdx:2 installs @ag-ui/client",
      "bad.mdx:3 installs @ag-ui/client@latest",
      "bad.mdx:4 installs @ag-ui/client@^1.0.5",
      "bad.mdx:5 installs @ag-ui/client@1.0.05",
      "bad.mdx:6 installs @ag-ui/core@1.0.2",
      "bad.mdx:7 installs @ag-ui/client@1.0.2",
      "bad.mdx:10 installs @ag-ui/client@1.0.2",
      "bad.mdx:11 installs @ag-ui/client@0.0.1",
      "bad.mdx:12 installs @ag-ui/core",
      "bad.mdx:13 installs @ag-ui/client@1.0.2",
      "bad.mdx:14 installs @ag-ui/client@1.0.2",
      "bad.mdx:15 installs @ag-ui/core",
      "bad.mdx:16 installs @ag-ui/client@1.0.2",
      "bad.mdx:17 installs @ag-ui/client@1.0.2",
    ],
  );
});
