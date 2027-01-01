import { createHash } from "node:crypto";

import type { Browser, Frame } from "playwright";

import {
  publicProbeUrl,
  publicSurface,
  observePublicTransport,
} from "./helpers/public-buttons.js";
import { runConversation } from "./helpers/conversation-runner.js";
import { conversationFailureSummary } from "./helpers/privacy-safe-diagnostics.js";
import type { D5FeatureType, D5Script } from "./helpers/d5-registry.js";
import {
  installBrowserContextShims,
  installPrePaintFromEnv,
} from "./helpers/init-scripts.js";
import { attachSseInterceptor } from "./helpers/sse-interceptor.js";
import type { SseCapture } from "./helpers/sse-interceptor.js";
import type {
  FrontendMatrixCell,
  RunnableFrontend,
} from "./frontend-matrix.js";
import { urlForFrontendCell } from "./frontend-matrix.js";
import {
  frontendCellStatus,
  frontendEvidenceKey,
  verifiedProbeStatus,
} from "./frontend-matrix-runner.js";
import type {
  FrontendCellExecutor,
  FrontendProbeResult,
} from "./frontend-matrix-runner.js";
import {
  EVIDENCE_REVISIONS,
  evidenceRevision,
} from "../shared/cell-model/evidence.js";

const DEFAULT_PROBE_TIMEOUT_MS = 90_000;
const DEFAULT_HYDRATION_TIMEOUT_MS = 15_000;
const TEST_ID_MAX_LENGTH = 160;
export { conversationFailureSummary } from "./helpers/privacy-safe-diagnostics.js";

export interface FrontendProbeInput {
  cell: FrontendMatrixCell;
  featureType: D5FeatureType;
  url: string;
  backendUrl: string;
  testId: string;
}

export type FrontendProbeExecutor = (
  input: FrontendProbeInput,
) => Promise<FrontendProbeResult>;

export interface FrontendCellExecutorOptions {
  angularBaseUrl: string;
  backendUrls: Readonly<Record<string, string>>;
  invocationId: string;
  /** Run and image the evidence is bound to; both known only to the caller. */
  runId: string;
  deployedDigest: string;
  runProbe: FrontendProbeExecutor;
}

function safeIdentifierPart(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "unknown"
  );
}

/** Build a bounded test id that joins browser, proxy, fixture, and CI rows. */
export function testIdForFrontendProbe(
  cell: FrontendMatrixCell,
  featureType: D5FeatureType,
  invocationId: string,
): string {
  const raw = [
    "fm",
    cell.frontend,
    cell.integration,
    cell.feature,
    featureType,
    invocationId,
  ]
    .map(safeIdentifierPart)
    .join("-");
  if (raw.length <= TEST_ID_MAX_LENGTH) return raw;
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 12);
  return `${raw.slice(0, TEST_ID_MAX_LENGTH - digest.length - 1)}-${digest}`;
}

/** Bind a clean probe to its cell, run and image, then check the evidence. */
function bindEvidence(
  cell: FrontendMatrixCell,
  probe: FrontendProbeResult,
  source: { runId: string; deployedDigest: string },
): FrontendProbeResult {
  if (
    probe.status !== "passed" ||
    !Object.hasOwn(EVIDENCE_REVISIONS, probe.featureType)
  )
    return probe;
  const observedAt = new Date().toISOString();
  const { functional } = probe;
  const bound: FrontendProbeResult = {
    ...probe,
    observedAt,
    ...(functional
      ? {
          functional: {
            ...functional,
            // Matrix probes never retry.
            attempts: 1,
            binding: {
              key: frontendEvidenceKey(cell.id, probe.featureType),
              observedAt,
              runId: source.runId,
              deployedDigest: source.deployedDigest,
              frontend: cell.frontend,
              revision: evidenceRevision({
                id: functional.canonicalId ?? "",
                assertionId: functional.assertionId ?? "",
              }),
            },
          },
        }
      : {}),
  };
  return {
    ...bound,
    ...verifiedProbeStatus(cell.id, bound, { frontend: cell.frontend }),
  };
}

/**
 * Create the cell-level executor. Every mapped sub-probe runs exactly once,
 * including siblings after a failure; retries belong only at infrastructure
 * setup boundaries outside this deterministic executor.
 */
