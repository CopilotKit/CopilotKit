import type { CopilotIntelligenceRuntimeLike } from "../../core/runtime";
import {
  HttpThreadClient,
  httpThreadError,
} from "../../intelligence-platform/http-threads";

/** Return only sanitized, authorized events from a single bounded platform replay page. */
export async function connectHttpThread(
  runtime: CopilotIntelligenceRuntimeLike,
  request: Request,
  threadId: string,
  agentId: string,
  userId: string,
) {
  const body = await request.clone().json();
  if (body.threadTransport !== "http")
    return Response.json(
      { error: "This runtime requires an HTTP-capable Intelligence client" },
      { status: 426 },
    );
  const replay = body.threadReplay;
  const client = new HttpThreadClient(
    runtime.intelligence,
    threadId,
    userId,
    agentId,
  );
  try {
    if (replay === undefined) {
      const page = await client.replay(
        {
          streamMode: "connect",
          runHistory: { version: 1, limit: 1 },
          limit: 1,
        },
        request.signal,
      );
      return Response.json(
        {
          threadId,
          runId: page.activeRunId,
          runHistoryVersion: 1,
          transport: "http",
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (
      !replay ||
      typeof replay !== "object" ||
      Array.isArray(replay) ||
      Object.keys(replay).some(
        (k) =>
          ![
            "streamMode",
            "runId",
            "lastSeenEventId",
            "runHistory",
            "cursor",
            "limit",
          ].includes(k),
      )
    )
      return Response.json(
        { error: "Invalid Thread replay request" },
        { status: 400 },
      );
    return Response.json(await client.replay(replay, request.signal), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return httpThreadError(error);
  }
}
