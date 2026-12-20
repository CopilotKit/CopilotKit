import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { MockInstance } from "vitest";
import type * as BaselineModule from "./baseline.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// runEval drives git, Docker, and the test runner. Stub the parts that touch
// the outside world; keep the baseline error classes and matrix real.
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
  return { ...actual, pullBaseline: vi.fn() };
});

import { runEval } from "./index.js";
import {
  pullBaseline,
  BaselineAuthError,
  BaselineConfigError,
} from "./baseline.js";

class ExitCalled extends Error {
  constructor(readonly code: string | number | null | undefined) {
    super(`process.exit(${code})`);
  }
}

describe("runEval baseline handling", () => {
  const pullMock = vi.mocked(pullBaseline);
  let exitSpy: MockInstance<typeof process.exit>;

  beforeEach(() => {
    state.showcaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-index-"));
    pullMock.mockReset();
    exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new ExitCalled(code);
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(state.showcaseDir, { recursive: true, force: true });
  });

  const base = { slug: "mastra", ci: true, baseline: "compare" } as const;

  it("does not pull the baseline in --json mode (the result never uses it)", async () => {
    await runEval({ ...base, json: true });
    expect(pullMock).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("exits non-zero when the baseline pull throws BaselineAuthError", async () => {
    pullMock.mockRejectedValue(new BaselineAuthError("401 from harness"));
    const err = await runEval({ ...base }).catch((e: unknown) => e);
    expect(pullMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ExitCalled);
    expect((err as ExitCalled).code).toBe(1);
  });

  it("exits non-zero when the baseline pull throws BaselineConfigError", async () => {
    pullMock.mockRejectedValue(
      new BaselineConfigError("SHOWCASE_HARNESS_URL is not a valid URL"),
    );
    const err = await runEval({ ...base }).catch((e: unknown) => e);
    expect(pullMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ExitCalled);
    expect((err as ExitCalled).code).toBe(1);
  });

  it("keeps a transient pull failure as a warning and finishes the eval", async () => {
    pullMock.mockRejectedValue(new Error("Harness fetch failed: 503"));
    await runEval({ ...base });
    expect(pullMock).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
