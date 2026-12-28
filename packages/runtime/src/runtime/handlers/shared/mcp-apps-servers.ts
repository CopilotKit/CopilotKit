import { partialJSONParse } from "@copilotkit/shared";
import { EventType, randomUUID } from "@ag-ui/client";
import type { AbstractAgent, BaseEvent, RunAgentInput } from "@ag-ui/client";
import {
  MCPAppsActivityType,
  getServerHash,
  MCPAppsMiddleware,
} from "@ag-ui/mcp-apps-middleware";
import type {
  MCPAppsMiddlewareConfig,
  MCPClientConfig,
} from "@ag-ui/mcp-apps-middleware";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { concat, defer, of, concatMap, from } from "rxjs";
import type { Observable } from "rxjs";

import type { McpAppsServerConfig } from "../../core/runtime";
import { describeEndpoint } from "./describe-endpoint";

const UNSUPPORTED_POLICY_KEYS = ["includeTools", "excludeTools"] as const;
const MCP_APPS_POLICY_ISSUE =
  "https://github.com/CopilotKit/CopilotKit/issues/5930";

/**
 * Select the servers for an agent and validate the policy boundary owned by
 * the installed MCP Apps middleware.
 */
export function resolveMcpAppsServers(
  servers: readonly McpAppsServerConfig[],
  agentId: string,
): MCPClientConfig[] {
  const violations: string[] = [];

  for (const [index, server] of servers.entries()) {
    const config = server as unknown as Record<string, unknown>;
    for (const key of UNSUPPORTED_POLICY_KEYS) {
      if (
        Object.prototype.hasOwnProperty.call(config, key) &&
        config[key] !== undefined
      ) {
        violations.push(
          `${key} at server[${index}] (${server.serverId ?? describeEndpoint(server.url)})`,
        );
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Unsupported MCP Apps tool policy: ${violations.join(", ")}. ` +
        `@ag-ui/mcp-apps-middleware owns per-server tool policy, and the ` +
        `release the runtime depends on does not support these keys; see ` +
        `${MCP_APPS_POLICY_ISSUE}.`,
    );
  }

  return servers
    .filter((server) => !server.agentId || server.agentId === agentId)
    .map(({ agentId: _agentId, ...server }) => server as MCPClientConfig);
}

// AG-UI 0.1.x discovers only the first page and creates activities only after
// execution. Keep its transport for non-tool RPCs and its AG-UI event handling,
// but share paginated discovery and visibility checks across both audiences.
export class CopilotKitMCPAppsMiddleware extends MCPAppsMiddleware {
  readonly #options: MCPAppsMiddlewareConfig;
  constructor(config: MCPAppsMiddlewareConfig) {
    super(config);
    this.#options = config;
  }

  override run(
    input: RunAgentInput,
    next: AbstractAgent,
  ): Observable<BaseEvent> {
    const servers = this.#options.mcpServers ?? [];
    if (!Object.hasOwn(input.forwardedProps ?? {}, "__proxiedMCPRequest")) {
      return defer(() =>
        discover(servers, this.#options.discoveryFailureMode),
      ).pipe(
        concatMap((tools) => {
          const enhanced = {
            ...input,
            tools: [...input.tools, ...tools.map((t) => t.tool)],
          };
          const calls = new AppCalls(tools);
          // Only the final RUN_FINISHED can trigger execution. An intermediate
          // finish may still be followed by the agent's own tool result.
          const held: BaseEvent[] = [];
          const stream = this.runNextWithState(enhanced, next).pipe(
            concatMap(({ event }) => {
              const previous = held.splice(0);
              if (event.type === EventType.RUN_FINISHED) {
                held.push(event);
                return previous;
              }
              return [...previous, ...calls.consume(event)];
            }),
          );
          return concat(
            stream,
            defer(() =>
              held.length
                ? concat(from(calls.complete()), held)
                : calls.cancel(),
            ),
          );
        }),
      );
    }
    const request: unknown = input.forwardedProps?.__proxiedMCPRequest;
    const { runId, threadId } = input;
    const respond = (read: () => Promise<unknown>) =>
      concat(
        of({ type: EventType.RUN_STARTED, runId, threadId } as const),
        defer(async () => {
          // Transport errors may contain response bodies and credentials.
          const result = await read().catch(() => ({
            error: "MCP request failed",
          }));
          return {
            type: EventType.RUN_FINISHED,
            runId,
            threadId,
            result,
          } as const;
        }),
      );
    const reject = (error: string) => respond(() => Promise.resolve({ error }));
    if (!request || typeof request !== "object" || !("method" in request)) {
      return reject("Invalid MCP request");
    }
    const id = "serverId" in request ? request.serverId : undefined;
    const hash = "serverHash" in request ? request.serverHash : undefined;
    const matches = servers.filter((server) =>
      id !== undefined
        ? id !== "" && server.serverId === id
        : getServerHash(server) === hash,
    );
    if (matches.length !== 1) return reject("Unknown or ambiguous MCP server");
    if (request.method !== "tools/call") return super.run(input, next);

    return respond(async () => {
      const { params } = CallToolRequestSchema.parse(request);
      return withClient(matches[0], async (client) => {
        const tools = await listTools(client);
        if (!tools.some((t) => t.name === params.name && visible(t, "app")))
          return { error: "Tool not visible to apps" };
        return client.callTool(params);
      });
    });
  }
}

function visible({ _meta = {} }: Tool, audience: "model" | "app") {
  const ui = _meta.ui;
  const visibility =
    ui && typeof ui === "object" && "visibility" in ui
      ? ui.visibility
      : undefined;
  return (
    visibility === undefined ||
    (Array.isArray(visibility) && visibility.includes(audience))
  );
}

async function listTools(client: Client) {
  const tools: Tool[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await client.listTools({ cursor });
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (!cursor) return tools;
    if (seen.has(cursor) || seen.size >= 99)
      throw new Error("Invalid MCP pagination");
    seen.add(cursor);
  }
}

async function discover(
  servers: MCPClientConfig[],
  failure: MCPAppsMiddlewareConfig["discoveryFailureMode"],
) {
  const discovered: AppTool[] = [];
  for (const server of servers) {
    try {
      const tools = await withClient(server, listTools);
      for (const {
        name,
        description = "",
        inputSchema,
        _meta = {},
      } of tools.filter((t) => visible(t, "model"))) {
        const ui = _meta.ui;
        const uri =
          ui &&
          typeof ui === "object" &&
          "resourceUri" in ui &&
          typeof ui.resourceUri === "string"
            ? ui.resourceUri
            : _meta["ui/resourceUri"];
        if (typeof uri !== "string") continue;
        discovered.push({
          server,
          resourceUri: uri,
          tool: {
            name,
            description: description + "\n[UI Resource: " + uri + "]",
            parameters: inputSchema,
          },
        });
      }
    } catch {
      if (failure === "throw") throw new Error("MCP tool discovery failed");
      console.warn(
        "MCP tool discovery failed",
        server.serverId ?? getServerHash(server),
      );
    }
  }
  return discovered;
}

type AppTool = {
  server: MCPClientConfig;
  resourceUri: string;
  tool: RunAgentInput["tools"][number];
};
type AppCall = {
  id: string;
  app: AppTool;
  messageId: string;
  args: string;
  ended: boolean;
};

function activity(call: AppCall, content: Record<string, unknown>) {
  const { server, resourceUri } = call.app;
  return {
    type: EventType.ACTIVITY_SNAPSHOT,
    activityType: MCPAppsActivityType,
    messageId: call.messageId,
    replace: true,
    content: {
      resourceUri,
      serverId: server.serverId,
      serverHash: getServerHash(server),
      ...content,
    },
  };
}

/** Per-run state. Never execute a call replayed from conversation history. */
class AppCalls {
  readonly #pending = new Map<string, AppCall>();
  readonly #tools: Map<string, AppTool>;
  constructor(tools: AppTool[]) {
    this.#tools = new Map(tools.map((app) => [app.tool.name, app]));
  }

  consume(event: BaseEvent): BaseEvent[] {
    if (event.type === EventType.RUN_ERROR) return [...this.cancel(), event];
    const id = event.toolCallId;
    if (typeof id !== "string") return [event];
    if (
      event.type === EventType.TOOL_CALL_START &&
      typeof event.toolCallName === "string"
    ) {
      if (this.#tools.has(event.toolCallName))
        this.#pending.set(id, {
          id,
          app: this.#tools.get(event.toolCallName),
          messageId: randomUUID(),
          args: "",
          ended: false,
        });
    }
    if (!this.#pending.has(id)) return [event];
    const call = this.#pending.get(id);
    if (
      event.type === EventType.TOOL_CALL_ARGS &&
      typeof event.delta === "string"
    ) {
      call.args += event.delta;
      return [
        event,
        activity(call, {
          toolState: "partial",
          toolInput: partialJSONParse(call.args),
        }),
      ];
    }
    if (event.type === EventType.TOOL_CALL_END) call.ended = true;
    if (event.type === EventType.TOOL_CALL_RESULT) {
      this.#pending.delete(id);
      return [event, activity(call, { toolState: "cancelled" })];
    }
    return [event];
  }

  cancel() {
    const events = [...this.#pending.values()].map((call) =>
      activity(call, { toolState: "cancelled" }),
    );
    this.#pending.clear();
    return events;
  }

  async *complete(): AsyncGenerator<BaseEvent> {
    for (const call of this.#pending.values()) {
      const resultEvent = {
        type: EventType.TOOL_CALL_RESULT,
        toolCallId: call.id,
        messageId: randomUUID(),
      };
      try {
        if (!call.ended) throw new Error("Incomplete tool call");
        const { params } = CallToolRequestSchema.parse({
          method: "tools/call",
          params: {
            name: call.app.tool.name,
            arguments: JSON.parse(call.args || "{}"),
          },
        });
        const result = await withClient(call.app.server, (client) =>
          client.callTool(params),
        );
        const blocks = Array.isArray(result.content) ? result.content : [];
        const text = blocks
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n");
        yield { ...resultEvent, content: text || JSON.stringify(blocks) };
        yield activity(call, { toolInput: params.arguments, result });
      } catch {
        yield {
          ...resultEvent,
          content: JSON.stringify({ error: "MCP request failed" }),
        };
        yield activity(call, { toolState: "cancelled" });
      }
    }
  }
}

async function withClient<T>(
  server: MCPClientConfig,
  execute: (client: Client) => Promise<T>,
): Promise<T> {
  const url = new URL(server.url);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error("Invalid MCP server URL");
  // Preserve the middleware's redirect and SSE endpoint restrictions.
  const options = {
    requestInit: { headers: server.headers, redirect: "error" as const },
    fetch: (target: string | URL | Request, init: RequestInit = {}) => {
      const destination = new URL(
        target instanceof Request ? target.url : String(target),
      );
      if (destination.origin !== url.origin)
        return Promise.reject(new Error("MCP transport changed origin"));
      return fetch(target, {
        ...init,
        redirect: "error",
        ...(init.method === "DELETE"
          ? { signal: AbortSignal.timeout(3000) }
          : {}),
      });
    },
  };
  const transport =
    server.type === "sse"
      ? new (
          await import("@modelcontextprotocol/sdk/client/sse.js")
        ).SSEClientTransport(url, options)
      : new StreamableHTTPClientTransport(url, options);
  const client = new Client(
    { name: "mcp-apps-middleware", version: "1.0.0" },
    {
      capabilities: {
        extensions: {
          "io.modelcontextprotocol/ui": {
            mimeTypes: ["text/html;profile=mcp-app"],
          },
        },
      },
    },
  );
  try {
    await client.connect(transport);
    return await execute(client);
  } finally {
    try {
      if (transport instanceof StreamableHTTPClientTransport)
        await transport.terminateSession();
    } catch {
      // A server can decline session termination. Still close the transport.
    }
    await client.close();
  }
}
