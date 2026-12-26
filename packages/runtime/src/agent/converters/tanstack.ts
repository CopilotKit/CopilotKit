import type {
  BaseEvent,
  Interrupt,
  RunAgentInput,
  Message,
  ResumeEntry,
  ToolMessage,
  TextMessageChunkEvent,
  ToolCallArgsEvent,
  ToolCallEndEvent,
  ToolCallStartEvent,
  ToolCallResultEvent,
  StateSnapshotEvent,
  StateDeltaEvent,
  ReasoningStartEvent,
  ReasoningMessageStartEvent,
  ReasoningMessageContentEvent,
  ReasoningMessageEndEvent,
  ReasoningEndEvent,
} from "@ag-ui/client";
import { contentToText, EventType } from "@ag-ui/client";
import { randomUUID } from "@copilotkit/shared";
import {
  toolArgumentsProblem,
  withoutOptionalNulls,
} from "../check-tool-arguments";
import { createStateEventNormalizer } from "../state-delta";
import {
  aggregateRunUsage,
  collectStandardRunFinishedDetails,
  getNonEmptyString,
  getTokenCount,
  isRecord,
} from "./usage";
import type { AgentRunFinishedDetails } from "./usage";

type ContentPartSource =
  | { type: "data"; value: string; mimeType: string }
  | { type: "url"; value: string; mimeType?: string };

/**
 * A TanStack AI content part (text, image, audio, video, or document).
 */
export type TanStackContentPart =
  | { type: "text"; content: string }
  | { type: "image"; source: ContentPartSource }
  | { type: "audio"; source: ContentPartSource }
  | { type: "video"; source: ContentPartSource }
  | { type: "document"; source: ContentPartSource };

/**
 * Message format expected by TanStack AI's `chat()`.
 *
 * Content is typed as `any[]` for the multimodal case so messages are directly
 * passable to any adapter without casts — different adapters constrain which
 * modalities they accept (e.g. OpenAI only allows text + image).
 * Use `TanStackContentPart` to inspect individual parts if needed.
 */
export interface TanStackChatMessage {
  role: "user" | "assistant" | "tool";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  content: string | null | any[];
  name?: string;
  toolCalls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  toolCallId?: string;
}

/**
 * A TanStack AI client-side tool, derived from a frontend-provided AG-UI tool.
 *
 * Shaped to match `@tanstack/ai`'s `ClientTool` (`__toolSide: "client"`, no
 * `execute`): the model may CALL it, but TanStack does not run it — it pauses
 * the run and hands the call back to the AG-UI client (the CopilotKit frontend
 * / bot) to execute, mirroring CopilotKit's client-tool round-trip. `chat()`
 * accepts a JSON Schema directly as `inputSchema`, so the AG-UI tool's
 * `parameters` pass through unchanged.
 */
export interface TanStackClientTool {
  __toolSide: "client";
  name: string;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  inputSchema: any;
}

/**
 * Result of converting RunAgentInput to TanStack AI format.
 */
export interface TanStackInputResult {
  /** Chat messages (only user/assistant/tool roles; all others excluded) */
  messages: TanStackChatMessage[];
  /** System prompts extracted from system/developer messages, context, and state */
  systemPrompts: string[];
  /**
   * Client-side tools derived from `input.tools` (the frontend-provided tools
   * the CopilotKit client forwards on every run). Pass these into `chat()`
   * alongside any server/provider tools so the model can call the frontend's
   * generative-UI and human-in-the-loop tools; TanStack pauses the run on a
   * client-tool call and the client executes it.
   */
  tools: TanStackClientTool[];
}

/**
 * Options for {@link convertInputToTanStackAI}. Leave them out to get the
 * conversion the `type: "tanstack"` factory uses. BuiltInAgent's classic mode
 * sets them to get the same model input it builds for its own runs.
 */
