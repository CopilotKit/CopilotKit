// Dedicated runtime for the Multimodal Attachments demo (Mastra).
//
// Why its own route? The backing Mastra agent runs a vision-capable model
// (gpt-6-luna). Other cells in the showcase use cheaper text-only models.
// Registering the multimodal agent under the shared `/api/copilotkit`
// runtime would silently upgrade all cells sharing that runtime to a vision
// model — wasting tokens and blurring the per-demo cost boundary. A
// dedicated route keeps the vision capability — and its cost — scoped to
// exactly the cell that exercises it, matching the pattern used by
// `/api/copilotkit-beautiful-chat`.

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import {
  CopilotRuntime,
  createCopilotRuntimeHandler,
} from "@copilotkit/runtime/v2";
import { getLocalAgent } from "@ag-ui/mastra";
import { mastra } from "@/mastra";
import { withForwardedHeaders } from "@/mastra/_header_forwarding";

const multimodalAgent = getLocalAgent({
  mastra,
  agentId: "multimodalAgent",
  resourceId: "mastra-multimodal-demo",
});

if (!multimodalAgent) {
  throw new Error(
    "getLocalAgent returned null for multimodalAgent — required for /demos/multimodal",
  );
}

const runtime = new CopilotRuntime({
  // @ts-ignore -- see main route.ts
  agents: {
    "multimodal-demo": multimodalAgent,
    default: multimodalAgent,
  },
});

export const POST = async (req: NextRequest) =>
  withForwardedHeaders(req, async () => {
    try {
      const copilotHandler = createCopilotRuntimeHandler({
        runtime,
        basePath: "/api/copilotkit-multimodal",
        mode: "single-route",
        hooks: {
          onBeforeHandler: ({ request, route }) => {
            if (
              request.method === "GET" &&
              route.method.startsWith("threads/")
            ) {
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
  });
