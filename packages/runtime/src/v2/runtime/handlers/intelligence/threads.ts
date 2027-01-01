import type {
  CopilotIntelligenceRuntimeLike,
  CopilotRuntimeLike,
} from "../../core/runtime";
import { isIntelligenceRuntime } from "../../core/runtime";
import { logger } from "@copilotkit/shared";
import { errorResponse, isHandlerResponse } from "../shared/json-response";
import {
  getPlatformErrorStatus,
  isValidIdentifier,
} from "../shared/intelligence-utils";
import { resolveIntelligenceUser } from "../shared/resolve-intelligence-user";
import { platformErrorResponse } from "../shared/platform-error";
import { supportsLocalThreadEndpoints } from "../../runner/agent-runner";
import { resolveLocalThreadOwner } from "../shared/thread-access";

interface ThreadsHandlerParams {
  runtime: CopilotRuntimeLike;
  request: Request;
}

interface ThreadMutationParams extends ThreadsHandlerParams {
  threadId: string;
}

interface ThreadMutationContext {
  userId: string;
  agentId: string;
  body: Record<string, unknown>;
}

async function parseJsonBody(
  request: Request,
): Promise<Record<string, unknown> | Response> {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch (error) {
    logger.error({ err: error }, "Malformed JSON in request body");
    return errorResponse("Invalid request body", 400);
  }
}

function requireIntelligenceRuntime(
  runtime: CopilotRuntimeLike,
): CopilotIntelligenceRuntimeLike | Response {
  if (!isIntelligenceRuntime(runtime)) {
    return errorResponse(
      "Missing CopilotKitIntelligence configuration. Thread operations require a CopilotKitIntelligence instance to be provided in CopilotRuntime options.",
      422,
    );
  }

  return runtime;
}

async function resolveThreadMutationContext(
  runtime: CopilotIntelligenceRuntimeLike,
  request: Request,
): Promise<ThreadMutationContext | Response> {
  const body = await parseJsonBody(request);
  if (isHandlerResponse(body)) return body;

  const user = await resolveIntelligenceUser({ runtime, request });
  if (isHandlerResponse(user)) return user;

  const agentId = body.agentId;
  if (!isValidIdentifier(agentId)) {
    return errorResponse("Valid agentId is required", 400);
  }

  return {
    body,
    userId: user.id,
    agentId,
  };
}

/**
 * The platform's `_inspect` events and state endpoints are scoped by the
 * project key only. Before calling them, confirm the thread is visible to the
 * resolved user through the user-scoped thread lookup, and return its
 * canonical id for the read, so the check and the read name the same thread.
 *
 * Returns the error Response instead when the lookup refuses: the platform's
 * 4xx for a thread the user cannot see (an expected denial, logged as a
 * warning), 502 for a malformed lookup result, and the mapped platform error
 * for anything else (logged as an error).
 */
async function requireUserThread(
  runtime: CopilotIntelligenceRuntimeLike,
  threadId: string,
  userId: string,
  failure: string,
): Promise<{ threadId: string } | Response> {
  let thread: Awaited<ReturnType<typeof runtime.intelligence.getThread>>;
  try {
    thread = await runtime.intelligence.getThread({ threadId, userId });
  } catch (error) {
    const status = getPlatformErrorStatus(error);
    if (
      status !== undefined &&
      status >= 400 &&
      status < 500 &&
      status !== 401
    ) {
      logger.warn({ threadId, status }, "Thread not visible to the user");
    } else {
      logger.error({ err: error, threadId }, "Error resolving thread");
    }
    return platformErrorResponse(error, failure);
  }
  if (!thread || typeof thread.id !== "string" || !thread.id.trim()) {
    logger.error({ threadId }, "Invalid thread response from getThread");
    return errorResponse("Invalid thread response", 502);
  }
  return { threadId: thread.id };
}