export interface TanStackInputOptions {
  /**
   * Add `system` messages from `input.messages` to `systemPrompts`. TanStack
   * AI messages have no system role, so a forwarded system message is a
   * system prompt. When `false`, system messages are dropped.
   *
   * @default true
   */
  forwardSystemMessages?: boolean;
  /**
   * Add `developer` messages from `input.messages` to `systemPrompts`, the
   * same way as {@link TanStackInputOptions.forwardSystemMessages}. When
   * `false`, developer messages are dropped.
   *
   * @default true
   */
  forwardDeveloperMessages?: boolean;
  /**
   * A system prompt that goes first in `systemPrompts`, before forwarded
   * messages, context, and state. An empty string adds nothing.
   */
  prompt?: string;
  /**
   * Interrupt responses to answer on this run, usually `input.resume`. Each
   * entry addresses the interrupt tool call whose id is its `interruptId`.
   * It is added after the converted messages as that call's tool result:
   * `{"status":"cancelled"}` for a cancelled entry, else the entry's
   * `payload`, else `{"status":"resolved"}`, as JSON text. An entry is
   * skipped when `input.messages` already has a tool message for that call.
   */
  resume?: ResumeEntry[];
  /**
   * Keep what a tool result holds besides text. When `true`, a URL part adds
   * its URL on its own line, an inline-data part stays as a media part after
   * the text, and a provider file handle is dropped with a warning. A result
   * with nothing left is the empty string. When `false`, a tool result is
   * only its text parts, joined.
   *
   * @default false
   */
  keepToolResultMedia?: boolean;
  /**
   * How the system prompts and the frontend tool schemas are built.
   *
   * - `"factory"`: `systemPrompts` is `prompt`, then each forwarded message,
   *   then one entry per context item, then the state. Open objects in the
   *   tool schemas are closed (`additionalProperties: false`).
   * - `"classic"`: what BuiltInAgent's classic mode sends. The first system
   *   prompt joins `prompt`, the context under `## Context from the
   *   application`, and the state under `## Application State`, with a note
   *   that the model can change the state with `AGUISendStateSnapshot` or
   *   `AGUISendStateDelta`. Each forwarded message follows as its own
   *   prompt. The tool schemas are kept as the client sent them, so A2UI
   *   components keep their open objects.
   *
   * @default "factory"
   */
  format?: "factory" | "classic";
}

/**
 * Warns that a part was dropped because its source is a provider file handle
 * (AG-UI `file` source), which is neither a URL nor inline data.
 */
function warnDroppedFileSource(what: string) {
  console.warn(
    `[CopilotKit] Dropping a ${what} that references a provider file handle: it is not a URL or inline data, so it cannot be sent to the model here.`,
  );
}

/**
 * Converts an AG-UI tool result for a TanStack AI tool message, keeping URL
 * references and inline media.
 *
 * Providers hold one response per tool call, so all of a result's text is
 * one text entry: text parts run together, and a URL part adds the URL it
 * carries on a line of its own (the bytes are not here, and the reference is
 * what the tool returned). A result with no inline media is that text alone.
 * One with inline media is a list: the text part first, when there is any
 * text, then each media part. A provider file handle cannot be sent from
 * here, so that part is dropped with a warning. A result whose parts were all
 * dropped is the empty string, because the call must still be answered.
 */
function convertToolResultContent(content: ToolMessage["content"]) {
  if (typeof content === "string") return content;
  const segments: string[] = [];
  const media: TanStackContentPart[] = [];
  let open = false; // whether the last segment is text still being appended to
  for (const part of content) {
    if (part.type === "text") {
      if (open) segments[segments.length - 1] += part.text;
      else segments.push(part.text);
      open = true;
    } else if (part.source.type === "file") {
      warnDroppedFileSource(`${part.type} part in a tool result`);
    } else if (part.source.type === "url") {
      segments.push(part.source.value);
      open = false;
    } else {
      media.push({
        type: part.type,
        source: {
          type: "data",
          value: part.source.value,
          mimeType: part.source.mimeType,
        },
      });
      open = false;
    }
  }
  const text = segments.join("\n");
  if (media.length === 0) return text;
  const textParts: TanStackContentPart[] =
    text.length > 0 ? [{ type: "text", content: text }] : [];
  return [...textParts, ...media];
}

/**
 * Converts AG-UI user message content to TanStack AI format.
 * Handles plain strings, multimodal parts (image/audio/video/document),
 * and legacy BinaryInputContent for backward compatibility.
 */
