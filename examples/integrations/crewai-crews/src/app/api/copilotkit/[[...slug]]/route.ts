import {
  CopilotRuntime,
  CopilotKitIntelligence,
  createCopilotEndpoint,
  InMemoryAgentRunner,
} from "@copilotkit/runtime/v2";
import { CrewAIAgent } from "@ag-ui/crewai";
import { handle } from "hono/vercel";

type RuntimeOptions = ConstructorParameters<typeof CopilotRuntime>[0];
type StaticAgents = Extract<RuntimeOptions["agents"], Record<string, unknown>>;

// 1. Create the CopilotRuntime instance and utilize the CrewAI AG-UI
//    integration to setup the connection.
const runtime = new CopilotRuntime({
  agents: {
    default: new CrewAIAgent({
      url: process.env.AGENT_URL || "http://localhost:8000/",
    }),
  } as unknown as StaticAgents,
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
});

// 2. Build a Hono app that handles the CopilotKit runtime requests.
const app = createCopilotEndpoint({
  runtime,
  basePath: "/api/copilotkit",
});

export const GET = handle(app);
export const POST = handle(app);
export const PATCH = handle(app);
export const DELETE = handle(app);