/**
 * Reads the optional `limit` of a thread list request. A missing or empty
 * value means no limit. Any other value must be a whole number of zero or
 * more, written as plain digits; anything else is a 400.
 *
 * The platform client sends `limit` on as a query string, so without this
 * check `?limit=abc` reached the platform as `limit=NaN`. The platform
 * rejected it and this handler answered 500 for what is a client error.
 *
 * `0` is accepted and forwarded as is: the platform clamps it to 1, and
 * `useThreads({ limit: 0 })` relies on that today.
 */
function parseListThreadsLimit(
  raw: string | null,
): number | undefined | Response {
  if (raw === null || raw === "") return undefined;
  const limit = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(limit)) {
    return errorResponse(
      "limit query param must be a non-negative integer",
      400,
    );
  }
  return limit;
}

export async function handleListThreads({
  runtime,
  request,
}: ThreadsHandlerParams): Promise<Response> {
  // CopilotKit Intelligence path
  if (isIntelligenceRuntime(runtime)) {
    try {
      const url = new URL(request.url);
      const agentId = url.searchParams.get("agentId");
      const includeArchived =
        url.searchParams.get("includeArchived") === "true";
      const limitParam = url.searchParams.get("limit");
      const cursor = url.searchParams.get("cursor");
      const user = await resolveIntelligenceUser({ runtime, request });
      if (isHandlerResponse(user)) return user;

      if (!isValidIdentifier(agentId)) {
        return errorResponse("Valid agentId query param is required", 400);
      }

      const limit = parseListThreadsLimit(limitParam);
      if (isHandlerResponse(limit)) return limit;

      const data = await runtime.intelligence.listThreads({
        userId: user.id,
        agentId,
        ...(includeArchived ? { includeArchived: true } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      });

      return Response.json(data);
    } catch (error) {
      logger.error({ err: error }, "Error listing threads");
      return errorResponse("Failed to list threads", 500);
    }
  }

  // Local in-memory fallback — useful for local development without Intelligence
  if (supportsLocalThreadEndpoints(runtime.runner)) {
    const ownerId = await resolveLocalThreadOwner({
      runtime,
      request,
      operation: "list",
    });
    if (isHandlerResponse(ownerId)) return ownerId;
    try {
      const url = new URL(request.url);
      const agentId = url.searchParams.get("agentId");
      let threads = runtime.runner.listThreads({ ownerId });
      if (agentId) {
        threads = threads.filter((t) => t.agentId === agentId);
      }
      return Response.json({ threads, nextCursor: null });
    } catch (error) {
      logger.error({ err: error }, "Error listing threads");
      return errorResponse("Failed to list threads", 500);
    }
  }

  return errorResponse(
    "Missing CopilotKitIntelligence configuration. Thread operations require a CopilotKitIntelligence instance to be provided in CopilotRuntime options.",
    422,
  );
}

/**
 * Clears the caller's in-memory thread history for the local-dev fallback.
 *
 * The local-dev fallback exposes this so consumers (e.g. the demo's Clear
 * button) can wipe in-memory thread history without restarting the runtime.
 * Only the caller's own threads are cleared, and a thread whose run is
 * still active is kept. Without `identifyUser`, the access policy refuses it
 * unless `threads: { access: "open" }` is set.
 * Intentionally a no-op when CopilotKit Intelligence is configured: real
 * thread history lives in the database and must not be wiped by a
 * client-side page load.
 */
export async function handleClearThreads({
  runtime,
  request,
}: ThreadsHandlerParams): Promise<Response> {
  if (supportsLocalThreadEndpoints(runtime.runner)) {
    const ownerId = await resolveLocalThreadOwner({
      runtime,
      request,
      operation: "clear",
    });
    if (isHandlerResponse(ownerId)) return ownerId;
    try {
      runtime.runner.clearThreads({ ownerId });
    } catch (error) {
      logger.error({ err: error }, "Error clearing threads");
      return errorResponse("Failed to clear threads", 500);
    }
  }
  return new Response(null, { status: 204 });
}

export async function handleUpdateThread({
  runtime,
  request,
  threadId,
}: ThreadMutationParams): Promise<Response> {
  const intelligenceRuntime = requireIntelligenceRuntime(runtime);
  if (isHandlerResponse(intelligenceRuntime)) {
    return intelligenceRuntime;
  }

  try {
    const mutation = await resolveThreadMutationContext(
      intelligenceRuntime,
      request,
    );
    if (isHandlerResponse(mutation)) return mutation;

    // The public SDK accepts trusted updates; browser fields must be allowlisted.
    const updates: Record<string, unknown> = {};
    for (const key of ["name", "archived"]) {
      if (Object.prototype.hasOwnProperty.call(mutation.body, key)) {
        updates[key] = mutation.body[key];
      }
    }

    const thread = await intelligenceRuntime.intelligence.updateThread({
      threadId,
      userId: mutation.userId,
      agentId: mutation.agentId,
      updates,
    });

    return Response.json(thread);
  } catch (error) {
    logger.error({ err: error, threadId }, "Error updating thread");
    return errorResponse("Failed to update thread", 500);
  }
}

export async function handleSubscribeToThreads({
  runtime,
  request,
}: ThreadsHandlerParams): Promise<Response> {
  const intelligenceRuntime = requireIntelligenceRuntime(runtime);
  if (isHandlerResponse(intelligenceRuntime)) {
    return intelligenceRuntime;
  }

  try {
    const user = await resolveIntelligenceUser({
      runtime: intelligenceRuntime,
      request,
    });
    if (isHandlerResponse(user)) return user;

    const credentials =
      await intelligenceRuntime.intelligence.ɵsubscribeToThreads({
        userId: user.id,
      });

    return Response.json({ joinToken: credentials.joinToken });
  } catch (error) {
    logger.error({ err: error }, "Error subscribing to threads");
    return errorResponse("Failed to subscribe to threads", 500);
  }
}

export async function handleArchiveThread({
  runtime,
  request,
  threadId,
}: ThreadMutationParams): Promise<Response> {
  const intelligenceRuntime = requireIntelligenceRuntime(runtime);
  if (isHandlerResponse(intelligenceRuntime)) {
    return intelligenceRuntime;
  }

  try {
    const mutation = await resolveThreadMutationContext(
      intelligenceRuntime,
      request,
    );
    if (isHandlerResponse(mutation)) return mutation;

    await intelligenceRuntime.intelligence.archiveThread({
      threadId,
      userId: mutation.userId,
      agentId: mutation.agentId,
    });

    return Response.json({ threadId, archived: true });
  } catch (error) {
    logger.error({ err: error, threadId }, "Error archiving thread");
    return errorResponse("Failed to archive thread", 500);
  }
}

export async function handleDeleteThread({
  runtime,
  request,
  threadId,
}: ThreadMutationParams): Promise<Response> {
  const intelligenceRuntime = requireIntelligenceRuntime(runtime);
  if (isHandlerResponse(intelligenceRuntime)) {
    return intelligenceRuntime;
  }

  try {
    const mutation = await resolveThreadMutationContext(
      intelligenceRuntime,
      request,
    );
    if (isHandlerResponse(mutation)) return mutation;

    await intelligenceRuntime.intelligence.deleteThread({
      threadId,
      userId: mutation.userId,
      agentId: mutation.agentId,
    });

    return Response.json({ threadId, deleted: true });
  } catch (error) {
    logger.error({ err: error, threadId }, "Error deleting thread");
    return errorResponse("Failed to delete thread", 500);
  }
}

/** Longest `after` or `before` message id the runtime forwards to the platform. */
const MAX_CURSOR_MESSAGE_ID_LENGTH = 256;

/**
 * Reads an optional message id (`after` or `before`) from the query string.
 * Returns it only when it is a non-empty string of at most
 * {@link MAX_CURSOR_MESSAGE_ID_LENGTH} characters; any other value is ignored.
 */
function readCursorMessageId(
  searchParams: URLSearchParams,
  name: "after" | "before",
): string | undefined {
  const value = searchParams.get(name);
  if (!value || value.length > MAX_CURSOR_MESSAGE_ID_LENGTH) return undefined;
  return value;
}

/**
 * Reads the optional `limit` from the query string. Returns it only when it
 * is a positive whole number written as plain digits; any other value is
 * ignored. Values above the platform's cap are forwarded as is, because the
 * platform applies its own cap.
 */
function readLimit(searchParams: URLSearchParams): number | undefined {
  const raw = searchParams.get("limit");
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1) return undefined;
  return limit;
}

