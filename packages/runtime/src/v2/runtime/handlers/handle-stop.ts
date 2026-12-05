import {
  HttpThreadClient,
  httpThreadError,
} from "../intelligence-platform/http-threads";
import type { CopilotRuntimeLike } from "../core/runtime";
import { isIntelligenceRuntime, resolveAgents } from "../core/runtime";
import { EventType } from "@ag-ui/client";
import { resolveIntelligenceUser } from "./shared/resolve-intelligence-user";
import { isHandlerResponse } from "./shared/json-response";
import { getPlatformErrorStatus } from "./shared/intelligence-utils";
import { resolveLocalThreadOwner } from "./shared/thread-access";

interface StopAgentParameters {
  request: Request;
  runtime: CopilotRuntimeLike;
  agentId: string;
  threadId: string;
}

/** Read `{ runId? }` from a stop request body; a 400 Response when the body is not a valid scope. */
async function parseStopScope(
  request: Request,
  httpTransport: boolean,
): Promise<{ runId?: string } | Response> {
  try {
    const raw = await request.text();
    const body: unknown = raw.trim() ? JSON.parse(raw) : {};
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return Response.json({ error: "Invalid stop request" }, { status: 400 });
    }
    // Only `runId` is allowed. A misspelt key must not fall through to a
    // thread-wide stop, because a stop cannot be undone.
    if (
      Object.keys(body).some(
        (key) =>
          key !== "runId" &&
          !(
            httpTransport &&
            key === "threadTransport" &&
            "threadTransport" in body &&
            body.threadTransport === "http"
          ),
      )
    ) {
      return Response.json({ error: "Invalid stop request" }, { status: 400 });
    }
    if (!("runId" in body)) return {};
    if (typeof body.runId !== "string" || !body.runId.trim()) {
      return Response.json({ error: "Invalid runId" }, { status: 400 });
    }
    return { runId: body.runId };
  } catch {
    return Response.json({ error: "Invalid stop request" }, { status: 400 });
  }
}

/** Stop an active run after applying the runtime's application identity policy. */
export async function handleStopAgent({
  runtime,
  request,
  agentId,
  threadId,
}: StopAgentParameters): Promise<Response> {
  try {
    // Parse the optional run scope for every runtime kind, from a clone so an
    // identity callback can still read the original body. No body or `{}`
    // keeps the thread-wide stop existing clients rely on.
    const scope = await parseStopScope(
      request.clone(),
      runtime.threadTransport === "http",
    );
    if (isHandlerResponse(scope)) return scope;
    const { runId } = scope;
    let stopThreadId = threadId;
    let ownerId: string | undefined;
    let httpClient: HttpThreadClient | undefined;
    if (!isIntelligenceRuntime(runtime)) {
      // A run on another identity's thread reports "no active run".
      const owner = await resolveLocalThreadOwner({
        runtime,
        request,
        operation: "stop",
      });
      if (isHandlerResponse(owner)) return owner;
      ownerId = owner;
    } else {
      const user = await resolveIntelligenceUser({ runtime, request });
      if (isHandlerResponse(user)) return user;
      try {
        const thread = await runtime.intelligence.getThread({
          threadId,
          userId: user.id,
        });
        if (!thread || typeof thread.id !== "string" || !thread.id.trim()) {
          return Response.json(
            { error: "Invalid thread response" },
            { status: 502 },
          );
        }
        if (thread.agentId !== undefined && thread.agentId !== agentId) {
          return Response.json(
            { error: "Thread access denied" },
            { status: 403 },
          );
        }
        stopThreadId = thread.id;
        if (runtime.threadTransport === "http")
          httpClient = new HttpThreadClient(
            runtime.intelligence,
            thread.id,
            user.id,
            agentId,
          );
      } catch (error) {
        const status = getPlatformErrorStatus(error);
        return Response.json(
          { error: "Thread access denied" },
          { status: status && status >= 400 && status < 500 ? status : 502 },
        );
      }
    }
    const agents = await resolveAgents(runtime.agents, request);

    if (!agents[agentId]) {
      return new Response(
        JSON.stringify({
          error: "Agent not found",
          message: `Agent '${agentId}' does not exist`,
        }),
        {
          status: 404,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    let stopped: boolean | undefined;
    if (httpClient) {
      try {
        const target =
          runId ??
          (
            await httpClient.replay(
              {
                streamMode: "connect",
                runHistory: { version: 1, limit: 1 },
                limit: 1,
              },
              request.signal,
            )
          ).activeRunId;
        stopped = target
          ? await httpClient.stop(target, true, request.signal)
          : false;
      } catch (error) {
        return httpThreadError(error);
      }
    } else
      stopped = await runtime.runner.stop({
        threadId: stopThreadId,
        ...(runId === undefined ? {} : { runId }),
        ...(ownerId === undefined ? {} : { ownerId }),
      });

    if (!stopped) {
      return new Response(
        JSON.stringify({
          stopped: false,
          message:
            runId === undefined
              ? `No active run for thread '${threadId}'.`
              : `Run '${runId}' is not the active run for thread '${threadId}'.`,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    return new Response(
      JSON.stringify({
        stopped: true,
        interrupt: {
          type: EventType.RUN_ERROR,
          message: "Run stopped by user",
          code: "STOPPED",
        },
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    console.error("Error stopping agent run:", error);

    return new Response(
      JSON.stringify({
        error: "Failed to stop agent",
        message: error instanceof Error ? error.message : "Unknown error",
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
}
