import { installFixtureSessionAuth } from "./fixture-session-auth.js";
import type { ProbeBrowserPage } from "./fixture-session-auth.js";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type ProbeLogger = {
  warn(event: string, meta?: Record<string, unknown>): void;
};

/**
 * Prepare D4–D6 probe pages for fixture session authentication and LangGraph
 * thread cleanup. Call this before navigating so the session bootstrap can
 * use the auth route. The returned set tracks the exact thread IDs for cleanup.
 */
export async function captureProbeThreads(
  page: ProbeBrowserPage,
  testId: string,
): Promise<Set<string>> {
  const threadIds = new Set<string>();
  await page.route?.(
    /\/api\/copilotkit(?:-[a-z0-9-]+)?(?:\/agent\/[^/?]+\/run)?(?:\?.*)?$/,
    async (route, request) => {
      let postData: string | null = null;
      try {
        if (
          request.method() === "POST" &&
          /\/api\/copilotkit(?:-[a-z0-9-]+)?(?:\/agent\/[^/]+\/run)?$/.test(
            new URL(request.url()).pathname,
          )
        ) {
          const raw = request.postData();
          if (raw) {
            const requestBody = JSON.parse(raw) as Record<string, unknown>;
            const enveloped =
              requestBody.method === "agent/run" &&
              requestBody.body !== null &&
              typeof requestBody.body === "object";
            const input = enveloped
              ? (requestBody.body as Record<string, unknown>)
              : requestBody;
            if (
              typeof input.threadId === "string" &&
              UUID.test(input.threadId)
            ) {
              threadIds.add(input.threadId);
              const forwardedProps =
                input.forwardedProps && typeof input.forwardedProps === "object"
                  ? (input.forwardedProps as Record<string, unknown>)
                  : {};
              const threadMetadata =
                forwardedProps.threadMetadata &&
                typeof forwardedProps.threadMetadata === "object"
                  ? (forwardedProps.threadMetadata as Record<string, unknown>)
                  : {};
              const markedInput = {
                ...input,
                forwardedProps: {
                  ...forwardedProps,
                  threadMetadata: {
                    ...threadMetadata,
                    showcase_probe: true,
                    showcase_probe_id: testId,
                  },
                },
              };
              postData = JSON.stringify(
                enveloped ? { ...requestBody, body: markedInput } : markedInput,
              );
            }
          }
        }
      } catch {
        // Leave malformed or unrelated requests unchanged.
      }
      if (postData) {
        await route.continue({ postData });
      } else {
        await route.continue();
      }
    },
  );
  await installFixtureSessionAuth(page);
  return threadIds;
}

/** Release only the probe's own LangGraph threads after its full conversation. */
export async function cleanupProbeThreads(
  backendUrl: string,
  testId: string,
  threadIds: Set<string>,
  logger: ProbeLogger,
): Promise<void> {
  if (threadIds.size === 0) return;
  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    // Mirror of the deployment-side SHOWCASE_PROBE_TOKEN gate on
    // /api/probe-threads: present the shared token when the harness
    // environment provides one, keep the request unchanged otherwise.
    const probeToken = process.env.SHOWCASE_PROBE_TOKEN;
    if (probeToken) headers["x-probe-token"] = probeToken;
    const response = await fetch(`${backendUrl}/api/probe-threads`, {
      method: "POST",
      headers,
      body: JSON.stringify({ testId, threadIds: [...threadIds] }),
      signal: AbortSignal.timeout(5_000),
    });
    // Only the LangGraph services (python, fastapi, typescript) expose this
    // endpoint. Other integrations run the same shared probe and return 404.
    if (!response.ok && response.status !== 404) {
      logger.warn("probe.e2e.langgraph-cleanup-failed", {
        status: response.status,
      });
    }
  } catch (error) {
    logger.warn("probe.e2e.langgraph-cleanup-failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
