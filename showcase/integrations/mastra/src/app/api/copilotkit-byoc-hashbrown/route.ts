// Dedicated runtime for the byoc-hashbrown demo (Mastra).
//
// The demo page wraps CopilotChat in the HashBrownDashboard provider and
// overrides the assistant message slot with a renderer that consumes
// hashbrown-shaped structured output via `@hashbrownai/react`'s `useUiKit`
// + `useJsonParser`.
//
// Uses the dedicated `byocHashbrownAgent` whose system prompt forces the
// model to emit the hashbrown JSON envelope `{ "ui": [...] }`. The default
// weatherAgent produces plain text that `useJsonParser` parses as `null`,
// leaving the dashboard empty — which is why D5 probes time out.

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import {
  CopilotRuntime,
  createCopilotRuntimeHandler,
} from "@copilotkit/runtime/v2";
import { getLocalAgent } from "@ag-ui/mastra";
import { mastra } from "@/mastra";
import { withForwardedHeaders } from "@/mastra/_header_forwarding";

const byocHashbrownAgent = getLocalAgent({
  mastra,
  agentId: "byocHashbrownAgent",
  resourceId: "mastra-byoc-hashbrown",
});

if (!byocHashbrownAgent) {
  throw new Error(
    "getLocalAgent returned null for byocHashbrownAgent — required for /demos/byoc-hashbrown",
  );
}

const runtime = new CopilotRuntime({
  // @ts-ignore -- see main route.ts
  agents: { "byoc-hashbrown-demo": byocHashbrownAgent },
});

export const POST = async (req: NextRequest) =>
  withForwardedHeaders(req, async () => {
    try {
      const copilotHandler = createCopilotRuntimeHandler({
        runtime,
        basePath: "/api/copilotkit-byoc-hashbrown",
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
