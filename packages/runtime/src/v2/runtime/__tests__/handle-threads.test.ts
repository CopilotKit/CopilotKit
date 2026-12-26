import { describe, expect, it, vi } from "vitest";

import {
  handleArchiveThread,
  handleClearThreads,
  handleDeleteThread,
  handleGetThreadEvents,
  handleGetThreadMessages,
  handleGetThreadState,
  handleListThreads,
  handleSubscribeToThreads,
  handleUpdateThread,
} from "../handlers/handle-threads";
import { CopilotRuntime } from "../core/runtime";
import { InMemoryAgentRunner } from "../runner/in-memory";
import { PlatformRequestError } from "../intelligence-platform/client";

describe("thread handlers", () => {
  const createIdentifyUser = () =>
    vi.fn().mockResolvedValue({ id: "user-1", name: "User One" });

  const createIntelligenceRuntime = (options?: {
    identifyUser?: (
      request: Request,
    ) => { id: string; name: string } | Promise<{ id: string; name: string }>;
    intelligence?: Record<string, unknown>;
  }) =>
    ({
      agents: Promise.resolve({}),
      transcriptionService: undefined,
      beforeRequestMiddleware: undefined,
      afterRequestMiddleware: undefined,
      runner: {
        run: vi.fn(),
        connect: vi.fn(),
        isRunning: vi.fn(),
        stop: vi.fn(),
      },
      mode: "intelligence",
      generateThreadNames: false,
      identifyUser: options?.identifyUser ?? createIdentifyUser(),
      // Events and state reads first confirm the thread through the
      // user-scoped `getThread`; by default the user can see the thread.
      intelligence: options?.intelligence && {
        getThread: vi
          .fn()
          .mockImplementation(({ threadId }: { threadId: string }) =>
            Promise.resolve({ id: threadId, name: null }),
          ),
        ...options.intelligence,
      },
    }) as unknown as CopilotRuntime;

  const createMutationRequest = (
    path: string,
    method: "PATCH" | "POST" | "DELETE",
    body: Record<string, unknown>,
  ) =>
    new Request(`https://example.com${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  it("returns empty thread list when intelligence is not configured for listThreads", async () => {
    const runtime = new CopilotRuntime({
      agents: {},
      threads: { access: "open" },
    });

    const response = await handleListThreads({
      runtime,
      request: new Request("https://example.com/threads?agentId=agent-1"),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      threads: [],
      nextCursor: null,
    });
  });

  it("lists threads using identifyUser and the request agentId", async () => {
    const intelligence = {
      listThreads: vi.fn().mockResolvedValue({
        threads: [{ id: "thread-1", name: "Hello" }],
        joinCode: "jc-1",
      }),
    };
    const identifyUser = createIdentifyUser();
    const runtime = createIntelligenceRuntime({ intelligence, identifyUser });
    const request = new Request("https://example.com/threads?agentId=agent-1");

    const response = await handleListThreads({
      runtime,
      request,
    });

    expect(response.status).toBe(200);
    expect(identifyUser).toHaveBeenCalledTimes(1);
    expect(identifyUser).toHaveBeenCalledWith(request);
    expect(intelligence.listThreads).toHaveBeenCalledWith({
      userId: "user-1",
      agentId: "agent-1",
    });
  });

  it("returns 400 when identifyUser returns an invalid id for thread list", async () => {
    const intelligence = {
      listThreads: vi.fn(),
    };
    const runtime = createIntelligenceRuntime({
      intelligence,
      identifyUser: vi.fn().mockResolvedValue({ id: "", name: "User" }),
    });

    const response = await handleListThreads({
      runtime,
      request: new Request("https://example.com/threads?agentId=agent-1"),
    });

    expect(response.status).toBe(400);
    expect(intelligence.listThreads).not.toHaveBeenCalled();
  });

  // backend/runtime-endpoints documents agentId as required with Intelligence.
  it("returns 400 when the thread list request has no agentId", async () => {
    const intelligence = {
      listThreads: vi.fn(),
    };
    const runtime = createIntelligenceRuntime({ intelligence });

    const response = await handleListThreads({
      runtime,
      request: new Request("https://example.com/threads"),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "Valid agentId query param is required",
    });
    expect(intelligence.listThreads).not.toHaveBeenCalled();
  });

  it("lists every local thread when the request has no agentId", async () => {
    const runtime = new CopilotRuntime({
      agents: {},
      runner: new InMemoryAgentRunner(),
      threads: { access: "open" },
    });

    const response = await handleListThreads({
      runtime,
      request: new Request("https://example.com/threads"),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      threads: [],
      nextCursor: null,
    });
  });

  it("returns 400 when identifyUser returns an invalid name for thread list", async () => {
    const intelligence = {
      listThreads: vi.fn(),
    };
    const runtime = createIntelligenceRuntime({
      intelligence,
      identifyUser: vi.fn().mockResolvedValue({ id: "user-1", name: "" }),
    });

    const response = await handleListThreads({
      runtime,
      request: new Request("https://example.com/threads?agentId=agent-1"),
    });

    expect(response.status).toBe(400);
    expect(intelligence.listThreads).not.toHaveBeenCalled();
  });

  it("returns 500 when identifyUser throws for thread subscription", async () => {
    const intelligence = {
      ɵsubscribeToThreads: vi.fn(),
    };
    const runtime = createIntelligenceRuntime({
      intelligence,
      identifyUser: vi.fn().mockRejectedValue(new Error("auth failed")),
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const response = await handleSubscribeToThreads({
        runtime,
        request: new Request("https://example.com/threads/subscribe", {
          method: "POST",
        }),
      });

      expect(response.status).toBe(500);
      expect(intelligence.ɵsubscribeToThreads).not.toHaveBeenCalled();
      // The handler must log the auth failure so an operator looking at
      // the runtime logs sees why the request 500ed. Asserting the
      // operation name ("identifying user") catches a
      // regression that swaps the diagnostic for a generic placeholder.
      // The throw originates inside `resolveIntelligenceUser`, which
      // logs and returns 500 before `subscribeToThreads` is reached.
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Error identifying user"),
        expect.any(Error),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("updates, archives, and deletes threads using identifyUser and ignoring request userId", async () => {
    const intelligence = {
      updateThread: vi
        .fn()
        .mockResolvedValue({ id: "thread-1", name: "Renamed" }),
      archiveThread: vi.fn().mockResolvedValue(undefined),
      deleteThread: vi.fn().mockResolvedValue(undefined),
    };
    const identifyUser = createIdentifyUser();
    const runtime = createIntelligenceRuntime({ intelligence, identifyUser });
    const mutationBody = {
      userId: "ignored-user",
      agentId: "agent-1",
      name: "Renamed",
    };

    const updateRequest = createMutationRequest(
      "/threads/thread-1",
      "PATCH",
      mutationBody,
    );
    const updateResponse = await handleUpdateThread({
      runtime,
      request: updateRequest,
      threadId: "thread-1",
    });
    expect(updateResponse.status).toBe(200);
    expect(identifyUser).toHaveBeenCalledWith(updateRequest);
    expect(intelligence.updateThread).toHaveBeenCalledWith({
      threadId: "thread-1",
      userId: "user-1",
      agentId: "agent-1",
      updates: { name: "Renamed" },
    });

    const archiveRequest = createMutationRequest(
      "/threads/thread-1/archive",
      "POST",
      mutationBody,
    );
    const archiveResponse = await handleArchiveThread({
      runtime,
      request: archiveRequest,
      threadId: "thread-1",
    });
    expect(archiveResponse.status).toBe(200);
    expect(identifyUser).toHaveBeenCalledWith(archiveRequest);
    expect(intelligence.archiveThread).toHaveBeenCalledWith({
      threadId: "thread-1",
      userId: "user-1",
      agentId: "agent-1",
    });

    const deleteRequest = createMutationRequest(
      "/threads/thread-1",
      "DELETE",
      mutationBody,
    );
    const deleteResponse = await handleDeleteThread({
      runtime,
      request: deleteRequest,
      threadId: "thread-1",
    });
    expect(deleteResponse.status).toBe(200);
    expect(identifyUser).toHaveBeenCalledWith(deleteRequest);
    expect(identifyUser).toHaveBeenCalledTimes(3);
    expect(intelligence.deleteThread).toHaveBeenCalledWith({
      threadId: "thread-1",
      userId: "user-1",
      agentId: "agent-1",
    });
  });

  it("subscribes to threads using identifyUser", async () => {
    const intelligence = {
      ɵsubscribeToThreads: vi
        .fn()
        .mockResolvedValue({ joinToken: "join-token-1" }),
    };
    const identifyUser = createIdentifyUser();
    const runtime = createIntelligenceRuntime({ intelligence, identifyUser });
    const request = new Request("https://example.com/threads/subscribe", {
      method: "POST",
    });

    const response = await handleSubscribeToThreads({
      runtime,
      request,
    });

    expect(response.status).toBe(200);
    expect(identifyUser).toHaveBeenCalledTimes(1);
    expect(identifyUser).toHaveBeenCalledWith(request);
    await expect(response.json()).resolves.toEqual({
      joinToken: "join-token-1",
    });
    expect(intelligence.ɵsubscribeToThreads).toHaveBeenCalledWith({
      userId: "user-1",
    });
  });

  it("returns 400 when agentId is invalid for thread mutations", async () => {
    const intelligence = {
      updateThread: vi.fn(),
    };
    const runtime = createIntelligenceRuntime({ intelligence });

    const response = await handleUpdateThread({
      runtime,
      request: new Request("https://example.com/threads/thread-1", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: "" }),
      }),
      threadId: "thread-1",
    });

    expect(response.status).toBe(400);
    expect(intelligence.updateThread).not.toHaveBeenCalled();
  });

  it("returns 400 when identifyUser returns an invalid id for thread mutations", async () => {
    const intelligence = {
      updateThread: vi.fn(),
      archiveThread: vi.fn(),
      deleteThread: vi.fn(),
    };
    const runtime = createIntelligenceRuntime({
      intelligence,
      identifyUser: vi.fn().mockResolvedValue({ id: "", name: "User" }),
    });

    const updateResponse = await handleUpdateThread({
      runtime,
      request: createMutationRequest("/threads/thread-1", "PATCH", {
        agentId: "agent-1",
      }),
      threadId: "thread-1",
    });
    expect(updateResponse.status).toBe(400);

    const archiveResponse = await handleArchiveThread({
      runtime,
      request: createMutationRequest("/threads/thread-1/archive", "POST", {
        agentId: "agent-1",
      }),
      threadId: "thread-1",
    });
    expect(archiveResponse.status).toBe(400);

    const deleteResponse = await handleDeleteThread({
      runtime,
      request: createMutationRequest("/threads/thread-1", "DELETE", {
        agentId: "agent-1",
      }),
      threadId: "thread-1",
    });
    expect(deleteResponse.status).toBe(400);

    expect(intelligence.updateThread).not.toHaveBeenCalled();
    expect(intelligence.archiveThread).not.toHaveBeenCalled();
    expect(intelligence.deleteThread).not.toHaveBeenCalled();
  });

  it("returns 400 when identifyUser returns an invalid name for thread mutations", async () => {
    const intelligence = {
      updateThread: vi.fn(),
      archiveThread: vi.fn(),
      deleteThread: vi.fn(),
    };
    const runtime = createIntelligenceRuntime({
      intelligence,
      identifyUser: vi.fn().mockResolvedValue({ id: "user-1", name: "" }),
    });

    const updateResponse = await handleUpdateThread({
      runtime,
      request: createMutationRequest("/threads/thread-1", "PATCH", {
        agentId: "agent-1",
      }),
      threadId: "thread-1",
    });
    expect(updateResponse.status).toBe(400);

    const archiveResponse = await handleArchiveThread({
      runtime,
      request: createMutationRequest("/threads/thread-1/archive", "POST", {
        agentId: "agent-1",
      }),
      threadId: "thread-1",
    });
    expect(archiveResponse.status).toBe(400);

    const deleteResponse = await handleDeleteThread({
      runtime,
      request: createMutationRequest("/threads/thread-1", "DELETE", {
        agentId: "agent-1",
      }),
      threadId: "thread-1",
    });
    expect(deleteResponse.status).toBe(400);

    expect(intelligence.updateThread).not.toHaveBeenCalled();
    expect(intelligence.archiveThread).not.toHaveBeenCalled();
    expect(intelligence.deleteThread).not.toHaveBeenCalled();
  });

  it("returns 422 when intelligence is not configured for thread mutations", async () => {
    const runtime = new CopilotRuntime({
      agents: {},
      threads: { access: "open" },
    });
    const buildRequest = (method: "PATCH" | "POST" | "DELETE") =>
      new Request("https://example.com/threads/thread-1", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-1", agentId: "agent-1" }),
      });

    const updateResponse = await handleUpdateThread({
      runtime,
      request: buildRequest("PATCH"),
      threadId: "thread-1",
    });
    expect(updateResponse.status).toBe(422);

    const archiveResponse = await handleArchiveThread({
      runtime,
      request: buildRequest("POST"),
      threadId: "thread-1",
    });
    expect(archiveResponse.status).toBe(422);

    // Use the real DELETE method here — Request.clone() preserves the
    // method of the original, so re-using a POST clone for the delete
    // path silently exercises the wrong verb.
    const deleteResponse = await handleDeleteThread({
      runtime,
      request: buildRequest("DELETE"),
      threadId: "thread-1",
    });
    expect(deleteResponse.status).toBe(422);
  });

  describe("handleClearThreads", () => {
    it("clears the caller's in-memory threads and returns 204 for InMemoryAgentRunner", async () => {
      const runner = new InMemoryAgentRunner();
      const clearThreadsSpy = vi.spyOn(runner, "clearThreads");
      const runtime = new CopilotRuntime({
        agents: {},
        runner,
        threads: { access: "open" },
      });

      const response = await handleClearThreads({
        runtime,
        request: new Request("https://example.com/threads"),
      });

      expect(response.status).toBe(204);
      expect(clearThreadsSpy).toHaveBeenCalledTimes(1);
      expect(clearThreadsSpy).toHaveBeenCalledWith({ ownerId: "" });
    });

    it("returns 204 without touching state when intelligence runtime is configured", async () => {
      const intelligence = { listThreads: vi.fn() };
      const runtime = createIntelligenceRuntime({ intelligence });

      const response = await handleClearThreads({
        runtime,
        request: new Request("https://example.com/threads"),
      });

      expect(response.status).toBe(204);
      expect(intelligence.listThreads).not.toHaveBeenCalled();
    });
  });

  describe("handleGetThreadMessages", () => {
    it("returns messages from the in-memory runner for a known thread", async () => {
      const runner = new InMemoryAgentRunner();
      vi.spyOn(runner, "getThreadMessages").mockReturnValue([
        { id: "m1", role: "user", content: "hello" } as never,
        { id: "m2", role: "assistant", content: "hi there" } as never,
      ]);
      const runtime = new CopilotRuntime({
        agents: {},
        runner,
        threads: { access: "open" },
      });

      const response = await handleGetThreadMessages({
        runtime,
        request: new Request("https://example.com/threads/thread-1/messages"),
        threadId: "thread-1",
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.messages).toHaveLength(2);
      expect(body.messages[0]).toMatchObject({
        id: "m1",
        role: "user",
        content: "hello",
      });
      expect(body.messages[1]).toMatchObject({
        id: "m2",
        role: "assistant",
        content: "hi there",
      });
    });

    it("returns empty messages for an unknown threadId", async () => {
      const runtime = new CopilotRuntime({
        agents: {},
        threads: { access: "open" },
      });

      const response = await handleGetThreadMessages({
        runtime,
        request: new Request(
          "https://example.com/threads/nonexistent/messages",
        ),
        threadId: "nonexistent",
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.messages).toEqual([]);
    });

    it("delegates to intelligence.getThreadMessages when intelligence is configured", async () => {
      const intelligence = {
        getThreadMessages: vi
          .fn()
          .mockResolvedValue({ messages: [{ id: "m1" }] }),
      };
      const identifyUser = createIdentifyUser();
      const runtime = createIntelligenceRuntime({ intelligence, identifyUser });

      const response = await handleGetThreadMessages({
        runtime,
        request: new Request("https://example.com/threads/thread-1/messages"),
        threadId: "thread-1",
      });

      expect(response.status).toBe(200);
      // The handler must propagate the platform's response body verbatim —
      // assert it explicitly so a regression that swaps in a stubbed body
      // (e.g. `{ messages: [] }`) is caught.
      const body = await response.json();
      expect(body.messages).toEqual([{ id: "m1" }]);
      expect(intelligence.getThreadMessages).toHaveBeenCalledWith({
        threadId: "thread-1",
        userId: "user-1",
      });
      expect(identifyUser).toHaveBeenCalledTimes(1);
      expect(identifyUser).toHaveBeenCalledWith(
        expect.objectContaining({ url: expect.stringContaining("thread-1") }),
      );
    });

    it("forwards a valid after query param to intelligence.getThreadMessages", async () => {
      const intelligence = {
        getThreadMessages: vi.fn().mockResolvedValue({ messages: [] }),
      };
      const runtime = createIntelligenceRuntime({ intelligence });

      await handleGetThreadMessages({
        runtime,
        request: new Request(
          "https://example.com/threads/thread-1/messages?after=m-41",
        ),
        threadId: "thread-1",
      });

      expect(intelligence.getThreadMessages).toHaveBeenCalledWith({
        threadId: "thread-1",
        userId: "user-1",
        after: "m-41",
      });
    });

    it.each([
      ["empty", "?after="],
      ["longer than 256 characters", `?after=${"x".repeat(257)}`],
    ])(
      "does not forward an after query param that is %s",
      async (_label, query) => {
        const intelligence = {
          getThreadMessages: vi.fn().mockResolvedValue({ messages: [] }),
        };
        const runtime = createIntelligenceRuntime({ intelligence });

        await handleGetThreadMessages({
          runtime,
          request: new Request(
            `https://example.com/threads/thread-1/messages${query}`,
          ),
          threadId: "thread-1",
        });

        const [params] = intelligence.getThreadMessages.mock.calls[0];
        expect(params).toEqual({ threadId: "thread-1", userId: "user-1" });
        expect(params).not.toHaveProperty("after");
      },
    );

    it("forwards an after query param of exactly 256 characters", async () => {
      const intelligence = {
        getThreadMessages: vi.fn().mockResolvedValue({ messages: [] }),
      };
      const runtime = createIntelligenceRuntime({ intelligence });
      const after = "x".repeat(256);

      await handleGetThreadMessages({
        runtime,
        request: new Request(
          `https://example.com/threads/thread-1/messages?after=${after}`,
        ),
        threadId: "thread-1",
      });

      expect(intelligence.getThreadMessages).toHaveBeenCalledWith({
        threadId: "thread-1",
        userId: "user-1",
        after,
      });
    });

    it("does not pass after when the query param is absent", async () => {
      const intelligence = {
        getThreadMessages: vi.fn().mockResolvedValue({ messages: [] }),
      };
      const runtime = createIntelligenceRuntime({ intelligence });

      await handleGetThreadMessages({
        runtime,
        request: new Request("https://example.com/threads/thread-1/messages"),
        threadId: "thread-1",
      });

      const [params] = intelligence.getThreadMessages.mock.calls[0];
      expect(params).not.toHaveProperty("after");
    });

    it("passes the platform's after field through to the response", async () => {
      const payload = {
        messages: [{ id: "m-42", role: "assistant", content: "Newer" }],
        after: { messageId: "m-41", found: true },
      };
      const intelligence = {
        getThreadMessages: vi.fn().mockResolvedValue(payload),
      };
      const runtime = createIntelligenceRuntime({ intelligence });

      const response = await handleGetThreadMessages({
        runtime,
        request: new Request(
          "https://example.com/threads/thread-1/messages?after=m-41",
        ),
        threadId: "thread-1",
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual(payload);
    });

    it("ignores after on the in-memory runner and returns the full transcript", async () => {
      const runner = new InMemoryAgentRunner();
      vi.spyOn(runner, "getThreadMessages").mockReturnValue([
        { id: "m1", role: "user", content: "hello" } as never,
        { id: "m2", role: "assistant", content: "hi there" } as never,
      ]);
      const runtime = new CopilotRuntime({
        agents: {},
        runner,
        threads: { access: "open" },
      });

      const response = await handleGetThreadMessages({
        runtime,
        request: new Request(
          "https://example.com/threads/thread-1/messages?after=m1",
        ),
        threadId: "thread-1",
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.messages.map((m: { id: string }) => m.id)).toEqual([
        "m1",
        "m2",
      ]);
      expect(body).not.toHaveProperty("after");
    });

    it.each([
      ["1", 1],
      ["50", 50],
      ["1000", 1000],
      ["5000", 5000],
    ])(
      "forwards a positive integer limit query param (%s)",
      async (raw, limit) => {
        const intelligence = {
          getThreadMessages: vi.fn().mockResolvedValue({ messages: [] }),
        };
        const runtime = createIntelligenceRuntime({ intelligence });

        await handleGetThreadMessages({
          runtime,
          request: new Request(
            `https://example.com/threads/thread-1/messages?limit=${raw}`,
          ),
          threadId: "thread-1",
        });

        expect(intelligence.getThreadMessages).toHaveBeenCalledWith({
          threadId: "thread-1",
          userId: "user-1",
          limit,
        });
      },
    );

    it.each([
      ["0", "?limit=0"],
      ["-1", "?limit=-1"],
      ["1.5", "?limit=1.5"],
      ["abc", "?limit=abc"],
      ["empty", "?limit="],
      ["10abc", "?limit=10abc"],
      ["1e3", "?limit=1e3"],
      ["unsafe integer", `?limit=${"9".repeat(20)}`],
    ])(
      "does not forward a limit query param that is %s",
      async (_label, query) => {
        const intelligence = {
          getThreadMessages: vi.fn().mockResolvedValue({ messages: [] }),
        };
        const runtime = createIntelligenceRuntime({ intelligence });

        await handleGetThreadMessages({
          runtime,
          request: new Request(
            `https://example.com/threads/thread-1/messages${query}`,
          ),
          threadId: "thread-1",
        });

        const [params] = intelligence.getThreadMessages.mock.calls[0];
        expect(params).toEqual({ threadId: "thread-1", userId: "user-1" });
        expect(params).not.toHaveProperty("limit");
      },
    );

    it("forwards a valid before query param", async () => {
      const intelligence = {
        getThreadMessages: vi.fn().mockResolvedValue({ messages: [] }),
      };
      const runtime = createIntelligenceRuntime({ intelligence });

      await handleGetThreadMessages({
        runtime,
        request: new Request(
          "https://example.com/threads/thread-1/messages?before=m-41",
        ),
        threadId: "thread-1",
      });

      expect(intelligence.getThreadMessages).toHaveBeenCalledWith({
        threadId: "thread-1",
        userId: "user-1",
        before: "m-41",
      });
    });

    it.each([
      ["empty", "?before="],
      ["longer than 256 characters", `?before=${"x".repeat(257)}`],
    ])(
      "does not forward a before query param that is %s",
      async (_label, query) => {
        const intelligence = {
          getThreadMessages: vi.fn().mockResolvedValue({ messages: [] }),
        };
        const runtime = createIntelligenceRuntime({ intelligence });

        await handleGetThreadMessages({
          runtime,
          request: new Request(
            `https://example.com/threads/thread-1/messages${query}`,
          ),
          threadId: "thread-1",
        });

        const [params] = intelligence.getThreadMessages.mock.calls[0];
        expect(params).toEqual({ threadId: "thread-1", userId: "user-1" });
        expect(params).not.toHaveProperty("before");
      },
    );

    it("forwards a before query param of exactly 256 characters", async () => {
      const intelligence = {
        getThreadMessages: vi.fn().mockResolvedValue({ messages: [] }),
      };
      const runtime = createIntelligenceRuntime({ intelligence });
      const before = "x".repeat(256);

      await handleGetThreadMessages({
        runtime,
        request: new Request(
          `https://example.com/threads/thread-1/messages?before=${before}`,
        ),
        threadId: "thread-1",
      });

      expect(intelligence.getThreadMessages).toHaveBeenCalledWith({
        threadId: "thread-1",
        userId: "user-1",
        before,
      });
    });

    it("forwards after, before and limit together", async () => {
      const intelligence = {
        getThreadMessages: vi.fn().mockResolvedValue({ messages: [] }),
      };
      const runtime = createIntelligenceRuntime({ intelligence });

      await handleGetThreadMessages({
        runtime,
        request: new Request(
          "https://example.com/threads/thread-1/messages?after=m-1&before=m-9&limit=20",
        ),
        threadId: "thread-1",
      });

      expect(intelligence.getThreadMessages).toHaveBeenCalledWith({
        threadId: "thread-1",
        userId: "user-1",
        after: "m-1",
        before: "m-9",
        limit: 20,
      });
    });

    it("passes the platform's before and page fields through to the response", async () => {
      const payload = {
        messages: [{ id: "m-39", role: "user", content: "Older" }],
        before: { messageId: "m-40", found: true },
        page: { hasOlder: true, olderThan: "m-39", truncated: true },
      };
      const intelligence = {
        getThreadMessages: vi.fn().mockResolvedValue(payload),
      };
      const runtime = createIntelligenceRuntime({ intelligence });

      const response = await handleGetThreadMessages({
        runtime,
        request: new Request(
          "https://example.com/threads/thread-1/messages?before=m-40&limit=1",
        ),
        threadId: "thread-1",
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual(payload);
    });

    it("ignores limit and before on the in-memory runner and returns the full transcript", async () => {
      const runner = new InMemoryAgentRunner();
      vi.spyOn(runner, "getThreadMessages").mockReturnValue([
        { id: "m1", role: "user", content: "hello" } as never,
        { id: "m2", role: "assistant", content: "hi there" } as never,
      ]);
      const runtime = new CopilotRuntime({
        agents: {},
        runner,
        threads: { access: "open" },
      });

      const response = await handleGetThreadMessages({
        runtime,
        request: new Request(
          "https://example.com/threads/thread-1/messages?after=m1&before=m2&limit=1",
        ),
        threadId: "thread-1",
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.messages.map((m: { id: string }) => m.id)).toEqual([
        "m1",
        "m2",
      ]);
      expect(body).not.toHaveProperty("after");
      expect(body).not.toHaveProperty("before");
      expect(body).not.toHaveProperty("page");
    });

    it("returns 500 when identifyUser throws for getThreadMessages", async () => {
      const intelligence = {
        getThreadMessages: vi.fn(),
      };
      const runtime = createIntelligenceRuntime({
        intelligence,
        identifyUser: vi.fn().mockRejectedValue(new Error("auth failed")),
      });
      // resolveIntelligenceUser logs via console.error on rejection — silence
      // it for the duration of this test so the suite output stays clean,
      // matching the pattern used in the subscribe-throw test above.
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const response = await handleGetThreadMessages({
          runtime,
          request: new Request("https://example.com/threads/thread-1/messages"),
          threadId: "thread-1",
        });

        expect(response.status).toBe(500);
        expect(intelligence.getThreadMessages).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("returns 422 when neither in-memory nor intelligence is configured", async () => {
      // A CopilotRuntime with no runner defaults to InMemoryAgentRunner,
      // so simulate a non-InMemory, non-intelligence setup via a custom runner stub.
      // Use the intelligence path but omit intelligence config.
      const runtime = createIntelligenceRuntime({ intelligence: undefined });

      const response = await handleGetThreadMessages({
        runtime,
        request: new Request("https://example.com/threads/thread-1/messages"),
        threadId: "thread-1",
      });

      expect(response.status).toBe(422);
    });

    it("maps tool-call and tool-result messages from the in-memory runner without as-never casts", async () => {
      const runner = new InMemoryAgentRunner();
      const messages = [
        {
          id: "m1",
          role: "assistant" as const,
          toolCalls: [
            {
              id: "tc-1",
              type: "function" as const,
              function: { name: "get_weather", arguments: '{"city":"Paris"}' },
            },
          ],
        },
        {
          id: "m2",
          role: "tool" as const,
          toolCallId: "tc-1",
          content: '{"temp":18}',
        },
      ];
      vi.spyOn(runner, "getThreadMessages").mockReturnValue(messages);
      const runtime = new CopilotRuntime({
        agents: {},
        runner,
        threads: { access: "open" },
      });

      const response = await handleGetThreadMessages({
        runtime,
        request: new Request("https://example.com/threads/thread-1/messages"),
        threadId: "thread-1",
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.messages).toHaveLength(2);

      const assistantMsg = body.messages[0];
      expect(assistantMsg.role).toBe("assistant");
      expect(assistantMsg.toolCalls).toHaveLength(1);
      expect(assistantMsg.toolCalls[0]).toMatchObject({
        id: "tc-1",
        name: "get_weather",
        args: '{"city":"Paris"}',
      });

      const toolResultMsg = body.messages[1];
      expect(toolResultMsg.role).toBe("tool");
      expect(toolResultMsg.toolCallId).toBe("tc-1");
      expect(toolResultMsg.content).toBe('{"temp":18}');
    });
  });

  it("returns 422 when intelligence is not configured for thread subscription", async () => {
    const runtime = new CopilotRuntime({
      agents: {},
      threads: { access: "open" },
    });

    const response = await handleSubscribeToThreads({
      runtime,
      request: new Request("https://example.com/threads/subscribe", {
        method: "POST",
      }),
    });

    expect(response.status).toBe(422);
  });

  it("forwards includeArchived, limit, and cursor query params to listThreads", async () => {
    const intelligence = {
      listThreads: vi.fn().mockResolvedValue({
        threads: [{ id: "thread-1", name: "Hello" }],
        joinCode: "jc-1",
        nextCursor: "cursor-xyz",
      }),
    };
    const identifyUser = createIdentifyUser();
    const runtime = createIntelligenceRuntime({ intelligence, identifyUser });
    const request = new Request(
      "https://example.com/threads?agentId=agent-1&includeArchived=true&limit=10&cursor=prev-cursor",
    );

    const response = await handleListThreads({ runtime, request });

    expect(response.status).toBe(200);
    expect(intelligence.listThreads).toHaveBeenCalledWith({
      userId: "user-1",
      agentId: "agent-1",
      includeArchived: true,
      limit: 10,
      cursor: "prev-cursor",
    });
    const body = await response.json();
    expect(body.nextCursor).toBe("cursor-xyz");
  });

  it("omits includeArchived, limit, and cursor when not provided", async () => {
    const intelligence = {
      listThreads: vi.fn().mockResolvedValue({
        threads: [],
        joinCode: "jc-1",
      }),
    };
    const identifyUser = createIdentifyUser();
    const runtime = createIntelligenceRuntime({ intelligence, identifyUser });
    const request = new Request("https://example.com/threads?agentId=agent-1");

    await handleListThreads({ runtime, request });

    expect(intelligence.listThreads).toHaveBeenCalledWith({
      userId: "user-1",
      agentId: "agent-1",
    });
  });

  it.each([
    ["non-numeric", "abc"],
    ["negative", "-1"],
    ["fractional", "1.5"],
    ["a number with a unit", "10px"],
    ["in exponent form", "1e3"],
    ["an unsafe integer", "9".repeat(20)],
  ])(
    "returns 400 without calling listThreads when limit is %s",
    async (_label, raw) => {
      const intelligence = {
        listThreads: vi.fn().mockResolvedValue({ threads: [], joinCode: "jc" }),
      };
      const runtime = createIntelligenceRuntime({ intelligence });
      const request = new Request(
        `https://example.com/threads?agentId=agent-1&limit=${raw}`,
      );

      const response = await handleListThreads({ runtime, request });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "limit query param must be a non-negative integer",
      });
      expect(intelligence.listThreads).not.toHaveBeenCalled();
    },
  );

  it("forwards a limit of 0, which the platform clamps to 1", async () => {
    const intelligence = {
      listThreads: vi.fn().mockResolvedValue({ threads: [], joinCode: "jc" }),
    };
    const runtime = createIntelligenceRuntime({ intelligence });
    const request = new Request(
      "https://example.com/threads?agentId=agent-1&limit=0",
    );

    const response = await handleListThreads({ runtime, request });

    expect(response.status).toBe(200);
    expect(intelligence.listThreads).toHaveBeenCalledWith({
      userId: "user-1",
      agentId: "agent-1",
      limit: 0,
    });
  });

  it("treats an empty limit query param as no limit", async () => {
    const intelligence = {
      listThreads: vi.fn().mockResolvedValue({ threads: [], joinCode: "jc" }),
    };
    const runtime = createIntelligenceRuntime({ intelligence });
    const request = new Request(
      "https://example.com/threads?agentId=agent-1&limit=",
    );

    const response = await handleListThreads({ runtime, request });

    expect(response.status).toBe(200);
    expect(intelligence.listThreads).toHaveBeenCalledWith({
      userId: "user-1",
      agentId: "agent-1",
    });
  });

  describe("handleGetThreadEvents", () => {
    it("returns events from the in-memory runner for a known thread", async () => {
      const runner = new InMemoryAgentRunner();
      const fakeEvents = [
        { type: "RUN_STARTED", runId: "r1", threadId: "thread-1" },
        {
          type: "TEXT_MESSAGE_START",
          messageId: "m1",
          role: "assistant",
        },
      ];
      vi.spyOn(runner, "getThreadEvents").mockReturnValue(fakeEvents as never);
      const runtime = new CopilotRuntime({
        agents: {},
        runner,
        threads: { access: "open" },
      });

      const response = await handleGetThreadEvents({
        runtime,
        request: new Request("https://example.com/threads/thread-1/events"),
        threadId: "thread-1",
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.events).toHaveLength(2);
      expect(body.events[0]).toMatchObject({ type: "RUN_STARTED" });
    });

    it("returns empty events for an unknown threadId via the in-memory runner", async () => {
      const runtime = new CopilotRuntime({
        agents: {},
        threads: { access: "open" },
      });

      const response = await handleGetThreadEvents({
        runtime,
        request: new Request("https://example.com/threads/nonexistent/events"),
        threadId: "nonexistent",
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.events).toEqual([]);
    });

    it("delegates to intelligence.getThreadEvents when intelligence is configured", async () => {
      // Mirrors the platform's `_inspect/threads/:id/events` response shape
      // (Intelligence PR #144). The handler strips the platform-internal
      // `decodeErrorRowIds` and `truncated` fields before returning, so the
      // wire shape stays `{ events }` to match the in-memory branch.
      const platformEvents = [
        { type: "RUN_STARTED", threadId: "thread-1", runId: "run-a" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "hello" },
      ];
      const intelligence = {
        getThreadEvents: vi.fn().mockResolvedValue({
          events: platformEvents,
          decodeErrorRowIds: [],
          truncated: false,
        }),
      };
      const identifyUser = createIdentifyUser();
      const runtime = createIntelligenceRuntime({ intelligence, identifyUser });

      const response = await handleGetThreadEvents({
        runtime,
        request: new Request("https://example.com/threads/thread-1/events"),
        threadId: "thread-1",
      });

      expect(response.status).toBe(200);
      expect(intelligence.getThreadEvents).toHaveBeenCalledWith({
        threadId: "thread-1",
        userId: "user-1",
      });
      expect(identifyUser).toHaveBeenCalledTimes(1);
      const body = await response.json();
      expect(body).toEqual({ events: platformEvents });
    });

    it("returns 500 when intelligence.getThreadEvents throws", async () => {
      const intelligence = {
        getThreadEvents: vi
          .fn()
          .mockRejectedValue(new Error("platform unavailable")),
      };
      const runtime = createIntelligenceRuntime({ intelligence });

      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const response = await handleGetThreadEvents({
          runtime,
          request: new Request("https://example.com/threads/thread-1/events"),
          threadId: "thread-1",
        });

        expect(response.status).toBe(500);
        expect(intelligence.getThreadEvents).toHaveBeenCalledTimes(1);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("returns 500 when the runner throws", async () => {
      const runner = new InMemoryAgentRunner();
      vi.spyOn(runner, "getThreadEvents").mockImplementation(() => {
        throw new Error("boom");
      });
      const runtime = new CopilotRuntime({
        agents: {},
        runner,
        threads: { access: "open" },
      });

      const response = await handleGetThreadEvents({
        runtime,
        request: new Request("https://example.com/threads/thread-1/events"),
        threadId: "thread-1",
      });

      expect(response.status).toBe(500);
    });
  });

  describe("handleGetThreadState", () => {
    it("returns the state from the in-memory runner", async () => {
      const runner = new InMemoryAgentRunner();
      const snapshot = { counter: 3, label: "alpha" };
      vi.spyOn(runner, "getThreadState").mockReturnValue(snapshot as never);
      const runtime = new CopilotRuntime({
        agents: {},
        runner,
        threads: { access: "open" },
      });

      const response = await handleGetThreadState({
        runtime,
        request: new Request("https://example.com/threads/thread-1/state"),
        threadId: "thread-1",
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.state).toEqual(snapshot);
    });

    it("returns state:null when the runner has no snapshot for the thread", async () => {
      const runtime = new CopilotRuntime({
        agents: {},
        threads: { access: "open" },
      });

      const response = await handleGetThreadState({
        runtime,
        request: new Request("https://example.com/threads/nonexistent/state"),
        threadId: "nonexistent",
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.state).toBeNull();
    });

    it("delegates to intelligence.getThreadState and returns the snapshot when intelligence is configured", async () => {
      // Platform returns a discriminated `ThreadStateResult` (Intelligence
      // PR #144). The `snapshot` arm carries the folded current state; the
      // handler flattens it to `{ state }` so the inspector consumes the
      // same shape as the in-memory branch.
      const snapshot = { counter: 7, label: "intel" };
      const intelligence = {
        getThreadState: vi.fn().mockResolvedValue({
          kind: "snapshot",
          state: snapshot,
          skippedDeltas: 0,
        }),
      };
      const identifyUser = createIdentifyUser();
      const runtime = createIntelligenceRuntime({ intelligence, identifyUser });

      const response = await handleGetThreadState({
        runtime,
        request: new Request("https://example.com/threads/thread-1/state"),
        threadId: "thread-1",
      });

      expect(response.status).toBe(200);
      expect(intelligence.getThreadState).toHaveBeenCalledWith({
        threadId: "thread-1",
        userId: "user-1",
      });
      expect(identifyUser).toHaveBeenCalledTimes(1);
      const body = await response.json();
      expect(body.state).toEqual(snapshot);
    });

    it("returns state:null for the no-snapshot kind from intelligence", async () => {
      const intelligence = {
        getThreadState: vi.fn().mockResolvedValue({ kind: "no-snapshot" }),
      };
      const runtime = createIntelligenceRuntime({ intelligence });

      const response = await handleGetThreadState({
        runtime,
        request: new Request("https://example.com/threads/thread-1/state"),
        threadId: "thread-1",
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.state).toBeNull();
    });

    it("returns state:null for the snapshot-decode-error kind from intelligence", async () => {
      // The platform logs the underlying decode failure server-side; from
      // the inspector's perspective, "no readable state" is the same UX as
      // "no snapshot yet."
      const intelligence = {
        getThreadState: vi
          .fn()
          .mockResolvedValue({ kind: "snapshot-decode-error" }),
      };
      const runtime = createIntelligenceRuntime({ intelligence });

      const response = await handleGetThreadState({
        runtime,
        request: new Request("https://example.com/threads/thread-1/state"),
        threadId: "thread-1",
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.state).toBeNull();
    });

    it("returns 500 when intelligence.getThreadState throws", async () => {
      const intelligence = {
        getThreadState: vi
          .fn()
          .mockRejectedValue(new Error("platform unavailable")),
      };
      const runtime = createIntelligenceRuntime({ intelligence });

      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const response = await handleGetThreadState({
          runtime,
          request: new Request("https://example.com/threads/thread-1/state"),
          threadId: "thread-1",
        });

        expect(response.status).toBe(500);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("returns 500 when the runner throws", async () => {
      const runner = new InMemoryAgentRunner();
      vi.spyOn(runner, "getThreadState").mockImplementation(() => {
        throw new Error("boom");
      });
      const runtime = new CopilotRuntime({
        agents: {},
        runner,
        threads: { access: "open" },
      });

      const response = await handleGetThreadState({
        runtime,
        request: new Request("https://example.com/threads/thread-1/state"),
        threadId: "thread-1",
      });

      expect(response.status).toBe(500);
    });
  });
  /**
   * The platform answers a missing thread and another user's thread with the
   * same 404, so that a caller cannot learn which threads exist. The runtime
   * cannot tell the two apart, so it must not turn that 404 into an empty
   * result: doing so would answer a foreign-thread read with 200, which the
   * shared `access.thread-identity-*` conformance cases reject. It forwards the
   * 404 instead of flattening it into a 500, which is what native runtimes do.
   */
  describe("a thread the platform reports as not found, on the Intelligence path", () => {
    const notFound = () =>
      vi
        .fn()
        .mockRejectedValue(new PlatformRequestError("Thread not found.", 404));

    it("forwards the 404 on a events read rather than a server error", async () => {
      const intelligence = { getThreadEvents: notFound() };
      const runtime = createIntelligenceRuntime({
        intelligence,
        identifyUser: createIdentifyUser(),
      });

      const response = await handleGetThreadEvents({
        runtime,
        request: new Request("https://example.com/threads/t1/events"),
        threadId: "t1",
      });

      expect(response.status).toBe(404);
    });

    it("forwards the 404 on a messages read rather than a server error", async () => {
      const intelligence = { getThreadMessages: notFound() };
      const runtime = createIntelligenceRuntime({
        intelligence,
        identifyUser: createIdentifyUser(),
      });

      const response = await handleGetThreadMessages({
        runtime,
        request: new Request("https://example.com/threads/t1/messages"),
        threadId: "t1",
      });

      expect(response.status).toBe(404);
    });

    it("forwards the 404 on a state read rather than a server error", async () => {
      const intelligence = { getThreadState: notFound() };
      const runtime = createIntelligenceRuntime({
        intelligence,
        identifyUser: createIdentifyUser(),
      });

      const response = await handleGetThreadState({
        runtime,
        request: new Request("https://example.com/threads/t1/state"),
        threadId: "t1",
      });

      expect(response.status).toBe(404);
    });

    /**
     * A platform that is down is the runtime's dependency failing, not the
     * runtime itself, so it surfaces as 502 rather than 500.
     */
    it("still reports a platform outage, as 502", async () => {
      const intelligence = {
        getThreadEvents: vi
          .fn()
          .mockRejectedValue(new PlatformRequestError("boom", 500)),
      };
      const runtime = createIntelligenceRuntime({
        intelligence,
        identifyUser: createIdentifyUser(),
      });

      const response = await handleGetThreadEvents({
        runtime,
        request: new Request("https://example.com/threads/t1/events"),
        threadId: "t1",
      });

      expect(response.status).toBe(502);
    });

    /**
     * A platform 401 rejects the runtime's own credentials (e.g. a rotated
     * key), which neither the user nor the browser can fix, so it must not
     * reach the client as a user auth error. A 403 denies this user an action
     * and is the client's to handle, so it is forwarded.
     */
    it.each([
      [401, 502],
      [403, 403],
    ])("reports a platform %i as %i", async (status, expected) => {
      const intelligence = {
        getThreadEvents: vi
          .fn()
          .mockRejectedValue(new PlatformRequestError("denied", status)),
      };
      const runtime = createIntelligenceRuntime({
        intelligence,
        identifyUser: createIdentifyUser(),
      });

      const response = await handleGetThreadEvents({
        runtime,
        request: new Request("https://example.com/threads/t1/events"),
        threadId: "t1",
      });

      expect(response.status).toBe(expected);
    });

    it("still reports a non-platform failure, as 500", async () => {
      const intelligence = {
        getThreadEvents: vi.fn().mockRejectedValue(new Error("unexpected")),
      };
      const runtime = createIntelligenceRuntime({
        intelligence,
        identifyUser: createIdentifyUser(),
      });

      const response = await handleGetThreadEvents({
        runtime,
        request: new Request("https://example.com/threads/t1/events"),
        threadId: "t1",
      });

      expect(response.status).toBe(500);
    });
  });
});
