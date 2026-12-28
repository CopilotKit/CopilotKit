// CopilotKit runtime for the MCP Apps cell (Google Antigravity).
//
// The runtime's `mcpApps` config auto-applies the MCP Apps middleware to the
// agent: when the agent calls a tool backed by an MCP UI resource, the
// middleware fetches the resource and emits the activity event that the
// built-in `MCPAppsActivityRenderer` (registered by CopilotKit internally)
// renders in the chat as a sandboxed iframe.
//
// Reference:
// https://docs.copilotkit.ai/integrations/langgraph/generative-ui/mcp-apps

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import {
  CopilotRuntime,
  createCopilotRuntimeHandler,
} from "@copilotkit/runtime/v2";
import type { AbstractAgent } from "@ag-ui/client";
import { HttpAgent } from "@ag-ui/client";
import { extractForwardedHeaders } from "@/lib/header-forwarding";

const AGENT_URL = process.env.AGENT_URL || "http://localhost:8000";

export const POST = async (req: NextRequest) => {
  try {
    // Per-request build conveys inbound `x-aimock-context` to the Python
    // agent_server. See `src/lib/header-forwarding.ts`.
    const headers = extractForwardedHeaders(req);
    const mcpAppsAgent: AbstractAgent = new HttpAgent({
      // Backend mounts this agent at `/mcp-apps` (dash) per
      // agents/registry.py — not `/mcp_apps`. Stale underscore here caused
      // every MCP Apps request to 404 at the agent_server FastAPI layer,
      // surfacing as `HTTP 404: {"detail":"Not Found"}` in the chat.
      url: `${AGENT_URL}/mcp-apps`,
      headers,
    });

    // headless-complete shares this runtime because its cell also exercises
    // MCP Apps rendering (via useRenderActivityMessage). The backend path
    // `/headless_complete` is mounted by the agent_server from the
    // registry entry of the same name (agents.headless_complete.headless_complete_agent).
    const headlessCompleteAgent: AbstractAgent = new HttpAgent({
      url: `${AGENT_URL}/headless_complete`,
      headers,
    });

    // @region[runtime-mcpapps-config]
    // The `mcpApps.servers` config is all you need server-side. The runtime
    // auto-applies the MCP Apps middleware to every registered agent: on each
    // MCP tool call it fetches the associated UI resource and emits an
    // `activity` event that the built-in `MCPAppsActivityRenderer` renders
    // inline in the chat.
    const runtime = new CopilotRuntime({
      agents: {
        "mcp-apps": mcpAppsAgent,
        "headless-complete": headlessCompleteAgent,
      },
      mcpApps: {
        servers: [
          {
            type: "http",
            url: process.env.MCP_SERVER_URL || "https://mcp.excalidraw.com/mcp",
            // Always pin a stable `serverId`. Without it CopilotKit hashes the
            // URL, and a URL change silently breaks restoration of persisted
            // MCP Apps in prior conversation threads.
            serverId: "excalidraw",
          },
        ],
      },
    });
    // @endregion[runtime-mcpapps-config]

    const copilotHandler = createCopilotRuntimeHandler({
      runtime,
      basePath: "/api/copilotkit-mcp-apps",
      mode: "single-route",
      hooks: {
        onBeforeHandler: ({ request, route }) => {
          if (request.method === "GET" && route.method.startsWith("threads/")) {
            throw Response.json({ error: "Forbidden" }, { status: 403 });
          }
        },
      },
    });

    return await copilotHandler(req);
  } catch (error: unknown) {
    const e = error as { message?: string; stack?: string };
    return NextResponse.json(
      { error: e.message, stack: e.stack },
      { status: 500 },
    );
  }
};
