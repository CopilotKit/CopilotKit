import type { McpAppSessionOptions } from "./session";
import { MCP_APPS_QUEUE_IDLE_TIMEOUT_MS } from "./request-queue";

/** Defaults every frontend inherits unless it overrides them. */
export const MCP_APPS_SESSION_DEFAULTS: Readonly<
  Required<McpAppSessionOptions>
> = {
  idleTimeoutMs: MCP_APPS_QUEUE_IDLE_TIMEOUT_MS,
  initializationTimeoutMs: 30_000,
  hostInfo: { name: "CopilotKit MCP Apps Host", version: "1.0.0" },
  hostCapabilities: {
    openLinks: {},
    serverTools: {},
    logging: {},
    message: { text: {} },
  },
  handlers: {},
  useDataUrlProxy: true,
  hostContext: { platform: "web" },
  allowSameOriginFallback: false,
  modelContext: false,
};