function convertUserContent(
  content: unknown,
): string | null | TanStackContentPart[] {
  if (!content) return null;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  if (content.length === 0) return "";

  const parts: TanStackContentPart[] = [];

  for (const part of content) {
    if (!part || typeof part !== "object" || !("type" in part)) continue;

    switch ((part as { type: string }).type) {
      case "text": {
        const text = (part as { text?: string }).text;
        if (text != null) parts.push({ type: "text", content: text });
        break;
      }

      case "image":
      case "audio":
      case "video":
      case "document": {
        const source = (part as { source?: any }).source;
        if (!source) break;
        const partType = (part as { type: string }).type as
          | "image"
          | "audio"
          | "video"
          | "document";
        if (source.type === "data") {
          parts.push({
            type: partType,
            source: {
              type: "data",
              value: source.value,
              mimeType: source.mimeType,
            },
          });
        } else if (source.type === "file") {
          // AG-UI 1.0 provider file handle: not a URL or inline data.
          warnDroppedFileSource(`${partType} part`);
        } else if (source.type === "url") {
          parts.push({
            type: partType,
            source: {
              type: "url",
              value: source.value,
              ...(source.mimeType ? { mimeType: source.mimeType } : {}),
            },
          });
        }
        break;
      }

      // Legacy BinaryInputContent backward compatibility
      case "binary": {
        const legacy = part as {
          mimeType?: string;
          data?: string;
          url?: string;
        };
        const mimeType = legacy.mimeType ?? "application/octet-stream";
        const isImage = mimeType.startsWith("image/");

        if (legacy.data) {
          const partType = isImage ? "image" : "document";
          parts.push({
            type: partType,
            source: { type: "data", value: legacy.data, mimeType },
          });
        } else if (legacy.url) {
          const partType = isImage ? "image" : "document";
          parts.push({
            type: partType,
            source: { type: "url", value: legacy.url, mimeType },
          });
        }
        break;
      }
    }
  }

  return parts.length > 0 ? parts : "";
}

/**
 * Recursively normalizes a frontend tool's JSON Schema so OpenAI accepts it as
 * a function-tool schema.
 *
 * Frontend tools are often authored with permissive Zod (`z.any()`,
 * `z.record(...)`, `.loose()`), which serialize to open objects —
 * `additionalProperties: {}` (an empty sub-schema) or `additionalProperties:
 * true`. OpenAI rejects both: strict mode requires `additionalProperties:
 * false`, and an empty `{}` sub-schema fails base validation ("schema must
 * have a 'type' key"). The classic (Vercel AI SDK) path sanitized these
 * implicitly via a Zod round-trip; the TanStack path forwards the raw schema,
 * so we close open objects here to match. (Models can't supply free-form extra
 * keys either way — same as the classic path.)
 */
function sanitizeClientToolSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(sanitizeClientToolSchema);
  }
  if (!schema || typeof schema !== "object") {
    return schema;
  }
  const node: Record<string, unknown> = {
    ...(schema as Record<string, unknown>),
  };

  // Any `additionalProperties` (empty `{}`, `true`, or a sub-schema) becomes
  // `false` — the only form OpenAI accepts for strict function tools.
  if ("additionalProperties" in node) {
    node.additionalProperties = false;
  }

  if (node.properties && typeof node.properties === "object") {
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(
      node.properties as Record<string, unknown>,
    )) {
      props[key] = sanitizeClientToolSchema(value);
    }
    node.properties = props;
  }

  if ("items" in node) {
    node.items = sanitizeClientToolSchema(node.items);
  }

  for (const combinator of ["anyOf", "allOf", "oneOf"] as const) {
    if (Array.isArray(node[combinator])) {
      node[combinator] = (node[combinator] as unknown[]).map(
        sanitizeClientToolSchema,
      );
    }
  }

  return node;
}

/**
 * The JSON Schema of a client's tool, with the runtime's own argument check
 * attached. `chat()` runs an attached check (Standard Schema) in place of its
 * full JSON Schema validator. The schema comes from the client, so the check
 * on it is bounded.
 *
 * `~standard` is not enumerable: the result still reads, copies and
 * serializes as the plain JSON Schema.
 */
function withArgumentCheck(
  toolName: string,
  schema: unknown,
  dropOptionalNulls: boolean,
): unknown {
  if (typeof schema !== "object" || schema === null) return schema;
  const validate = (value: unknown) => {
    const problem = toolArgumentsProblem(schema, value);
    if (problem === undefined) return { value };
    if (dropOptionalNulls) {
      const repaired = withoutOptionalNulls(schema, value);
      if (toolArgumentsProblem(schema, repaired) === undefined) {
        return { value: repaired };
      }
    }
    // Thrown, because `chat()` answers returned issues by running its own
    // validator to repair the arguments.
    throw new Error(`Input validation failed for tool ${toolName}: ${problem}`);
  };
  const toJsonSchema = () => schema;
  return Object.defineProperty(
    Array.isArray(schema) ? [...schema] : { ...schema },
    "~standard",
    {
      enumerable: false,
      value: {
        version: 1,
        vendor: "copilotkit",
        validate,
        jsonSchema: { input: toJsonSchema, output: toJsonSchema },
      },
    },
  );
}

/**
 * The system prompt of BuiltInAgent's classic mode: `prompt`, then the
 * context, then the state, joined into one string. Empty when there is
 * nothing to add. Any state other than `undefined`, `null`, or an empty
 * object is included.
 */
