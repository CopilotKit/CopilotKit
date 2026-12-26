/**
 * Join the human-readable text of an MCP tool result.
 *
 * `result.content` is a heterogeneous MCP content-block list (text, image,
 * resource, ...), so each block is narrowed before its `text` is read; any
 * block that is not a text block is skipped. Used by the React, Vue and Angular
 * renderers to show why a tool call with `isError: true` failed.
 *
 * @internal shared by the framework adapters; not a stable public API.
 */
export function ɵmcpToolResultText(
  result: { content?: readonly unknown[] } | undefined,
): string {
  if (!result || !Array.isArray(result.content)) return "";
  return result.content
    .filter(
      (block): block is { type: "text"; text: string } =>
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("\n")
    .trim();
}
