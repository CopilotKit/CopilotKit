import { CopilotKitMCPAppsMiddleware as MCPAppsMiddleware } from "../../handlers/shared/mcp-apps-servers";
import { getServerHash } from "@ag-ui/mcp-apps-middleware";
import { expect, test, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import {
  Observable,
  of,
  concat,
  tap,
  Subject,
  firstValueFrom,
  toArray,
} from "rxjs";
import { MCPMock } from "@copilotkit/aimock";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";

/** Build one protocol input without a platform dependency. */
function input(forwardedProps: Record<string, unknown> = {}): RunAgentInput {
  return {
    threadId: "thread",
    runId: "run",
    messages: [],
    state: {},
    tools: [],
    context: [],
    forwardedProps,
  };
}

/** Emit a UI tool call only when discovery made the tool available. */
class TestAgent extends AbstractAgent {
  readonly called = vi.fn();
  run(value: RunAgentInput): Observable<BaseEvent> {
    this.called(value);
    return new Observable((subscriber) => {
      subscriber.next({
        type: EventType.RUN_STARTED,
        threadId: value.threadId,
        runId: value.runId,
      });
      if (value.tools.some((tool) => tool.name === "card")) {
        subscriber.next({
          type: EventType.TOOL_CALL_START,
          toolCallId: "call",
          toolCallName: "card",
        });
        subscriber.next({
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: "call",
          delta: '{"title":"Hello"}',
        });
        subscriber.next({ type: EventType.TOOL_CALL_END, toolCallId: "call" });
      }
      subscriber.next({
        type: EventType.RUN_FINISHED,
        threadId: value.threadId,
        runId: value.runId,
      });
      subscriber.complete();
    });
  }
}

/** Expose an authenticated real Streamable HTTP fixture and record session cleanup. */
async function server(paginate: boolean | "cycle" = false) {
  const mock = new MCPMock({ port: 0 });
  const tool = {
    name: "card",
    description: "Card",
    inputSchema: {
      type: "object" as const,
      properties: { title: { type: "string" } },
    },
    _meta: { "ui/resourceUri": "ui://card" },
  };
  mock.addTool(tool);
  mock.addTool({ name: "plain", inputSchema: tool.inputSchema });
  const invalidTool = {
    ...tool,
    name: "invalid",
    _meta: { ui: { resourceUri: 42 } },
  };
  mock.addTool(invalidTool);

  mock.onToolCall("card", () => "rendered card");
  const called = vi.fn();
  for (const audience of ["app", "model"]) {
    const name = audience + "-only";
    const scopedTool = {
      ...tool,
      name,
      _meta: { ui: { visibility: [audience], resourceUri: "ui://card" } },
    };
    mock.addTool(scopedTool);
    mock.onToolCall(name, () => {
      called(name);
      return name;
    });
  }
  mock.addResource(
    { uri: "ui://card", name: "Card", mimeType: "text/html+mcp" },
    { text: "<h1>Card</h1>", mimeType: "text/html+mcp" },
  );
  const upstream = await mock.start();
  const rpc: unknown[] = [];
  const requests: Array<{
    method: string;
    authorization?: string;
    session?: string;
  }> = [];
  const proxy = createServer(async (request, response) => {
    requests.push({
      method: request.method!,
      authorization: request.headers.authorization,
      session: request.headers["mcp-session-id"] as string | undefined,
    });
    if (request.headers.authorization !== "Bearer fixture-secret") {
      response.writeHead(401).end("private transport details");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (chunks.length) {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      rpc.push(body);
      if (paginate && body.method === "tools/list") {
        const page =
          body.params?.cursor === "second" && paginate !== "cycle"
            ? { tools: [tool] }
            : { tools: [], nextCursor: "second" };
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: page }));
        return;
      }
    }
    const headers = new Headers({
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    });
    for (const key of ["mcp-session-id", "mcp-protocol-version"])
      if (request.headers[key]) headers.set(key, String(request.headers[key]));
    const result = await fetch(upstream, {
      method: request.method,
      headers,
      ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
    });
    response.writeHead(
      result.status,
      Object.fromEntries(
        [...result.headers].filter(([key]) =>
          ["content-type", "mcp-session-id"].includes(key),
        ),
      ),
    );
    response.end(Buffer.from(await result.arrayBuffer()));
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  if (!address || typeof address === "string")
    throw new Error("No fixture address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    rpc,
    called,
    async teardown(): Promise<void> {
      await new Promise<void>((resolve) => {
        proxy.closeAllConnections();
        proxy.close(() => resolve());
      });
      await mock.stop();
    },
  };
}

test("authenticated HTTP discovery executes UI tools and deletes successful sessions", async () => {
  const fixture = await server();
  try {
    const middleware = new MCPAppsMiddleware({
      discoveryFailureMode: "throw",
      mcpServers: [
        {
          type: "http",
          url: fixture.url,
          serverId: "cards",
          headers: { Authorization: "Bearer fixture-secret" },
        },
      ],
    });
    const agent = new TestAgent();
    const events = await firstValueFrom(
      middleware.run(input(), agent).pipe(toArray()),
    );
    expect(agent.called.mock.calls[0][0].tools).toEqual([
      {
        name: "card",
        description: "Card\n[UI Resource: ui://card]",
        parameters: expect.objectContaining({ type: "object" }),
      },
      expect.objectContaining({ name: "model-only" }),
    ]);
    expect(fixture.rpc).toContainEqual(
      expect.objectContaining({
        method: "initialize",
        params: expect.objectContaining({
          capabilities: expect.objectContaining({
            extensions: {
              "io.modelcontextprotocol/ui": {
                mimeTypes: ["text/html;profile=mcp-app"],
              },
            },
          }),
          clientInfo: { name: "mcp-apps-middleware", version: "1.0.0" },
        }),
      }),
    );
    expect(events.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.ACTIVITY_SNAPSHOT,
      EventType.TOOL_CALL_END,
      EventType.TOOL_CALL_RESULT,
      EventType.ACTIVITY_SNAPSHOT,
      EventType.RUN_FINISHED,
    ]);
    expect(events[5]).toMatchObject({
      toolCallId: "call",
      content: "rendered card",
      messageId: expect.any(String),
    });
    expect(events[6]).toMatchObject({
      replace: true,
      activityType: "mcp-apps",
      content: { resourceUri: "ui://card", serverId: "cards" },
    });
    expect(agent.called).toHaveBeenCalledOnce();
    expect(
      events.some(
        (event) =>
          event.type === EventType.ACTIVITY_SNAPSHOT &&
          event.activityType === "mcp-apps",
      ),
    ).toBe(true);
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(
      fixture.requests.filter((request) => request.method === "DELETE").length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      fixture.requests.every(
        (request) => request.authorization === "Bearer fixture-secret",
      ),
    ).toBe(true);
  } finally {
    await fixture.teardown();
  }
});

