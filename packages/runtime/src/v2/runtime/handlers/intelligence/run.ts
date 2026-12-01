import type {
  AbstractAgent,
  BaseEvent,
  Message,
  RunAgentInput,
} from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import type { CopilotIntelligenceRuntimeLike } from "../../core/runtime";
import { generateThreadNameForNewThread } from "./thread-names";
import { logger } from "@copilotkit/shared";
import { telemetry } from "../../telemetry";
import { resolveIntelligenceUser } from "../shared/resolve-intelligence-user";
import { isHandlerResponse } from "../shared/json-response";
import type { AgentRunnerRunRequest } from "../../runner/agent-runner";
import type { Observable } from "rxjs";
import { getRuntimeErrorReporter } from "../../core/runtime-error-reporter";
import type { RuntimeErrorPhase } from "../../core/runtime-error-reporter";
import {
  resolveLearningContainerId,
  resolveLearningContainerSelector,
} from "../../core/learning";
import { getPlatformErrorStatus } from "../shared/intelligence-utils";
import { startThreadLockHeartbeat } from "../../intelligence-platform/thread-lock-heartbeat";
import { normalizeAnalyticsContext } from "../../intelligence-platform/analytics-context";
import type { ThreadSummary } from "../../intelligence-platform";

/** Restore streamed reasoning at its original position around the submitted, editable messages. */
function restoreHiddenReasoning(
  stored: Message[],
  submitted: Message[],
  deleted: unknown[],
): Message[] {
  const supplied = new Set(submitted.map((message) => message.id));
  const excluded = new Set(deleted);
  const following = new Map<string, Message[]>();
  const restored: Message[] = [];
  let group = restored;
  for (const message of stored) {
    if (supplied.has(message.id)) {
      group = [];
      following.set(message.id, group);
    } else if (message.role === "reasoning" && !excluded.has(message.id)) {
      group.push(message);
    }
  }
  for (const message of submitted) {
    restored.push(message);
    for (const hidden of following.get(message.id) ?? []) restored.push(hidden);
  }
  return restored;
}

/**
 * Builds browser-facing realtime connection metadata owned by the runtime.
 */
function buildRealtimeConnectionInfo(params: {
  clientUrl: string;
  threadId: string;
}): { clientUrl: string; topic: string } {
  return {
    clientUrl: params.clientUrl,
    topic: `thread:${params.threadId}`,
  };
}

interface RunnerStartupBoundary {
  events: Observable<BaseEvent>;
  startup: Promise<void>;
}

interface RunnerWithStartupBoundary {
  runWithStartupBoundary(request: AgentRunnerRunRequest): RunnerStartupBoundary;
}

function hasRunnerStartupBoundary(
  runner: CopilotIntelligenceRuntimeLike["runner"],
): runner is CopilotIntelligenceRuntimeLike["runner"] &
  RunnerWithStartupBoundary {
  const candidate = runner as { runWithStartupBoundary?: unknown };

  return (
    typeof candidate.runWithStartupBoundary === "function" &&
    (Object.prototype.hasOwnProperty.call(runner, "runWithStartupBoundary") ||
      Object.prototype.hasOwnProperty.call(runner, "threads"))
  );
}

interface HandleIntelligenceRunParams {
  runtime: CopilotIntelligenceRuntimeLike;
  request: Request;
  agentId: string;
  agent: AbstractAgent;
  input: RunAgentInput;
  /**
   * The app's analytics context, already taken off `input.forwardedProps` by
   * `takeAnalyticsContext`. Sent on the lock request only.
   */
  analyticsContext?: unknown;
  startTime?: number;
}

