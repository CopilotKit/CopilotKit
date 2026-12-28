import {
  CopilotRuntime,
  CopilotKitIntelligence,
  createCopilotEndpoint,
  InMemoryAgentRunner,
} from "@copilotkit/runtime/v2";
import { handle } from "hono/vercel";
// From @ag-ui/langgraph directly: 0.0.48 is the first LangGraphHttpAgent that
// declares its framework, which the runtime reports in its usage telemetry.
import { LangGraphHttpAgent } from "@ag-ui/langgraph";

// FastAPI-specific: the agent runs under uvicorn + ag-ui-langgraph, which
// speaks AG-UI directly. We talk to it via LangGraphHttpAgent, not LangGraphAgent
// (LangGraphAgent targets the LangGraph Platform / langgraph-cli dev
// surface, which is a different protocol). Everything else — runtime
// config, v2 endpoint wiring, MCP apps, openGenerativeUI, a2ui — mirrors
// the reference demo.
// `LANGGRAPH_DEPLOYMENT_URL` is accepted alongside `AGENT_URL` for parity with
// the langgraph-python / langgraph-js starters, whose `createDefaultAgent()`
// reads both: the LangGraph docs teach `LANGGRAPH_DEPLOYMENT_URL`, so a reader
// coming from those starters (or from this repo's own compose stacks) would
// otherwise silently get the localhost default and a connection-refused run.
const defaultAgent = new LangGraphHttpAgent({
  url: `${
    process.env.AGENT_URL ||
    process.env.LANGGRAPH_DEPLOYMENT_URL ||
    "http://localhost:8123"
  }/`,
});

const runtime = new CopilotRuntime({
  agents: { default: defaultAgent },
  // Without CPK_INTELLIGENCE_API_KEY, threads use `access: "owner"`. It refuses thread list
  // and clear when no `identifyUser` is set, and this path sets none, so both return 403.
  // "owner" is already the default. It is written out to pin it if the default changes,
  // and so readers see the access model. A thread id stays a bearer secret: its holder
  // can read, continue, stop or connect to it. "open" lets any caller list and clear
  // every thread: unsafe for any deployment more than one person can reach.
  // With CPK_INTELLIGENCE_API_KEY, `threads` is omitted: Intelligence scopes threads per
  // user through the `identifyUser` below, and warns if `threads` is set. This `threads`
  // spread sits outside the opt-out block below because CI's wiring-block check requires
  // that block to be byte-identical across the starters.
  ...(process.env.CPK_INTELLIGENCE_API_KEY
    ? {}
    : { threads: { access: "owner" } }),
  // --- copilotkit:intelligence (remove this block to opt out) ---
  ...(process.env.CPK_INTELLIGENCE_API_KEY
    ? {
        intelligence: new CopilotKitIntelligence({
          apiKey: process.env.CPK_INTELLIGENCE_API_KEY,
          ...(process.env.INTELLIGENCE_API_URL
            ? { apiUrl: process.env.INTELLIGENCE_API_URL }
            : {}),
          ...(process.env.INTELLIGENCE_GATEWAY_WS_URL
            ? { wsUrl: process.env.INTELLIGENCE_GATEWAY_WS_URL }
            : {}),
        }),
        // Demo stub — replace with your real auth-derived user identity before any
        // multi-user deployment, or all users share one thread history. The id
        // must correspond to a user that exists in CopilotKit Intelligence;
        // an unknown id (like this literal) can make thread operations fail.
        identifyUser: () => ({ id: "demo-user", name: "Demo User" }),
      }
    : { runner: new InMemoryAgentRunner() }),
  // --- /copilotkit:intelligence ---
  openGenerativeUI: true,
  a2ui: {
    injectA2UITool: false,
  },
  mcpApps: {
    servers: [
      {
        type: "http",
        url: process.env.MCP_SERVER_URL || "https://mcp.excalidraw.com/mcp",
        serverId: "example_mcp_app",
      },
    ],
  },
});

const app = createCopilotEndpoint({
  runtime,
  basePath: "/api/copilotkit",
});

export const GET = handle(app);
export const POST = handle(app);
export const PATCH = handle(app);
export const DELETE = handle(app);