test("unknown and disallowed proxy requests never reach the network or agent", async () => {
  const fixture = await server();
  try {
    const agent = new TestAgent();
    const middleware = new MCPAppsMiddleware({
      discoveryFailureMode: "throw",
      mcpServers: [{ type: "http", url: fixture.url, serverId: "cards" }],
    });
    for (const request of [
      { serverId: "unknown", method: "resources/read" },
      {
        serverId: "unknown",
        serverHash: getServerHash({ type: "http", url: fixture.url }),
        method: "resources/read",
        params: { uri: "ui://card" },
      },
      null,
      false,
      {
        serverId: "unknown",
        serverHash: getServerHash({ type: "http", url: fixture.url }),
        method: "tools/call",
        params: { name: "card" },
      },
      { serverId: "cards", method: "tools/list" },
    ]) {
      const events = await firstValueFrom(
        middleware
          .run(input({ __proxiedMCPRequest: request }), agent)
          .pipe(toArray()),
      );
      expect(events.at(-1)).toMatchObject({
        type: EventType.RUN_FINISHED,
        result: { error: expect.any(String) },
      });
    }
    expect(agent.called).not.toHaveBeenCalled();
    expect(fixture.requests).toHaveLength(0);
  } finally {
    await fixture.teardown();
  }
});

