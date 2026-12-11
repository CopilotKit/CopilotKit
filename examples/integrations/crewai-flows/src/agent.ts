import { CrewAIAgent } from "@ag-ui/crewai";

/** Builds this starter's agent. See channel-host.mts for why this is shared. */
export function createDefaultAgent(): CrewAIAgent {
  return new CrewAIAgent({
    url: (process.env.AGENT_URL || "http://localhost:8000").replace(/\/$/, ""),
  });
}
