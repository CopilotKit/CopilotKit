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