test("browser proxy fields cannot replace configured headers or URL", async () => {
  const fixture = await server();
  try {
    const agent = new TestAgent();
    const middleware = new MCPAppsMiddleware({
      discoveryFailureMode: "throw",
      mcpServers: [
        {
          type: "http",
          url: fixture.url,
          serverId: "cards",
          headers: { Authorization: "Bearer fixture-secret" },
        },
      ],
    });
    const events = await firstValueFrom(
      middleware
        .run(
          input({
            __proxiedMCPRequest: {
              serverId: "cards",
              method: "resources/read",
              params: { uri: "ui://card" },
              url: "http://127.0.0.1:1",
              headers: { Authorization: "Bearer attacker" },
            },
          }),
          agent,
        )
        .pipe(toArray()),
    );
    expect(events.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      result: { contents: [{ text: "<h1>Card</h1>" }] },
    });
    expect(agent.called).not.toHaveBeenCalled();
  } finally {
    await fixture.teardown();
  }
});

test("failed MCP authentication is isolated from the agent and exposes no raw error", async () => {
  const fixture = await server();
  try {
    const agent = new TestAgent();
    const middleware = new MCPAppsMiddleware({
      discoveryFailureMode: "throw",
      mcpServers: [
        {
          type: "http",
          url: fixture.url,
          headers: { Authorization: "Bearer private-wrong-secret" },
        },
      ],
    });

    await expect(
      firstValueFrom(middleware.run(input(), agent).pipe(toArray())),
    ).rejects.toThrow("MCP tool discovery failed");

    expect(agent.called).not.toHaveBeenCalled();
    expect(fixture.requests.length).toBeGreaterThan(0);
  } finally {
    await fixture.teardown();
  }
});

