/**
 * Docker-specific route override.
 * In Docker, the agent is served via AG-UI (not LangGraph Platform)
 * because langgraph-cli dev requires Docker-in-Docker.
 * The original route.ts (using LangGraphAgent) is preserved unchanged.
 */
import {
  CopilotRuntime,
  InMemoryAgentRunner,
  createCopilotEndpoint,
} from "@copilotkit/runtime/v2";
import { HttpAgent } from "@ag-ui/client";
import { handle } from "hono/vercel";

const agentUrl = process.env.AGENT_URL || "http://localhost:8123";

const defaultAgent = new HttpAgent({
  url: `${agentUrl}/`,
});

const runtime = new CopilotRuntime({
  agents: { default: defaultAgent },
  runner: new InMemoryAgentRunner(),
  // This override never enables Intelligence, so threads use `access: "owner"`. It
  // refuses thread list and clear when no `identifyUser` is set, and this override
  // sets none, so both return 403. "owner" is already the default. It is written out
  // to pin it if the default changes, and so readers see the access model. A thread id
  // stays a bearer secret: its holder can read, continue, stop or connect to it.
  // "open" lets any caller list and clear every thread: unsafe for any deployment more
  // than one person can reach.
  threads: { access: "owner" },
});

const app = createCopilotEndpoint({
  runtime,
  basePath: "/api/copilotkit",
});

export const GET = handle(app);
export const POST = handle(app);
