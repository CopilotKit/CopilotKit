import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { MockInstance } from "vitest";
import type * as BaselineModule from "./baseline.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

// runEval drives git, Docker, and the test runner. Stub the parts that touch
// the outside world; keep the baseline module and matrix real. pullBaseline
// is wrapped in a spy that calls the real function unless a test overrides it.
const state = vi.hoisted(() => ({ showcaseDir: "" }));

vi.mock("../config.js", () => ({
  loadConfig: () => ({
    showcaseDir: state.showcaseDir,
    composeFile: path.join(state.showcaseDir, "docker-compose.local.yml"),
    localPorts: { mastra: 1 },
    pocketbase: { url: "", email: "", password: "" },
    aimockUrl: "",
    dashboardUrl: "",
    dashboardPort: 0,
  }),
}));

vi.mock("../lifecycle.js", () => ({
  up: vi.fn(),
  down: vi.fn(),
  isRunning: vi.fn(async () => true),
  healthCheck: vi.fn(async () => new Map<string, boolean>()),
}));

vi.mock("./runner.js", () => ({
  runTiered: vi.fn(async () => ({ results: [], tierSummaries: [] })),
}));

vi.mock("./baseline.js", async (importOriginal) => {
  const actual = await importOriginal<typeof BaselineModule>();
  return { ...actual, pullBaseline: vi.fn(actual.pullBaseline) };
});

import { runEval } from "./index.js";
import {
  pullBaseline,
  BaselineAuthError,
  BaselineConfigError,
  BaselineUnreachableError,
} from "./baseline.js";
import { up, isRunning } from "../lifecycle.js";
import { runTiered } from "./runner.js";

const actualBaseline =
  await vi.importActual<typeof BaselineModule>("./baseline.js");

class ExitCalled extends Error {
  constructor(readonly code: string | number | null | undefined) {
    super(`process.exit(${code})`);
  }
}