test("legacy SSE reentry keeps trusted authentication on GET and POST", async () => {
  const requests: Array<{ method?: string; authorization?: string }> = [];
  const sdkServer = new Server(
    { name: "legacy-fixture", version: "1.0.0" },
    { capabilities: {} },
  );
  let transport: SSEServerTransport | undefined;
  const httpServer = createServer(async (request, response) => {
    requests.push({
      method: request.method,
      authorization: request.headers.authorization,
    });
    if (request.headers.authorization !== "Bearer legacy-secret") {
      response.writeHead(401).end();
      return;
    }
    if (request.method === "GET") {
      transport = new SSEServerTransport("/messages", response);
      await sdkServer.connect(transport);
    } else if (transport) {
      await transport.handlePostMessage(request, response);
    } else {
      response.writeHead(404).end();
    }
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  try {
    const address = httpServer.address();
    if (!address || typeof address === "string")
      throw new Error("No fixture address");
    const agent = new TestAgent();
    const middleware = new MCPAppsMiddleware({
      discoveryFailureMode: "throw",
      mcpServers: [
        {
          type: "sse",
          url: `http://127.0.0.1:${address.port}/sse`,
          serverId: "legacy",
          headers: { Authorization: "Bearer legacy-secret" },
        },
      ],
    });

    const events = await firstValueFrom(
      middleware
        .run(
          input({
            __proxiedMCPRequest: { serverId: "legacy", method: "ping" },
          }),
          agent,
        )
        .pipe(toArray()),
    );

    expect(events.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      result: {},
    });
    expect(agent.called).not.toHaveBeenCalled();
    expect(requests.some((request) => request.method === "GET")).toBe(true);
    expect(requests.some((request) => request.method === "POST")).toBe(true);
    expect(
      requests.every(
        (request) => request.authorization === "Bearer legacy-secret",
      ),
    ).toBe(true);
  } finally {
    await sdkServer.close();
    await new Promise<void>((resolve) => {
      httpServer.closeAllConnections();
      httpServer.close(() => resolve());
    });
  }
});

test("activity hashes exclude credentials and remain valid for proxy selection", async () => {
  const fixture = await server();
  try {
    const config = {
      type: "http" as const,
      url: fixture.url,
      headers: { Authorization: "Bearer fixture-secret" },
    };
    const middleware = new MCPAppsMiddleware({
      discoveryFailureMode: "throw",
      mcpServers: [config],
    });
    const events = await firstValueFrom(
      middleware.run(input(), new TestAgent()).pipe(toArray()),
    );
    const activity = events.find(
      (event) =>
        event.type === EventType.ACTIVITY_SNAPSHOT &&
        event.activityType === "mcp-apps",
    );
    expect(activity).toMatchObject({
      content: {
        serverHash: getServerHash({ type: "http", url: fixture.url }),
      },
    });
    const proxied = await firstValueFrom(
      middleware
        .run(
          input({
            __proxiedMCPRequest: {
              serverHash: getServerHash({ type: "http", url: fixture.url }),
              method: "resources/read",
              params: { uri: "ui://card" },
            },
          }),
          new TestAgent(),
        )
        .pipe(toArray()),
    );
    expect(proxied.at(-1)).toMatchObject({
      result: { contents: [expect.objectContaining({ uri: "ui://card" })] },
    });
  } finally {
    await fixture.teardown();
  }
});

test("widget tool calls respect server visibility and model discovery excludes app-only tools", async () => {
  const fixture = await server();
  try {
    const config = {
      type: "http" as const,
      url: fixture.url,
      serverId: "cards",
      headers: { Authorization: "Bearer fixture-secret" },
    };
    const middleware = new MCPAppsMiddleware({ mcpServers: [config] });
    const agent = new TestAgent();
    await firstValueFrom(middleware.run(input(), agent).pipe(toArray()));
    const tools = agent.called.mock.calls[0]![0].tools;
    expect(tools).not.toContainEqual(
      expect.objectContaining({ name: "app-only" }),
    );
    expect(tools).toContainEqual(
      expect.objectContaining({ name: "model-only" }),
    );
    agent.called.mockClear();
    const call = async (name: string, selector: Record<string, string>) => {
      const events = await firstValueFrom(
        middleware
          .run(
            input({
              __proxiedMCPRequest: {
                ...selector,
                method: "tools/call",
                params: {
                  name,
                  arguments: {},
                  _meta: { ui: { visibility: ["app"] } },
                },
              },
            }),
            agent,
          )
          .pipe(toArray()),
      );
      expect(events.map((event) => event.type)).toEqual([
        EventType.RUN_STARTED,
        EventType.RUN_FINISHED,
      ]);
      return events.at(-1);
    };
    expect(await call("model-only", { serverId: "cards" })).toMatchObject({
      result: { error: expect.stringContaining("not visible") },
    });
    expect(await call("unknown", { serverId: "cards" })).toMatchObject({
      result: { error: expect.stringContaining("not visible") },
    });
    expect(fixture.called).not.toHaveBeenCalled();
    expect(
      await call("app-only", { serverHash: getServerHash(config) }),
    ).toMatchObject({
      result: { content: [{ type: "text", text: "app-only" }] },
    });
    expect(fixture.called).toHaveBeenCalledExactlyOnceWith("app-only");
    expect(await call("card", { serverId: "cards" })).toMatchObject({
      result: { content: [{ type: "text", text: "rendered card" }] },
    });
    expect(agent.called).not.toHaveBeenCalled();
    expect(
      fixture.requests.every(
        (r) => r.authorization === "Bearer fixture-secret",
      ),
    ).toBe(true);
  } finally {
    await fixture.teardown();
  }
});

test("model and app discover second-page tools and finish one activity", async () => {
  const fixture = await server(true);
  try {
    const middleware = new MCPAppsMiddleware({
      mcpServers: [
        {
          type: "http",
          url: fixture.url,
          headers: { Authorization: "Bearer fixture-secret" },
          serverId: "cards",
        },
      ],
    });
    const agent = new TestAgent();
    const events = await firstValueFrom(
      middleware.run(input(), agent).pipe(toArray()),
    );
    const snapshots = events.filter(
      (e) => e.type === EventType.ACTIVITY_SNAPSHOT,
    );
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).toMatchObject({
      content: { toolState: "partial", toolInput: { title: "Hello" } },
    });
    expect(snapshots[1]).toMatchObject({
      messageId: snapshots[0].messageId,
      content: {
        toolInput: { title: "Hello" },
        result: { content: [{ type: "text", text: "rendered card" }] },
      },
    });
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    const calls = await firstValueFrom(
      middleware
        .run(
          input({
            __proxiedMCPRequest: {
              serverId: "cards",
              method: "tools/call",
              params: { name: "card" },
            },
          }),
          agent,
        )
        .pipe(toArray()),
    );
    expect(calls.at(-1)).toMatchObject({
      result: { content: [{ type: "text", text: "rendered card" }] },
    });
  } finally {
    await fixture.teardown();
  }
});

