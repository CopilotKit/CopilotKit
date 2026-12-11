import { AgnoAgent } from "@ag-ui/agno";

/** Builds this starter's agent. See channel-host.mts for why this is shared. */
export function createDefaultAgent(): AgnoAgent {
  return new AgnoAgent({
    url:
      (process.env.AGENT_URL || "http://localhost:8000").replace(/\/$/, "") +
      "/agui",
  });
}
