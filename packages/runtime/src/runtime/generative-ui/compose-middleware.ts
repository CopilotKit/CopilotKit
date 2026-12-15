import { EventType, Middleware } from "@ag-ui/client";
import type {
  AbstractAgent,
  BaseEvent,
  Message,
  RunAgentInput,
  Tool,
  ToolCall,
  ToolMessage,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import type { Subscription } from "rxjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createA2uiAdapter, toA2uiCatalog } from "@standard_ui/a2ui";
import type { A2uiMessageInput } from "@standard_ui/a2ui";
import {
  envelopeToManifest,
  randomUUID,
  readCopilotKitUIEnvelope,
} from "@copilotkit/shared";
import type { GenerativeUIManifest } from "@copilotkit/shared";
import {
  exportA2UICatalogFromManifest,
  isRecord,
} from "@copilotkit/shared/generative-ui";

/** The name of the tool that asks Compose for UI. */
export const COMPOSE_UI_TOOL = "compose_ui";

/** The name of the Compose MCP tool that builds a surface. */
const COMPOSE_MCP_TOOL = "compose";

/**
 * The most rounds of `compose_ui` calls in one run. After that, the run ends
 * and the open calls stay open, so a model cannot loop forever.
 */
const MAX_ROUNDS = 10;

/** The most characters of an error that the model reads. */
const MAX_ERROR_LENGTH = 1000;

/**
 * @experimental The `compose` option of the runtime: where Compose runs.
 */
export interface ComposeOptions {
  /**
   * The base URL of the Compose server, for example
   * `https://compose.example.com`. The middleware calls `<url>/mcp`.
   */
  url: string;
}

/** @experimental The options of {@link ComposeMiddleware}. */
export interface ComposeMiddlewareOptions extends ComposeOptions {
  /** The bearer token of each Compose call. */
  apiKey: string;
  /** The user of the run. Compose gets the id in `x-compose-user-id`. */
  user?: { id: string };
  /** The fetch of the MCP transport. Tests pass a fake. */
  fetch?: FetchLike;
}

/**
 * What the `compose` part of a `compose_ui` tool result holds: the stored
 * generation, the surface, and the render report of the client.
 */
export interface ComposeToolResult {
  /** The id of the generation that Compose stored. */
  generationId?: string;
  /** The id of the surface that the UI shows in. */
  surfaceId: string;
  /** The token and URL of the render report. Absent when reports are off. */
  report?: { token: string; url?: string };
}

/** The `compose_ui` tool that the model sees. */
const composeTool: Tool = {
  name: COMPOSE_UI_TOOL,
  description: [
    "Shows UI to the user (a card, a table, a chart, a form) built from the components of the app.",
    "Do not write the UI yourself. Describe in intent what the UI must show, in plain words.",
    "Put the values to show in data.",
    "Call it once for each new UI. The result has the surfaceId of the new surface.",
  ].join(" "),
  parameters: {
    type: "object",
    properties: {
      intent: {
        type: "string",
        description:
          "What to show, in plain words. For example: a KPI card for monthly revenue.",
      },
      data: {
        description:
          "The data to show, as JSON. For example: { revenue: 120000, currency: 'EUR' }.",
      },
    },
    required: ["intent"],
  },
};

/** The output of the Compose `compose` tool that the middleware reads. */
interface ComposeOutput {
  surfaceId: string;
  operations: A2uiMessageInput[];
  generation?: { id: string; report?: { token: string; url?: string } };
}

/**
 * The catalog that the client sent in `forwardedProps`, when it has
 * components. Else `undefined`.
 *
 * @param forwardedProps - The `forwardedProps` of the run input.
 */
export function composeCatalogOf(
  forwardedProps: RunAgentInput["forwardedProps"],
) {
  const envelope = readCopilotKitUIEnvelope(forwardedProps);
  const manifest = envelope && envelopeToManifest(envelope);
  if (!manifest?.hasComponents) return undefined;
  const catalog: GenerativeUIManifest = {
    catalogId: manifest.catalogId,
    catalogIds: manifest.catalogIds,
    components: manifest.components,
    functions: manifest.functions,
    targets: manifest.targets,
    surfaces: manifest.surfaces,
  };
  return catalog;
}

/** The tool calls of the assistant that have no tool result yet. */
function openToolCalls(messages: readonly Message[]) {
  const answered = new Set<string>();
  for (const message of messages) {
    if (message.role === "tool") answered.add(message.toolCallId);
  }
  const calls: ToolCall[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const open = (message.toolCalls ?? []).filter(
      (call) => !answered.has(call.id),
    );
    calls.push(...open);
  }
  return calls;
}

/** The args of a `compose_ui` call, or `null` when they have no intent. */
function argsOf(text: string) {
  const value = parseJson(text === "" ? "{}" : text);
  const hasIntent =
    isRecord(value) &&
    typeof value.intent === "string" &&
    value.intent.trim() !== "";
  if (!hasIntent) return null;
  return { intent: value.intent, data: value.data };
}

/** The JSON value of a text, or `undefined` when the text is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Not JSON: the caller treats `undefined` as a missing value.
    return undefined;
  }
}

/** True for an A2UI 1.0 agent message. The converter checks the rest. */
function isA2uiMessage(value: unknown): value is A2uiMessageInput {
  return isRecord(value) && value.version === "1.0";
}

/** The report of a generation, or `undefined` when it has no token. */
function reportOf(value: unknown) {
  if (!isRecord(value) || typeof value.token !== "string") return undefined;
  return {
    token: value.token,
    ...(typeof value.url === "string" ? { url: value.url } : {}),
  };
}

/** The generation of a Compose output, or `undefined`. */
function generationOf(value: unknown) {
  if (!isRecord(value) || typeof value.id !== "string") return undefined;
  const report = reportOf(value.report);
  return { id: value.id, ...(report ? { report } : {}) };
}

/** The Compose output in a tool result, or `null` when it has no surface. */
function composeOutputOf(value: unknown): ComposeOutput | null {
  if (!isRecord(value) || typeof value.surfaceId !== "string") return null;
  const operations = Array.isArray(value.operations) ? value.operations : [];
  const messages = operations.filter(isA2uiMessage);
  if (messages.length === 0 || messages.length !== operations.length) {
    return null;
  }
  const generation = generationOf(value.generation);
  return {
    surfaceId: value.surfaceId,
    operations: messages,
    ...(generation ? { generation } : {}),
  };
}

/** The text parts of an MCP tool result, joined. */
function textOf(content: unknown) {
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        isRecord(part) && part.type === "text" && typeof part.text === "string",
    )
    .map((part) => part.text)
    .join("\n");
}

