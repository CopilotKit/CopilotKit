import { describe, expect, it, vi } from "vitest";

import type { FrontendMatrixCell } from "./frontend-matrix.js";
import {
  conversationFailureSummary,
  createFrontendCellExecutor,
  testIdForFrontendProbe,
  waitForFrameworkHydration,
} from "./frontend-matrix-playwright.js";
import type { FrontendProbeExecutor } from "./frontend-matrix-playwright.js";
import {
  frontendToolsProof,
  TEST_DIGEST,
} from "../shared/cell-model/evidence-fixtures.js";

const ANGULAR_CELL: FrontendMatrixCell = {
  id: "angular/langgraph-python/beautiful-chat",
  frontend: "angular",
  integration: "langgraph-python",
  feature: "beautiful-chat",
  featureTypes: ["beautiful-chat-toggle-theme", "beautiful-chat-pie-chart"],
};

describe("frontend matrix Playwright execution", () => {
  it("classifies conversation failures without persisting response content", () => {
    expect(
      conversationFailureSummary(
        "timeout: assistant did not settle (reason=text-unstable, runsFinished=2)",
      ),
    ).toBe("settle-text-unstable");
    expect(
      conversationFailureSummary(
        "waitForTurnComplete: reason=dom-missing, runsFinished=1",
      ),
    ).toBe("settle-dom-missing");
    expect(
      conversationFailureSummary(
        "waitForTurnComplete: reason=sse-missing, runsFinished=0",
      ),
    ).toBe("settle-sse-missing");
    expect(
      conversationFailureSummary(
        "waitForTurnComplete: reason=surface-missing, count=1",
      ),
    ).toBe("settle-surface-missing");
    expect(
      conversationFailureSummary(
        "waitForTurnComplete: reason=done-signal-missing, count=1",
      ),
    ).toBe("settle-done-signal-missing");
    expect(
      conversationFailureSummary(
        'gen-ui-agent-pill: Observed: ["private generated response"]',
      ),
    ).toBe("rendered-content-mismatch");
    expect(conversationFailureSummary(undefined)).toBe("unknown");
  });

  it("runs every mapped probe once at the exact catalog route", async () => {
    const runProbe = vi.fn<FrontendProbeExecutor>(async (input) => ({
      featureType: input.featureType,
      status:
        input.featureType === "beautiful-chat-toggle-theme"
          ? "failed"
          : "passed",
      durationMs: 4,
      testId: input.testId,
      ...(input.featureType === "beautiful-chat-toggle-theme"
        ? { errorClass: "conversation-error", error: "assertion failed" }
        : {}),
    }));
    const execute = createFrontendCellExecutor({
      angularBaseUrl: "http://127.0.0.1:4300",
      backendUrls: {
        "langgraph-python":
          "https://showcase-langgraph-python-production.up.railway.app",
      },
      invocationId: "run-42",
      runId: "42",
      deployedDigest: TEST_DIGEST,
      runProbe,
    });

    const result = await execute(ANGULAR_CELL);

    expect(runProbe).toHaveBeenCalledTimes(2);
    expect(runProbe.mock.calls.map(([input]) => input.featureType)).toEqual(
      ANGULAR_CELL.featureTypes,
    );
    expect(
      runProbe.mock.calls.every(
        ([input]) =>
          input.url === "http://127.0.0.1:4300/angular/beautiful-chat",
      ),
    ).toBe(true);
    expect(result.status).toBe("failed");
    expect(result.probes).toHaveLength(2);
  });

  it.each(["react", "angular"] as const)(
    "binds clean %s evidence to its own cell, run and image",
    async (frontend) => {
      const cell: FrontendMatrixCell = {
        id: `${frontend}/mastra/frontend-tools`,
        frontend,
        integration: "mastra",
        feature: "frontend-tools",
        featureTypes: ["frontend-tools"],
      };
      const execute = (surface: "preview" | "direct") =>
        createFrontendCellExecutor({
          angularBaseUrl: "http://127.0.0.1:4300",
          backendUrls: { mastra: "http://127.0.0.1:4300" },
          invocationId: "42-1-0",
          runId: "42",
          deployedDigest: TEST_DIGEST,
          runProbe: async (input) => {
            const { binding: _binding, ...functional } = frontendToolsProof(
              "",
              new Date().toISOString(),
            );
            return {
              featureType: input.featureType,
              status: "passed",
              durationMs: 4,
              testId: input.testId,
              functional: { ...functional, surface },
            };
          },
        })(cell);

      const result = await execute("preview");
      expect(result.status).toBe("passed");
      expect(result.probes[0]!.functional!.binding).toMatchObject({
        key: `frontend-matrix:${frontend}/mastra/frontend-tools/frontend-tools`,
        runId: "42",
        deployedDigest: TEST_DIGEST,
        frontend,
      });

      const direct = await execute("direct");
      expect(direct.status).toBe("unverified");
      expect(direct.errorClass).toBeUndefined();
      expect(direct.probes[0]!.unverifiedReason).toBe("diagnostic");
    },
  );

  it("uses framework-specific hydration contracts", async () => {
    const angularPage = {
      waitForFunction: vi.fn(
        async (
          _expression: string,
          _argument: undefined,
          _options: { timeout: number },
        ) => undefined,
      ),
    };
    const reactPage = {
      waitForFunction: vi.fn(
        async (
          _expression: string,
          _argument: undefined,
          _options: { timeout: number },
        ) => undefined,
      ),
    };
    const vuePage = {
      waitForFunction: vi.fn(
        async (
          _expression: string,
          _argument: undefined,
          _options: { timeout: number },
        ) => undefined,
      ),
    };

    await waitForFrameworkHydration(angularPage, "angular", 1234);
    await waitForFrameworkHydration(reactPage, "react", 5678);
    await waitForFrameworkHydration(vuePage, "vue", 9012);

    expect(angularPage.waitForFunction).toHaveBeenCalledWith(
      expect.stringMatching(/ng-version/),
      undefined,
      { timeout: 1234 },
    );
    expect(angularPage.waitForFunction.mock.calls[0]?.[0]).not.toMatch(
      /textarea|textbox/,
    );
    expect(reactPage.waitForFunction).toHaveBeenCalledWith(
      expect.stringMatching(/querySelectorAll.*__react/s),
      undefined,
      { timeout: 5678 },
    );
    expect(vuePage.waitForFunction).toHaveBeenCalledWith(
      expect.stringMatching(/#app.*__vue_app__/s),
      undefined,
      { timeout: 9012 },
    );
  });

  it("creates stable correlation-safe probe IDs", () => {
    const testId = testIdForFrontendProbe(
      ANGULAR_CELL,
      "beautiful-chat-toggle-theme",
      "RUN / 42",
    );

    expect(testId).toBe(
      "fm-angular-langgraph-python-beautiful-chat-beautiful-chat-toggle-theme-run-42",
    );
    expect(testId.length).toBeLessThanOrEqual(160);
  });
});