test("tool transport failures return only a safe error", async () => {
  const fixture = await server();
  try {
    const middleware = new MCPAppsMiddleware({
      mcpServers: [{ type: "http", url: fixture.url, serverId: "cards" }],
    });
    const agent = new TestAgent();
    const events = await firstValueFrom(
      middleware
        .run(
          input({
            __proxiedMCPRequest: {
              serverId: "cards",
              method: "tools/call",
              params: { name: "card" },
            },
          }),
          agent,
        )
        .pipe(toArray()),
    );
    expect(events.at(-1)?.result).toEqual({ error: "MCP request failed" });
    expect(agent.called).not.toHaveBeenCalled();
  } finally {
    await fixture.teardown();
  }
});

test("rejects stale selectors and malformed proxy envelopes before discovery", async () => {
  const config = {
    type: "http" as const,
    url: "http://localhost:12345",
    serverId: "known",
  };
  const middleware = new MCPAppsMiddleware({ mcpServers: [config] });
  const agent = new TestAgent();
  for (const request of [
    null,
    {},
    false,
    { serverHash: "missing", method: "ping" },
    { serverId: "", serverHash: getServerHash(config), method: "ping" },
  ]) {
    const events = await firstValueFrom(
      middleware
        .run(input({ __proxiedMCPRequest: request }), agent)
        .pipe(toArray()),
    );
    expect(events.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      threadId: "thread",
      runId: "run",
      result: {
        error:
          request && typeof request === "object" && "method" in request
            ? "Unknown or ambiguous MCP server"
            : "Invalid MCP request",
      },
    });
  }
  expect(agent.called).not.toHaveBeenCalled();
});

test("a repeated cursor stops discovery without exposing a partial catalog", async () => {
  const fixture = await server("cycle");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const config = {
      type: "http" as const,
      url: fixture.url,
      headers: { Authorization: "Bearer fixture-secret" },
    };
    const middleware = new MCPAppsMiddleware({ mcpServers: [config] });
    const agent = new TestAgent();
    const events = await firstValueFrom(
      middleware.run(input(), agent).pipe(toArray()),
    );
    expect(events.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.RUN_FINISHED,
    ]);
    expect(warn).toHaveBeenCalledWith(
      "MCP tool discovery failed",
      getServerHash(config),
    );
    expect(agent.called.mock.calls[0][0].tools).toEqual([]);
    expect(
      fixture.rpc.filter(
        (r) =>
          r &&
          typeof r === "object" &&
          "method" in r &&
          r.method === "tools/list",
      ),
    ).toHaveLength(2);
  } finally {
    warn.mockRestore();
    await fixture.teardown();
  }
});

