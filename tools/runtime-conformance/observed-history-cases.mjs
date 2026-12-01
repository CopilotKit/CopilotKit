import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { runInput } from "./cases.mjs";

/** A page is a view of a shared thread. A new run must use the last message the caller observed. */
export const observedHistoryCases = ["phoenix", "http"].map((transport) => ({
  id: `${transport === "http" ? "http-thread" : "runner"}.paged-observed-tail`,
  configuration:
    transport === "http"
      ? {
          threadTransport: "http",
          runnerUrl: "ws://127.0.0.1:1/runner",
          clientUrl: "ws://127.0.0.1:1/client",
        }
      : {},
  async run({ platform, request }) {
    const threadId = randomUUID();
    const first = {
      id: "original",
      role: "assistant",
      content: "Previously visible",
    };
    const peerQuestion = {
      id: "peer-user",
      role: "user",
      content: "A second tab asked",
    };
    const peerAnswer = {
      id: "peer-answer",
      role: "assistant",
      content: "A second tab answered",
    };
    const draft = { id: "my-draft", role: "user", content: "Continue" };
    const activity = {
      id: "status",
      role: "activity",
      activityType: "status",
      content: { phase: "idle" },
    };
    const thread = platform.seedThread(threadId, "test-user", {
      messages: [first],
    });
    const send = async (messages, marker) => {
      const body = runInput({
        threadId,
        ...(transport === "http" ? { threadTransport: "http" } : {}),
        messages,
        forwardedProps: { __copilotkitRunHistory: { version: 1, ...marker } },
      });
      const result = await request("POST", "/agent/default/run", body);
      if (result.status === 200) {
        await platform.waitFor(() =>
          platform.events.some(
            (e) => e.runId === body.runId && e.type === "RUN_FINISHED",
          ),
        );
      }
      assert.equal(
        platform.locks.has(threadId),
        false,
        "completed and rejected admissions must settle the lease",
      );
      return { status: result.status, runId: body.runId };
    };
    platform.faults.agentEvents = ({
      threadId: modelThreadId,
      runId,
      messages,
    }) => [
      { type: "RUN_STARTED", threadId: modelThreadId, runId },
      ...(messages.at(-1)?.id === peerQuestion.id
        ? [{ type: "MESSAGES_SNAPSHOT", messages: [...messages, peerAnswer] }]
        : []),
      { type: "RUN_FINISHED", threadId: modelThreadId, runId },
    ];

    const observedBeforePeer = {
      fromMessageId: first.id,
      observedThroughMessageId: first.id,
    };
    const peer = await send([first, peerQuestion], observedBeforePeer);
    assert.equal(peer.status, 200);
    const committed = platform.events.find(
      (e) => e.runId === peer.runId && e.type === "MESSAGES_SNAPSHOT",
    );
    assert.deepEqual(committed.messages, [first, peerQuestion, peerAnswer]);
    // The loopback message reader exposes the snapshot actually committed by the other tab.
    thread.messages = [...committed.messages, activity];
    const stale = await send([first, draft], observedBeforePeer);
    assert.equal(
      stale.status,
      412,
      "the original boundary still exists, but the caller has not observed the peer's new turn",
    );
    assert.equal(
      platform.agentInputs.length,
      1,
      "a stale run must never reach the model",
    );

    const reloaded = {
      fromMessageId: first.id,
      observedThroughMessageId: peerAnswer.id,
    };
    assert.equal(
      (await send([...committed.messages, draft], reloaded)).status,
      200,
    );
    assert.deepEqual(platform.agentInputs.at(-1).messages, [
      first,
      peerQuestion,
      peerAnswer,
      draft,
    ]);
    assert.equal(
      Object.hasOwn(
        platform.agentInputs.at(-1).forwardedProps,
        "__copilotkitRunHistory",
      ),
      false,
    );

    const edited = { ...first, content: "I edited this locally" };
    assert.equal((await send([edited, draft], reloaded)).status, 200);
    assert.deepEqual(
      platform.agentInputs.at(-1).messages,
      [edited, draft],
      "a locally deleted observed tail must stay deleted",
    );

    thread.messages = [activity];
    const empty = {
      fromMessageId: null,
      prefixThroughMessageId: null,
      observedThroughMessageId: null,
    };
    assert.equal((await send([draft], empty)).status, 200);
    thread.messages = [
      { id: "reason", role: "reasoning", content: "private model thought" },
      activity,
    ];
    const calls = platform.agentInputs.length;
    assert.equal(
      (await send([draft], empty)).status,
      412,
      "reasoning advances an empty observed tail",
    );
    assert.equal(platform.agentInputs.length, calls);
    assert.equal(
      (await send([draft], { ...empty, observedThroughMessageId: "reason" }))
        .status,
      200,
    );
    assert.deepEqual(platform.agentInputs.at(-1).messages, [draft]);
    assert.equal(
      (
        await send([draft], {
          fromMessageId: null,
          prefixThroughMessageId: null,
        })
      ).status,
      200,
      "older paged clients omit the observed tail",
    );

    const reads = platform.requests.filter(
      (r) => r.path === `/api/threads/${threadId}/messages`,
    );
    assert.equal(reads.length, 8);
    assert.ok(
      reads.every(
        (r) => r.query.format === "agui" && r.query.userId === "test-user",
      ),
    );
  },
}));
