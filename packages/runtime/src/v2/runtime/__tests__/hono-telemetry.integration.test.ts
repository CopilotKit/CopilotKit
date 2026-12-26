/**
 * Integration test: Hono adapter + telemetry.
 *
 * Asserts both ends of the path-to-production chain that the v2 refactor
 * previously broke (2ac4a40b5, 2026-03-29):
 *   1. `oss.runtime.instance_created` fires once per handler factory.
 *   2. `oss.runtime.copilot_request_created` fires when a real HTTP request
 *      flows through the handler.
 *
 * If either regresses, this test fails.
 */
import { expect, test, vi } from "vitest";
import { AbstractAgent, EventType } from "@ag-ui/client";
import type {
  BaseEvent,
  RunAgentInput,
  RunErrorEvent,
  RunStartedEvent,
} from "@ag-ui/client";
import { of } from "rxjs";
import type { Observable } from "rxjs";

import { createCopilotHonoHandler } from "../endpoints/hono";
import { CopilotRuntime } from "../core/runtime";
import { InMemoryAgentRunner } from "../runner/in-memory";

class FailingAgent extends AbstractAgent {
  run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    return of(
      {
        type: EventType.RUN_STARTED,
        threadId,
        runId,
      } satisfies RunStartedEvent,
      {
        type: EventType.RUN_ERROR,
        message: "test failure",
      } satisfies RunErrorEvent,
    );
  }
}

function makeAgent(): AbstractAgent {
  const a: unknown = {
    execute: async () => ({ events: [] }),
  };
  (a as { clone: () => unknown }).clone = () => makeAgent();
  return a as AbstractAgent;
}

/** Creates an isolated runtime and a spy on its bound telemetry capture. */
function setup() {
  const runtime = new CopilotRuntime({ agents: { default: makeAgent() } });
  const captureSpy = vi
    .spyOn(runtime.telemetry, "capture")
    .mockResolvedValue(undefined);

  return {
    runtime,
    captureSpy,
    teardown: () => captureSpy.mockRestore(),
  };
}

test("Hono adapter fires instance_created on handler creation (multi-route)", async () => {
  const { runtime, captureSpy, teardown } = setup();

  try {
    createCopilotHonoHandler({ runtime, basePath: "/" });

    await vi.waitFor(() => {
      expect(captureSpy).toHaveBeenCalledWith(
        "oss.runtime.instance_created",
        expect.objectContaining({
          agentsAmount: 1,
          actionsAmount: 0,
          endpointsAmount: 0,
          "cloud.api_key_provided": false,
        }),
      );
    });
  } finally {
    teardown();
  }
});

test("Hono adapter fires copilot_request_created for a real HTTP request", async () => {
  const { runtime, captureSpy, teardown } = setup();

  try {
    const endpoint = createCopilotHonoHandler({ runtime, basePath: "/" });

    await endpoint.fetch(
      new Request("https://example.com/agent/default/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [], state: {}, threadId: "t1" }),
      }),
    );

    expect(captureSpy).toHaveBeenCalledWith(
      "oss.runtime.copilot_request_created",
      expect.objectContaining({
        requestType: "run",
        "cloud.api_key_provided": false,
      }),
    );
  } finally {
    teardown();
  }
});

test("Hono adapter includes cloud.public_api_key when the header is present", async () => {
  const { runtime, captureSpy, teardown } = setup();

  try {
    const endpoint = createCopilotHonoHandler({ runtime, basePath: "/" });

    await endpoint.fetch(
      new Request("https://example.com/agent/default/run", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-copilotcloud-public-api-key": "ck_pub_test_123",
        },
        body: JSON.stringify({ messages: [], state: {}, threadId: "t1" }),
      }),
    );

    expect(captureSpy).toHaveBeenCalledWith(
      "oss.runtime.copilot_request_created",
      expect.objectContaining({
        "cloud.api_key_provided": true,
        "cloud.public_api_key": "ck_pub_test_123",
      }),
    );
  } finally {
    teardown();
  }
});

test("a failed SSE run is counted once even when connect replays its error", async () => {
  const runtime = new CopilotRuntime({
    agents: { default: new FailingAgent() },
    runner: new InMemoryAgentRunner(),
    sseKeepAliveIntervalSeconds: 0,
  });
  const captureSpy = vi
    .spyOn(runtime.telemetry, "capture")
    .mockResolvedValue(undefined);
  const endpoint = createCopilotHonoHandler({ runtime, basePath: "/" });
  const threadId = "hono-telemetry-replayed-error";
  const post = (operation: "run" | "connect", body: object) =>
    endpoint.fetch(
      new Request(`http://localhost/agent/default/${operation}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const count = (name: string) =>
    captureSpy.mock.calls.filter(([event]) => event === name).length;
  const streamErrored = "oss.runtime.agent_execution_stream_errored";

  const run = await post("run", {
    threadId,
    runId: "failed-run",
    messages: [],
  });
  expect(run.status).toBe(200);
  expect(await run.text()).toContain('"type":"RUN_ERROR"');
  expect(count(streamErrored)).toBe(1);

  for (let reconnect = 0; reconnect < 2; reconnect++) {
    const replay = await post("connect", {
      threadId,
      runId: `reconnect-${reconnect}`,
      messages: [],
    });
    expect(replay.status).toBe(200);
    expect(await replay.text()).toContain('"type":"RUN_ERROR"');
  }

  expect(count("oss.runtime.agent_execution_stream_started")).toBe(3);
  expect(count("oss.runtime.agent_execution_stream_ended")).toBe(3);
  expect(count(streamErrored)).toBe(1);
});