describe("runEval baseline handling", () => {
  const pullMock = vi.mocked(pullBaseline);
  const upMock = vi.mocked(up);
  const isRunningMock = vi.mocked(isRunning);
  const runTieredMock = vi.mocked(runTiered);
  let exitSpy: MockInstance<typeof process.exit>;
  let errorSpy: MockInstance<typeof console.error>;
  let printed: string[];
  let savedLogLevel: string | undefined;

  beforeEach(() => {
    state.showcaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-index-"));
    savedLogLevel = process.env["LOG_LEVEL"];
    pullMock.mockReset();
    pullMock.mockImplementation(actualBaseline.pullBaseline);
    upMock.mockClear();
    isRunningMock.mockClear();
    runTieredMock.mockClear();
    printed = [];
    exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new ExitCalled(code);
    });
    const capture = (...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "warn").mockImplementation(capture);
    errorSpy = vi.spyOn(console, "error").mockImplementation(capture);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    // runEval --json sets LOG_LEVEL=warn; do not leak it into other tests.
    if (savedLogLevel === undefined) delete process.env["LOG_LEVEL"];
    else process.env["LOG_LEVEL"] = savedLogLevel;
    fs.rmSync(state.showcaseDir, { recursive: true, force: true });
  });

  const base = { slug: "mastra", ci: true, baseline: "compare" } as const;

  // A fatal failure must stop before services start and before any test.
  // `ci: false` with isRunning() -> false means up() would be called if the
  // run got that far.
  async function expectFatalBeforeStartup(): Promise<string> {
    isRunningMock.mockResolvedValue(false);
    const err = await runEval({ ...base, ci: false }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExitCalled);
    expect((err as ExitCalled).code).toBe(1);
    expect(upMock).not.toHaveBeenCalled();
    expect(runTieredMock).not.toHaveBeenCalled();
    expect(printed.join("\n")).not.toMatch(/SAFE TO MERGE/);
    return errorSpy.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
  }

  it("does not pull the baseline in --json mode (the result never uses it)", async () => {
    pullMock.mockRejectedValue(new Error("must not be called"));
    await runEval({ ...base, json: true });
    expect(pullMock).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("exits 1 before start-up and tests when the pull throws BaselineAuthError", async () => {
    pullMock.mockRejectedValue(new BaselineAuthError("401 from harness"));
    const errors = await expectFatalBeforeStartup();
    expect(pullMock).toHaveBeenCalledTimes(1);
    expect(errors).toMatch(/401 from harness/);
  });

  it("exits 1 before start-up and tests when the pull throws BaselineConfigError", async () => {
    pullMock.mockRejectedValue(
      new BaselineConfigError("SHOWCASE_HARNESS_URL is not a valid URL"),
    );
    const errors = await expectFatalBeforeStartup();
    expect(errors).toMatch(/SHOWCASE_HARNESS_URL/);
  });

  it("treats an error type it does not know as fatal", async () => {
    pullMock.mockRejectedValue(new TypeError("something new"));
    const errors = await expectFatalBeforeStartup();
    expect(errors).toMatch(/something new/);
  });

  it("keeps an unreachable harness as a warning, finishes, and never says SAFE TO MERGE", async () => {
    pullMock.mockRejectedValue(
      new BaselineUnreachableError("Harness fetch failed: 503"),
    );
    await runEval({ ...base });
    expect(pullMock).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(runTieredMock).toHaveBeenCalledTimes(1);
    const out = printed.join("\n");
    expect(out).toMatch(/NO BASELINE WAS COMPARED/);
    expect(out).toMatch(/NO BASELINE COMPARED/);
    expect(out).not.toMatch(/SAFE TO MERGE/);
  });

  describe("a corrupt local .eval-baseline.json", () => {
    const CORRUPT = '{"version": 1, "results": {"mastra": ';

    it("is fatal before start-up and tests, and names the file", async () => {
      const file = path.join(state.showcaseDir, ".eval-baseline.json");
      fs.writeFileSync(file, CORRUPT);
      const errors = await expectFatalBeforeStartup();
      expect(errors).toContain(file);
      expect(errors).toMatch(/not valid JSON/);
      expect(pullMock).not.toHaveBeenCalled();
    });

    it("removes the --branch worktree (real git) before exiting", async () => {
      // A real repo whose branch carries the corrupt baseline file. runEval
      // makes the worktree at <showcaseDir>/../.eval-branch-<branch>.
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "eval-index-git-"));
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          [
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.com",
            "-c",
            "core.hooksPath=/dev/null",
            ...args,
          ],
          { cwd: root, stdio: "pipe", encoding: "utf-8" },
        );
      const cwd = process.cwd();
      const ownDir = state.showcaseDir;
      try {
        fs.mkdirSync(path.join(root, "showcase/shared"), { recursive: true });
        fs.writeFileSync(
          path.join(root, "showcase/shared/local-ports.json"),
          '{"mastra":1}',
        );
        fs.writeFileSync(
          path.join(root, "showcase/.eval-baseline.json"),
          CORRUPT,
        );
        git("init", "-q", "-b", "main");
        git("add", "-A");
        git("commit", "-q", "-m", "fixture");
        git("branch", "eval-corrupt");
        state.showcaseDir = path.join(root, "showcase");
        const worktree = path.join(root, ".eval-branch-eval-corrupt");

        const err = await runEval({
          ...base,
          branch: "eval-corrupt",
        }).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(ExitCalled);
        expect((err as ExitCalled).code).toBe(1);
        expect(runTieredMock).not.toHaveBeenCalled();
        const errors = errorSpy.mock.calls
          .map((c) => c.map(String).join(" "))
          .join("\n");
        expect(errors).toContain(
          path.join(worktree, "showcase/.eval-baseline.json"),
        );
        expect(fs.existsSync(worktree)).toBe(false);
        expect(git("worktree", "list", "--porcelain")).not.toContain(
          ".eval-branch-eval-corrupt",
        );
        expect(process.cwd()).toBe(cwd);
      } finally {
        process.chdir(cwd);
        state.showcaseDir = ownDir; // afterEach removes it
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe("through the real pullBaseline and a real local HTTP server", () => {
    let server: http.Server;
    let harness: string;
    const replies: Record<string, [number, string]> = {
      m404: [404, '{"error":"not found"}'],
      empty: [200, '{"probes":[]}'],
    };

    beforeEach(async () => {
      server = http.createServer((req, res) => {
        const mode = (req.url ?? "").split("/")[1] ?? "";
        const [code, body] = replies[mode] ?? replies["m404"]!;
        res.statusCode = code;
        res.setHeader("content-type", "application/json");
        res.end(body);
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      harness = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      vi.stubEnv("OPS_READ_TOKEN", "test-read-token-abc");
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("a 404 is fatal: exit 1, no start-up, no tests", async () => {
      vi.stubEnv("SHOWCASE_HARNESS_URL", `${harness}/m404`);
      const errors = await expectFatalBeforeStartup();
      expect(errors).toMatch(/404/);
    });

    it("an empty 200 is fatal and saves no baseline", async () => {
      vi.stubEnv("SHOWCASE_HARNESS_URL", `${harness}/empty`);
      const errors = await expectFatalBeforeStartup();
      expect(errors).toMatch(/no probe results/);
      expect(
        fs.existsSync(path.join(state.showcaseDir, ".eval-baseline.json")),
      ).toBe(false);
    });
  });
});
