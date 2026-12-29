import type { ContentBlock } from "@modelcontextprotocol/client";
import {
  CallToolResultSchema,
  ContentBlockSchema,
} from "@modelcontextprotocol/core";
import * as z from "zod";

// The SDK strips unknown block fields when parsing. Validate each block with
// its schema but pass the original through so widget extensions survive.
const callToolResultSchema = CallToolResultSchema.extend({
  content: z
    .array(
      z.custom<ContentBlock>(
        (block) => ContentBlockSchema.safeParse(block).success,
        "Invalid MCP content block",
      ),
    )
    .default([]),
});

export const MCPAppsActivityContentSchema = z.looseObject({
  result: callToolResultSchema,
  resourceUri: z.string(),
  serverHash: z.string(),
  serverId: z.string().optional(),
  toolInput: z.record(z.string(), z.unknown()).optional(),
});

// Keep the public input contract compatible with structured-only results.
// Parsed output is normalized before it crosses the bridge.
export type MCPAppsActivityContent = z.input<
  typeof MCPAppsActivityContentSchema
>;

// The public completed-result contract stays strict. Only built-in renderers
// also accept explicitly marked, unfinished activities from a streaming run.
export const ɵMcpAppSnapshotSchema = MCPAppsActivityContentSchema.or(
  MCPAppsActivityContentSchema.omit({ result: true }).extend({
    result: z.never().optional(),
    toolState: z.enum(["partial", "cancelled"]),
  }),
);
export type ɵMcpAppSnapshot = z.input<typeof ɵMcpAppSnapshotSchema>;
