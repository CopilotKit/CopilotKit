import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { runInput } from "./cases.mjs";

const configuration = {
  threadTransport: "http",
  runnerUrl: "ws://127.0.0.1:1/runner",
  clientUrl: "ws://127.0.0.1:1/client",
};

const historicalContent = () =>
  "0123456789abcdef".repeat((17 * 1024 * 1024) / 16);

const page = (threadId, threadReplay) =>
  runInput({ threadId, threadTransport: "http", threadReplay });

/** Test public runtime behavior with both Phoenix endpoints disabled. */
export const httpThreadCases = [
  {
    id: "http-thread.pages-scope-and-discovery",
    configuration,
    async run({ request, platform }) {
      const info = (await request("GET", "/info")).body;
      assert.equal(info.intelligence.threadTransport, "http");
      assert.equal(info.intelligence.wsUrl, undefined);
      const id = randomUUID();
      platform.seedThread(id);
      const expected = {
        events: [
          {
            type: "MESSAGES_SNAPSHOT",
            messages: [{ id: "old", role: "assistant", content: "earlier" }],
          },
        ],
        nextCursor: null,
        latestEventId: null,
        activeRunId: null,
        lockFree: true,
        historyWindow: null,
        runHistory: {
          version: 1,
          olderCursor: null,
          newerCursor: "next",
          watermark: null,
          hasNewer: false,
        },
      };
      platform.httpThreads.pages.set(id, expected);
      const replay = {
        streamMode: "connect",
        runHistory: { version: 1, before: "older-page" },
      };
      const found = await request(
        "POST",
        "/agent/default/connect",
        page(id, replay),
      );
      assert.equal(found.status, 200);
      assert.deepEqual(found.body, expected);
      // One previously committed snapshot can exceed the size of a new append.
      const content = historicalContent();
      platform.httpThreads.pages.set(id, {
        ...expected,
        events: [
          {
            type: "MESSAGES_SNAPSHOT",
            messages: [{ id: "long-history", role: "assistant", content }],
          },
        ],
      });
      const historical = await request(
        "POST",
        "/agent/default/connect",
        page(id, { ...replay, limit: 1 }),
      );
      assert.equal(
        historical.status,
        200,
        "one authorized 17 MiB historical snapshot must be readable",
      );
      assert.equal(historical.body.events.length, 1);
      const [snapshot] = historical.body.events;
      assert.equal(snapshot.type, "MESSAGES_SNAPSHOT");
      assert.equal(snapshot.messages.length, 1);
      assert.equal(snapshot.messages[0].id, "long-history");
      assert.ok(
        snapshot.messages[0].content === content,
        "the whole historical message must reach the client",
      );
      assert.deepEqual(historical.body.runHistory, expected.runHistory);
      const foreign = await request(
        "POST",
        "/agent/default/connect",
        { ...page(id, replay), userId: "test-user" },
        { "x-test-user-id": "foreign" },
      );
      assert.equal(foreign.status, 404);
      assert.equal(platform.joins.length, 0);
      const calls = platform.requests.filter((r) =>
        r.path.endsWith("/replay-pages"),
      );
      assert.ok(
        calls.some(
          (r) =>
            r.body.endUserId === "test-user" &&
            r.body.agentId === "default" &&
            r.body.runHistory.before === "older-page",
        ),
      );
      assert.ok(
        calls.every(
          (r) => r.body.endUserId !== undefined && r.body.userId === undefined,
        ),
      );
    },
  },
  {
    id: "http-thread.durable-batched-run-receipt-and-reopen",
    configuration,
    async run({ request, platform }) {
      const body = runInput({
        threadTransport: "http",
        runId: "<turn-" + randomUUID() + ">",
      });
      body.parentRunId = randomUUID();
      platform.httpThreads.backendThreadId = randomUUID();
      const first = {
        id: "earlier",
        role: "assistant",
        content: historicalContent(),
      };
      platform.seedThread(body.threadId, "test-user", { messages: [first] });
      body.forwardedProps = {
        __copilotkitRunHistory: {
          version: 1,
          fromMessageId: null,
          prefixThroughMessageId: "earlier",
          observedThroughMessageId: "earlier",
        },
      };
      platform.faults.agentEvents = ({ threadId, runId }) => [
        { type: "RUN_STARTED", threadId, runId },
        { type: "TEXT_MESSAGE_START", messageId: "reply", role: "assistant" },
        ...Array.from({ length: 50 }, (_, i) => ({
          type: "TEXT_MESSAGE_CONTENT",
          messageId: "reply",
          delta: String.fromCharCode(65 + (i % 26)),
        })),
        { type: "TEXT_MESSAGE_END", messageId: "reply" },
        { type: "RUN_FINISHED", threadId, runId },
      ];
      platform.httpThreads.dropStartResponse = true;
      platform.httpThreads.dropAppendResponse = true;
      const started = await request("POST", "/agent/default/run", body);
      assert.equal(started.status, 200, JSON.stringify(started.body));
      assert.equal(started.body.transport, "http");
      assert.equal(started.body.runHistoryVersion, 1);
      assert.equal(started.body.threadId, body.threadId);
      assert.equal(started.body.runId, body.runId);
      for (const key of [
        "runnerWrite",
        "joinToken",
        "realtime",
        "proof",
        "renewalSecret",
      ])
        assert.equal(started.body[key], undefined);
      await platform.waitFor(() =>
        platform.events.some(
          (e) => e.type === "RUN_FINISHED" && e.runId === body.runId,
        ),
      );
      assert.equal(
        platform.agentInputs[0].threadId,
        platform.httpThreads.backendThreadId,
      );
      const canonicalStart = platform.events.find(
        (e) => e.type === "RUN_STARTED",
      );
      assert.equal(canonicalStart.input.threadId, body.threadId);
      assert.ok(platform.events.every((e) => e.threadId === body.threadId));
      const [restored, ...submitted] = platform.agentInputs[0].messages;
      assert.equal(restored?.id, first.id);
      assert.equal(restored.role, first.role);
      assert.ok(
        restored.content === first.content,
        "the complete hidden 17 MiB prefix must reach the model",
      );
      assert.deepEqual(submitted, body.messages);
      assert.deepEqual(
        canonicalStart.input.messages,
        body.messages,
        "only newly submitted messages should be persisted",
      );
      const historyReads = platform.requests.filter(
        (r) =>
          r.path === `/api/threads/${body.threadId}/messages` &&
          r.query.format === "agui",
      );
      assert.equal(historyReads.length, 1);
      assert.equal(historyReads[0].query.userId, "test-user");
      assert.equal(
        platform.agentInputs[0].forwardedProps?.__copilotkitRunHistory,
        undefined,
      );
      const retry = await request("POST", "/agent/default/run", body);
      assert.equal(retry.status, 200);
      assert.equal(platform.agentInputs.length, 1);
      const starts = platform.requests.filter((r) =>
        r.path.endsWith("/agent-runs"),
      );
      const expectedKey = createHash("sha256")
        .update(body.threadId + "\0" + body.runId, "utf8")
        .digest("base64url");
      assert.ok(starts.length >= 3);
      assert.ok(
        starts.every(
          (r) =>
            r.body.parentRunId === body.parentRunId &&
            r.body.supportsBackendThreadId === true,
        ),
      );
      assert.ok(
        starts.every((r) => r.headers["idempotency-key"] === expectedKey),
      );
      const replay = await request(
        "POST",
        "/agent/default/connect",
        page(body.threadId, { streamMode: "run", runId: body.runId }),
      );
      assert.equal(replay.status, 200);
      assert.deepEqual(
        replay.body.events.map((e) => e.type),
        platform.events.map((e) => e.type),
      );
      assert.equal(replay.body.lockFree, true);
      assert.deepEqual(
        replay.body.events
          .filter((e) => e.type === "TEXT_MESSAGE_CONTENT")
          .map((e) => e.delta),
        Array.from({ length: 50 }, (_, i) =>
          String.fromCharCode(65 + (i % 26)),
        ),
      );
      assert.deepEqual(
        replay.body.events.map((e) => e.metadata.cpki_event_seq),
        Array.from({ length: 54 }, (_, i) => i + 1),
      );
      assert.equal(
        new Set(replay.body.events.map((e) => e.metadata.cpki_event_id)).size,
        54,
      );
      assert.equal(
        replay.body.events.filter((e) =>
          ["RUN_FINISHED", "RUN_ERROR"].includes(e.type),
        ).length,
        1,
      );
      const batches = platform.requests.filter(
        (r) => r.path.endsWith("/events") && r.method === "POST",
      );
      assert.ok(
        batches.some((r) => r.body.events.length > 1),
        "must batch token events",
      );
      assert.ok(batches.every((r) => r.body.events.length <= 100));
      assert.deepEqual(batches[0].body, batches[1].body);
      assert.equal(
        batches[0].headers["idempotency-key"],
        batches[1].headers["idempotency-key"],
      );
      assert.equal(platform.joins.length, 0);
      assert.equal(
        platform.requests.some((r) => /\/(lock|connect)$/.test(r.path)),
        false,
      );
    },
  },
  {
    id: "http-thread.byte-limited-batches",
    configuration,
    async run({ request, platform }) {
      const mib = 1024 * 1024;
      for (const scenario of [
        "two-large",
        "single-oversize",
        "platform-size-limit",
      ]) {
        const body = runInput({ threadTransport: "http" });
        platform.seedThread(body.threadId);
        platform.httpThreads.rejectJoinedDeltas =
          scenario === "platform-size-limit";
        const size =
          scenario === "two-large"
            ? 4.5 * mib
            : scenario === "single-oversize"
              ? 8 * mib + 64
              : 64;
        const expected =
          scenario === "single-oversize"
            ? ["a".repeat(size)]
            : ["a".repeat(size), "b".repeat(size)];
        platform.faults.agentEvents = ({ threadId, runId }) => [
          { type: "RUN_STARTED", threadId, runId },
          { type: "TEXT_MESSAGE_START", messageId: "msg", role: "assistant" },
          ...expected.map((delta) => ({
            type: "TEXT_MESSAGE_CONTENT",
            messageId: "msg",
            delta,
          })),
          { type: "TEXT_MESSAGE_END", messageId: "msg" },
          { type: "RUN_FINISHED", threadId, runId },
        ];
        const started = await request("POST", "/agent/default/run", body);
        assert.equal(started.status, 200);
        await platform.waitFor(
          () =>
            platform.events.some(
              (e) =>
                e.runId === body.runId &&
                ["RUN_FINISHED", "RUN_ERROR"].includes(e.type),
            ),
          15000,
        );
        const rows = platform.events.filter((e) => e.runId === body.runId);
        assert.deepEqual(
          rows.map((r) => r.metadata.cpki_event_seq),
          rows.map((_, i) => i + 1),
        );
        assert.equal(
          new Set(rows.map((r) => r.metadata.cpki_event_id)).size,
          rows.length,
        );
        assert.equal(
          rows.filter((r) => ["RUN_FINISHED", "RUN_ERROR"].includes(r.type))
            .length,
          1,
        );
        assert.equal(platform.locks.has(body.threadId), false);
        if (scenario === "single-oversize") {
          assert.equal(rows.at(-1).type, "RUN_ERROR");
          assert.equal(rows.at(-1).code, "RUN_EVENT_TOO_LARGE");
        } else {
          assert.equal(rows.at(-1).type, "RUN_FINISHED");
          const deltas = rows.filter((r) => r.type === "TEXT_MESSAGE_CONTENT");
          assert.equal(deltas.length, 2);
          for (const [index, event] of deltas.entries())
            assert.ok(
              event.delta === expected[index],
              "large delta must match exactly once, in order",
            );
        }
      }
      assert.ok(
        platform.httpThreads.rejectedJoinedDeltas > 0,
        "exercise the authoritative platform size rejection after local batching",
      );
    },
  },
  {
    id: "http-thread.quiet-producer-renews-and-cross-replica-stop",
    configuration,
    replica: true,
    async run({ request, peerRequest, platform }) {
      const body = runInput({ threadTransport: "http" });
      platform.seedThread(body.threadId);
      platform.httpThreads.proofLifetimeMs = 2_500;
      platform.faults.agentKeepOpen = true;
      platform.faults.agentEvents = ({ threadId, runId }) => [
        { type: "RUN_STARTED", threadId, runId },
        { type: "TEXT_MESSAGE_START", messageId: "open", role: "assistant" },
      ];
      assert.equal(
        (await request("POST", "/agent/default/run", body)).status,
        200,
      );
      await platform.waitFor(() =>
        platform.events.some((e) => e.type === "TEXT_MESSAGE_START"),
      );
      const copy = await peerRequest("POST", "/agent/default/run", body);
      assert.equal(copy.status, 200);
      assert.equal(copy.body.runId, body.runId);
      const stopPath = "/agent/default/stop/" + body.threadId;
      const denied = await peerRequest(
        "POST",
        stopPath,
        { runId: body.runId, threadTransport: "http" },
        { "x-test-user-id": "other" },
      );
      assert.equal(denied.status, 404);
      await platform.waitFor(
        () =>
          platform.requests.filter((r) =>
            r.path.endsWith("/runner-write-renewals"),
          ).length >= 2,
        12000,
      );
      assert.equal(platform.locks.has(body.threadId), true);
      const malformed = await peerRequest("POST", stopPath, {
        runID: body.runId,
      });
      assert.equal(malformed.status, 400);
      assert.equal(platform.locks.has(body.threadId), true);
      const stopped = await peerRequest("POST", stopPath, {});
      assert.equal(stopped.status, 200);
      assert.equal(stopped.body.stopped, true);
      await platform.waitFor(() => !platform.locks.has(body.threadId), 10000);
      assert.equal(platform.agentInputs.length, 1);
      assert.equal(
        platform.events.filter((e) =>
          ["RUN_FINISHED", "RUN_ERROR"].includes(e.type),
        ).length,
        1,
      );
      assert.equal(platform.events.at(-1).type, "RUN_FINISHED");
      const idle = await peerRequest("POST", stopPath, {});
      assert.equal(idle.status, 200);
      assert.equal(idle.body.stopped, false);
      assert.equal(
        platform.requests.some((r) => /\/(lock|connect)$/.test(r.path)),
        false,
      );
      assert.equal(platform.joins.length, 0);
    },
  },
];