export function createFrontendCellExecutor(
  options: FrontendCellExecutorOptions,
): FrontendCellExecutor {
  return async (cell) => {
    const startedAt = Date.now();
    const backendUrl = options.backendUrls[cell.integration];
    if (!backendUrl) {
      return {
        status: "failed",
        durationMs: Date.now() - startedAt,
        probes: [],
        errorClass: "backend-url-missing",
        error: `no approved backend URL for integration ${cell.integration}`,
      };
    }
    const url = urlForFrontendCell(cell, {
      angularBaseUrl: options.angularBaseUrl,
      integrationBaseUrl: backendUrl,
    });
    const probes: FrontendProbeResult[] = [];
    for (const featureType of cell.featureTypes) {
      const testId = testIdForFrontendProbe(
        cell,
        featureType,
        options.invocationId,
      );
      try {
        probes.push(
          bindEvidence(
            cell,
            await options.runProbe({
              cell,
              featureType,
              url,
              backendUrl,
              testId,
            }),
            options,
          ),
        );
      } catch {
        probes.push({
          featureType,
          status: "failed",
          durationMs: 0,
          testId,
          errorClass: "probe-executor-error",
          error: "probe executor threw before producing a result",
        });
      }
    }
    const failed = probes.filter((probe) => probe.status === "failed");
    return {
      status: frontendCellStatus(probes.map((probe) => probe.status)),
      durationMs: Date.now() - startedAt,
      probes,
      url,
      backendUrl,
      ...(failed.length > 0
        ? {
            errorClass: "sub-probe-failed",
            error: `${failed.length} of ${probes.length} deterministic probes failed`,
          }
        : {}),
    };
  };
}

interface HydrationPage {
  waitForFunction(
    expression: string,
    argument: undefined,
    options: { timeout: number },
  ): Promise<unknown>;
}

const ANGULAR_HYDRATION_EXPRESSION = `
  Boolean(document.querySelector('[ng-version]'))
`;

const REACT_HYDRATION_EXPRESSION = `
  (() => {
    const elements = document.querySelectorAll('html, body, body *');
    return Array.from(elements).some((element) =>
      Object.getOwnPropertyNames(element).some((key) => key.startsWith('__react'))
    );
  })()
`;

const VUE_HYDRATION_EXPRESSION = `
  Boolean(document.querySelector('#app')?.__vue_app__)
`;

/** Wait for the selected framework to hydrate its shell. */
export async function waitForFrameworkHydration(
  page: HydrationPage,
  frontend: RunnableFrontend,
  timeoutMs = DEFAULT_HYDRATION_TIMEOUT_MS,
): Promise<void> {
  await page.waitForFunction(
    frontend === "angular"
      ? ANGULAR_HYDRATION_EXPRESSION
      : frontend === "vue"
        ? VUE_HYDRATION_EXPRESSION
        : REACT_HYDRATION_EXPRESSION,
    undefined,
    { timeout: timeoutMs },
  );
}

function safeFailedRequest(requestUrl: string): string {
  try {
    const url = new URL(requestUrl);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "invalid-request-url";
  }
}

function sseDiagnostics(
  capture: SseCapture | undefined,
): Record<string, unknown> {
  if (!capture) return {};
  return {
    sseEventCount: capture.raw_event_count,
    sseChunkCount: capture.streamProfile.total_chunks,
    sseTtftMs: capture.streamProfile.ttft_ms,
    toolCallNames: capture.toolCalls,
  };
}

export interface PlaywrightProbeExecutorOptions {
  browser: Browser;
  scripts: ReadonlyMap<D5FeatureType, D5Script>;
  probeTimeoutMs?: number;
  hydrationTimeoutMs?: number;
}

/**
 * Create the Chromium probe used by merge-gating matrix shards. The browser is
 * shared, but every sub-probe receives a fresh isolated context and page.
 */
