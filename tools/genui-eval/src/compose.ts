import type { GenerativeUIManifest } from "@copilotkit/shared";
import type { EvalCase } from "./cases";

/**
 * The Compose target: `compose:<url>` sends each case to the `compose` tool
 * of a Compose MCP server (Streamable HTTP) instead of an agent. Compose
 * gets an intent, data and a catalog, and gives back validated A2UI
 * operations, with no prose.
 */

/** True for a Compose MCP server instead of a model. */
export function isComposeModel(model: string) {
  return model.startsWith("compose:");
}

/** The MCP protocol version this client speaks. */
const PROTOCOL_VERSION = "2025-06-18";

/** What the eval sends to the `compose` tool for a case. */
export interface ComposeArgs {
  intent: string;
  data?: unknown;
  catalog: { manifest: GenerativeUIManifest };
}

/**
 * The `compose` arguments of a case: the user's request is the intent, the
 * case context is the data (one entry as its value, several by
 * description), and the catalog goes inline. Earlier turns are not sent:
 * the agent that calls Compose would put what matters in the intent.
 */
export function composeArgs(
  c: EvalCase,
  manifest: GenerativeUIManifest,
): ComposeArgs {
  const context = c.context ?? [];
  const data =
    context.length === 0
      ? undefined
      : context.length === 1
        ? context[0].value
        : Object.fromEntries(context.map((e) => [e.description, e.value]));
  return {
    intent: c.message,
    ...(data === undefined ? {} : { data }),
    catalog: { manifest },
  };
}

interface JsonRpcResponse {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** The JSON-RPC response with `id`, from a JSON body or an SSE stream. */
function findResponse(body: string, type: string, id: number) {
  const messages: unknown[] = type.includes("text/event-stream")
    ? body
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .flatMap((line) => {
          try {
            return [JSON.parse(line.slice(5))];
          } catch {
            return [];
          }
        })
    : [JSON.parse(body)].flat();
  return (messages as JsonRpcResponse[]).find((m) => m?.id === id);
}

/** A Streamable HTTP MCP session, just enough for one tool call. */
class McpSession {
  private session: string | undefined;
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
  ) {}

  private async post(body: Record<string, unknown>) {
    const response = await fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(this.session
          ? {
              "mcp-session-id": this.session,
              "mcp-protocol-version": PROTOCOL_VERSION,
            }
          : {}),
        ...this.headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(
        `HTTP ${response.status} from ${this.url}: ${text.trim().slice(0, 200)}`,
      );
    }
    this.session = response.headers.get("mcp-session-id") ?? this.session;
    return { text, type: response.headers.get("content-type") ?? "" };
  }

  async request(method: string, params: Record<string, unknown>) {
    const id = this.nextId++;
    const { text, type } = await this.post({ id, method, params });
    const response = findResponse(text, type, id);
    if (!response) throw new Error(`no answer to ${method} from ${this.url}`);
    if (response.error) {
      throw new Error(`${method}: ${response.error.message}`);
    }
    return response.result ?? {};
  }

  notify(method: string) {
    return this.post({ method });
  }

  /** Ends the session on the server. Best effort: a server may not support it. */
  async close() {
    if (!this.session) return;
    await fetch(this.url, {
      method: "DELETE",
      headers: { "mcp-session-id": this.session, ...this.headers },
    }).catch(() => {});
  }
}

/** The text of a tool result's content. */
function contentText(result: Record<string, unknown>) {
  const content = Array.isArray(result.content) ? result.content : [];
  return content
    .map((part: { type?: string; text?: string }) =>
      part?.type === "text" ? (part.text ?? "") : "",
    )
    .join("\n");
}

/**
 * The headers of a Compose call: `entry.headers`, or else the
 * `COMPOSE_API_KEY` of the environment as a bearer key.
 */
export function composeHeaders(
  headers: Record<string, string> | undefined,
  env = process.env,
) {
  const hasAuthorization = Object.keys(headers ?? {}).some(
    (name) => name.toLowerCase() === "authorization",
  );
  return {
    ...(!hasAuthorization && env.COMPOSE_API_KEY
      ? { authorization: `Bearer ${env.COMPOSE_API_KEY}` }
      : {}),
    ...headers,
  };
}

/**
 * The size in characters of the `compose` tool definition as `tools/list`
 * gives it (name, description, input schema): what holding the tool costs
 * the agent. Undefined when the server does not list it or `tools/list`
 * fails, so the call still runs.
 */
async function composeToolChars(session: McpSession) {
  try {
    const { tools } = await session.request("tools/list", {});
    const tool = Array.isArray(tools)
      ? tools.find((t) => t?.name === "compose")
      : undefined;
    return tool === undefined ? undefined : JSON.stringify(tool).length;
  } catch {
    return undefined;
  }
}

/**
 * Calls the `compose` tool of the Compose MCP server at `url`.
 *
 * @returns The operations of the surface, or the error: the tool error
 *   Compose gave (both attempts invalid, unknown catalog) or why the call
 *   failed (no server, 401). With them, `ms`: the time of a cold call, from
 *   the session handshake through `tools/list` to the `tools/call` response,
 *   as an agent that opens a session pays it (absent when the call failed
 *   before a response), and `toolChars`: the size of
 *   the `compose` tool definition the server lists (absent when it does not
 *   list it).
 */
export async function callCompose(
  url: string,
  args: ComposeArgs,
  headers: Record<string, string> = {},
): Promise<
  | { operations: unknown[]; ms: number; toolChars?: number }
  | { error: string; ms?: number; toolChars?: number }
> {
  const session = new McpSession(url, headers);
  const started = performance.now();
  try {
    await session.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "genui-eval", version: "0.0.0" },
    });
    await session.notify("notifications/initialized");
    const toolChars = await composeToolChars(session);
    const result = await session.request("tools/call", {
      name: "compose",
      arguments: args,
    });
    const measures = { ms: performance.now() - started, toolChars };
    if (result.isError) {
      return {
        error: `compose tool error: ${contentText(result) || "no text"}`,
        ...measures,
      };
    }
    const output = (result.structuredContent ??
      JSON.parse(contentText(result))) as { operations?: unknown };
    if (!Array.isArray(output?.operations)) {
      return { error: "compose: the result has no operations", ...measures };
    }
    return { operations: output.operations, ...measures };
  } catch (error) {
    return { error: (error as Error).message };
  } finally {
    await session.close();
  }
}

/**
 * The reply of a Compose call as an agent reply: the operations in one
 * a2ui fence, so the client's markdown path parses, validates and renders
 * them, as a client would that gets them from an agent.
 */
export function composeReply(operations: unknown[]) {
  if (operations.length === 0) return "";
  return `\`\`\`a2ui\n${operations.map((op) => JSON.stringify(op)).join("\n")}\n\`\`\``;
}
