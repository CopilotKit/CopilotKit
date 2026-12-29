// Activity registration uses the official MCP core schemas. Keep the client
// and ext-apps bridge behind the dynamic import of @copilotkit/core/mcp-apps.
export * from "./constants";
export { MCP_APPS_SESSION_DEFAULTS as ɵMCP_APPS_SESSION_DEFAULTS } from "./session-defaults";
export * from "./content-schema";
export * from "./display-mode";
export * from "./follow-up";
export {
  McpAppHost as ɵMcpAppHost,
  sessionOptionsKey as ɵmcpAppSessionOptionsKey,
  loadMcpAppsRenderer as ɵloadMcpAppsRenderer,
  MCP_APPS_RENDERER_MISSING_MESSAGE as ɵMCP_APPS_RENDERER_MISSING_MESSAGE,
  MCP_APPS_NO_AGENT_MESSAGE as ɵMCP_APPS_NO_AGENT_MESSAGE,
  MCP_APP_MAX_HEIGHT as ɵMCP_APP_MAX_HEIGHT,
} from "./host";
export type {
  McpAppHostState as ɵMcpAppHostState,
  McpAppHostOptions as ɵMcpAppHostOptions,
  McpAppsRendererImporter as ɵMcpAppsRendererImporter,
} from "./host";
export * from "./model-context";