export function createPlaywrightProbeExecutor(
  options: PlaywrightProbeExecutorOptions,
): FrontendProbeExecutor {
  return async (input) => {
    const startedAt = Date.now();
    const script = options.scripts.get(input.featureType);
    if (!script) {
      return {
        featureType: input.featureType,
        status: "failed",
        durationMs: Date.now() - startedAt,
        testId: input.testId,
        errorClass: "probe-script-missing",
        error: `no deterministic script registered for ${input.featureType}`,
      };
    }

    const context = await options.browser.newContext({
      extraHTTPHeaders: {
        "X-AIMock-Strict": "true",
        "X-AIMock-Context": input.cell.integration,
        "X-Test-Id": input.testId,
        "X-Diag-Run-Id": input.testId,
        "X-Diag-Hops": "frontend-matrix",
      },
    });
    const page = await context.newPage();
    const requestFailures: string[] = [];
    let pageErrorCount = 0;
    page.on("pageerror", () => {
      pageErrorCount += 1;
    });
    page.on("requestfailed", (request) => {
      requestFailures.push(safeFailedRequest(request.url()));
    });

    const url = script.canonical
      ? publicProbeUrl(
          input.url,
          input.cell.frontend,
          input.cell.integration,
          process.env.SHOWCASE_PUBLIC_URL,
        )
      : input.url;
    let frame: Frame | undefined;
    const observePublic = script.canonical
      ? observePublicTransport(page, () => frame)
      : undefined;
    let stage = "initialization";
    let capture: SseCapture | undefined;
    let sseHandle: Awaited<ReturnType<typeof attachSseInterceptor>> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let runPromise: Promise<FrontendProbeResult> | undefined;
    try {
      const timedOut = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          void context.close();
          reject(new Error("frontend matrix probe timeout"));
        }, options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
      });
      const run = async (): Promise<FrontendProbeResult> => {
        if (!script.canonical) {
          await installBrowserContextShims(page);
          await installPrePaintFromEnv(page);
          sseHandle = await attachSseInterceptor(page);
        }

        stage = "navigation";
        const response = await page.goto(url, {
          waitUntil: "load",
          timeout: options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
        });
        if (response && !response.ok()) {
          throw new Error(`navigation returned HTTP ${response.status()}`);
        }

        stage = "hydration";
        if (script.canonical)
          frame = await publicSurface(
            page,
            url,
            input.url,
            options.hydrationTimeoutMs,
          );
        const surface = frame ?? page;
        await waitForFrameworkHydration(
          surface,
          input.cell.frontend,
          options.hydrationTimeoutMs,
        );

        if (frame)
          await frame.waitForSelector(
            '[data-testid="copilot-suggestions"] button',
            {
              timeout:
                options.hydrationTimeoutMs ?? DEFAULT_HYDRATION_TIMEOUT_MS,
            },
          );
        stage = "conversation";
        const conversation = await runConversation(
          surface,
          script.buildTurns({
            integrationSlug: input.cell.integration,
            featureType: input.featureType,
            baseUrl: input.backendUrl,
          }),
          script.canonical
            ? {
                executionMode: "public-pill",
                canonical: script.canonical,
                observePublic,
              }
            : {},
        );
        if (conversation.functional)
          conversation.functional.surface =
            url === input.url ? "direct" : "preview";
        if (conversation.failure_turn !== undefined) {
          const failureSummary = conversationFailureSummary(conversation.error);
          return {
            featureType: input.featureType,
            status: "failed",
            durationMs: Date.now() - startedAt,
            testId: input.testId,
            functional: conversation.functional,
            errorClass: "conversation-error",
            failureReason: failureSummary,
            error: `conversation failed on turn ${conversation.failure_turn} (${failureSummary})`,
            diagnostics: {
              frontend: input.cell.frontend,
              turnsCompleted: conversation.turns_completed,
              totalTurns: conversation.total_turns,
              pageErrorCount,
              requestFailureCount: requestFailures.length,
              failedRequests: requestFailures.slice(-10),
            },
          };
        }

        stage = "capture";
        if (sseHandle) capture = await sseHandle.stop();
        return {
          functional: conversation.functional,
          featureType: input.featureType,
          status: "passed",
          durationMs: Date.now() - startedAt,
          testId: input.testId,
          diagnostics: {
            frontend: input.cell.frontend,
            turnsCompleted: conversation.turns_completed,
            totalTurns: conversation.total_turns,
            pageErrorCount,
            requestFailureCount: requestFailures.length,
            failedRequests: requestFailures.slice(-10),
            ...sseDiagnostics(capture),
          },
        };
      };
      runPromise = run();
      return await Promise.race([runPromise, timedOut]);
    } catch {
      return {
        featureType: input.featureType,
        status: "failed",
        durationMs: Date.now() - startedAt,
        testId: input.testId,
        errorClass:
          stage === "navigation"
            ? "goto-error"
            : stage === "hydration"
              ? "hydration-error"
              : stage === "conversation"
                ? "conversation-error"
                : stage === "capture"
                  ? "capture-error"
                  : "infrastructure-error",
        error: `${stage} failed`,
        diagnostics: {
          frontend: input.cell.frontend,
          pageErrorCount,
          requestFailureCount: requestFailures.length,
          failedRequests: requestFailures.slice(-10),
          ...sseDiagnostics(capture),
        },
      };
    } finally {
      if (timeout) clearTimeout(timeout);
      // Closing a context interrupts Playwright calls, but Promise.race does
      // not cancel the losing `run()` promise. Wait for that interrupted task
      // to unwind before the shard starts its next cell; otherwise its
      // conversation loop can keep emitting diagnostics or touching shared
      // fixture/backend state after this probe has already returned.
      await runPromise?.catch(() => undefined);
      if (sseHandle && !sseHandle.consumed) {
        try {
          capture = await sseHandle.stop();
        } catch {
          // The primary result already records the stage that failed.
        }
      }
      await context.close().catch(() => undefined);
    }
  };
}
