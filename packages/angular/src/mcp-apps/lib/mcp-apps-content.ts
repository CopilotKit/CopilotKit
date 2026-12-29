import * as z from "zod";
import { ɵMcpAppSnapshotSchema } from "@copilotkit/core/mcp-apps/activity";

/** Preserve the Angular export while sharing the runtime content contract. */
export const mcpAppsSnapshotContentSchema = ɵMcpAppSnapshotSchema;
export type MCPAppsSnapshotContent = z.output<
  typeof mcpAppsSnapshotContentSchema
>;
