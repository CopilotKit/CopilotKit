import type { McpUiResourceMeta } from "@modelcontextprotocol/ext-apps/app-bridge";

/** A resource fetched from the MCP server via the agent proxy. */
export interface FetchedResource {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  _meta?: { ui?: McpUiResourceMeta };
}

/**
 * Decode a base64 resource body as UTF-8.
 *
 * @internal exported for testing.
 *
 * `atob` alone yields a latin1 string, which mangles non-ASCII widget HTML
 * (`<p>Été ☀️</p>` decoded to `<p>Ã‰tÃ© â˜€ï¸</p>`). Decode to bytes first, then
 * run them through a UTF-8 TextDecoder.
 */
export function ɵdecodeBase64(value: string): string {
  try {
    const binary = atob(value);
    const bytes = Uint8Array.from(binary, (character) =>
      character.charCodeAt(0),
    );
    return new TextDecoder().decode(bytes);
  } catch {
    throw new Error("The MCP App resource contains invalid base64 content.");
  }
}

/**
 * Pick the resource this session asked for.
 *
 * A `resources/read` response may carry several contents; taking the first one
 * can hand the widget a different resource than the one it is bound to. Match on
 * the requested URI, and fall back to a lone content only when the server
 * returned exactly one (some servers normalize the URI they echo back).
 */
export function selectResource(
  contents: FetchedResource[] | undefined,
  resourceUri: string,
  requireExact = false,
): FetchedResource | undefined {
  const match = contents?.find((candidate) => candidate.uri === resourceUri);
  if (match) return match;
  return !requireExact && contents?.length === 1 ? contents[0] : undefined;
}