/** The reason of a failed call. An HTTP error names its status. */
function reasonOf(error: unknown) {
  if (error instanceof StreamableHTTPError && error.code !== undefined) {
    return `HTTP ${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * The Compose output of an MCP tool result: `structuredContent`, or the
 * JSON of its text when the server sent no structured content.
 */
function outputOfResult(result: Record<string, unknown>) {
  if (result.structuredContent !== undefined) {
    return composeOutputOf(result.structuredContent);
  }
  return composeOutputOf(parseJson(textOf(result.content)));
}

/**
 * @experimental Lets the model show UI that Compose builds. Compose is a
 * server that turns an intent and data into A2UI 1.0 operations over the
 * components of the app.
 *
 * When the client sends a catalog with components
 * (`forwardedProps.copilotkit.ui`), the agent gets the `compose_ui` tool
 * (`{ intent: string; data?: unknown }`). When a run ends with open
 * `compose_ui` calls, the middleware:
 *
 * 1. Calls the `compose` MCP tool on `<url>/mcp` for each call, with the
 *    catalog of the client as `{ manifest }`. The headers carry the API key
 *    as a bearer token, the thread id as the session id and the thread id,
 *    the run id, the tool call id, and the user id when it is known.
 * 2. Emits a `TOOL_CALL_RESULT` with the content
 *    `{ "standard-ui": [messages], "compose": { generationId, surfaceId, report? } }`.
 *    The Standard UI middleware shows the messages as a surface. When
 *    Compose fails, the content is a short error that the model reads.
 * 3. Runs the agent again with the results, so the model can answer. When
 *    other tool calls are still open (frontend tools), the run ends and the
 *    client resolves them.
 *
 * Without a catalog with components, the run goes to the agent unchanged.
 *
 * @param options - The Compose URL, the API key, the user, and a fetch for
 *   tests.
 *
 * @example
 * ```ts
 * agent.use(
 *   new ComposeMiddleware({
 *     url: "https://compose.example.com",
 *     apiKey: process.env.CPK_INTELLIGENCE_API_KEY!,
 *     user: { id: "user-1" },
 *   }),
 * );
 * ```
 */
export class ComposeMiddleware extends Middleware {
  private readonly endpoint: URL;
  private readonly apiKey: string;
  private readonly user?: { id: string };
  private readonly fetchImpl?: FetchLike;

  constructor(options: ComposeMiddlewareOptions) {
    super();
    this.endpoint = new URL(`${options.url.replace(/\/+$/, "")}/mcp`);
    this.apiKey = options.apiKey;
    this.user = options.user;
    this.fetchImpl = options.fetch;
  }

  override run(input: RunAgentInput, next: AbstractAgent) {
    const catalog = composeCatalogOf(input.forwardedProps);
    if (catalog === undefined) return this.runNext(input, next);
    const tools = input.tools.filter((tool) => tool.name !== COMPOSE_UI_TOOL);
    tools.push(composeTool);

    return new Observable<BaseEvent>((subscriber) => {
      let closed = false;
      let rounds = 0;
      let subscription: Subscription | undefined;

      /** Ends the run with the last `RUN_FINISHED` of the agent. */
      const finish = (finished: BaseEvent | undefined) => {
        if (finished) subscriber.next(finished);
        subscriber.complete();
      };

      /**
       * Sends the answers of the open `compose_ui` calls, then runs the agent
       * again. It does nothing when the client closed the run while Compose
       * worked.
       */
      const answerCalls = (
        roundInput: RunAgentInput,
        messages: Message[],
        finished: BaseEvent | undefined,
        calls: readonly { id: string }[],
        contents: readonly string[],
      ) => {
        if (closed) return;
        const results: ToolMessage[] = calls.map((call, index) => ({
          id: randomUUID(),
          role: "tool",
          toolCallId: call.id,
          content: contents[index] ?? "",
        }));
        for (const result of results) {
          subscriber.next({
            type: EventType.TOOL_CALL_RESULT,
            messageId: result.id,
            toolCallId: result.toolCallId,
            content: result.content,
            role: "tool",
          });
        }
        const all = [...messages, ...results];
        // Frontend tools are still open: the client resolves them first.
        if (openToolCalls(all).length > 0) {
          finish(finished);
          return;
        }
        // As MCPMiddleware does: the agent keeps the results in its own list.
        next.messages.push(...results);
        runRound({ ...roundInput, runId: randomUUID(), messages: all }, false);
      };

      /** Answers the open `compose_ui` calls, then runs the agent again. */
      const afterRound = async (
        roundInput: RunAgentInput,
        messages: Message[],
        finished: BaseEvent | undefined,
      ) => {
        const calls = openToolCalls(messages).filter(
          (call) => call.function.name === COMPOSE_UI_TOOL,
        );
        if (calls.length === 0 || rounds >= MAX_ROUNDS) {
          finish(finished);
          return;
        }
        rounds++;
        const contents = await Promise.all(
          calls.map((call) => this.compose(call, input, catalog)),
        );
        answerCalls(roundInput, messages, finished, calls, contents);
      };

      /** One run of the agent. A later round hides its `RUN_STARTED`. */
      const runRound = (roundInput: RunAgentInput, isFirst: boolean) => {
        let messages = roundInput.messages;
        let failed = false;
        let finished: BaseEvent | undefined;
        subscription = this.runNextWithState(roundInput, next).subscribe({
          next: ({ event, messages: current }) => {
            messages = current;
            switch (event.type) {
              case EventType.RUN_ERROR:
                failed = true;
                subscriber.next(event);
                return;
              case EventType.RUN_FINISHED:
                // Held back: the run goes on while compose_ui calls are open.
                finished = event;
                return;
              case EventType.RUN_STARTED:
                if (isFirst) subscriber.next(event);
                return;
              default:
                subscriber.next(event);
            }
          },
          error: (error: unknown) => subscriber.error(error),
          complete: () => {
            if (closed) return;
            if (failed) {
              subscriber.complete();
              return;
            }
            void afterRound(roundInput, messages, finished).catch(
              (error: unknown) => subscriber.error(error),
            );
          },
        });
      };

      runRound({ ...input, tools }, true);
      return () => {
        closed = true;
        subscription?.unsubscribe();
      };
    });
  }

  /** The content of the tool result of one `compose_ui` call. */
  private async compose(
    call: ToolCall,
    input: RunAgentInput,
    catalog: GenerativeUIManifest,
  ) {
    const args = argsOf(call.function.arguments);
    if (args === null) {
      return this.error(
        'The arguments must be JSON with a non-empty "intent" string.',
      );
    }
    const client = new Client({ name: "copilotkit-compose", version: "1.0.0" });
    try {
      const transport = new StreamableHTTPClientTransport(this.endpoint, {
        requestInit: { headers: this.headers(input, call.id) },
        ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
      });
      await client.connect(transport);
      const result = await client.callTool({
        name: COMPOSE_MCP_TOOL,
        arguments: {
          intent: args.intent,
          ...(args.data === undefined ? {} : { data: args.data }),
          catalog: { manifest: catalog },
        },
      });
      if (result.isError === true) {
        return this.error(textOf(result.content) || "Compose gave an error.");
      }
      const output = outputOfResult(result);
      if (output === null) return this.error("Compose returned no surface.");
      return this.content(output, catalog);
    } catch (error) {
      return this.error(reasonOf(error));
    } finally {
      await client.close().catch((error: unknown) => {
        // The result is already known. A failed close only leaks a socket.
        console.warn(
          "[ComposeMiddleware] Could not close the MCP client:",
          error,
        );
      });
    }
  }

  /** The headers of one Compose call. */
  private headers(input: RunAgentInput, toolCallId: string) {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "x-compose-session-id": input.threadId,
      "x-compose-thread-id": input.threadId,
      "x-compose-run-id": input.runId,
      "x-compose-tool-call-id": toolCallId,
    };
    if (this.user) headers["x-compose-user-id"] = this.user.id;
    return headers;
  }

  /** The `standard-ui` tool result of a Compose output. */
  private content(output: ComposeOutput, catalog: GenerativeUIManifest) {
    const adapter = createA2uiAdapter({
      catalogs: [toA2uiCatalog(exportA2UICatalogFromManifest(catalog))],
    });
    const converted = adapter.messagesToCore(output.operations);
    if (converted.issues.length > 0) {
      const reasons = converted.issues.map((issue) => issue.message);
      return this.error(
        `The UI does not fit the catalog: ${reasons.join("; ")}`,
      );
    }
    const { generation } = output;
    const compose: ComposeToolResult = {
      ...(generation ? { generationId: generation.id } : {}),
      surfaceId: output.surfaceId,
      ...(generation?.report ? { report: generation.report } : {}),
    };
    return JSON.stringify({ "standard-ui": converted.messages, compose });
  }

  /** A short error for the model, with no API key in it. */
  private error(reason: string) {
    const hasKey = this.apiKey !== "";
    const safe = hasKey ? reason.replaceAll(this.apiKey, "[redacted]") : reason;
    return `compose_ui failed: ${safe.slice(0, MAX_ERROR_LENGTH)}`;
  }
}
