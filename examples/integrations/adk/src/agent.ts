import { ADKAgent } from "@ag-ui/adk";

/** Builds this starter's agent. See channel-host.mts for why this is shared. */
export function createDefaultAgent(): ADKAgent {
  return new ADKAgent({
    url: process.env.AGENT_URL || "http://localhost:8000/",
  });
}
