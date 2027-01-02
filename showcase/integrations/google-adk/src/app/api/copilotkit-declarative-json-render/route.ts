/**
 * Dedicated runtime for the declarative-json-render demo.
 *
 * Splitting into its own endpoint (mirroring beautiful-chat +
 * declarative-gen-ui) keeps the `byoc_json_render` graph isolated from
 * the default multi-agent `/api/copilotkit` runtime. The frontend's
 * demo page (src/app/demos/declarative-json-render/page.tsx) points
 * `<CopilotKit runtimeUrl>` here. The Python module + ADK agent registry
 * key retain the legacy `byoc_json_render` name; only the user-facing
 * slug, route, and frontend folder were renamed.
 */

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
    const byocJsonRenderAgent = new HttpAgent({
      url: `${AGENT_URL}/byoc_json_render`,
      headers,
    });

    const runtime = new CopilotRuntime({
      agents: { byoc_json_render: byocJsonRenderAgent },
    });

    const copilotHandler = createCopilotRuntimeHandler({
      runtime,
      basePath: "/api/copilotkit-declarative-json-render",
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
