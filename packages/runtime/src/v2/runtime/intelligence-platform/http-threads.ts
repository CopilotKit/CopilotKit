import { randomUUID, createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { CopilotKitIntelligence } from "./client";

export interface WriteAccess {
  proof: string;
  proofExpiresAt: string;
  renewalSecret: string;
  leaseExpiresAt: string;
}
interface StartReply {
  run: { threadId: string; runId: string };
  runnerWrite: WriteAccess;
  backendThreadId?: string;
}
export interface HttpReplayPage {
  events: unknown[];
  nextCursor: string | null;
  activeRunId: string | null;
  latestEventId: string | null;
  lockFree: boolean;
}

class ThreadRequestError extends Error {
  constructor(
    readonly status: number,
    readonly retryable = false,
    readonly retryAfterMs = 0,
  ) {
    super("Intelligence Thread request failed (" + status + ")");
  }
}

/** A 413 rejects the entire append before it commits any event. */
export const isHttpBatchTooLarge = (error: unknown): boolean =>
  error instanceof ThreadRequestError && error.status === 413;

/** Keep server credentials and upstream diagnostics out of browser responses. */
export function httpThreadError(error: unknown): Response {
  const status = error instanceof ThreadRequestError ? error.status : 502;
  return Response.json(
    {
      error:
        status === 502
          ? "Intelligence HTTP Thread APIs unavailable"
          : "Thread request rejected",
    },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

/** A project-authenticated client bound to the user and agent selected by the runtime. */
export class HttpThreadClient {
  private readonly url: string;
  constructor(
    private readonly platform: CopilotKitIntelligence,
    private readonly threadId: string,
    private readonly endUserId: string,
    private readonly agentId: string,
  ) {
    this.url =
      platform.ɵgetApiUrl() +
      "/api/v2/runtime/threads/" +
      encodeURIComponent(threadId);
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
    signal?: AbortSignal,
    timeout = 10000,
  ): Promise<{ data: T; replayed: boolean; attempt: string | null }> {
    const deadline = AbortSignal.timeout(timeout);
    const response = await fetch(this.url + path, {
      method,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: {
        Authorization: "Bearer " + this.platform.ɵgetApiKey(),
        "Content-Type": "application/json",
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const { status } = response;
      const problem = await response.json().catch(() => null);
      const code = problem?.code ?? problem?.error?.code;
      if (
        status === 404 &&
        !["THREAD_NOT_FOUND", "AGENT_RUN_NOT_FOUND", "RUN_NOT_FOUND"].includes(
          code,
        )
      )
        throw new ThreadRequestError(502);

      const retryable =
        status >= 500 ||
        status === 429 ||
        status === 408 ||
        (status === 409 &&
          ["IDEMPOTENCY_IN_PROGRESS", "V2_WRITE_BUSY"].includes(code));
      const retryAfter = response.headers.get("Retry-After");
      const seconds = Number(retryAfter);
      const retryAfterMs = Number.isFinite(seconds)
        ? Math.max(0, seconds * 1000)
        : Math.max(0, Date.parse(retryAfter ?? "") - Date.now()) || 0;
      throw new ThreadRequestError(status, retryable, retryAfterMs);
    }
    return {
      data: (await response.json()) as T,
      replayed: response.headers.get("Idempotency-Replayed") === "true",
      attempt: response.headers.get("X-CPKI-Run-Attempt"),
    };
  }

  private async write<T>(
    path: string,
    body: unknown,
    key: string,
    extraHeaders: Record<string, string> = {},
  ) {
    const expiresAt = Date.now() + 30_000;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.request<T>(
          "POST",
          path,
          body,
          {
            "Idempotency-Key": key,
            ...extraHeaders,
          },
          undefined,
          Math.min(10_000, Math.max(1, expiresAt - Date.now())),
        );
      } catch (error) {
        const backoff = Math.max(
          100 * 2 ** attempt,
          error instanceof ThreadRequestError ? error.retryAfterMs : 0,
        );
        if (
          attempt >= 2 ||
          (error instanceof ThreadRequestError && !error.retryable) ||
          Date.now() + backoff >= expiresAt
        )
          throw error;
        await sleep(backoff);
      }
    }
  }

  /** The same browser run always acquires the same durable admission receipt. */
  async start(runId: string, parentRunId?: string) {
    const attempt = randomUUID();
    const key = createHash("sha256")
      .update(this.threadId)
      .update("\0")
      .update(runId)
      .digest("base64url");
    const result = await this.write<StartReply>(
      "/agent-runs",
      {
        runId,
        supportsBackendThreadId: true,
        endUserId: this.endUserId,
        agentId: this.agentId,
        ...(parentRunId ? { parentRunId } : {}),
      },
      key,
      { "X-CPKI-Run-Attempt": attempt },
    );
    if (!result.attempt || (!result.replayed && result.attempt !== attempt)) {
      throw new ThreadRequestError(502);
    }
    return { data: result.data, execute: result.attempt === attempt };
  }
  append(
    runId: string,
    events: readonly { eventId: string; raw: unknown }[],
    proof: string,
  ) {
    return this.write<{ firstEventSeq: number; lastEventSeq: number }>(
      "/agent-runs/" + encodeURIComponent(runId) + "/events",
      { events },
      randomUUID(),
      { "X-CPKI-Runner-Write-Proof": proof },
    );
  }
  renew(runId: string, lease: WriteAccess) {
    return this.write<WriteAccess>(
      "/agent-runs/" + encodeURIComponent(runId) + "/runner-write-renewals",
      { renewalSecret: lease.renewalSecret },
      randomUUID(),
    );
  }
  async replay(body: Record<string, unknown>, signal?: AbortSignal) {
    const { data } = await this.request<HttpReplayPage>(
      "POST",
      "/replay-pages",
      { ...body, endUserId: this.endUserId, agentId: this.agentId },
      undefined,
      signal,
      60_000,
    );
    if (
      !Array.isArray(data?.events) ||
      typeof data.lockFree !== "boolean" ||
      !(typeof data.nextCursor === "string" || data.nextCursor === null)
    )
      throw new ThreadRequestError(502);
    return data;
  }
  async stop(runId: string, requestStop: boolean, signal?: AbortSignal) {
    const path = "/agent-runs/" + encodeURIComponent(runId) + "/stop-request";
    const owner = { endUserId: this.endUserId, agentId: this.agentId };
    const { data } = await this.request<{ stopRequested: boolean }>(
      requestStop ? "PUT" : "GET",
      requestStop ? path : path + "?" + new URLSearchParams(owner),
      requestStop ? owner : undefined,
      undefined,
      signal,
      3000,
    );
    return data.stopRequested === true;
  }
}