export async function handleGetThreadMessages({
  runtime,
  request,
  threadId,
}: ThreadMutationParams): Promise<Response> {
  // CopilotKit Intelligence path
  if (isIntelligenceRuntime(runtime)) {
    try {
      const user = await resolveIntelligenceUser({ runtime, request });
      if (isHandlerResponse(user)) return user;

      const { searchParams } = new URL(request.url);
      const after = readCursorMessageId(searchParams, "after");
      const before = readCursorMessageId(searchParams, "before");
      const limit = readLimit(searchParams);
      const data = await runtime.intelligence.getThreadMessages({
        threadId,
        userId: user.id,
        ...(after ? { after } : {}),
        ...(before ? { before } : {}),
        ...(limit ? { limit } : {}),
      });
      // Pass the platform body through as is, so its `after`, `before` and
      // `page` fields reach the app.
      return Response.json(data);
    } catch (error) {
      logger.error({ err: error, threadId }, "Error fetching thread messages");
      return platformErrorResponse(error, "Failed to fetch thread messages");
    }
  }

  // Local in-memory fallback — useful for local development without Intelligence.
  // It ignores `after`, `before` and `limit` and returns the full transcript
  // with no `after`, `before` or `page` field, which is what an older
  // platform does, so apps handle it the same way.
  if (supportsLocalThreadEndpoints(runtime.runner)) {
    const ownerId = await resolveLocalThreadOwner({
      runtime,
      request,
      operation: "read",
    });
    if (isHandlerResponse(ownerId)) return ownerId;
    // Another owner's thread reads exactly like an unknown thread.
    let messages: ReturnType<typeof runtime.runner.getThreadMessages>;
    try {
      messages = runtime.runner.getThreadMessages(threadId, { ownerId });
    } catch (error) {
      logger.error({ err: error, threadId }, "Error fetching thread messages");
      return errorResponse("Failed to fetch thread messages", 500);
    }
    // Map ag-ui Message objects to the same shape CopilotKit Intelligence
    // returns. Switching on the discriminant `role` lets each branch read
    // the narrowed message arm directly, instead of laundering through
    // `Record<string, unknown>` and chained `as` casts.
    const mapped = messages.map((msg) => {
      switch (msg.role) {
        case "assistant": {
          const toolCalls = msg.toolCalls ?? [];
          return {
            id: msg.id,
            role: msg.role,
            ...(msg.content !== undefined ? { content: msg.content } : {}),
            ...(toolCalls.length > 0
              ? {
                  toolCalls: toolCalls.map((tc) => ({
                    id: tc.id,
                    name: tc.function.name,
                    args: tc.function.arguments,
                  })),
                }
              : {}),
          };
        }
        case "tool":
          return {
            id: msg.id,
            role: msg.role,
            content: msg.content,
            toolCallId: msg.toolCallId,
          };
        default:
          return {
            id: msg.id,
            role: msg.role,
            ...("content" in msg && msg.content !== undefined
              ? { content: msg.content }
              : {}),
          };
      }
    });
    return Response.json({ messages: mapped });
  }

  return errorResponse(
    "Missing CopilotKitIntelligence configuration. Thread operations require a CopilotKitIntelligence instance to be provided in CopilotRuntime options.",
    422,
  );
}