function classicSystemPrompt(input: RunAgentInput, prompt: string | undefined) {
  const parts: string[] = [];
  if (prompt) parts.push(prompt);

  if (input.context?.length) {
    parts.push("\n## Context from the application\n");
    for (const ctx of input.context) {
      parts.push(`${ctx.description}:\n${ctx.value}\n`);
    }
  }

  const isEmptyObject =
    typeof input.state === "object" &&
    input.state !== null &&
    Object.keys(input.state).length === 0;
  const hasState =
    input.state !== undefined && input.state !== null && !isEmptyObject;
  if (hasState) {
    parts.push(
      "\n## Application State\n" +
        "This is state from the application that you can edit by calling AGUISendStateSnapshot or AGUISendStateDelta.\n" +
        `\`\`\`json\n${JSON.stringify(input.state, null, 2)}\n\`\`\`\n`,
    );
  }

  return parts.join("");
}

/**
 * Converts a RunAgentInput into the format expected by TanStack AI's `chat()`.
 *
 * - Keeps only user/assistant/tool messages (activity, reasoning, and other roles are also excluded)
 * - Builds `systemPrompts` in this order: `options.prompt`, system/developer
 *   messages, context entries, then application state (see
 *   {@link TanStackInputOptions.format} for the classic layout)
 * - Preserves tool calls on assistant messages and toolCallId on tool messages
 * - Appends `options.resume` entries as tool results for interrupt tool calls
 *
 * @param input - The AG-UI run input.
 * @param options - Leave out for the `type: "tanstack"` factory conversion.
 *   BuiltInAgent's classic mode passes its config and `input.resume` here.
 *
 * @example
 * ```ts
 * const { messages, systemPrompts, tools } = convertInputToTanStackAI(input, {
 *   prompt: "You are a helpful assistant.",
 *   forwardSystemMessages: false,
 *   forwardDeveloperMessages: false,
 *   resume: input.resume,
 *   keepToolResultMedia: true,
 *   format: "classic",
 * });
 * ```
 */
export function convertInputToTanStackAI(
  input: RunAgentInput,
  options: TanStackInputOptions = {},
): TanStackInputResult {
  const {
    forwardSystemMessages = true,
    forwardDeveloperMessages = true,
    prompt,
    resume = [],
    keepToolResultMedia = false,
    format = "factory",
  } = options;

  // Allowlist: only pass user/assistant/tool messages to TanStack.
  // Other roles (system, developer, activity, reasoning) are either
  // extracted into systemPrompts or not applicable.
  const chatRoles = new Set(["user", "assistant", "tool"]);
  const messages: TanStackChatMessage[] = input.messages
    .filter((m: Message) => chatRoles.has(m.role))
    .map((m: Message): TanStackChatMessage => {
      const msg: TanStackChatMessage = {
        role: m.role as "user" | "assistant" | "tool",
        content:
          m.role === "user"
            ? convertUserContent(m.content)
            : m.role === "tool"
              ? keepToolResultMedia
                ? convertToolResultContent(m.content)
                : // A tool result is a string or a list of parts; only its
                  // text parts are kept, concatenated.
                  contentToText(m.content)
              : typeof m.content === "string"
                ? m.content
                : null,
      };
      if (m.role === "assistant" && "toolCalls" in m && m.toolCalls) {
        msg.toolCalls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function" as const,
          function: {
            name: tc.function.name,
            arguments: tc.function.arguments,
          },
        }));
      }
      if (m.role === "tool" && "toolCallId" in m) {
        msg.toolCallId = (m as Record<string, unknown>).toolCallId as string;
      }
      return msg;
    });

  // Resume injection: each ResumeEntry answers the interrupt tool call it
  // addresses (interruptId === toolCallId), so the model can continue the
  // agentic loop. Idempotent: a client (useInterrupt) may already have added
  // the resolution as a tool message, so those calls are not answered twice.
  const answeredToolCallIds = new Set(
    messages.flatMap((m) =>
      m.role === "tool" && m.toolCallId ? [m.toolCallId] : [],
    ),
  );
  for (const entry of resume) {
    if (answeredToolCallIds.has(entry.interruptId)) continue;
    const value =
      entry.status === "cancelled"
        ? { status: "cancelled" }
        : (entry.payload ?? { status: "resolved" });
    messages.push({
      role: "tool",
      toolCallId: entry.interruptId,
      content: JSON.stringify(value),
    });
  }

  const forwardedPrompts: string[] = [];
  for (const m of input.messages) {
    const isForwarded =
      (m.role === "system" && forwardSystemMessages) ||
      (m.role === "developer" && forwardDeveloperMessages);
    if (isForwarded && m.content) {
      forwardedPrompts.push(
        typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      );
    }
  }

  const isClassic = format === "classic";
  const systemPrompts: string[] = [];
  if (isClassic) {
    const classicPrompt = classicSystemPrompt(input, prompt);
    if (classicPrompt) systemPrompts.push(classicPrompt);
    systemPrompts.push(...forwardedPrompts);
  } else {
    if (prompt) systemPrompts.push(prompt);
    systemPrompts.push(...forwardedPrompts);

    if (input.context?.length) {
      for (const ctx of input.context) {
        systemPrompts.push(`${ctx.description}:\n${ctx.value}`);
      }
    }

    if (
      input.state !== undefined &&
      input.state !== null &&
      typeof input.state === "object" &&
      Object.keys(input.state).length > 0
    ) {
      systemPrompts.push(
        `Application State:\n\`\`\`json\n${JSON.stringify(input.state, null, 2)}\n\`\`\``,
      );
    }
  }

  // Frontend-provided tools become client-side TanStack tools (no executor):
  // the model can call them, TanStack pauses the run, and the AG-UI client
  // executes them and resumes — the CopilotKit client-tool round-trip.
  const tools: TanStackClientTool[] = (input.tools ?? []).map((t) => ({
    __toolSide: "client",
    name: t.name,
    description: t.description,
    // Classic mode never repairs arguments; a factory's `chat()` does.
    inputSchema: isClassic
      ? withArgumentCheck(t.name, t.parameters, false)
      : withArgumentCheck(t.name, sanitizeClientToolSchema(t.parameters), true),
  }));

  return { messages, systemPrompts, tools };
}

