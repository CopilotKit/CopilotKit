import { OpenAIAgentsHttpAgent } from "@ag-ui/openai-agents";

/** Builds this starter's agent. See channel-host.mts for why this is shared. */
export function createDefaultAgent(): OpenAIAgentsHttpAgent {
  return new OpenAIAgentsHttpAgent({
    url: process.env.AGENT_URL || "http://localhost:8000/",
  });
}