export async function handleGetThreadEvents({
  runtime,
  request,
  threadId,
}: ThreadMutationParams): Promise<Response> {
  // CopilotKit Intelligence path. Delegates to the platform's `_inspect`
  // endpoint (Intelligence PR #144). Auth still flows through the standard
  // identifyUser → API key path. `_inspect` is not user-scoped, so the
  // thread is first checked against the user (see `requireUserThread`).
  if (isIntelligenceRuntime(runtime)) {
    try {
      const user = await resolveIntelligenceUser({ runtime, request });
      if (isHandlerResponse(user)) return user;
      const thread = await requireUserThread(
        runtime,
        threadId,
        user.id,
        "Failed to fetch thread events",
      );
      if (isHandlerResponse(thread)) return thread;

      const data = await runtime.intelligence.getThreadEvents({
        threadId: thread.threadId,
        userId: user.id,
      });
      // Strip platform-internal fields (`decodeErrorRowIds`, `truncated`)
      // before returning to the inspector — those describe persistence-side
      // concerns the inspector currently has no UI for. The shape becomes
      // `{ events }`, matching the in-memory branch below.
      return Response.json({ events: data.events });
    } catch (error) {
      logger.error({ err: error, threadId }, "Error fetching thread events");
      return platformErrorResponse(error, "Failed to fetch thread events");
    }
  }

  // Local in-memory fallback
  if (supportsLocalThreadEndpoints(runtime.runner)) {
    const ownerId = await resolveLocalThreadOwner({
      runtime,
      request,
      operation: "read",
    });
    if (isHandlerResponse(ownerId)) return ownerId;
    try {
      const events = runtime.runner.getThreadEvents(threadId, { ownerId });
      return Response.json({ events });
    } catch (error) {
      logger.error({ err: error, threadId }, "Error fetching thread events");
      return errorResponse("Failed to fetch thread events", 500);
    }
  }

  return errorResponse(
    "Missing CopilotKitIntelligence configuration. Thread operations require a CopilotKitIntelligence instance to be provided in CopilotRuntime options.",
    422,
  );
}

