import type { AbstractAgent, BaseEvent, RunAgentInput } from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import { concat, defer, of } from "rxjs";
import type { Observable } from "rxjs";
import { isThreadAccessDeniedError } from "../../runner/agent-runner";
import { threadAccessDeniedResponse } from "../shared/thread-access";
import type { ResolvedDebugConfig, ModelHostClass } from "@copilotkit/shared";
import { getRuntimeLogger } from "../../core/logger";
import type { CopilotKitRuntimeLogger } from "../../core/logger";
import type { CopilotKitRuntimeLike } from "../../core/runtime";
import { getRuntimeErrorReporter } from "../../core/runtime-error-reporter";
import { createSseEventResponse } from "../shared/sse-response";

interface HandleSseRunParams {
  runtime: CopilotKitRuntimeLike;
  request: Request;
  agent: AbstractAgent;
  input: RunAgentInput;
  agentId: string;
  debug?: ResolvedDebugConfig;
  /** Pre-created debug logger, so a request does not create its own. */
  debugLogger?: CopilotKitRuntimeLogger;
  startTime?: number;
  /** Identity the run acts as; the runner records it as the thread owner. */
  ownerId?: string;
}

export function handleSseRun({
  runtime,
  request,
  agent,
  input,
  agentId,
  debug,
  debugLogger,
  startTime,
  ownerId,
}: HandleSseRunParams): Response {
  const logger = getRuntimeLogger(runtime);
  // Start the run before the stream opens. When another identity claimed the
  // thread after the handler's owner check, the runner refuses at once, and
  // that refusal becomes the same HTTP error as the check's, not a streamed
  // agent failure. Any other start error still reaches the client as a
  // RUN_ERROR on the stream, as before.
  let started: Observable<BaseEvent> | undefined;
  let startError: unknown;
  try {
    // Like Intelligence, a renderer-only read goes through the configured
    // request agent and its MCP middleware without taking the active turn's
    // mutation lock. handleRunAgent already checked thread ownership.
    const { forwardedProps, runId, threadId, tools, context } = input;
    const resourceRead =
      forwardedProps?.__copilotkitMcpResourceReadOnly === true &&
      forwardedProps?.__proxiedMCPRequest?.method === "resources/read";
    started = resourceRead
      ? concat(
          of({ type: EventType.RUN_STARTED, threadId, runId }),
          defer(async () => {
            const { result } = await agent.runAgent({
              runId,
              tools,
              context,
              forwardedProps,
            });
            return { type: EventType.RUN_FINISHED, threadId, runId, result };
          }),
        )
      : runtime.runner.run({
          threadId: input.threadId,
          agent,
          input,
          ...(ownerId === undefined ? {} : { ownerId }),
        });
  } catch (error) {
    if (isThreadAccessDeniedError(error)) {
      logger.warn(
        "[CopilotKit] Run refused: the thread belongs to another identity.",
      );
      return threadAccessDeniedResponse();
    }
    startError = error;
  }

  return createSseEventResponse({
    request,
    debugEventBus: runtime.debugEventBus,
    agentId,
    debug,
    debugLogger,
    logger,
    runtimeErrorReporter: getRuntimeErrorReporter(runtime),
    startTime,
    telemetry: runtime.telemetry,
    keepAliveIntervalSeconds: runtime.sseKeepAliveIntervalSeconds,
    // Read structurally rather than via `instanceof BuiltInAgent`, which would
    // pull the agent module into this handler. Any agent can opt in by
    // exposing the same property.
    executionSeed: {
      llmHostClass:
        (agent as { modelHostClass?: ModelHostClass }).modelHostClass ??
        "unknown",
    },
    observableFactory: () => {
      if (started === undefined) throw startError;
      return started;
    },
  });
}
