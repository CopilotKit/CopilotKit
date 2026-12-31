// Dedicated runtime for the Multimodal Attachments demo.
//
// The page at src/app/demos/multimodal/page.tsx points its `runtimeUrl` at
// this endpoint and sets `agent="multimodal-demo"`. Keeping the cell on its
// own route scopes the attachment-reading agent (src/demo_agents/multimodal.py)
// to exactly the cell that exercises it, matching langgraph-python's
// `/api/copilotkit-multimodal`.
//
// The Python backend mounts the agent at `/multimodal-demo`; the adapter
// turns the user message's image and document parts into `input_image` /
// `input_file` items for the model.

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
    const headers = extractForwardedHeaders(req);
    const multimodalAgent = new HttpAgent({
      url: `${AGENT_URL}/multimodal-demo`,
      headers,
    });

    const runtime = new CopilotRuntime({
      agents: {
        // The page's <CopilotKit agent="multimodal-demo"> resolves here.
        "multimodal-demo": multimodalAgent,
        // Alias for any internal component that calls `useAgent()` without
        // args (matches the beautiful-chat route's "default" alias).
        default: multimodalAgent,
      },
    });

    const copilotHandler = createCopilotRuntimeHandler({
      runtime,
      basePath: "/api/copilotkit-multimodal",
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
