import { randomBytes } from "node:crypto";

/** A loopback v2 ledger with durable request receipts and private rotating proofs. */
export function createHttpThreadPlatform({ threads, locks, events, json }) {
  const runs = new Map(),
    receipts = new Map();
  const result = {
    pages: new Map(),
    dropStartResponse: false,
    dropAppendResponse: false,
    proofLifetimeMs: 30_000,
    rejectJoinedDeltas: false,
    rejectedJoinedDeltas: 0,
    handle,
  };

  function issue(generation) {
    return {
      proof: randomBytes(32).toString("base64url"),
      renewalSecret: randomBytes(32).toString("base64url"),
      proofExpiresAt: new Date(
        Date.now() + result.proofLifetimeMs,
      ).toISOString(),
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      leaseGeneration: generation,
    };
  }
  function handle(request, response, url, body) {
    const prefix = "/api/v2/runtime/threads/";
    if (!url.pathname.startsWith(prefix)) return false;
    const [threadId, kind, runId, op] = url.pathname
      .slice(prefix.length)
      .split("/")
      .map(decodeURIComponent);
    const thread = threads.get(threadId);
    const key = request.headers["idempotency-key"],
      attempt = request.headers["x-cpki-run-attempt"];
    const scope =
      request.method === "GET" ? Object.fromEntries(url.searchParams) : body;
    const fail = (status, code) => {
      response.writeHead(status, {
        "content-type": "application/problem+json",
      });
      response.end(
        JSON.stringify({ type: "about:blank", title: code, status, code }),
      );
      return true;
    };
    const send = (status, data) => {
      json(response, status, data);
      return true;
    };
    const owner = () =>
      thread &&
      thread.userId === scope.endUserId &&
      thread.agentId === scope.agentId;
    if (kind === "replay-pages") {
      if (request.method !== "POST" || !owner())
        return fail(404, "THREAD_NOT_FOUND");
      const rows = events.filter(
        (e) =>
          e.threadId === threadId && (!body.runId || e.runId === body.runId),
      );
      const template = result.pages.get(threadId);
      return send(
        200,
        template ?? {
          events: rows,
          nextCursor: null,
          latestEventId: rows.at(-1)?.metadata?.cpki_event_id ?? null,
          activeRunId: locks.get(threadId)?.runId ?? null,
          lockFree: !locks.has(threadId),
          historyWindow: null,
        },
      );
    }
    if (kind !== "agent-runs") return fail(404, "ROUTE_NOT_FOUND");
    if (op === "stop-request") {
      const run = runs.get(runId);
      if (!owner() || !run || run.threadId !== threadId)
        return fail(404, "THREAD_NOT_FOUND");
      if (request.method === "PUT") run.stopRequested = !run.terminal;
      return send(200, { stopRequested: run.stopRequested });
    }
    if (!thread || !key || request.method !== "POST")
      return fail(400, "VALIDATION_ERROR");
    const scopeKey = url.pathname + " " + key,
      receipt = receipts.get(scopeKey);
    // The attempt header identifies the producer. It does not change the write's body digest.
    if (receipt) {
      if (JSON.stringify(body) !== receipt.body)
        return fail(409, "IDEMPOTENCY_KEY_CONFLICT");
      response.setHeader("Idempotency-Replayed", "true");
      if (receipt.attempt)
        response.setHeader("X-CPKI-Run-Attempt", receipt.attempt);
      return send(receipt.status, receipt.data);
    }
    const record = (status, data, dropKey) => {
      receipts.set(scopeKey, {
        status,
        data,
        body: JSON.stringify(body),
        attempt,
      });
      if (attempt) response.setHeader("X-CPKI-Run-Attempt", attempt);
      if (dropKey && result[dropKey]) {
        result[dropKey] = false;
        response.destroy();
        return true;
      }
      return send(status, data);
    };
    if (!runId) {
      if (!owner()) return fail(404, "THREAD_NOT_FOUND");
      if (!attempt || !body.runId) return fail(400, "VALIDATION_ERROR");
      if (runs.has(body.runId) || locks.has(threadId))
        return fail(409, "THREAD_LOCK_FAILED");
      const write = issue(1),
        run = {
          threadId,
          runId: body.runId,
          endUserId: scope.endUserId,
          agentId: scope.agentId,
          status: "running",
          lastEventSeq: 0,
          createdAt: new Date().toISOString(),
        };
      runs.set(body.runId, {
        threadId,
        write,
        seq: 0,
        terminal: false,
        stopRequested: false,
      });
      locks.set(threadId, {
        runId: body.runId,
        userId: scope.endUserId,
        agentId: scope.agentId,
      });
      return record(
        201,
        { run, runnerWrite: write, backendThreadId: result.backendThreadId },
        "dropStartResponse",
      );
    }
    const run = runs.get(runId);
    if (!run || run.threadId !== threadId || run.terminal)
      return fail(404, "THREAD_NOT_FOUND");
    if (op === "runner-write-renewals") {
      if (body.renewalSecret !== run.write.renewalSecret)
        return fail(403, "FORBIDDEN");
      run.write = issue(run.write.leaseGeneration + 1);
      return record(200, run.write);
    }
    if (
      op !== "events" ||
      request.headers["x-cpki-runner-write-proof"] !== run.write.proof ||
      Date.parse(run.write.proofExpiresAt) <= Date.now()
    )
      return fail(403, "FORBIDDEN");
    if (
      !Array.isArray(body.events) ||
      !body.events.length ||
      body.events.length > 100
    )
      return fail(400, "VALIDATION_ERROR");
    if (
      body.events.reduce(
        (sum, item) => sum + Buffer.byteLength(JSON.stringify(item.raw)),
        0,
      ) >
      8 * 1024 * 1024
    )
      return fail(413, "REQUEST_TOO_LARGE");
    if (
      result.rejectJoinedDeltas &&
      body.events.filter((item) => item.raw.type === "TEXT_MESSAGE_CONTENT")
        .length > 1
    ) {
      result.rejectedJoinedDeltas++;
      return fail(413, "REQUEST_TOO_LARGE");
    }
    const first = run.seq + 1;
    const ids = new Set(events.map((event) => event.metadata?.cpki_event_id));
    for (const { eventId, raw } of body.events) {
      if (!eventId || !raw?.type || ids.has(eventId))
        return fail(409, "RUN_EVENT_CONFLICT");
      ids.add(eventId);
    }
    for (const { eventId, raw } of body.events) {
      const seq = ++run.seq;
      events.push({
        ...structuredClone(raw),
        threadId,
        runId,
        metadata: {
          ...raw.metadata,
          cpki_event_id: eventId,
          cpki_event_seq: seq,
        },
      });
    }
    const last = body.events.at(-1).raw.type;
    run.terminal = ["RUN_FINISHED", "RUN_ERROR"].includes(last);
    if (run.terminal) locks.delete(threadId);
    return record(
      200,
      {
        runId,
        firstEventSeq: first,
        lastEventSeq: run.seq,
        status:
          last === "RUN_FINISHED"
            ? "succeeded"
            : last === "RUN_ERROR"
              ? "failed"
              : "running",
      },
      "dropAppendResponse",
    );
  }
  return result;
}
