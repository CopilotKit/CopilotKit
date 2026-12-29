import { once } from "node:events";
import { createServer } from "node:http";
import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { concat, of, Subject } from "rxjs";

export type RuntimeFixture = {
  origin: string;
  calls: string[];
  reads: string[];
  turns: { tools: string[]; message?: unknown }[];
  options: { blob?: boolean; resourceModes?: string[]; streaming?: boolean };
  finish: (cancel?: boolean) => void;
};

// Only the model's choice and timing are scripted. The CopilotKit runtime
// discovers the tools, executes calls and proxies resources over real HTTP.
export async function withMcpAppsRuntime(
  html: string,
  hostScript: string,
  check: (fixture: RuntimeFixture) => Promise<void>,
  getTimePort?: number,
) {
  process.env.COPILOTKIT_TELEMETRY_DISABLED = "true";
  const [{ CopilotKitRuntime }, { createCopilotKitNodeListener }] =
    await Promise.all([
      import("@copilotkit/runtime"),
      import("@copilotkit/runtime/node"),
    ]);
  const calls: string[] = [];
  const reads: string[] = [];
  const turns: RuntimeFixture["turns"] = [];
  const options: RuntimeFixture["options"] = {};
  const resourceUri = "ui://fixture/card";
  const mimeType = "text/html;profile=mcp-app";
  const catalog = ["card", "lookup"].map((name) => ({
    name,
    inputSchema: {
      type: "object" as const,
      properties: { id: { type: "integer" } },
    },
    _meta: {
      ui: { resourceUri, visibility: [name === "card" ? "model" : "app"] },
    },
  }));

  const mcp = createServer((req, res) => {
    void serveMcp(req, res).catch((error: Error) => res.destroy(error));
  });
  async function serveMcp(
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
  ) {
    const sdk = new Server(
      { name: "cards", version: "1" },
      { capabilities: { tools: {}, resources: {} } },
    );
    sdk.setRequestHandler(ListToolsRequestSchema, ({ params }) =>
      params?.cursor === "more"
        ? { tools: [catalog[0]] }
        : { tools: [catalog[1]], nextCursor: "more" },
    );
    sdk.setRequestHandler(CallToolRequestSchema, ({ params }) => {
      calls.push(params.name);
      return params.name === "card"
        ? {
            content: [{ type: "text", text: "card result" }],
            structuredContent: { answer: 42 },
            _meta: { trace: "one" },
          }
        : { content: [{ type: "text", text: "found" }] };
    });
    sdk.setRequestHandler(ReadResourceRequestSchema, ({ params: { uri } }) => {
      reads.push(uri);
      if (uri === "data://fixture")
        return { contents: [{ uri, text: "local data" }] };
      if (uri !== resourceUri) throw Error("Unknown resource");
      const body = options.blob
        ? { blob: Buffer.from(html).toString("base64") }
        : { text: html };
      return {
        contents: [
          {
            uri,
            mimeType,
            ...body,
            _meta: {
              ui: {
                availableDisplayModes: options.resourceModes,
                csp: { baseUriDomains: ["https://cdn.example"] },
              },
            },
          },
        ],
      };
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.once("close", () => void sdk.close());
    await sdk.connect(transport);
    await transport.handleRequest(req, res);
  }
  const continuation = new Subject<BaseEvent>();
  let finish: RuntimeFixture["finish"];
  class CardAgent extends AbstractAgent {
    clone() {
      return new CardAgent();
    }
    run({ runId, threadId, messages, tools }: RunAgentInput) {
      const last = messages.at(-1);
      const names = tools.map((tool) => tool.name);
      turns.push({ tools: names, message: last?.content });
      const start = { type: EventType.RUN_STARTED, runId, threadId } as const;
      const end = { type: EventType.RUN_FINISHED, runId, threadId } as const;
      if (last?.role === "user") return of(start, end);
      const toolCallName = getTimePort ? "get-time" : "card";
      if (!names.includes(toolCallName))
        throw Error("Runtime did not discover " + toolCallName);
      const toolCallId = "show-card";
      const begin = {
        type: EventType.TOOL_CALL_START,
        toolCallId,
        toolCallName,
      } as const;
      const args = (delta: string) =>
        ({ type: EventType.TOOL_CALL_ARGS, toolCallId, delta }) as const;
      const done = { type: EventType.TOOL_CALL_END, toolCallId } as const;
      if (getTimePort) return of(start, begin, args("{}"), done, end);
      if (!options.streaming)
        return of(start, begin, args('{"id":7}'), done, end);
      finish = (cancel) => {
        if (cancel)
          continuation.next({
            type: EventType.RUN_ERROR,
            message: "user stopped",
          });
        else {
          continuation.next(args("7}"));
          continuation.next(done);
          continuation.next(end);
        }
        continuation.complete();
      };
      return concat(of(start, begin, args('{"id":')), continuation);
    }
  }

  const server = createServer();
  try {
    let url: string;
    if (getTimePort !== undefined) {
      if (
        !Number.isInteger(getTimePort) ||
        getTimePort < 1 ||
        getTimePort > 65535
      )
        throw Error("Invalid MCP_APPS_GET_TIME_PORT");
      url = "http://127.0.0.1:" + getTimePort + "/mcp";
    } else {
      mcp.listen(0, "127.0.0.1");
      await once(mcp, "listening");
      const endpoint = mcp.address();
      if (!endpoint || typeof endpoint === "string")
        throw Error("No MCP address");
      url = "http://127.0.0.1:" + endpoint.port;
    }
    const runtime = new CopilotKitRuntime({
      agents: { default: new CardAgent() },
      identifyUser: () => ({ id: "test", name: "Test" }),
      mcpApps: { servers: [{ type: "http", serverId: "cards", url }] },
    });
    const handle = createCopilotKitNodeListener({
      runtime,
      basePath: "/api/copilotkit",
      mode: "multi-route",
    });
    server.on("request", (req, res) => {
      if (req.url === "/") {
        res
          .writeHead(200, { "Content-Type": "text/html" })
          .end('<!doctype html><main></main><script src="/host.js"></script>');
        return;
      }
      if (req.url === "/host.js") {
        res
          .writeHead(200, { "Content-Type": "application/javascript" })
          .end(hostScript);
        return;
      }
      void handle(req, res).catch((error: Error) => res.destroy(error));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw Error("No runtime address");
    await check({
      origin: "http://127.0.0.1:" + address.port,
      calls,
      reads,
      turns,
      options,
      finish: (cancel) => finish(cancel),
    });
  } finally {
    continuation.complete();
    for (const listener of [server, mcp]) {
      if (!listener.listening) continue;
      listener.close();
      listener.closeAllConnections();
    }
  }
}