export async function handleGetThreadState({
  runtime,
  request,
  threadId,
}: ThreadMutationParams): Promise<Response> {
  // CopilotKit Intelligence path. Delegates to the platform's `_inspect`
  // state endpoint, which folds STATE_DELTA events onto the latest
  // STATE_SNAPSHOT to return the thread's current state.
  if (isIntelligenceRuntime(runtime)) {
    try {
      const user = await resolveIntelligenceUser({ runtime, request });
      if (isHandlerResponse(user)) return user;
      const thread = await requireUserThread(
        runtime,
        threadId,
        user.id,
        "Failed to fetch thread state",
      );
      if (isHandlerResponse(thread)) return thread;

      const data = await runtime.intelligence.getThreadState({
        threadId: thread.threadId,
        userId: user.id,
      });
      // Flatten the discriminated `ThreadStateResult` to the wire shape the
      // inspector consumes (`{ state: <value> | null }`). Missing snapshot
      // and decode-error both surface as `null`; the inspector renders an
      // empty state branch for null and the platform's decode-error case is
      // already logged platform-side.
      const state = data.kind === "snapshot" ? data.state : null;
      return Response.json({ state });
    } catch (error) {
      logger.error({ err: error, threadId }, "Error fetching thread state");
      return platformErrorResponse(error, "Failed to fetch thread state");
    }
  }

  if (supportsLocalThreadEndpoints(runtime.runner)) {
    const ownerId = await resolveLocalThreadOwner({
      runtime,
      request,
      operation: "read",
    });
    if (isHandlerResponse(ownerId)) return ownerId;
    try {
      const state = runtime.runner.getThreadState(threadId, { ownerId });
      return Response.json({ state });
    } catch (error) {
      logger.error({ err: error, threadId }, "Error fetching thread state");
      return errorResponse("Failed to fetch thread state", 500);
    }
  }

  return errorResponse(
    "Missing CopilotKitIntelligence configuration. Thread operations require a CopilotKitIntelligence instance to be provided in CopilotRuntime options.",
    422,
  );
}
