import { Observable } from "rxjs";
import { describe, it, expect, vi } from "vitest";
import type { BaseEvent } from "@ag-ui/client";
import { handleConnectAgent } from "../handlers/handle-connect";
import type { CopilotRuntime } from "../core/runtime";
import { resolveForwardHeadersPolicy } from "../handlers/header-utils";
import type { AgentRunnerConnectRequest } from "../runner/agent-runner";
import { IntelligenceAgentRunner } from "../runner/intelligence";

describe("handleConnectAgent", () => {
  const createMockRuntime = (
    agents: Record<string, unknown> = {},
    connectHandler?: (
      request: AgentRunnerConnectRequest,
    ) => Observable<BaseEvent>,
  ): CopilotRuntime => {
    return {
      agents: Promise.resolve(agents),
      transcriptionService: undefined,
      beforeRequestMiddleware: undefined,
      afterRequestMiddleware: undefined,
      forwardHeadersPolicy: resolveForwardHeadersPolicy(undefined),
      runner: {
        run: () =>
          new Observable<BaseEvent>((subscriber) => {
            subscriber.complete();
          }),
        connect:
          connectHandler ??
          (() =>
            new Observable<BaseEvent>((subscriber) => {
              subscriber.complete();
            })),
        isRunning: async () => false,
        stop: async () => false,
      },
    } as unknown as CopilotRuntime;
  };

  it("should return 404 when agent does not exist", async () => {
    const runtime = createMockRuntime({});
    const request = new Request(
      "https://example.com/agent/nonexistent/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: "thread-1",
          runId: "run-1",
          state: {},
          messages: [],
          tools: [],
          context: [],
          forwardedProps: {},
        }),
      },
    );

    const response = await handleConnectAgent({
      runtime,
      request,
      agentId: "nonexistent-agent",
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toBe("application/json");

    const body = await response.json();
    expect(body).toEqual({
      error: "Agent not found",
      message: "Agent 'nonexistent-agent' does not exist",
    });
  });

  it("forwards only authorization and custom x- headers to runner.connect()", async () => {
    const recordedRequests: AgentRunnerConnectRequest[] = [];
    let resolveConnect: (() => void) | undefined;
    const connectInvoked = new Promise<void>((resolve) => {
      resolveConnect = resolve;
    });

    const runtime = createMockRuntime(
      { "test-agent": { clone: () => ({}) } },
      (request: AgentRunnerConnectRequest) =>
        new Observable<BaseEvent>((subscriber) => {
          recordedRequests.push(request);
          resolveConnect?.();
          subscriber.complete();
        }),
    );

    const requestBody = {
      threadId: "thread-1",
      runId: "run-1",
      state: {},
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {},
    };

    const request = new Request(
      "https://example.com/agent/test-agent/connect",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Custom": "custom-value",
          "X-Another-Header": "another-value",
          Authorization: "Bearer forwarded-token",
          Origin: "http://localhost:4200",
          "User-Agent": "test-agent",
        },
        body: JSON.stringify(requestBody),
      },
    );

    const response = await handleConnectAgent({
      runtime,
      request,
      agentId: "test-agent",
    });

    expect(response.status).toBe(200);
    await connectInvoked;

    expect(recordedRequests).toHaveLength(1);
    expect(recordedRequests[0].threadId).toBe("thread-1");
    expect(recordedRequests[0].headers).toMatchObject({
      authorization: "Bearer forwarded-token",
      "x-custom": "custom-value",
      "x-another-header": "another-value",
    });
    expect(recordedRequests[0].headers).not.toHaveProperty("origin");
    expect(recordedRequests[0].headers).not.toHaveProperty("content-type");
    expect(recordedRequests[0].headers).not.toHaveProperty("user-agent");
  });

  it("merges forwardable inbound headers onto the cloned agent's headers (#3170)", async () => {
    // Regression: connect cloned the agent but never ran the same
    // per-request configuration as /run, so `agent.headers` on the clone
    // missed the caller's Authorization even though /run forwarded it.
    const clonedAgent: { headers?: Record<string, string> } = {
      headers: { "x-server-configured": "keep-me" },
    };
    const runtime = createMockRuntime({
      "test-agent": { clone: () => clonedAgent },
    });

    const request = new Request(
      "https://example.com/agent/test-agent/connect",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer forwarded-token",
          "X-Custom": "custom-value",
        },
        body: JSON.stringify({
          threadId: "thread-1",
          runId: "run-1",
          state: {},
          messages: [],
          tools: [],
          context: [],
          forwardedProps: {},
        }),
      },
    );

    const response = await handleConnectAgent({
      runtime,
      request,
      agentId: "test-agent",
    });

    expect(response.status).toBe(200);
    expect(clonedAgent.headers).toMatchObject({
      authorization: "Bearer forwarded-token",
      "x-custom": "custom-value",
      "x-server-configured": "keep-me",
    });
    expect(clonedAgent.headers).not.toHaveProperty("content-type");
  });

  it("passes empty headers object when no forwardable headers present", async () => {
    const recordedRequests: AgentRunnerConnectRequest[] = [];
    let resolveConnect: (() => void) | undefined;
    const connectInvoked = new Promise<void>((resolve) => {
      resolveConnect = resolve;
    });

    const runtime = createMockRuntime(
      { "test-agent": { clone: () => ({}) } },
      (request: AgentRunnerConnectRequest) =>
        new Observable<BaseEvent>((subscriber) => {
          recordedRequests.push(request);
          resolveConnect?.();
          subscriber.complete();
        }),
    );

    const requestBody = {
      threadId: "thread-1",
      runId: "run-1",
      state: {},
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {},
    };

    const request = new Request(
      "https://example.com/agent/test-agent/connect",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:4200",
        },
        body: JSON.stringify(requestBody),
      },
    );

    const response = await handleConnectAgent({
      runtime,
      request,
      agentId: "test-agent",
    });

    expect(response.status).toBe(200);
    await connectInvoked;

    expect(recordedRequests).toHaveLength(1);
    expect(recordedRequests[0].headers).toEqual({});
  });

  it("forwards lastSeenEventId from the connect request body to runner.connect()", async () => {
    const recordedRequests: AgentRunnerConnectRequest[] = [];
    let resolveConnect: (() => void) | undefined;
    const connectInvoked = new Promise<void>((resolve) => {
      resolveConnect = resolve;
    });

    const runtime = createMockRuntime(
      { "test-agent": { clone: () => ({}) } },
      (request: AgentRunnerConnectRequest) =>
        new Observable<BaseEvent>((subscriber) => {
          recordedRequests.push(request);
          resolveConnect?.();
          subscriber.complete();
        }),
    );

    const request = new Request(
      "https://example.com/agent/test-agent/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: "thread-1",
          runId: "run-1",
          state: {},
          messages: [],
          tools: [],
          context: [],
          forwardedProps: {},
          lastSeenEventId: "event-42",
        }),
      },
    );

    const response = await handleConnectAgent({
      runtime,
      request,
      agentId: "test-agent",
    });

    expect(response.status).toBe(200);
    await connectInvoked;

    expect(recordedRequests).toHaveLength(1);
    expect(recordedRequests[0].lastSeenEventId).toBe("event-42");
  });

  it.each([
    ["explicit null", { lastSeenEventId: null }],
    ["omitted field", {}],
  ])(
    "forwards lastSeenEventId as null when connect request has %s",
    async (_label, extraBody) => {
      const recordedRequests: AgentRunnerConnectRequest[] = [];
      let resolveConnect: (() => void) | undefined;
      const connectInvoked = new Promise<void>((resolve) => {
        resolveConnect = resolve;
      });

      const runtime = createMockRuntime(
        { "test-agent": { clone: () => ({}) } },
        (request: AgentRunnerConnectRequest) =>
          new Observable<BaseEvent>((subscriber) => {
            recordedRequests.push(request);
            resolveConnect?.();
            subscriber.complete();
          }),
      );

      const request = new Request(
        "https://example.com/agent/test-agent/connect",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId: "thread-1",
            runId: "run-1",
            state: {},
            messages: [],
            tools: [],
            context: [],
            forwardedProps: {},
            ...extraBody,
          }),
        },
      );

      const response = await handleConnectAgent({
        runtime,
        request,
        agentId: "test-agent",
      });

      expect(response.status).toBe(200);
      await connectInvoked;

      expect(recordedRequests).toHaveLength(1);
      expect(recordedRequests[0].lastSeenEventId).toBeNull();
    },
  );

  describe("IntelligenceAgentRunner connect planning path", () => {
    const createConnectRequest = (
      headers?: Record<string, string>,
      lastSeenEventId?: string | null,
    ) =>
      new Request("https://example.com/agent/my-agent/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          threadId: "thread-1",
          runId: "run-1",
          state: {},
          messages: [],
          tools: [],
          context: [],
          forwardedProps: {},
          ...(lastSeenEventId !== undefined ? { lastSeenEventId } : {}),
        }),
      });

    /** Loose mock type for CopilotKitIntelligence — avoids `as any` while the class has private fields. */
    interface MockIntelligencePlatform {
      [key: string]: ((...args: any[]) => any) | undefined;
    }

    const createIntelligenceRuntime = (platform?: MockIntelligencePlatform) => {
      const runner = Object.create(IntelligenceAgentRunner.prototype);
      runner.connect = vi.fn(
        () =>
          new Observable<BaseEvent>((subscriber) => {
            subscriber.complete();
          }),
      );
      return {
        agents: Promise.resolve({
          "my-agent": { clone: () => ({}) },
        }),
        transcriptionService: undefined,
        beforeRequestMiddleware: undefined,
        afterRequestMiddleware: undefined,
        runner,
        mode: "intelligence",
        identifyUser: vi
          .fn()
          .mockResolvedValue({ id: "user-1", name: "User One" }),
        intelligence: {
          ɵgetClientWsUrl: vi.fn(() => "wss://runtime.example/client"),
          ...platform,
        },
      } as unknown as CopilotRuntime;
    };

    it("returns runtime websocket connection credentials when available", async () => {
      const platform = {
        ɵconnectThread: vi.fn().mockResolvedValue({
          threadId: "thread-1",
          joinToken: "jt-connect-1",
        }),
      };
      const runtime = createIntelligenceRuntime(platform);

      const response = await handleConnectAgent({
        runtime,
        request: createConnectRequest(),
        agentId: "my-agent",
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/json");
      const body = await response.json();
      expect(body).toEqual({
        threadId: "thread-1",
        joinToken: "jt-connect-1",
        realtime: {
          clientUrl: "wss://runtime.example/client",
          topic: "thread:thread-1",
        },
      });
      expect(platform.ɵconnectThread).toHaveBeenCalledWith({
        threadId: "thread-1",
        userId: "user-1",
        agentId: "my-agent",
      });
    });

    it("does not restamp historical replay plans during connect", async () => {
      const platform = {
        ɵconnectThread: vi.fn().mockResolvedValue({
          threadId: "thread-1",
          joinToken: "jt-connect-1",
        }),
      };
      const runtime = createIntelligenceRuntime(platform);

      const response = await handleConnectAgent({
        runtime,
        request: createConnectRequest(),
        agentId: "my-agent",
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({
        threadId: "thread-1",
        joinToken: "jt-connect-1",
        realtime: {
          clientUrl: "wss://runtime.example/client",
          topic: "thread:thread-1",
        },
      });
    });

    it("returns 204 when connect targets a fresh thread", async () => {
      const platform = {
        ɵconnectThread: vi.fn().mockResolvedValue(null),
        createThread: vi.fn(),
      };
      const runtime = createIntelligenceRuntime(platform);

      const response = await handleConnectAgent({
        runtime,
        request: createConnectRequest(),
        agentId: "my-agent",
      });

      expect(response.status).toBe(204);
      expect(platform.createThread).not.toHaveBeenCalled();
      expect(platform.ɵconnectThread).toHaveBeenCalledTimes(1);
      expect(platform.ɵconnectThread).toHaveBeenCalledWith({
        threadId: "thread-1",
        userId: "user-1",
        agentId: "my-agent",
      });
    });

    it("reports an unreachable platform as 502, not 404", async () => {
      // A thrown error with no status never reached the platform: a socket
      // timeout, DNS failure, or connection reset. 404 would assert the thread
      // does not exist and send the caller to investigate the wrong thing.
      const platform = {
        ɵconnectThread: vi
          .fn()
          .mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.1:4201")),
      };
      const runtime = createIntelligenceRuntime(platform);

      const response = await handleConnectAgent({
        runtime,
        request: createConnectRequest(),
        agentId: "my-agent",
      });

      expect(response.status).toBe(502);
      const body = await response.json();
      expect(body.error).toBe("Connect request failed");
      // The real cause reaches the caller instead of only server-side stderr.
      expect(body.message).toBe("connect ECONNREFUSED 10.0.0.1:4201");
    });

    it("passes a platform 500 through instead of relabelling it 404", async () => {
      // Regression from a production incident. Redis filled, app-api returned
      // 500 on the join-code write, and the browser was told the connect plan
      // was not available with a 404. The platform was up and the request was
      // retryable; the reported status said neither.
      const platform = {
        ɵconnectThread: vi.fn().mockRejectedValue(
          Object.assign(new Error("Intelligence platform error 500"), {
            status: 500,
          }),
        ),
      };
      const runtime = createIntelligenceRuntime(platform);

      const response = await handleConnectAgent({
        runtime,
        request: createConnectRequest(),
        agentId: "my-agent",
      });

      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body.error).toBe("Connect request failed");
      expect(body.message).toBe("Intelligence platform error 500");
    });

    it("passes a platform 503 through so the caller knows to retry", async () => {
      const platform = {
        ɵconnectThread: vi.fn().mockRejectedValue(
          Object.assign(new Error("Service Unavailable"), {
            status: 503,
          }),
        ),
      };
      const runtime = createIntelligenceRuntime(platform);

      const response = await handleConnectAgent({
        runtime,
        request: createConnectRequest(),
        agentId: "my-agent",
      });

      expect(response.status).toBe(503);
    });

    it("still reports a genuine platform 404 as 404", async () => {
      // The rejection branch must keep working: a real not-found is not the same
      // as an unreachable platform, and widening the pass-through must not blur
      // the two.
      const platform = {
        ɵconnectThread: vi.fn().mockRejectedValue(
          Object.assign(new Error("thread not found"), {
            status: 404,
          }),
        ),
      };
      const runtime = createIntelligenceRuntime(platform);

      const response = await handleConnectAgent({
        runtime,
        request: createConnectRequest(),
        agentId: "my-agent",
      });

      expect(response.status).toBe(404);
      const body = await response.json();
      expect(body.error).toBe("Connect request rejected");
      expect(body.message).toBe("thread not found");
    });

    it("preserves platform not found errors when connect fails with 404", async () => {
      const platform = {
        ɵconnectThread: vi.fn().mockRejectedValue(
          Object.assign(new Error("Intelligence platform error 404"), {
            status: 404,
          }),
        ),
      };
      const runtime = createIntelligenceRuntime(platform);

      const response = await handleConnectAgent({
        runtime,
        request: createConnectRequest(),
        agentId: "my-agent",
      });

      expect(response.status).toBe(404);
      const body = await response.json();
      expect(body).toEqual({
        error: "Connect request rejected",
        message: "Intelligence platform error 404",
      });
    });

    it("preserves platform validation errors when connect fails validation", async () => {
      const platform = {
        ɵconnectThread: vi.fn().mockRejectedValue(
          Object.assign(new Error("Intelligence platform error 400"), {
            status: 400,
          }),
        ),
      };
      const runtime = createIntelligenceRuntime(platform);

      const response = await handleConnectAgent({
        runtime,
        request: createConnectRequest(),
        agentId: "my-agent",
      });

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toBe("Connect request rejected");
    });

    it("preserves platform ownership conflicts when connect fails authorization", async () => {
      const platform = {
        ɵconnectThread: vi.fn().mockRejectedValue(
          Object.assign(new Error("Intelligence platform error 403"), {
            status: 403,
          }),
        ),
      };
      const runtime = createIntelligenceRuntime(platform);

      const response = await handleConnectAgent({
        runtime,
        request: createConnectRequest(),
        agentId: "my-agent",
      });

      expect(response.status).toBe(403);
      const body = await response.json();
      expect(body.error).toBe("Connect request rejected");
    });

    it("does not forward replay cursors to the credentials-only CopilotKit Intelligence connect", async () => {
      const platform = {
        ɵconnectThread: vi.fn().mockResolvedValue(null),
      };
      const runtime = createIntelligenceRuntime(platform);

      const response = await handleConnectAgent({
        runtime,
        request: createConnectRequest(undefined, "event-9"),
        agentId: "my-agent",
      });

      expect(response.status).toBe(204);
      expect(platform.ɵconnectThread).toHaveBeenCalledWith({
        threadId: "thread-1",
        userId: "user-1",
        agentId: "my-agent",
      });
    });

    it("uses identifyUser instead of a conflicting X-User-Id header", async () => {
      const platform = {
        ɵconnectThread: vi.fn().mockResolvedValue(null),
      };
      const identifyUser = vi
        .fn()
        .mockResolvedValue({ id: "resolved-user", name: "Resolved User" });
      const runtime = createIntelligenceRuntime(platform);
      Object.assign(runtime, { identifyUser });
      const request = createConnectRequest(
        { "X-User-Id": "legacy-user" },
        "event-9",
      );

      const response = await handleConnectAgent({
        runtime,
        request,
        agentId: "my-agent",
      });

      expect(response.status).toBe(204);
      expect(identifyUser).toHaveBeenCalledTimes(1);
      expect(identifyUser).toHaveBeenCalledWith(request);
      expect(platform.ɵconnectThread).toHaveBeenCalledWith({
        threadId: "thread-1",
        userId: "resolved-user",
        agentId: "my-agent",
      });
    });

    it("returns 400 when identifyUser returns an invalid id", async () => {
      const platform = {
        ɵconnectThread: vi.fn(),
      };
      const runtime = createIntelligenceRuntime(platform);
      Object.assign(runtime, {
        identifyUser: vi.fn().mockResolvedValue({ id: "", name: "User" }),
      });

      const response = await handleConnectAgent({
        runtime,
        request: createConnectRequest(),
        agentId: "my-agent",
      });

      expect(response.status).toBe(400);
      expect(platform.ɵconnectThread).not.toHaveBeenCalled();
    });

    it("returns 400 when identifyUser returns an invalid name", async () => {
      const platform = {
        ɵconnectThread: vi.fn(),
      };
      const runtime = createIntelligenceRuntime(platform);
      Object.assign(runtime, {
        identifyUser: vi.fn().mockResolvedValue({ id: "user-1", name: "" }),
      });

      const response = await handleConnectAgent({
        runtime,
        request: createConnectRequest(),
        agentId: "my-agent",
      });

      expect(response.status).toBe(400);
      expect(platform.ɵconnectThread).not.toHaveBeenCalled();
    });

    it("returns 500 when identifyUser throws", async () => {
      const platform = {
        ɵconnectThread: vi.fn(),
      };
      const runtime = createIntelligenceRuntime(platform);
      Object.assign(runtime, {
        identifyUser: vi.fn().mockRejectedValue(new Error("auth failed")),
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const response = await handleConnectAgent({
          runtime,
          request: createConnectRequest(),
          agentId: "my-agent",
        });

        expect(response.status).toBe(500);
        expect(platform.ɵconnectThread).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe("telemetry", () => {
    it("captures oss.runtime.copilot_request_created on every invocation", async () => {
      const { telemetry } = await import("../telemetry");
      const captureSpy = vi
        .spyOn(telemetry, "capture")
        .mockResolvedValue(undefined);

      try {
        // A registered agent: the event is captured only once the agent id
        // has been validated, so an unknown id emits nothing at all.
        const runtime = createMockRuntime({
          "test-agent": { clone: () => ({}) },
        });
        const request = new Request("https://example.com/agent/test/connect", {
          method: "POST",
        });
        await handleConnectAgent({
          runtime,
          request,
          agentId: "test-agent",
        });

        expect(captureSpy).toHaveBeenCalledWith(
          "oss.runtime.copilot_request_created",
          expect.objectContaining({
            requestType: "connect",
            "cloud.api_key_provided": false,
          }),
        );
      } finally {
        captureSpy.mockRestore();
      }
    });

    it("captures nothing when the agent does not exist", async () => {
      // A client retry-looping against an unknown agent used to bill one
      // event per attempt, indefinitely: the capture ran before the 404.
      const { telemetry } = await import("../telemetry");
      const captureSpy = vi
        .spyOn(telemetry, "capture")
        .mockResolvedValue(undefined);

      try {
        const runtime = createMockRuntime({});
        for (let attempt = 0; attempt < 3; attempt++) {
          const response = await handleConnectAgent({
            runtime,
            request: new Request("https://example.com/agent/test/connect", {
              method: "POST",
            }),
            agentId: "nonexistent-agent",
          });
          expect(response.status).toBe(404);
        }

        expect(captureSpy).not.toHaveBeenCalledWith(
          "oss.runtime.copilot_request_created",
          expect.anything(),
        );
      } finally {
        captureSpy.mockRestore();
      }
    });

    it("includes cloud.public_api_key when x-copilotcloud-public-api-key header is set", async () => {
      const { telemetry } = await import("../telemetry");
      const captureSpy = vi
        .spyOn(telemetry, "capture")
        .mockResolvedValue(undefined);

      try {
        const runtime = createMockRuntime({
          "test-agent": { clone: () => ({}) },
        });
        const request = new Request("https://example.com/agent/test/connect", {
          method: "POST",
          headers: {
            "x-copilotcloud-public-api-key": "ck_pub_connect_test",
          },
        });

        await handleConnectAgent({
          runtime,
          request,
          agentId: "test-agent",
        });

        expect(captureSpy).toHaveBeenCalledWith(
          "oss.runtime.copilot_request_created",
          expect.objectContaining({
            "cloud.api_key_provided": true,
            "cloud.public_api_key": "ck_pub_connect_test",
          }),
        );
      } finally {
        captureSpy.mockRestore();
      }
    });
  });
});
