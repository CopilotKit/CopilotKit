import { EventType } from "@ag-ui/client";
import type { AbstractAgent, BaseEvent, RunAgentInput } from "@ag-ui/client";
import { getServerHash, MCPAppsMiddleware } from "@ag-ui/mcp-apps-middleware";
import type {
  MCPAppsMiddlewareConfig,
  MCPClientConfig,
} from "@ag-ui/mcp-apps-middleware";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { concat, defer, of } from "rxjs";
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

/**
 * AG-UI filters model discovery, but its 0.1.x widget proxy calls tools
 * without checking _meta.ui.visibility. Keep discovery, activity generation
 * and all other requests upstream. Check and call on one authenticated MCP
 * session so a widget cannot supply its own visibility or a stale tool list.
 */
export class CopilotKitMCPAppsMiddleware extends MCPAppsMiddleware {
  readonly #servers: MCPClientConfig[];
  constructor(config: MCPAppsMiddlewareConfig) {
    super(config);
    this.#servers = config.mcpServers ?? [];
  }

  override run(
    input: RunAgentInput,
    next: AbstractAgent,
  ): Observable<BaseEvent> {
    const request: unknown = input.forwardedProps?.__proxiedMCPRequest;
    if (
      !request ||
      typeof request !== "object" ||
      !("method" in request) ||
      request.method !== "tools/call"
    )
      return super.run(input, next);
    const { runId, threadId } = input;
    return concat(
      of({ type: EventType.RUN_STARTED, runId, threadId } as const),
      defer(async () => {
        let result: unknown;
        try {
          const serverId = "serverId" in request ? request.serverId : undefined;
          const serverHash =
            "serverHash" in request ? request.serverHash : undefined;
          const named =
            typeof serverId === "string" && serverId
              ? this.#servers.filter((server) => server.serverId === serverId)
              : [];
          const matches = named.length
            ? named
            : this.#servers.filter(
                (server) => getServerHash(server) === serverHash,
              );
          if (matches.length !== 1)
            throw new Error("Unknown or ambiguous MCP server");
          const server = matches[0];
          result = await callVisibleTool(server, request);
        } catch (error) {
          result = { error: String(error) };
        }
        return {
          type: EventType.RUN_FINISHED,
          runId,
          threadId,
          result,
        } as const;
      }),
    );
  }
}

async function callVisibleTool(server: MCPClientConfig, request: unknown) {
  const { params } = CallToolRequestSchema.parse(request);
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
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor });
      for (const tool of page.tools) {
        if (tool.name !== params.name) continue;
        const { _meta = {} } = tool;
        const ui = _meta.ui;
        const visibility =
          ui && typeof ui === "object" && "visibility" in ui
            ? ui.visibility
            : undefined;
        if (
          visibility !== undefined &&
          !(Array.isArray(visibility) && visibility.includes("app"))
        )
          throw new Error("Tool not visible to apps");
        return await client.callTool(params);
      }
      cursor = page.nextCursor;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    } while (cursor);
    throw new Error("Tool not visible to apps");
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