/**
 * Converts a TanStack AI stream into AG-UI `BaseEvent` objects.
 *
 * This is a pure converter — it does NOT emit lifecycle events
 * (RUN_STARTED / RUN_FINISHED / RUN_ERROR). The caller (Agent class)
 * is responsible for those.
 *
 * A TanStack RUN_ERROR chunk ends the stream with an Error that keeps what
 * the provider reported, so a caller can tell a rate limit from an auth
 * failure: the chunk's `message`, `code` and `rawEvent` (the provider's error
 * body), and the `retryAfterMs`, `errorType` and `requestId` in its
 * `metadata.tanstack`.
 *
 * `pendingInterrupts`, when provided, is filled with one AG-UI Interrupt per
 * tool call that waits for approval (a tool declared `needsApproval: true`):
 * from a CUSTOM "approval-requested" chunk (@tanstack/ai before 1.2) or from
 * a RUN_FINISHED `outcome:interrupt` approval entry (1.2 and later).
 * The caller turns a non-empty array into a RUN_FINISHED `outcome:interrupt`.
 */
export async function* convertTanStackStream(
  stream: AsyncIterable<unknown>,
  abortSignal: AbortSignal,
  pendingInterrupts?: Interrupt[],
  initialState?: unknown,
  runFinishedDetails?: AgentRunFinishedDetails,
): AsyncGenerator<BaseEvent> {
  // The id of the current assistant text message. Each TEXT_MESSAGE_START
  // (one per text segment, so one per model step) opens a new message with a
  // fresh UUID. The adapter's id is not used: providers repeat ids such as
  // "0" or "txt-0" on every step and run (#3410, #3623). A tool call is a
  // child of the message that precedes it.
  let messageId = randomUUID();
  const toolNamesById = new Map<string, string>();
  // Track the reasoning lifecycle at two granularities so closeReasoningIfOpen
  // emits exactly the events still owed. A single boolean conflates the run
  // (REASONING_START → REASONING_END) with the message
  // (REASONING_MESSAGE_START → REASONING_MESSAGE_END) and produces a duplicate
  // REASONING_MESSAGE_END when upstream emits MSG_END but not END before
  // text/tools resume.
  let reasoningRunOpen = false;
  let reasoningMessageOpen = false;
  let reasoningMessageId = randomUUID();
  const normalizeStateEvent = createStateEventNormalizer(initialState);

  function* closeReasoningIfOpen(): Generator<BaseEvent> {
    if (reasoningMessageOpen) {
      reasoningMessageOpen = false;
      const msgEnd: ReasoningMessageEndEvent = {
        type: EventType.REASONING_MESSAGE_END,
        messageId: reasoningMessageId,
      };
      yield msgEnd;
    }
    if (reasoningRunOpen) {
      reasoningRunOpen = false;
      const end: ReasoningEndEvent = {
        type: EventType.REASONING_END,
        messageId: reasoningMessageId,
      };
      yield end;
    }
  }

  // TanStack's chat() engine runs a multi-turn agent loop and emits a
  // RUN_STARTED / RUN_FINISHED pair PER model turn — not once for the whole
  // run. When it executes a tool itself (an MCP server tool or a provider tool
  // like web_search), it does so between turns and streams a TOOL_CALL_RESULT
  // followed by the next turn's text. The overall run lifecycle is owned by the
  // Agent wrapper (it emits exactly one outer RUN_STARTED / RUN_FINISHED), so
  // we drop TanStack's per-turn lifecycle markers and convert every content
  // event across all turns. (A previous version stopped converting at the first
  // RUN_FINISHED — that truncated the run at the first tool turn and silently
  // dropped both the tool result and the model's final answer.)
  //
  // chat() can re-announce a tool call when it re-prompts after executing it,
  // so START / END are de-duplicated by toolCallId to avoid emitting a pair
  // twice (which would violate the ag-ui verify middleware).
  const startedToolCalls = new Set<string>();
  const endedToolCalls = new Set<string>();

  for await (const chunk of stream) {
    if (abortSignal.aborted) break;

    const raw = chunk as Record<string, unknown>;
    const type = raw.type as string;

    // TanStack native human-in-the-loop for a tool declared
    // `needsApproval: true`. @tanstack/ai before 1.2 emits a CUSTOM
    // "approval-requested" chunk. 1.2 and later end the turn with RUN_FINISHED
    // `outcome: { type: "interrupt" }` instead (handled below). Both can arrive
    // around lifecycle markers, so handle this before dropping TanStack's
    // per-turn lifecycle events. The tool-call lifecycle was already streamed
    // in the model pass.
    if (type === "CUSTOM" && raw.name === "approval-requested") {
      const value = isRecord(raw.value) ? raw.value : {};
      addApprovalInterrupt(
        pendingInterrupts,
        getNonEmptyString(value.toolCallId),
        getNonEmptyString(value.toolName),
      );
      continue;
    }

    // Per-turn lifecycle markers are owned by the Agent wrapper, not forwarded.
    if (type === "RUN_FINISHED") {
      collectTanStackRunFinishedDetails(raw, runFinishedDetails);
      collectTanStackApprovalInterrupts(raw, pendingInterrupts);
      continue;
    }
    if (type === "RUN_STARTED") continue;

    // Surface engine errors instead of dropping them: throw so the Agent
    // wrapper emits a terminal RUN_ERROR. Without this a failed run (e.g. a
    // provider 4xx) would finish empty with no indication of what went wrong.
    if (type === "RUN_ERROR") {
      const { tanstack } = splitTanStackMetadata(raw.metadata);
      throw Object.assign(
        new Error(
          typeof raw.message === "string"
            ? raw.message
            : "TanStack AI run error",
        ),
        {
          code: raw.code,
          rawEvent: raw.rawEvent,
          retryAfterMs: tanstack.retryAfterMs,
          errorType: tanstack.errorType,
          requestId: tanstack.requestId,
        },
      );
    }

    if (type === "TEXT_MESSAGE_START") {
      messageId = randomUUID();
    } else if (type === "TEXT_MESSAGE_CONTENT" && raw.delta != null) {
      yield* closeReasoningIfOpen();
      const textEvent: TextMessageChunkEvent = {
        type: EventType.TEXT_MESSAGE_CHUNK,
        role: "assistant",
        messageId,
        delta: raw.delta as string,
      };
      yield textEvent;
    } else if (type === "TOOL_CALL_START") {
      const toolCallId = raw.toolCallId as string;
      if (startedToolCalls.has(toolCallId)) continue;
      startedToolCalls.add(toolCallId);
      yield* closeReasoningIfOpen();
      toolNamesById.set(toolCallId, raw.toolCallName as string);
      const startEvent: ToolCallStartEvent = {
        type: EventType.TOOL_CALL_START,
        parentMessageId: messageId,
        toolCallId,
        toolCallName: raw.toolCallName as string,
      };
      yield startEvent;
    } else if (type === "TOOL_CALL_ARGS") {
      // Drop args re-announced after the call has ended (the re-prompt pass);
      // forwarding them would corrupt the already-closed call's accumulated args.
      if (endedToolCalls.has(raw.toolCallId as string)) continue;
      yield* closeReasoningIfOpen();
      const argsEvent: ToolCallArgsEvent = {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: raw.toolCallId as string,
        delta: raw.delta as string,
      };
      yield argsEvent;
    } else if (type === "TOOL_CALL_END") {
      const toolCallId = raw.toolCallId as string;
      if (endedToolCalls.has(toolCallId)) continue;
      endedToolCalls.add(toolCallId);
      yield* closeReasoningIfOpen();
      const endEvent: ToolCallEndEvent = {
        type: EventType.TOOL_CALL_END,
        toolCallId,
      };
      yield endEvent;
    } else if (type === "TOOL_CALL_RESULT") {
      yield* closeReasoningIfOpen();
      const toolCallId = raw.toolCallId as string;
      const toolName = toolNamesById.get(toolCallId);
      // Accept the payload from either `content` (canonical TanStack shape)
      // or `result` (alternate shape used by some adapters / tests). Both
      // state-tool detection and the final TOOL_CALL_RESULT serialization
      // must read the same field, otherwise STATE_SNAPSHOT/STATE_DELTA can
      // be silently dropped when upstream uses `result`.
      const rawPayload = raw.content ?? raw.result;

      const parsedContent =
        typeof rawPayload === "string" ? safeParse(rawPayload) : rawPayload;

      if (
        toolName === "AGUISendStateSnapshot" &&
        parsedContent &&
        typeof parsedContent === "object" &&
        "snapshot" in parsedContent
      ) {
        const stateSnapshotEvent: StateSnapshotEvent = {
          type: EventType.STATE_SNAPSHOT,
          snapshot: (parsedContent as Record<string, unknown>).snapshot,
        };
        for (const event of normalizeStateEvent(stateSnapshotEvent)) {
          yield event;
        }
      }

      if (
        toolName === "AGUISendStateDelta" &&
        parsedContent &&
        typeof parsedContent === "object" &&
        "delta" in parsedContent
      ) {
        const stateDeltaEvent: StateDeltaEvent = {
          type: EventType.STATE_DELTA,
          delta: (parsedContent as Record<string, unknown>).delta as never,
        };
        for (const event of normalizeStateEvent(stateDeltaEvent)) {
          yield event;
        }
      }

      let serializedContent: string;
      if (typeof rawPayload === "string") {
        serializedContent = rawPayload;
      } else {
        try {
          serializedContent = JSON.stringify(rawPayload ?? null);
        } catch {
          serializedContent = "[Unserializable tool result]";
        }
      }

      const resultEvent: ToolCallResultEvent = {
        type: EventType.TOOL_CALL_RESULT,
        role: "tool",
        messageId: randomUUID(),
        toolCallId,
        content: serializedContent,
      };
      yield resultEvent;
      toolNamesById.delete(toolCallId);
    } else if (type === "REASONING_START") {
      // If a prior reasoning run is still open (no REASONING_END before this
      // new START), close it cleanly first so MSG_END / END pair correctly.
      yield* closeReasoningIfOpen();
      reasoningRunOpen = true;
      reasoningMessageId = (raw.messageId as string) ?? randomUUID();
      const startEvt: ReasoningStartEvent = {
        type: EventType.REASONING_START,
        messageId: reasoningMessageId,
      };
      yield startEvt;
    } else if (type === "REASONING_MESSAGE_START") {
      reasoningMessageOpen = true;
      const evt: ReasoningMessageStartEvent = {
        type: EventType.REASONING_MESSAGE_START,
        messageId: reasoningMessageId,
        role: "reasoning",
      };
      yield evt;
    } else if (type === "REASONING_MESSAGE_CONTENT") {
      const evt: ReasoningMessageContentEvent = {
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: reasoningMessageId,
        delta: raw.delta as string,
      };
      yield evt;
    } else if (type === "REASONING_MESSAGE_END") {
      reasoningMessageOpen = false;
      const evt: ReasoningMessageEndEvent = {
        type: EventType.REASONING_MESSAGE_END,
        messageId: reasoningMessageId,
      };
      yield evt;
    } else if (type === "REASONING_END") {
      // If upstream sends REASONING_END while a message is still open, emit
      // the missing REASONING_MESSAGE_END FIRST so the closing pair stays in
      // order (MSG_END before END). Otherwise the next non-reasoning chunk
      // would trigger closeReasoningIfOpen and emit MSG_END after END.
      if (reasoningMessageOpen) {
        reasoningMessageOpen = false;
        const msgEnd: ReasoningMessageEndEvent = {
          type: EventType.REASONING_MESSAGE_END,
          messageId: reasoningMessageId,
        };
        yield msgEnd;
      }
      reasoningRunOpen = false;
      const evt: ReasoningEndEvent = {
        type: EventType.REASONING_END,
        messageId: reasoningMessageId,
      };
      yield evt;
    }
  }

  yield* closeReasoningIfOpen();
}

