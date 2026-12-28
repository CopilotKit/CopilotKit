import { once } from "node:events";
import { createServer } from "node:http";
import { AbstractAgent, EventType } from "@ag-ui/client";
import type { RunAgentInput } from "@ag-ui/client";
import { MCPMock } from "@copilotkit/aimock/mcp";
import { of } from "rxjs";

type Turn = { tools: string[]; message?: unknown };

// Only the tool choice is scripted. The runtime must discover the card,
// execute it, produce the activity and enforce visibility on subsequent calls.
export async function withMcpAppsRuntime(
  html: string,
  check: (fixture: {
    origin: string;
    calls: string[];
    turns: Turn[];
  }) => Promise<void>,
) {
  // The runtime initializes telemetry at import time. Keep this worker offline.
  process.env.COPILOTKIT_TELEMETRY_DISABLED = "true";
  const [{ CopilotKitRuntime }, { createCopilotKitNodeListener }] =
    await Promise.all([
      import("@copilotkit/runtime"),
      import("@copilotkit/runtime/node"),
    ]);
  const calls: string[] = [];
  const turns: Turn[] = [];
  const mcp = new MCPMock({ port: 0 });
  const resourceUri = "ui://fixture/card";
  const mimeType = "text/html;profile=mcp-app";
  mcp.addResource(
    { uri: resourceUri, name: "Card", mimeType },
    { text: html, mimeType },
  );
  for (const [name, audience] of [
    ["card", "model"],
    ["lookup", "app"],
  ]) {
    const tool = {
      name,
      inputSchema: { type: "object", properties: {} },
      _meta: { ui: { resourceUri, visibility: [audience] } },
    };
    mcp.addTool(tool).onToolCall(name, () => {
      calls.push(name);
      return name + " result";
    });
  }

  class CardAgent extends AbstractAgent {
    clone() {
      return new CardAgent();
    }
    run({ runId, threadId, messages, tools }: RunAgentInput) {
      const last = messages.at(-1);
      turns.push({
        tools: tools.map((tool) => tool.name),
        message: last?.content,
      });
      const start = { type: EventType.RUN_STARTED, runId, threadId } as const;
      const finish = { type: EventType.RUN_FINISHED, runId, threadId } as const;
      if (last?.role === "user") return of(start, finish);
      const card = tools.find((tool) => tool.name === "card");
      if (!card) throw new Error("Runtime did not discover the card");
      const toolCallId = "show-card";
      return of(
        start,
        {
          type: EventType.TOOL_CALL_START,
          toolCallId,
          toolCallName: card.name,
        },
        { type: EventType.TOOL_CALL_ARGS, toolCallId, delta: "{}" },
        { type: EventType.TOOL_CALL_END, toolCallId },
        finish,
      );
    }
  }

  const server = createServer();
  try {
    const url = await mcp.start();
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
          .end("<!doctype html><main></main>");
        return;
      }
      void handle(req, res).catch((error: Error) => res.destroy(error));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No HTTP address");
    await check({
      origin: `http://127.0.0.1:${address.port}`,
      calls,
      turns,
    });
  } finally {
    server.close();
    server.closeAllConnections();
    await mcp.stop();
  }
}
