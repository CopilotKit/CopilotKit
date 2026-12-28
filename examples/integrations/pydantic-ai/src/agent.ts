import { PydanticAIAgent } from "@ag-ui/pydantic-ai";

/** Builds this starter's agent. See channel-host.mts for why this is shared. */
export function createDefaultAgent(): PydanticAIAgent {
  return new PydanticAIAgent({
    url: process.env.AGENT_URL || "http://localhost:8000/",
  });
}
