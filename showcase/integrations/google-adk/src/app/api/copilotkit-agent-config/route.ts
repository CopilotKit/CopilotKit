// Dedicated runtime for the Agent Config Object demo.
//
// Hosts the `agent_config` ADK agent (mounted at /agent_config on the
// Python backend by agent_server.py). The frontend publishes its
// tone / expertise / responseLength toggles to the agent through
// `useAgentContext`, which the runtime serializes onto the AG-UI run as
// a context entry. The before-model callback on the Python side
// (src/agents/agent_config_agent.py) reads that entry off
// state["copilotkit"]["context"] and injects a derived directive block
// into the model's system instruction so the same single static prompt
// adapts its style to whatever the frontend currently has selected.
//
// References:
// - src/agents/agent_config_agent.py — the LlmAgent + before-model callback
// - src/app/demos/agent-config/config-context-relay.tsx — the
//   `useAgentContext` publisher

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import {
  CopilotRuntime,
  createCopilotRuntimeHandler,
} from "@copilotkit/runtime/v2";
import { HttpAgent } from "@ag-ui/client";
import { extractForwardedHeaders } from "@/lib/header-forwarding";

const AGENT_URL = process.env.AGENT_URL || "http://localhost:8000";

export const POST = async (req: NextRequest) => {
  try {
    // Per-request agent build conveys inbound `x-aimock-context` (and any
    // other x-* header) to the Python agent_server. See
    // `src/lib/header-forwarding.ts` for the rationale.
    const headers = extractForwardedHeaders(req);
    const agentConfigAgent = new HttpAgent({
      url: `${AGENT_URL}/agent_config`,
      headers,
    });

    const agents: Record<string, HttpAgent> = {
      // The page's <CopilotKit agent="agent-config-demo"> resolves here.
      "agent-config-demo": agentConfigAgent,
      // Internal components (headless-chat, example-canvas) call `useAgent()`
      // with no args, which defaults to agentId "default". Alias to the same
      // agent so those component hooks resolve instead of throwing
      // "Agent 'default' not found".
      default: agentConfigAgent,
    };

    const runtime = new CopilotRuntime({
      agents,
    });

    const copilotHandler = createCopilotRuntimeHandler({
      runtime,
      basePath: "/api/copilotkit-agent-config",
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
