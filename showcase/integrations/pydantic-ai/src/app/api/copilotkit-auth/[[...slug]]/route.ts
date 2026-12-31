// Dedicated runtime for the /demos/auth cell.
//
// Demonstrates framework-native request authentication via the V2
// runtime's `onRequest` hook, which runs before routing and can
// short-circuit the request by throwing a Response. We validate a static
// `Authorization: Bearer <DEMO_TOKEN>` header; mismatch throws 401
// before the request reaches the agent.
//
// Implementation note: the V1 Next.js adapter
// (`copilotRuntimeNextJSAppRouterEndpoint`) does NOT forward the `hooks`
// option to the V2 fetch handler. To get `onRequest` wired, this route
// uses `createCopilotRuntimeHandler` from `@copilotkit/runtime/v2`
// directly — the framework-agnostic fetch handler.

import type { NextRequest } from "next/server";
import {
  CopilotRuntime,
  createCopilotRuntimeHandler,
} from "@copilotkit/runtime/v2";
import { HttpAgent } from "@ag-ui/client";
import { DEMO_AUTH_HEADER } from "@/app/demos/auth/demo-token";

const AGENT_URL = process.env.AGENT_URL || "http://localhost:8000";

// Reuse the main sales agent at the PydanticAI root — the point of this
// demo is the gate mechanism, not per-user agent branching.
const authDemoAgent = new HttpAgent({ url: `${AGENT_URL}/` });

const runtime = new CopilotRuntime({
  agents: {
    "auth-demo": authDemoAgent,
    default: authDemoAgent,
  },
});

const BASE_PATH = "/api/copilotkit-auth";

const handler = createCopilotRuntimeHandler({
  runtime,
  basePath: BASE_PATH,
  hooks: {
    onRequest: ({ request }) => {
      const authHeader = request.headers.get("authorization");
      if (authHeader !== DEMO_AUTH_HEADER) {
        // Throwing a Response short-circuits the pipeline. The runtime
        // maps thrown Responses to the HTTP response verbatim.
        throw new Response(
          JSON.stringify({
            error: "unauthorized",
            message:
              "Missing or invalid Authorization header. Click Authenticate above to send messages.",
          }),
          {
            status: 401,
            headers: { "content-type": "application/json" },
          },
        );
      }
    },
    onBeforeHandler: ({ request, route }) => {
      if (request.method === "GET" && route.method.startsWith("threads/")) {
        throw Response.json({ error: "Forbidden" }, { status: 403 });
      }
    },
  },
});

export const POST = (req: NextRequest) => handler(req);
export const GET = (req: NextRequest) => handler(req);