test("interrupted, invalid, agent-handled and unrelated calls are never executed twice", async () => {
  const fixture = await server();
  try {
    const middleware = new MCPAppsMiddleware({
      mcpServers: [
        {
          type: "http",
          url: fixture.url,
          headers: { Authorization: "Bearer fixture-secret" },
        },
      ],
    });
    const start = {
      type: EventType.RUN_STARTED,
      threadId: "thread",
      runId: "run",
    };
    const finish = {
      type: EventType.RUN_FINISHED,
      threadId: "thread",
      runId: "run",
    };
    const begin = {
      type: EventType.TOOL_CALL_START,
      toolCallId: "c",
      toolCallName: "card",
    };
    const args = {
      type: EventType.TOOL_CALL_ARGS,
      toolCallId: "c",
      delta: '{"title":"Hel',
    };
    const end = { type: EventType.TOOL_CALL_END, toolCallId: "c" };
    const error = { type: EventType.RUN_ERROR, message: "stopped" };
    const handled = {
      type: EventType.TOOL_CALL_RESULT,
      toolCallId: "c",
      messageId: "result",
      content: "already handled",
    };
    const run = (events: BaseEvent[]) => {
      const agent = new TestAgent();
      vi.spyOn(agent, "run").mockReturnValue(of(start, ...events));
      return firstValueFrom(middleware.run(input(), agent).pipe(toArray()));
    };
    const unrelated = [{ ...begin, toolCallName: "other" }, args, end, finish];
    expect(await run(unrelated)).toEqual([start, ...unrelated]);
    const interrupted = new TestAgent();
    const failure = new Error("disconnected");
    const disconnect = new Subject<BaseEvent>();
    vi.spyOn(interrupted, "run").mockReturnValue(
      // AG-UI applies events asynchronously. Disconnect after the partial
      // has reached the middleware, as a network stream would.
      concat(of(start, begin, args), disconnect),
    );
    const received: BaseEvent[] = [];
    await expect(
      firstValueFrom(
        middleware.run(input(), interrupted).pipe(
          tap((event) => {
            received.push(event);
            if (event.type === EventType.ACTIVITY_SNAPSHOT)
              disconnect.error(failure);
          }),
          toArray(),
        ),
      ),
    ).rejects.toBe(failure);
    expect(received.slice(-2)).toMatchObject([
      { type: EventType.ACTIVITY_SNAPSHOT, content: { toolState: "partial" } },
      {
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: received.at(-2)?.messageId,
        content: { toolState: "cancelled" },
      },
    ]);

    const structured = {
      content: [],
      structuredContent: { count: 42 },
      _meta: { secret: true },
    };
    for (const content of [handled.content, JSON.stringify(structured)]) {
      const result = { ...handled, content };
      const events = await run([
        begin,
        { ...args, delta: '{"title":"Hello"}' },
        end,
        result,
        finish,
      ]);
      const snapshots = events.filter(
        (event) => event.type === EventType.ACTIVITY_SNAPSHOT,
      );
      expect(snapshots).toHaveLength(2);
      expect(snapshots[1]).toMatchObject({
        messageId: snapshots[0].messageId,
        content: {
          toolInput: { title: "Hello" },
          result:
            content === handled.content
              ? { content: [{ type: "text", text: content }] }
              : structured,
        },
      });
      expect(
        events.filter((event) => event.type === EventType.TOOL_CALL_RESULT),
      ).toEqual([result]);
    }
    const endings: BaseEvent[][] = [[error], [end, finish]];
    for (const tail of endings) {
      const events = await run([begin, args, ...tail]);
      const [partial, cancelled] = events.filter(
        (e) => e.type === EventType.ACTIVITY_SNAPSHOT,
      );
      expect(partial).toMatchObject({
        content: { toolState: "partial", toolInput: { title: "Hel" } },
      });
      expect(cancelled).toMatchObject({
        messageId: partial.messageId,
        content: { toolState: "cancelled" },
      });
      expect(events.at(-1)).toEqual(tail.at(-1));
      const results = events.filter(
        (e) => e.type === EventType.TOOL_CALL_RESULT,
      );
      if (tail.includes(finish))
        expect(results).toMatchObject([
          { content: '{"error":"MCP request failed"}', toolCallId: "c" },
        ]);
      else expect(results).toEqual([]);
    }
    expect(fixture.rpc).not.toContainEqual(
      expect.objectContaining({ method: "tools/call" }),
    );
  } finally {
    await fixture.teardown();
  }
});
