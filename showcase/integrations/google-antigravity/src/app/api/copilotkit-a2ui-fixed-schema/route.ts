// Dedicated runtime for the A2UI — Fixed Schema cell. Splitting into its
// own endpoint lets us set `a2ui.injectA2UITool: false` — the backend
// AntigravityAgent owns the `display_flight` server tool which emits its own
// `a2ui_operations` container directly in the tool result.
//
// Reference:
// - showcase/integrations/langgraph-python/src/app/api/copilotkit-a2ui-fixed-schema/route.ts
// - src/agents/a2ui_fixed.py (the Antigravity backend)

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import {
  CopilotRuntime,
  createCopilotRuntimeHandler,
} from "@copilotkit/runtime/v2";
import { HttpAgent } from "@ag-ui/client";
import { extractForwardedHeaders } from "@/lib/header-forwarding";

const AGENT_URL = process.env.AGENT_URL || "http://localhost:8000";

// Build per-request so inbound `x-aimock-context` (and other `x-*` headers)
// is forwarded onto the outbound call to the Python agent_server. See
// `src/lib/header-forwarding.ts` for the rationale.
export const POST = async (req: NextRequest) => {
  try {
    const headers = extractForwardedHeaders(req);
    const a2uiFixedSchemaAgent = new HttpAgent({
      url: `${AGENT_URL}/a2ui_fixed_schema`,
      headers,
    });

    const runtime = new CopilotRuntime({
      agents: { "a2ui-fixed-schema": a2uiFixedSchemaAgent },
      a2ui: {
        // The backend agent emits its own `a2ui_operations` container inside
        // `display_flight` (see src/agents/a2ui_fixed.py). We still run
        // the A2UI middleware so it detects the container in tool results and
        // forwards surfaces to the frontend — but we do NOT inject a runtime
        // `render_a2ui` tool on top of the agent's existing tools.
        injectA2UITool: false,
      },
    });

    const copilotHandler = createCopilotRuntimeHandler({
      runtime,
      basePath: "/api/copilotkit-a2ui-fixed-schema",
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
