import type { McpAppSessionOptions } from "@copilotkit/core/mcp-apps";
import { InjectionToken } from "@angular/core";

export interface MCPAppsHostInfo {
  name: string;
  version: string;
}

export interface MCPAppsConfig extends McpAppSessionOptions {
  hostInfo?: MCPAppsHostInfo;
}

export const DEFAULT_MCP_APPS_CONFIG: Readonly<Required<MCPAppsConfig>> = {
  idleTimeoutMs: 30_000,
  initializationTimeoutMs: 30_000,
  hostInfo: {
    name: "CopilotKit MCP Apps Host",
    version: "1.0.0",
  },
  hostCapabilities: {
    openLinks: {},
    serverTools: {},
    logging: {},
  },
  handlers: {},
  useDataUrlProxy: false,
  hostContext: {
    platform: "web",
  },
  allowSameOriginFallback: false,
  modelContext: false,
};

/** Holds renderer behavior configuration registered via `provideMCPApps`. */
export const MCP_APPS_CONFIG = new InjectionToken<Required<MCPAppsConfig>>(
  "MCP_APPS_CONFIG",
  { factory: () => ({ ...DEFAULT_MCP_APPS_CONFIG }) },
);
