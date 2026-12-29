import { ɵMCP_APPS_SESSION_DEFAULTS } from "@copilotkit/core/mcp-apps/activity";
import type { McpAppSessionOptions } from "@copilotkit/core/mcp-apps";
import { InjectionToken } from "@angular/core";

export interface MCPAppsHostInfo {
  name: string;
  version: string;
}

export interface MCPAppsConfig extends McpAppSessionOptions {
  hostInfo?: MCPAppsHostInfo;
}

export const DEFAULT_MCP_APPS_CONFIG: Readonly<Required<MCPAppsConfig>> =
  ɵMCP_APPS_SESSION_DEFAULTS;

/** Holds renderer behavior configuration registered via `provideMCPApps`. */
export const MCP_APPS_CONFIG = new InjectionToken<Required<MCPAppsConfig>>(
  "MCP_APPS_CONFIG",
  { factory: () => ({ ...DEFAULT_MCP_APPS_CONFIG }) },
);
