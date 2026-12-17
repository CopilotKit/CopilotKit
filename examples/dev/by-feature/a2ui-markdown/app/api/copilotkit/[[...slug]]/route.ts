import {
  CopilotKitRuntime,
  createCopilotKitRuntimeHandler,
  InMemoryAgentRunner,
} from "@copilotkit/runtime";
import { BuiltInAgent } from "@copilotkit/runtime/agent";
import { LangGraphHttpAgent } from "@ag-ui/langgraph";
import { openaiText } from "@tanstack/ai-openai";

// The built-in agent needs no generative UI setup. With the markdown
// transport the runtime gives the agent a guide for A2UI Express fences.
// With the tool transport the runtime gives the agent the render_ui tool.
// The prompt stays neutral so both transports work.
// openaiText reads OPENAI_API_KEY and throws a clear error when it is not set.
const builtIn = new BuiltInAgent({
  model: openaiText("gpt-6-luna"),
  prompt:
    "You are a helpful assistant. When a visual, interactive answer helps, render it with generative UI as described in your context.",
});

// The LangGraph Python agent in ./agent (uv run main.py).
const langgraph = new LangGraphHttpAgent({
  url: process.env.LANGGRAPH_AGENT_URL ?? "http://localhost:8011/copilotkit",
});

// generativeUI: true gives every tool-transport run the render_ui tool. A
// markdown-transport run never gets it: the model writes A2UI Express in
// ```ui fences.
const runtime = new CopilotKitRuntime({
  agents: { default: builtIn, langgraph },
  runner: new InMemoryAgentRunner(),
  generativeUI: true,
});

const handler = createCopilotKitRuntimeHandler({
  runtime,
  basePath: "/api/copilotkit",
});

export const GET = handler;
export const POST = handler;
