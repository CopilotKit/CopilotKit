// Dedicated runtime for the open-gen-ui and open-gen-ui-advanced demos.
// Both demos share this endpoint but differ on the agent name they pass via
// `<CopilotKit agent="...">`. Mirrors langgraph-python's /api/copilotkit-ogui.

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
    // Per-request build conveys inbound `x-aimock-context` to the Python
    // agent_server. See `src/lib/header-forwarding.ts`.
    const headers = extractForwardedHeaders(req);

    // @region[minimal-runtime-flag]
    // @region[advanced-runtime-config]
    const runtime = new CopilotRuntime({
      agents: {
        "open-gen-ui": new HttpAgent({
          url: `${AGENT_URL}/open_gen_ui`,
          headers,
        }),
        "open-gen-ui-advanced": new HttpAgent({
          url: `${AGENT_URL}/open_gen_ui_advanced`,
          headers,
        }),
      },
      // The runtime's OpenGenerativeUIMiddleware turns each agent's streamed
      // `generateSandboxedUi` tool call into `open-generative-ui` activity
      // events that the provider's <CopilotKit openGenerativeUI={...}>
      // renderer mounts in a sandboxed iframe. Without this list, the
      // middleware never engages and the demo's iframe stays empty.
      openGenerativeUI: {
        agents: ["open-gen-ui", "open-gen-ui-advanced"],
      },
    });
    // @endregion[advanced-runtime-config]
    // @endregion[minimal-runtime-flag]

    const copilotHandler = createCopilotRuntimeHandler({
      runtime,
      basePath: "/api/copilotkit-ogui",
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