/**
 * Adds one AG-UI approval interrupt for a `needsApproval` tool call, keyed by
 * the tool call id. A call that already has an interrupt is skipped, so a
 * stream that reports the same approval twice (CUSTOM chunk and RUN_FINISHED
 * outcome) produces one interrupt.
 */
function addApprovalInterrupt(
  pendingInterrupts: Interrupt[] | undefined,
  toolCallId: string | undefined,
  toolName: string | undefined,
): void {
  if (!pendingInterrupts || !toolCallId) return;
  if (pendingInterrupts.some((entry) => entry.toolCallId === toolCallId)) {
    return;
  }
  pendingInterrupts.push({
    id: toolCallId,
    toolCallId,
    reason: "tool_approval",
    message: toolName ? `Approve "${toolName}"?` : undefined,
    ...(toolName ? { metadata: { toolName } } : {}),
  });
}

/**
 * Reads the approval interrupts of a @tanstack/ai 1.2+ RUN_FINISHED
 * `outcome: { type: "interrupt" }`. Only `kind: "approval"` entries are mapped.
 * Client tool interrupts (a tool without `execute`) are already handled by
 * the frontend tool flow and by `withClassicToolRules`.
 */
function collectTanStackApprovalInterrupts(
  event: Record<string, unknown>,
  pendingInterrupts?: Interrupt[],
): void {
  const outcome = event.outcome;
  if (!isRecord(outcome) || outcome.type !== "interrupt") return;
  if (!Array.isArray(outcome.interrupts)) return;

  for (const interrupt of outcome.interrupts) {
    if (!isRecord(interrupt) || !isRecord(interrupt.metadata)) continue;
    if (interrupt.metadata.kind !== "approval") continue;
    addApprovalInterrupt(
      pendingInterrupts,
      getNonEmptyString(interrupt.toolCallId),
      getNonEmptyString(interrupt.metadata.toolName),
    );
  }
}

