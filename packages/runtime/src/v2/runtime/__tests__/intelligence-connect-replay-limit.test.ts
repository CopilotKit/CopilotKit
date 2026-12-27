import { AbstractAgent } from "@ag-ui/client";
import { EMPTY } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CopilotIntelligenceRuntime, CopilotRuntime } from "../core/runtime";
import { CopilotKitIntelligence } from "../intelligence-platform/client";
import { handleConnectAgent } from "../handlers/handle-connect";

/**
 * Opening a long thread must cost what the screen shows, not the whole history.
 *
 * A client joins a thread with the credentials `/connect` hands it, and with no
 * cursor (a page loaded again) the gateway replayed every run the thread ever
 * had: on OpenBot Cloud one replay was 13,000 events and 40 MB, for a page
 * that draws its older messages from a paged read anyway. A runtime with
 * `connectReplayRunLimit` hands the client the limit with its credentials; the
 * client sends it on the join, and the gateway replays only the newest runs.
 *
 * Drives the real runtime and connect handler, with the real platform client
 * answered on the wire.
 */

class TestAgent extends AbstractAgent {
  run() {
    return EMPTY;
  }
}

const threadId = "550e8400-e29b-41d4-a716-446655440000";

function platformAnswersConnect() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (
      path.endsWith(`/threads/${threadId}/connect`) &&
      init?.method === "POST"
    )
      return Response.json({ threadId, joinToken: "join-1" });
    throw new Error("Unexpected request: " + String(url));
  });
}

function connectRequest() {
  return new Request("https://example.com/agent/test/connect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      threadId,
      runId: "run-1",
      state: {},
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {},
      lastSeenEventId: null,
    }),
  });
}

function runtimeWith(options: { connectReplayRunLimit?: number }) {
  return new CopilotRuntime({
    agents: { test: new TestAgent({ threadId }) },
    intelligence: new CopilotKitIntelligence({ apiKey: "test-key" }),
    identifyUser: () => ({ id: "user-1", name: "User One" }),
    generateThreadNames: false,
    ...options,
  });
}

describe("connect replay run limit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("hands the client the runtime's limit with its join credentials", async () => {
    platformAnswersConnect();
    const runtime = runtimeWith({ connectReplayRunLimit: 3 });

    const response = await handleConnectAgent({
      runtime,
      request: connectRequest(),
      agentId: "test",
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.joinToken).toBe("join-1");
    expect(body.realtime).toMatchObject({
      topic: `thread:${threadId}`,
      replayRunLimit: 3,
    });
  });

  it("hands no limit when the runtime sets none, so every run replays as before", async () => {
    platformAnswersConnect();
    const runtime = runtimeWith({});

    const response = await handleConnectAgent({
      runtime,
      request: connectRequest(),
      agentId: "test",
    });

    const body = await response.json();
    expect(body.realtime).not.toHaveProperty("replayRunLimit");
  });

  it.each([0, -1, 2.5, Number.NaN])(
    "refuses a limit that is not a positive integer (%s)",
    (limit) => {
      expect(
        () =>
          new CopilotIntelligenceRuntime({
            agents: {},
            intelligence: new CopilotKitIntelligence({ apiKey: "test-key" }),
            identifyUser: () => ({ id: "user-1", name: "User One" }),
            connectReplayRunLimit: limit,
          }),
      ).toThrow(/connectReplayRunLimit/);
    },
  );
});