export async function handleIntelligenceRun({
  runtime,
  request,
  agentId,
  agent,
  input,
  analyticsContext: forwardedAnalyticsContext,
  startTime,
}: HandleIntelligenceRunParams): Promise<Response> {
  const runtimeTelemetry = runtime.telemetry ?? telemetry;

  if (!runtime.intelligence) {
    return Response.json(
      {
        error: "Intelligence not configured",
        message: "Intelligence mode requires a CopilotKitIntelligence",
      },
      { status: 500 },
    );
  }

  const user = await resolveIntelligenceUser({ runtime, request });
  if (isHandlerResponse(user)) {
    return user;
  }
  const userId = user.id;

  const proxyRequest = (
    input.forwardedProps as Record<string, unknown> | undefined
  )?.__proxiedMCPRequest;
  const isDirectResourceRead =
    input.forwardedProps?.__copilotkitMcpResourceReadOnly === true &&
    proxyRequest &&
    typeof proxyRequest === "object" &&
    (proxyRequest as { method?: unknown }).method === "resources/read";

  // CopilotKit core sends one request ID across a request's follow-up runs
  // and resumes. Older clients send none, and the platform then uses the run ID.
  const forwardedRequestId = input.forwardedProps?.__copilotkitRequestId;
  const requestId =
    typeof forwardedRequestId === "string" && forwardedRequestId.length > 0
      ? forwardedRequestId
      : undefined;

  // An app's analytics context labels the run in Intelligence. A missing or
  // malformed one is left off the lock request and never fails the run.
  const analyticsContext = normalizeAnalyticsContext(forwardedAnalyticsContext);

  let learningContainerId: string | undefined;
  try {
    const selector = runtime.intelligence.ɵgetLearningContainerId?.();
    learningContainerId = selector
      ? await resolveLearningContainerSelector(selector, {
          surface: "web",
          user,
          agentId,
          input,
        })
      : await resolveLearningContainerId(runtime.learning, {
          surface: "web",
          request,
          threadId: input.threadId,
          runId: input.runId,
          agentId,
          userId,
        });
  } catch (error) {
    logger.error("Failed to resolve Learning Container:", error);
    return Response.json(
      { error: "Failed to resolve Learning Container" },
      { status: 500 },
    );
  }

  let thread: ThreadSummary;
  try {
    const initialized = await runtime.intelligence.getOrCreateThread({
      threadId: input.threadId,
      userId,
      agentId,
      ...(learningContainerId !== undefined ? { learningContainerId } : {}),
    });
    thread = initialized.thread;
    const { created } = initialized;

    if (created && runtime.generateThreadNames && !thread.name?.trim()) {
      void generateThreadNameForNewThread({
        runtime,
        agentId,
        sourceInput: input,
        thread,
        userId,
      }).catch((nameError) => {
        logger.error("Failed to generate thread name:", nameError);
      });
    }
  } catch (error) {
    logger.error("Failed to get or create thread:", error);
    const platformStatus = getPlatformErrorStatus(error);
    return Response.json(
      {
        error: "Failed to initialize thread",
      },
      {
        status:
          platformStatus !== undefined &&
          platformStatus >= 400 &&
          platformStatus < 500
            ? platformStatus
            : 502,
      },
    );
  }

  // MCP App resources are presentation data. Initialize the thread through the
  // usual path, then fetch without claiming its mutation lock so an approval
  // can continue while the resource server is still answering.
  if (isDirectResourceRead) {
    try {
      if (thread.agentId && thread.agentId !== agentId) {
        return Response.json(
          { error: "Thread belongs to another agent" },
          { status: 403 },
        );
      }
      agent.threadId = thread.id;
      const run = await agent.runAgent({
        runId: input.runId,
        tools: input.tools,
        context: input.context,
        forwardedProps: input.forwardedProps,
      });
      return Response.json({
        kind: "mcp-resource-read",
        threadId: thread.id,
        runId: input.runId,
        result: run.result ?? null,
      });
    } catch (error) {
      logger.error("MCP resource read failed:", error);
      const status = getPlatformErrorStatus(error);
      return Response.json(
        { error: "MCP resource read failed" },
        { status: status && status >= 400 && status < 500 ? status : 502 },
      );
    }
  }

  let canonicalThreadId = input.threadId;
  let canonicalRunId = input.runId;
  let joinToken: string | undefined;
  let backendThreadId: string | undefined;
  let lockTtlSeconds: number | undefined;
  let lockRequestedAt = 0;
  try {
    // The platform starts the lock's TTL when it handles the request, so time
    // the lifetime from the send rather than from the response.
    lockRequestedAt = Date.now();
    const lockResult = await runtime.intelligence.ɵacquireThreadLock({
      supportsBackendThreadId: true,
      threadId: input.threadId,
      runId: input.runId,
      userId,
      agentId,
      ...(learningContainerId !== undefined ? { learningContainerId } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
      ...(analyticsContext !== undefined ? { analyticsContext } : {}),
      ...(runtime.lockKeyPrefix !== undefined
        ? { lockKeyPrefix: runtime.lockKeyPrefix }
        : {}),
      ttlSeconds: runtime.lockTtlSeconds,
    });
    canonicalThreadId = lockResult.threadId;
    canonicalRunId = lockResult.runId;
    joinToken = lockResult.joinToken;
    backendThreadId = lockResult.backendThreadId;
    lockTtlSeconds = lockResult.ttlSeconds;
  } catch (error) {
    logger.error("Thread lock denied:", error);
    const platformStatus = getPlatformErrorStatus(error);
    return Response.json(
      {
        error: "Thread lock denied",
      },
      {
        status: platformStatus === 409 ? 409 : 502,
      },
    );
  }

  const cleanupLock = (reason: string): Promise<void> =>
    runtime.intelligence
      .ɵcleanupThreadLock({
        threadId: canonicalThreadId || input.threadId,
        runId: canonicalRunId || input.runId,
      })
      .catch((cleanupError) => {
        logger.error(
          { err: cleanupError, reason },
          "Failed to cleanup thread lock",
        );
      });

  if (!canonicalThreadId || !canonicalRunId || !joinToken) {
    await cleanupLock("malformed-lock-response");
    return Response.json(
      {
        error: "Run connection credentials not available",
        message:
          "Intelligence platform did not return canonical threadId, runId, and joinToken",
      },
      { status: 502 },
    );
  }

  let canonicalInput: RunAgentInput = {
    ...input,
    threadId: canonicalThreadId,
    runId: canonicalRunId,
  };

  let persistedInputMessages: Message[] | undefined;
  if (Array.isArray(input.messages)) {
    try {
      const { __copilotkitRunHistory: history, ...forwardedProps } =
        input.forwardedProps ?? {};
      let historicMessageIds: Set<string>;
      if (
        history?.version === 1 &&
        (history.fromMessageId === null ||
          typeof history.fromMessageId === "string")
      ) {
        // Page reads keep older messages out of the browser. Restore only the
        // unseen prefix: the submitted portion can contain edits or removals.
        const platform = runtime.intelligence;
        const stored = await platform.ɵgetThreadModelMessages(
          canonicalThreadId,
          userId,
        );
        historicMessageIds = new Set(stored.map((message) => message.id));
        const supplied = new Set(input.messages.map((message) => message.id));
        // A state-only page carries the last message of its hidden prefix.
        const deleted = history.deletedReasoningIds;
        const inclusive =
          history.fromMessageId === null &&
          Object.hasOwn(history, "prefixThroughMessageId");
        const boundary = inclusive
          ? history.prefixThroughMessageId
          : history.fromMessageId;
        let prefixLength = stored.findIndex(
          (message) => message.id === boundary,
        );
        if (
          boundary === null &&
          (inclusive || Array.isArray(deleted) || !stored.length)
        )
          prefixLength = 0;
        else if (inclusive && prefixLength >= 0) prefixLength++;
        if (prefixLength < 0) {
          await cleanupLock("stale-run-history");
          return Response.json(
            {
              error:
                "Thread history changed. Reload the thread before sending.",
            },
            { status: 412 },
          );
        }
        const prefix = stored
          .slice(0, prefixLength)
          .filter(
            (message) =>
              message.role !== "activity" && !supplied.has(message.id),
          );
        canonicalInput = {
          ...canonicalInput,
          messages: Array.isArray(deleted)
            ? restoreHiddenReasoning(stored, input.messages, deleted)
            : [...prefix, ...input.messages],
          forwardedProps,
        };
        agent.setMessages(canonicalInput.messages);
      } else {
        historicMessageIds = new Set(
          await runtime.intelligence.ɵgetThreadMessageIds({
            threadId: canonicalThreadId,
            userId,
          }),
        );
      }
      persistedInputMessages = input.messages.filter(
        (message) => !historicMessageIds.has(message.id),
      );
    } catch (error) {
      logger.error("Thread history lookup failed:", error);
      await cleanupLock("thread-history-lookup-failed");
      return Response.json(
        {
          error: "Thread history lookup failed",
        },
        { status: 502 },
      );
    }
  }

  runtimeTelemetry.capture("oss.runtime.agent_execution_stream_started", {});

  // Keep the thread lock alive while the run executes. Transient renewal
  // failures are retried within the lock's remaining TTL; only a lost lock
  // (or running out of time) aborts the run.
  const heartbeat = startThreadLockHeartbeat({
    renew: (signal) =>
      runtime.intelligence.ɵrenewThreadLock({
        threadId: canonicalThreadId,
        runId: canonicalRunId,
        ttlSeconds: runtime.lockTtlSeconds,
        ...(runtime.lockKeyPrefix !== undefined
          ? { lockKeyPrefix: runtime.lockKeyPrefix }
          : {}),
        signal,
      }),
    intervalMs: runtime.lockHeartbeatIntervalSeconds * 1_000,
    fallbackTtlSeconds: runtime.lockTtlSeconds,
    // The acquire round trip and the history lookup above both run between
    // the lock request and now, so pass the lifetime the platform set minus
    // the time already spent.
    initialTtlSeconds:
      lockTtlSeconds === undefined
        ? undefined
        : lockTtlSeconds - (Date.now() - lockRequestedAt) / 1_000,
    onLost: (err) => {
      logger.error("Failed to renew thread lock:", err);
      try {
        agent.abortRun();
      } catch (abortError) {
        logger.error(
          "Failed to abort agent after lock renewal failure:",
          abortError,
        );
      }
    },
  });

  const clearHeartbeat = () => {
    heartbeat.stop();
  };

  const runStarted = { current: false };
  let immediateStartupErrorMessage: string | undefined;

  // The runner sends the run's events to Intelligence, whose gateway checks
  // this lock each time it stores a batch and releases it when it stores the
  // run's terminal event. Release it here only once the runner's stream has
  // ended, after the runner delivered the run's last events or failed to for
  // good. A RUN_ERROR reaches this handler before the runner has sent it, so
  // releasing then got the runner's next batch refused. The release is a
  // compare-and-delete by run ID: a second one, or one after the gateway's,
  // changes nothing and never frees a lock a newer run holds.
  let lockRelease: Promise<void> | undefined;
  const releaseLock = (reason: string): Promise<void> => {
    clearHeartbeat();
    lockRelease ??= cleanupLock(reason);
    return lockRelease;
  };

  const runRequest: AgentRunnerRunRequest = {
    threadId: canonicalThreadId,
    ...(backendThreadId === undefined ? {} : { backendThreadId }),
    agent,
    input: canonicalInput,
    ...(persistedInputMessages !== undefined ? { persistedInputMessages } : {}),
    // A stop made by this runtime (its stop route, a server-side caller) never
    // passes through Intelligence, which would count the run as finished.
    recordStop: (signal) =>
      runtime.intelligence.ɵrecordRunStop({
        threadId: canonicalThreadId,
        runId: canonicalRunId,
        userId,
        agentId,
        signal,
      }),
  };

  const runtimeErrorReporter = getRuntimeErrorReporter(runtime);
  let agentErrorReported = false;
  const reportAgentError = (error: unknown, phase: RuntimeErrorPhase) => {
    if (agentErrorReported) return;
    agentErrorReported = true;
    // Analytics describes the outcome; only the application-owned reporter
    // receives diagnostics that may contain customer or upstream content.
    runtimeTelemetry.capture("oss.runtime.agent_execution_stream_errored", {
      error: "AGENT_EXECUTION_FAILED",
    });
    runtimeErrorReporter?.report({
      request,
      error,
      operation: "agent.run",
      agentId,
      threadId: canonicalThreadId,
      runId: canonicalRunId,
      phase,
      startTime,
    });
  };

  try {
    const runStart = hasRunnerStartupBoundary(runtime.runner)
      ? runtime.runner.runWithStartupBoundary(runRequest)
      : {
          events: runtime.runner.run(runRequest),
          startup: Promise.resolve(),
        };

    runStart.events.subscribe({
      next: (event: BaseEvent) => {
        if (event.type === EventType.RUN_STARTED) {
          runStarted.current = true;
        }
        if (event.type === EventType.RUN_ERROR) {
          const message =
            "message" in event && typeof event.message === "string"
              ? event.message
              : "Runner failed before the run started";
          reportAgentError(
            new Error(message),
            runStarted.current
              ? "intelligence.subscription"
              : "intelligence.startup",
          );
          // The runner may still be sending this error and the events before
          // it, so the lock stays held until its stream ends.
          if (!runStarted.current) {
            immediateStartupErrorMessage = message;
          }
        }
      },
      error: (error) => {
        reportAgentError(
          error,
          runStarted.current
            ? "intelligence.subscription"
            : "intelligence.startup",
        );
        if (!runStarted.current) {
          immediateStartupErrorMessage =
            error instanceof Error ? error.message : String(error);
        }
        // The runner gave up delivering the run's events.
        void releaseLock(
          runStarted.current ? "runner-error" : "runner-start-error",
        );
        logger.error("Error running agent:", error);
      },
      complete: () => {
        // The runner has delivered the run's last events.
        void releaseLock("run-ended");
        // Preserve the existing completion count even when the stream contains
        // RUN_ERROR. Failure reporting is separate and carries only a safe code.
        runtimeTelemetry.capture(
          "oss.runtime.agent_execution_stream_ended",
          {},
        );
      },
    });

    await runStart.startup;
  } catch (error) {
    reportAgentError(error, "intelligence.startup");
    await releaseLock("runner-start-threw");
    logger.error("Error starting agent runner:", error);
    return Response.json(
      {
        error: "Failed to start runner",
        message: error instanceof Error ? error.message : String(error),
      },
      { status: 502 },
    );
  }

  if (immediateStartupErrorMessage) {
    // A run that failed before it started has nothing left to send, and this
    // request gives it up.
    await releaseLock("runner-start-failed");
    return Response.json(
      {
        error: "Failed to start runner",
        message: immediateStartupErrorMessage,
      },
      { status: 502 },
    );
  }

  // IntelligenceAgentRunner resolves this boundary after Phoenix channel join.
  // Other runner implementations fall back to construction/subscription errors.
  return Response.json(
    {
      threadId: canonicalThreadId,
      runId: canonicalRunId,
      joinToken,
      runHistoryVersion: 1,
      realtime: buildRealtimeConnectionInfo({
        clientUrl: runtime.intelligence.ɵgetClientWsUrl(),
        threadId: canonicalThreadId,
      }),
    },
    {
      headers: { "Cache-Control": "no-cache" },
    },
  );
}