/**
 * Normalizes legacy and standard TanStack usage into AG-UI token usage.
 *
 * @tanstack/ai 1.2+ puts the model, the finish reason, and the provider under
 * `metadata.tanstack` (internal to TanStack). Older versions put the model and
 * the finish reason at the top level. Both are read, the top level first, and
 * `metadata.tanstack` is not forwarded as AG-UI metadata.
 */
function collectTanStackRunFinishedDetails(
  event: Record<string, unknown>,
  details?: AgentRunFinishedDetails,
): void {
  if (!details) return;

  const { metadata, tanstack } = splitTanStackMetadata(event.metadata);
  const source = isRecord(tanstack.source) ? tanstack.source : {};
  const fallbackIdentity = {
    provider:
      getNonEmptyString(event.provider) ?? getNonEmptyString(source.provider),
    model:
      getNonEmptyString(event.model) ??
      getNonEmptyString(tanstack.model) ??
      getNonEmptyString(source.model),
  };
  collectStandardRunFinishedDetails(
    { ...event, metadata },
    details,
    fallbackIdentity,
  );

  // TanStack's native finish reason becomes AG-UI terminal metadata.
  const finishReason =
    typeof event.finishReason === "string"
      ? event.finishReason
      : tanstack.finishReason;
  if (typeof finishReason === "string") {
    details.metadata = {
      ...details.metadata,
      finishReason,
    };
  }

  const usage = event.usage;

  if (Array.isArray(usage)) {
    return;
  }

  if (!isRecord(usage)) return;

  const promptDetails = isRecord(usage.promptTokensDetails)
    ? usage.promptTokensDetails
    : {};
  const completionDetails = isRecord(usage.completionTokensDetails)
    ? usage.completionTokensDetails
    : {};
  aggregateRunUsage(details, [
    {
      ...fallbackIdentity,
      inputTokens: getTokenCount(usage.promptTokens),
      outputTokens: getTokenCount(usage.completionTokens),
      totalTokens: getTokenCount(usage.totalTokens),
      reasoningTokens: getTokenCount(completionDetails.reasoningTokens),
      cachedInputTokens: getTokenCount(promptDetails.cachedTokens),
    },
  ]);
}

/**
 * Splits RUN_FINISHED metadata into the AG-UI metadata to forward and
 * TanStack's internal `metadata.tanstack` object. When `tanstack` was the only
 * key, nothing is left to forward.
 */
function splitTanStackMetadata(value: unknown): {
  metadata: Record<string, unknown> | undefined;
  tanstack: Record<string, unknown>;
} {
  if (!isRecord(value)) return { metadata: undefined, tanstack: {} };
  if (!("tanstack" in value)) return { metadata: value, tanstack: {} };

  const { tanstack, ...metadata } = value;
  return {
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    tanstack: isRecord(tanstack) ? tanstack : {},
  };
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
