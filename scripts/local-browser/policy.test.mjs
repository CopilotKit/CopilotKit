import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("platform routing blocks Mac before side effects and preserves non-Mac entry points", () => {
  const scratch = mkdtempSync(join(tmpdir(), "cpk-browser-policy-"));
  try {
    const hook = join(scratch, "inert-loader.mjs");
    // Block all external resolution. Playwright configs are allowed to link
    // against inert exports, but evaluating their config objects must fail.
    writeFileSync(
      hook,
      `
      import { isBuiltin, registerHooks } from "node:module";
      const platform = process.env.INERT_TEST_PLATFORM;
      Object.defineProperty(process, "platform", { value: platform });
      const scripted = (source) => ({
        url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true,
      });
      registerHooks({ resolve(specifier, context, next) {
        if (specifier === "@playwright/test") {
          return scripted(
            'export const defineConfig=(config)=>{ if (process.platform === "darwin") throw Error("CONFIG SENTINEL"); console.log("INERT CONFIG REGISTERED"); return config; };' +
            'export const devices={}; export const expect=() => { throw Error("BROWSER SENTINEL"); };' +
            'export const test=()=>{ if (process.platform === "darwin") throw Error("BROWSER SENTINEL"); console.log("INERT SPEC REGISTERED"); };'
          );
        }
        if (specifier === "dotenv/config" && platform === "linux") {
          return scripted('console.log("INERT DOTENV IMPORTED");');
        }
        if (specifier === "playwright" && platform === "linux") {
          throw Error("INERT PLAYWRIGHT BOUNDARY");
        }
        if (specifier === "node:child_process") {
          return scripted(
            'const blocked=()=>{throw Error("CHILD SENTINEL")}; export {blocked as execSync, blocked as execFileSync, blocked as spawn};'
          );
        }
        if (specifier === "node:fs" && context.parentURL?.endsWith("/lifecycle.ts")) {
          return scripted('export default new Proxy({}, {get(){throw Error("FILESYSTEM SENTINEL")}});');
        }
        if (/\\/(require-live-env-routing|browser-policy|logger)\\.js$/.test(specifier)) {
          return next(specifier.replace(/\\.js$/, ".ts"), context);
        }
        if (isBuiltin(specifier) || /^(file:|data:|\\.)/.test(specifier)) return next(specifier, context);
        throw Error("DEPENDENCY SENTINEL: " + specifier);
      }});
    `,
    );
    const entries = [
      [
        "packages/react-core/browser-tests/hidden-chat-scroll.test.mjs",
        /Mac host browser/,
      ],
      ["examples/e2e/playwright.config.ts", /Mac host browser/],
      [
        "showcase/playwright.env-routing.config.ts",
        /Live showcase env-routing/,
      ],
      ["showcase/tests/env-routing.spec.ts", /Live showcase env-routing/],
      [
        "examples/slack/e2e/grab-user-token.ts",
        /persistent browser profiles are disabled/,
      ],
      [
        "examples/showcases/a2ui-playground/scripts/check-action.mjs",
        /installed Chrome helper is disabled/,
      ],
      [
        "showcase/harness/src/probes/scripts/d6-gen-ui-remote.mjs",
        /Mac host browser/,
      ],
    ];
    const runInert = (platform, args) =>
      spawnSync(process.execPath, ["--import", hook, ...args], {
        cwd: scratch,
        env: {
          PATH: scratch,
          HOME: scratch,
          CI: "true",
          CPK_BROWSER_GUEST: "1",
          INERT_TEST_PLATFORM: platform,
        },
        encoding: "utf8",
        timeout: 5000,
      });

    for (const [file, refusal] of entries) {
      const result = runInert("darwin", [join(root, file), "--dry-run"]);
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, refusal, file);
      assert.doesNotMatch(result.stderr, /SENTINEL/);
      assert.doesNotMatch(result.stdout, /INERT/);
    }

    const lifecycle = new URL(
      "../../showcase/harness/src/cli/lifecycle.ts",
      import.meta.url,
    );
    const up = runInert("darwin", [
      "--input-type=module",
      "--eval",
      `import { up } from ${JSON.stringify(lifecycle.href)}; await up([]);`,
    ]);
    assert.ifError(up.error);
    assert.equal(up.status, 1, up.stderr);
    assert.match(up.stderr, /Mac host browser/);
    assert.doesNotMatch(up.stderr, /SENTINEL/);

    for (const [file, registration] of [
      ["showcase/playwright.env-routing.config.ts", /INERT CONFIG REGISTERED/],
      ["showcase/tests/env-routing.spec.ts", /INERT SPEC REGISTERED/],
    ]) {
      const registered = runInert("linux", [join(root, file)]);
      assert.ifError(registered.error);
      assert.equal(registered.status, 0, registered.stderr);
      assert.match(registered.stdout, registration);
    }

    const slack = runInert("linux", [
      join(root, "examples/slack/e2e/grab-user-token.ts"),
    ]);
    assert.ifError(slack.error);
    assert.equal(slack.status, 1, slack.stderr);
    assert.match(slack.stdout, /INERT DOTENV IMPORTED/);
    assert.match(slack.stderr, /INERT PLAYWRIGHT BOUNDARY/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test(
  "nested Mac shell paths stop before child tools even on dry-run",
  {
    skip: process.platform !== "darwin",
  },
  () => {
    const scratch = mkdtempSync(join(tmpdir(), "cpk-browser-shell-"));
    try {
      const sentinel = join(scratch, "invoked");
      for (const tool of ["docker", "npx", "npm", "pnpm", "node", "security"]) {
        writeFileSync(
          join(scratch, tool),
          `#!/bin/sh\n: > "${sentinel}"\nexit 99\n`,
          { mode: 0o700 },
        );
      }
      for (const [file, args] of [
        ["showcase/bin/showcase", ["test", "mastra", "--direct"]],
        ["showcase/bin/showcase", ["eval", "--dry-run"]],
        ["showcase/bin/showcase", ["up"]],
        ["showcase/scripts/smoke-local.sh", ["--no-build"]],
        ["examples/integrations/production-image-gate.sh", ["--dry-run"]],
      ]) {
        const result = spawnSync("/bin/bash", [join(root, file), ...args], {
          cwd: scratch,
          env: { PATH: `${scratch}:/usr/bin:/bin`, HOME: scratch, CI: "true" },
          encoding: "utf8",
          timeout: 5000,
        });
        assert.ifError(result.error);
        assert.equal(result.status, 1, file);
        assert.match(
          result.stderr,
          /Mac host browser|browser gate requires Linux/,
          file,
        );
        assert.equal(existsSync(sentinel), false);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);

test("repository MCP configuration exposes only the existing non-browser servers", () => {
  for (const [file, expected] of [
    [".mcp.json", ["copilotkit-docs", "nx-mcp"]],
    ["examples/showcases/chatkit-studio/apps/playground/.mcp.json", ["shadcn"]],
  ]) {
    const { mcpServers } = JSON.parse(readFileSync(join(root, file), "utf8"));
    assert.deepEqual(Object.keys(mcpServers).sort(), expected);
    for (const server of Object.values(mcpServers)) {
      assert.doesNotMatch(
        JSON.stringify(server),
        /playwright|puppeteer|chrome|browser/i,
      );
    }
  }
});
