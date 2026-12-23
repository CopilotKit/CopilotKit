import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent } from "@ag-ui/client";
import { EMPTY } from "rxjs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { IntelligenceAgentRunner } from "../intelligence";

class IdleAgent extends AbstractAgent {
  run(): ReturnType<AbstractAgent["run"]> {
    return EMPTY;
  }
}

// Node 20 has no global WebSocket; Node 22+ keeps its native transport.
const needsWebSocket = typeof globalThis.WebSocket === "undefined";
beforeEach(() => {
  if (needsWebSocket) vi.stubGlobal("WebSocket", WebSocket);
});
afterEach(() => {
  if (needsWebSocket) vi.unstubAllGlobals();
});

/** A gateway that answers every runner upgrade with one fixed status. */
async function refusingGateway(status: string) {
  let upgrades = 0;
  const server = createServer();
  server.on("upgrade", (_request, socket) => {
    upgrades++;
    socket.on("error", () => {});
    socket.end(
      `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}/runner`,
    upgrades: () => upgrades,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

function runInput(id: string) {
  return {
    threadId: id,
    agent: new IdleAgent(),
    input: {
      threadId: id,
      runId: `run-${id}`,
      messages: [],
      tools: [],
      context: [],
      state: {},
      forwardedProps: {},
    },
  };
}

test("a run whose key the gateway refuses fails after a bounded number of attempts", async () => {
  const gateway = await refusingGateway("403 Forbidden");
  const runner = new IntelligenceAgentRunner({
    url: gateway.url,
    authToken: "cpk-1_aaaaaaaa_bbbbbbbbbbbbbbbbbbbbbbbb",
  });
  const events: BaseEvent[] = [];
  let completed = false;
  const subscription = runner.run(runInput("refused-key")).subscribe({
    next: (event) => events.push(event),
    complete: () => {
      completed = true;
    },
  });
  try {
    await vi.waitFor(() => expect(completed).toBe(true), {
      timeout: 15_000,
      interval: 50,
    });
    const error = events.find((event) => event.type === EventType.RUN_ERROR) as
      | (BaseEvent & { code?: string; message?: string })
      | undefined;
    expect(error?.code).toBe("INTELLIGENCE_AUTH_REFUSED");
    expect(error?.message).toContain("HTTP 403");
    expect(error?.message).toContain("CPK_INTELLIGENCE_API_KEY");
    expect(error?.message).not.toContain("bbbbbbbbbbbbbbbb");
    expect(await runner.isRunning({ threadId: "refused-key" })).toBe(false);

    // Nothing tries the gateway again once the run has failed.
    const attempts = gateway.upgrades();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(gateway.upgrades()).toBe(attempts);
  } finally {
    subscription.unsubscribe();
    await gateway.close();
  }
}, 25_000);

// A regression guard: only a 401/403 changes the reconnect schedule.
test("a refused handshake that is not about the key keeps retrying", async () => {
  const gateway = await refusingGateway("503 Service Unavailable");
  const runner = new IntelligenceAgentRunner({ url: gateway.url });
  const events: BaseEvent[] = [];
  let completed = false;
  const subscription = runner.run(runInput("unavailable")).subscribe({
    next: (event) => events.push(event),
    complete: () => {
      completed = true;
    },
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 7_000));
    expect(completed).toBe(false);
    expect(events).toEqual([]);
    expect(await runner.isRunning({ threadId: "unavailable" })).toBe(true);
    expect(gateway.upgrades()).toBeGreaterThanOrEqual(2);
  } finally {
    subscription.unsubscribe();
    await gateway.close();
  }
}, 15_000);

test("connecting to a thread with a refused key fails instead of waiting", async () => {
  const gateway = await refusingGateway("401 Unauthorized");
  const runner = new IntelligenceAgentRunner({
    url: gateway.url,
    authToken: "cpk-1_aaaaaaaa_bbbbbbbbbbbbbbbbbbbbbbbb",
  });
  let failure: unknown;
  const subscription = runner
    .connect({ threadId: "refused-connect" })
    .subscribe({
      error: (error) => {
        failure = error;
      },
    });
  try {
    await vi.waitFor(() => expect(failure).toBeInstanceOf(Error), {
      timeout: 8_000,
      interval: 50,
    });
    expect((failure as Error).name).toBe("IntelligenceAuthRefusedError");
    expect((failure as Error).message).toContain("HTTP 401");
  } finally {
    subscription.unsubscribe();
    await gateway.close();
  }
}, 10_000);
