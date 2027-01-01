import { RENDER_A2UI_TOOL } from "@ag-ui/a2ui-middleware";
import type {
  BaseEvent,
  RunAgentInput,
  Message,
  ContentPart,
  ReasoningEndEvent,
  ReasoningMessageContentEvent,
  ReasoningMessageEndEvent,
  ReasoningMessageStartEvent,
  ReasoningStartEvent,
  RunFinishedEvent,
  RunStartedEvent,
  TextMessageChunkEvent,
  ToolCallArgsEvent,
  ToolCallEndEvent,
  ToolCallStartEvent,
  ToolCallResultEvent,
  RunErrorEvent,
  Interrupt,
  ResumeEntry,
  ToolMessage,
} from "@ag-ui/client";
import { AbstractAgent, EventType, PROTOCOL_VERSION } from "@ag-ui/client";
import type { AgentCapabilities } from "@ag-ui/core";
import type {
  LanguageModel,
  ModelMessage,
  AssistantModelMessage,
  UserModelMessage,
  ToolModelMessage,
  SystemModelMessage,
  ToolCallPart,
  ToolResultPart,
  TextPart,
  ImagePart,
  FilePart,
  ToolChoice,
  ToolSet,
  Schema,
} from "ai";
import { streamText, tool as createVercelAISDKTool, stepCountIs } from "ai";
import { createMCPClient } from "@ai-sdk/mcp";
import type { MCPClient, MCPTransport } from "@ai-sdk/mcp";
import { Observable } from "rxjs";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createVertex } from "@ai-sdk/google-vertex";
import { safeParseToolArgs, classifyModelHost } from "@copilotkit/shared";
import type { ModelHostClass } from "@copilotkit/shared";
import { z } from "zod";
import type { StandardSchemaV1, InferSchemaOutput } from "@copilotkit/shared";
import { schemaToJsonSchema } from "@copilotkit/shared";
import { jsonSchema as aiJsonSchema } from "ai";
import type { Experimental_DownloadFunction } from "ai";
import { logModelCallError, resolveUrlDownloadSetting } from "./url-download";
import type { SafeUrlDownloadOptions } from "./url-download";
import {
  aisdkModelIdentity,
  collectAISDKStepUsage,
  convertAISDKStream,
  formatToolError,
  getAISDKRunFinishedDetails,
  resolveStreamPartMessageId,
  toolCallThoughtSignatureEvent,
  collectReasoningMetadata,
  reasoningMessageEncryptedValueEvent,
  reasoningProviderOptions,
} from "./converters/aisdk";
import { convertTanStackStream } from "./converters/tanstack";
import {
  accruedUsage,
  collectStandardRunFinishedDetails,
} from "./converters/usage";
import type { AgentRunFinishedDetails } from "./converters/usage";
import { createStateEventNormalizer } from "./state-delta";
import { toolArgumentsFit } from "./check-tool-arguments";
import { describeEndpoint } from "../v1-deprecated/lib/runtime/mcp-client-cache";
import type { StreamableHTTPClientTransportOptions } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { randomUUID } from "@copilotkit/shared";

import { SkillRegistry } from "../v2/runtime/intelligence-platform/skill-registry";
import {
  prepareLearnedSkills,
  assertNoSkillToolConflicts,
} from "./learned-skills";
import type {
  BuiltInAgentLearnedSkills,
  BuiltInAgentLearnedSkillsOptions,
} from "./learned-skills";
export type {
  BuiltInAgentLearnedSkills,
  BuiltInAgentLearnedSkillsOptions,
} from "./learned-skills";
import { mergeMCPTools, toToolNamePrefix } from "./mcp-tool-names";
import type { MCPToolSource } from "./mcp-tool-names";

/**
 * Properties that can be overridden by forwardedProps
 * These match the exact parameter names in streamText
 */
export type OverridableProperty =
  | "model"
  | "toolChoice"
  | "maxOutputTokens"
  | "temperature"
  | "topP"
  | "topK"
  | "presencePenalty"
  | "frequencyPenalty"
  | "stopSequences"
  | "seed"
  | "maxRetries"
  | "prompt"
  | "providerOptions";

/**
 * Model identifiers for BuiltInAgent. The named entries are editor
 * suggestions, not an allowlist: any provider model id is sent through
 * unchanged.
 */
export type BuiltInAgentModel =
  // OpenAI models
  | "openai/gpt-6-luna"
  // Anthropic (Claude) models
  | "anthropic/claude-sonnet-4-6"
  | "anthropic/claude-sonnet-4-5"
  | "anthropic/claude-opus-4-8"
  | "anthropic/claude-haiku-4-5"
  // Google (Gemini) models
  | "google/gemini-3.8-flash"
  | "google/gemini-3.5-flash"
  | "google/gemini-3.5-flash-lite"
  // MiniMax models
  | "minimax/MiniMax-M3"
  | "minimax/MiniMax-M2.7"
  // Allow any LanguageModel instance
  | (string & {});

/**
 * Model specifier - can be a string like "openai/gpt-6-luna" or a LanguageModel instance
 */
export type ModelSpecifier = string | LanguageModel;

/**
 * MCP Client configuration for HTTP transport
 */
export interface MCPClientConfigHTTP {
  /** Type of MCP client */
  type: "http";
  /**
   * Optional name for this server. When a tool name collides with another
   * MCP server's tool or with an app tool, the MCP tool is exposed as
   * `<name>_<tool>`. Without a name, the prefix is `mcp<N>`, where N is the
   * server's position among `mcpClients` and then `mcpServers`, from 1.
   * Give each server a different name: if a prefixed name is already in use,
   * a number is added (`<name>_<tool>_2`).
   */
  name?: string;
  /** URL of the MCP server */
  url: string;
  /**
   * Optional transport options for the underlying
   * `StreamableHTTPClientTransport`. The SDK's documented extension point
   * for per-request customization is `options.fetch` — pass a wrapped fetch
   * here if you need static + dynamic headers on outbound MCP requests.
   */
  options?: StreamableHTTPClientTransportOptions;
}

/**
 * MCP Client configuration for SSE transport
 */
export interface MCPClientConfigSSE {
  /** Type of MCP client */
  type: "sse";
  /**
   * Optional name for this server. When a tool name collides with another
   * MCP server's tool or with an app tool, the MCP tool is exposed as
   * `<name>_<tool>`. Without a name, the prefix is `mcp<N>`, where N is the
   * server's position among `mcpClients` and then `mcpServers`, from 1.
   * Give each server a different name: if a prefixed name is already in use,
   * a number is added (`<name>_<tool>_2`).
   */
  name?: string;
  /** URL of the MCP server */
  url: string;
  /** Optional HTTP headers (e.g., for authentication) */
  headers?: Record<string, string>;
}

/**
 * MCP Client configuration
 */
export type MCPClientConfig = MCPClientConfigHTTP | MCPClientConfigSSE;

/**
 * A user-managed MCP client that provides tools to the agent.
 * The user is responsible for creating, configuring, and closing the client.
 * Compatible with the return type of @ai-sdk/mcp's createMCPClient().
 *
 * Unlike mcpServers, the agent does NOT create or close these clients.
 * This allows persistent connections, custom auth, and tool caching.
 */
export interface MCPClientProvider {
  /** Return tools to be merged into the agent's tool set. */
  tools(): Promise<ToolSet>;
}

/**
 * Resolves a model specifier to a LanguageModel instance
 * @param spec - Model string (e.g., "openai/gpt-6-luna") or LanguageModel instance
 * @param apiKey - Optional API key to use instead of environment variables
 * @returns LanguageModel instance
 */

/**
 * An AG-UI tool result as the AI SDK's tool result output.
 *
 * Providers hold one response per tool call, and the Google adapter emits one
 * functionResponse per text entry of a content list, so all of a result's text
 * is collected into a single entry: text parts run together, and a
 * URL-referenced part contributes the URL it carries on a line of its own —
 * the bytes are not here to hand over, and the reference is the content the
 * tool actually returned. A result with no inline media is that text alone.
 * One with inline media is a content list: the text entry first, when there is
 * any, then each media part with its bytes and media type. A media-only result
 * is media alone: a placeholder text would be content the tool never returned.
 * Which adapters can place media inside a tool response is theirs to decide.
 * A provider file handle (`file` source) is neither bytes nor a URL, and this
 * path cannot hand it to the provider, so the part is dropped with a warning.
 * A result whose parts were all dropped is the empty string, as AG-UI 1.0
 * requires: the call must still be answered.
 */
function warnDroppedFileSource(what: string): void {
  console.warn(
    `[CopilotKit] Dropping a ${what} that references a provider file handle: it is not a URL or inline data, so it cannot be sent to the model here.`,
  );
}

function toolResultOutput(
  content: ToolMessage["content"],
): ToolResultPart["output"] {
  if (typeof content === "string") return { type: "text", value: content };
  const segments: string[] = [];
  const media: Array<{ type: "media"; data: string; mediaType: string }> = [];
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
        type: "media",
        data: part.source.value,
        mediaType: part.source.mimeType,
      });
      open = false;
    }
  }
  const text = segments.join("\n");
  if (media.length === 0) return { type: "text", value: text };
  return {
    type: "content",
    value: [
      ...(text.length > 0 ? [{ type: "text" as const, text }] : []),
      ...media,
    ],
  };
}

/**
 * Split a model string into provider and model id. The provider is the text
 * before the FIRST ":" or "/"; everything after it is the model id, unchanged.
 * So "openai:meta-llama/llama-3.3-70b" keeps the slash in its model id, and
 * "openai/ft:gpt-4o-mini:org::id" keeps its colons. Empty strings mean the
 * part is missing.
 */
function parseModelSpec(spec: string): { provider: string; model: string } {
  const trimmed = spec.trim();
  const separator = trimmed.search(/[:/]/);
  if (separator === -1) {
    return { provider: trimmed.toLowerCase(), model: "" };
  }
  return {
    provider: trimmed.slice(0, separator).toLowerCase(),
    model: trimmed.slice(separator + 1).trim(),
  };
}

/**
 * Whether an `OPENAI_BASE_URL` should get Chat Completions instead of the
 * Responses API. OpenAI's own hosts (including `*.api.openai.com`, such as the
 * EU data-residency host) and Azure serve `/responses`, so they keep it, as
 * does an unset value. Any other host gets `/chat/completions`, which is what
 * most OpenAI-compatible servers implement. The host rule is
 * `classifyModelHost`, the same one telemetry uses.
 *
 * A value `new URL` throws on keeps the Responses route; the request will
 * fail on that base URL either way. A schemeless value such as
 * `localhost:11434/v1` does not throw (it parses with scheme `localhost:` and
 * an empty host), so it classifies as `other` and gets Chat Completions.
 */
function usesChatCompletions(baseURL: string | undefined): boolean {
  const trimmed = baseURL?.trim();
  if (!trimmed) return false;
  try {
    new URL(trimmed);
  } catch {
    return false;
  }
  const host = classifyModelHost(trimmed, "openai");
  return host !== "openai" && host !== "azure";
}

/** Whether the Chat Completions notice below was already logged. */
let loggedChatCompletionsRoute = false;

/**
 * Which OpenAI API an `openai/...` model string targets.
 *
 * `COPILOTKIT_OPENAI_API` (`responses` or `chat`) wins when set, so a proxy in
 * front of OpenAI can keep the Responses API, and an OpenAI host can use Chat
 * Completions. Unset or blank, `usesChatCompletions` decides from
 * `OPENAI_BASE_URL`.
 *
 * When that rule picks Chat Completions, this logs once per process. Through a
 * proxy, Chat Completions drops Responses-only features (such as reasoning
 * summaries) without an error, and the notice names the way back.
 */
function openAIApiFor(baseURL: string | undefined): "responses" | "chat" {
  const raw = process.env.COPILOTKIT_OPENAI_API;
  const override = raw?.trim().toLowerCase();
  if (override === "responses" || override === "chat") return override;
  if (override) {
    throw new Error(
      `Invalid COPILOTKIT_OPENAI_API "${raw}". Use "responses" or "chat", or leave it unset.`,
    );
  }
  if (!usesChatCompletions(baseURL)) return "responses";
  if (!loggedChatCompletionsRoute) {
    loggedChatCompletionsRoute = true;
    console.info(
      '[CopilotKit] OPENAI_BASE_URL is not an OpenAI or Azure host, so "openai/..." models use the Chat Completions API. To use the Responses API instead, set COPILOTKIT_OPENAI_API=responses.',
    );
  }
  return "chat";
}

export function resolveModel(
  spec: ModelSpecifier,
  apiKey?: string,
): LanguageModel {
  // If already a LanguageModel instance, pass through
  if (typeof spec !== "string") {
    return spec;
  }

  const { provider, model } = parseModelSpec(spec);

  if (!provider) {
    throw new Error(
      `Invalid model string "${spec}". Use "openai/gpt-6-luna", "anthropic/claude-sonnet-4.5", or "google/gemini-3.8-flash".`,
    );
  }

  if (!model) {
    throw new Error(
      `Invalid model string "${spec}". Use "openai/gpt-6-luna", "anthropic/claude-sonnet-4.5", or "google/gemini-3.8-flash".`,
    );
  }

  switch (provider) {
    case "openai": {
      // Lazily create OpenAI provider
      // Use provided apiKey, or fall back to environment variable
      const openai = createOpenAI({
        apiKey: apiKey || process.env.OPENAI_API_KEY!,
        // Honor an OpenAI-COMPATIBLE endpoint (Azure OpenAI, OpenRouter, a gateway,
        // vLLM/LM Studio/Ollama, etc.) via the standard OPENAI_BASE_URL env var.
        // Undefined when unset, so the provider falls back to its default
        // (api.openai.com) — fully backward compatible.
        baseURL: process.env.OPENAI_BASE_URL,
      });
      // Accepts any OpenAI model id; Luna is the suggested default.
      // `openai(model)` targets the Responses API (`{base}/responses`), which
      // most OpenAI-compatible hosts do not serve. Off OpenAI and Azure hosts,
      // use Chat Completions (`{base}/chat/completions`) instead, unless
      // COPILOTKIT_OPENAI_API says otherwise.
      return openAIApiFor(process.env.OPENAI_BASE_URL) === "chat"
        ? openai.chat(model)
        : openai(model);
    }

    case "anthropic": {
      // Lazily create Anthropic provider
      // Use provided apiKey, or fall back to environment variable
      const anthropic = createAnthropic({
        apiKey: apiKey || process.env.ANTHROPIC_API_KEY!,
        // Honor a custom Anthropic-compatible endpoint via ANTHROPIC_BASE_URL (see OpenAI note).
        baseURL: process.env.ANTHROPIC_BASE_URL,
      });
      // Pass model identifiers through unchanged; the provider owns validation.
      return anthropic(model);
    }

    case "google":
    case "gemini":
    case "google-gemini": {
      // Lazily create Google provider
      // Use provided apiKey, or fall back to environment variable
      const google = createGoogleGenerativeAI({
        apiKey: apiKey || process.env.GOOGLE_API_KEY!,
        // Honor a custom Google-compatible endpoint via GOOGLE_GENERATIVE_AI_BASE_URL (see OpenAI note).
        baseURL: process.env.GOOGLE_GENERATIVE_AI_BASE_URL,
      });
      // Accepts any Gemini id, e.g. "gemini-3.8-flash", "gemini-3.5-flash-lite"
      return google(model);
    }

    case "minimax": {
      const minimax = createOpenAI({
        name: "minimax",
        apiKey: apiKey || process.env.MINIMAX_API_KEY!,
        baseURL: process.env.MINIMAX_BASE_URL || "https://api.minimax.io/v1",
      });
      return minimax(model);
    }

    case "vertex": {
      const vertex = createVertex();
      return vertex(model);
    }

    default:
      throw new Error(
        `Unknown provider "${provider}" in "${spec}". Supported: openai, anthropic, google (gemini).`,
      );
  }
}

/**
 * Which vendor a model specifier will actually reach, as a closed vocabulary.
 *
 * `resolveModel` above is the only place this runtime builds a provider, so it
 * is the only place that knows the endpoint. Once built, the endpoint is gone:
 * an AI SDK model's `provider` names only the wire API (`"openai.responses"`
 * on OpenAI and Azure, `"openai.chat"` on any other host), so it cannot tell
 * OpenRouter from a laptop, and its base URL survives
 * only inside a closure that the public `LanguageModelV3` type does not
 * expose. Azure's own migration guide tells customers to use that same OpenAI
 * client, so the case we are blindest to is the common one.
 *
 * A caller who hands us an already-built LanguageModel gets `unknown`. Nobody
 * can recover the host from it, and saying so is more useful than guessing
 * `openai` from a provider label that means only "speaks the OpenAI wire".
 *
 * The branches below mirror `resolveModel`'s switch and must change with it.
 * `model-host-class.test.ts` walks every provider that switch accepts and
 * fails if one lands here as `unknown`.
 */
export function classifyModelSpec(spec: ModelSpecifier): ModelHostClass {
  // A pre-built model: the endpoint was decided before it reached us.
  if (typeof spec !== "string") return "unknown";

  const { provider } = parseModelSpec(spec);

  switch (provider) {
    case "openai":
      return classifyModelHost(process.env.OPENAI_BASE_URL, "openai");
    case "anthropic":
      return classifyModelHost(process.env.ANTHROPIC_BASE_URL, "anthropic");
    case "google":
    case "gemini":
    case "google-gemini":
      return classifyModelHost(
        process.env.GOOGLE_GENERATIVE_AI_BASE_URL,
        "google",
      );
    case "minimax":
      return classifyModelHost(
        process.env.MINIMAX_BASE_URL || "https://api.minimax.io/v1",
        "minimax",
      );
    case "vertex":
      // `createVertex()` takes no base URL — the endpoint comes from ambient
      // Google credentials, so there is nothing to classify and nothing to leak.
      return "vertex";
    default:
      // `resolveModel` throws on anything else, so the run never starts.
      return "unknown";
  }
}

/**
 * Thrown by `AgentFactoryContext.interrupt()` on a fresh (non-resume) run to
 * pause the factory. Caught in `runFactory` and translated into a RUN_FINISHED
 * event carrying `outcome:{type:"interrupt",interrupts}`. Not a real error.
 */
export class InterruptSignal extends Error {
  constructor(public readonly interrupts: Interrupt[]) {
    super("CopilotKit interrupt: run paused awaiting human input");
    this.name = "InterruptSignal";
  }
}

/**
 * Tool definition for BuiltInAgent
 */
export interface ToolDefinition<
  TParameters extends StandardSchemaV1 = StandardSchemaV1,
> {
  name: string;
  description: string;
  parameters: TParameters;
  /**
   * Server-side executor. Optional ONLY for interrupt tools (`interrupt:true`),
   * which pause the run instead of executing.
   */
  execute?: (args: InferSchemaOutput<TParameters>) => Promise<unknown>;
  /**
   * When true, calling this tool pauses the run and emits a standard AG-UI
   * interrupt (RUN_FINISHED outcome:interrupt) keyed by the tool call's id.
   * The human response (resume payload) is injected as this tool call's result
   * on the resume run. Interrupt tools must NOT define `execute`. The AI SDK
   * pauses when a tool call has no result, even with a multi-step limit.
   */
  interrupt?: boolean;
  /** Optional categorical reason surfaced on the Interrupt (default: "tool_call"). */
  interruptReason?: string;
  /** Optional human-readable prompt surfaced on the Interrupt. */
  interruptMessage?: string;
}

/**
 * Define a tool for use with BuiltInAgent
 * @param name - The name of the tool
 * @param description - Description of what the tool does
 * @param parameters - Schema for the tool's input parameters (any Standard Schema V1 compatible library: Zod, Valibot, ArkType, etc.)
 * @param execute - Function to execute the tool server-side
 * @returns Tool definition
 */
export function defineTool<TParameters extends StandardSchemaV1>(config: {
  name: string;
  description: string;
  parameters: TParameters;
  execute?: (args: InferSchemaOutput<TParameters>) => Promise<unknown>;
  interrupt?: boolean;
  interruptReason?: string;
  interruptMessage?: string;
}): ToolDefinition<TParameters> {
  return {
    name: config.name,
    description: config.description,
    parameters: config.parameters,
    execute: config.execute,
    interrupt: config.interrupt,
    interruptReason: config.interruptReason,
    interruptMessage: config.interruptMessage,
  };
}

type LegacyBinaryInputContent = {
  type: "binary";
  mimeType?: string;
  data?: string;
  url?: string;
};

/**
 * Converts AG-UI user message content to Vercel AI SDK UserContent format.
 * Handles plain strings, new modality-specific parts (image/audio/video/document),
 * and legacy BinaryInputContent for backward compatibility.
 */
function convertUserMessageContent(
  content: string | Array<ContentPart | LegacyBinaryInputContent>,
): string | Array<TextPart | ImagePart | FilePart> {
  if (!content) {
    return "";
  }

  if (typeof content === "string") {
    return content;
  }

  const parts: Array<TextPart | ImagePart | FilePart> = [];

  for (const part of content) {
    if (!part || typeof part !== "object" || !("type" in part)) {
      continue;
    }

    switch (part.type) {
      case "text": {
        const text = (part as { text?: string }).text;
        if (text) {
          parts.push({ type: "text", text });
        }
        break;
      }

      case "image": {
        const source = (part as { source?: any }).source;
        if (!source) break;
        if (source.type === "data") {
          parts.push({
            type: "image",
            image: source.value,
            mediaType: source.mimeType,
          });
        } else if (source.type === "file") {
          warnDroppedFileSource("image part");
        } else if (source.type === "url") {
          try {
            parts.push({
              type: "image",
              image: new URL(source.value),
              mediaType: source.mimeType,
            });
          } catch {
            console.error(
              `[CopilotKit] convertUserMessageContent: invalid URL "${source.value}" in image part — skipping`,
            );
          }
        }
        break;
      }

      case "audio":
      case "video":
      case "document": {
        const source = (part as { source?: any }).source;
        if (!source) break;
        if (source.type === "data") {
          parts.push({
            type: "file",
            data: source.value,
            mediaType: source.mimeType,
          });
        } else if (source.type === "file") {
          warnDroppedFileSource(`${part.type} part`);
        } else if (source.type === "url") {
          try {
            parts.push({
              type: "file",
              data: new URL(source.value),
              mediaType: source.mimeType ?? "application/octet-stream",
            });
          } catch {
            console.error(
              `[CopilotKit] convertUserMessageContent: invalid URL "${source.value}" in ${part.type} part — skipping`,
            );
          }
        }
        break;
      }

      // Legacy BinaryInputContent backward compatibility
      case "binary": {
        const legacy = part;
        const mimeType = legacy.mimeType ?? "application/octet-stream";
        const isImage = mimeType.startsWith("image/");

        if (legacy.data) {
          if (isImage) {
            parts.push({
              type: "image",
              image: legacy.data,
              mediaType: mimeType,
            });
          } else {
            parts.push({
              type: "file",
              data: legacy.data,
              mediaType: mimeType,
            });
          }
        } else if (legacy.url) {
          try {
            const url = new URL(legacy.url);
            if (isImage) {
              parts.push({ type: "image", image: url, mediaType: mimeType });
            } else {
              parts.push({ type: "file", data: url, mediaType: mimeType });
            }
          } catch {
            console.error(
              `[CopilotKit] convertUserMessageContent: invalid URL "${legacy.url}" in binary part — skipping`,
            );
          }
        }
        break;
      }

      default: {
        console.error(
          `[CopilotKit] convertUserMessageContent: unrecognized content part type "${(part as { type: string }).type}" — skipping`,
        );
        break;
      }
    }
  }

  return parts.length > 0 ? parts : "";
}

/** The AI SDK's assistant reasoning part (not exported by name from "ai"). */
type ReasoningPart = Extract<
  Exclude<AssistantModelMessage["content"], string>[number],
  { type: "reasoning" }
>;

/**
 * Options for converting AG-UI messages to Vercel AI SDK format
 */
export interface MessageConversionOptions {
  forwardSystemMessages?: boolean;
  forwardDeveloperMessages?: boolean;
}

/**
 * Converts AG-UI messages to Vercel AI SDK ModelMessage format
 */
export function convertMessagesToVercelAISDKMessages(
  messages: Message[],
  options: MessageConversionOptions = {},
): ModelMessage[] {
  const result: ModelMessage[] = [];
  // Claude's signed thinking blocks, returned at the start of the assistant
  // message that follows them (the turn's tool calls must come back with them).
  let pendingReasoning: ReasoningPart[] = [];

  for (const message of messages) {
    if (message.role === "reasoning") {
      const providerOptions = reasoningProviderOptions(message.encryptedValue);
      if (providerOptions) {
        pendingReasoning.push({
          type: "reasoning",
          text: message.content ?? "",
          providerOptions,
        });
      }
      continue;
    }
    const reasoningParts = pendingReasoning;
    pendingReasoning = [];

    if (message.role === "system" && options.forwardSystemMessages) {
      const systemMsg: SystemModelMessage = {
        role: "system",
        content: message.content ?? "",
      };
      result.push(systemMsg);
    } else if (
      message.role === "developer" &&
      options.forwardDeveloperMessages
    ) {
      const systemMsg: SystemModelMessage = {
        role: "system",
        content: message.content ?? "",
      };
      result.push(systemMsg);
    } else if (message.role === "assistant") {
      const parts: Array<ReasoningPart | TextPart | ToolCallPart> = [
        ...reasoningParts,
      ];
      if (message.content) parts.push({ type: "text", text: message.content });

      for (const toolCall of message.toolCalls ?? []) {
        const toolCallPart: ToolCallPart = {
          type: "tool-call",
          toolCallId: toolCall.id,
          toolName: toolCall.function.name,
          input: safeParseToolArgs(toolCall.function.arguments),
          ...(toolCall.encryptedValue
            ? {
                providerOptions: {
                  google: { thoughtSignature: toolCall.encryptedValue },
                },
              }
            : {}),
        };
        parts.push(toolCallPart);
      }

      const assistantMsg: AssistantModelMessage = {
        role: "assistant",
        content: parts,
      };
      result.push(assistantMsg);
    } else if (message.role === "user") {
      const userMsg: UserModelMessage = {
        role: "user",
        content: convertUserMessageContent(message.content),
      };
      result.push(userMsg);
    } else if (message.role === "tool") {
      let toolName = "unknown";
      // Find the tool name from the corresponding tool call
      for (const msg of messages) {
        if (msg.role === "assistant") {
          for (const toolCall of msg.toolCalls ?? []) {
            if (toolCall.id === message.toolCallId) {
              toolName = toolCall.function.name;
              break;
            }
          }
        }
      }

      const toolResultPart: ToolResultPart = {
        type: "tool-result",
        toolCallId: message.toolCallId,
        toolName: toolName,
        output: toolResultOutput(message.content),
      };

      const toolMsg: ToolModelMessage = {
        role: "tool",
        content: [toolResultPart],
      };
      result.push(toolMsg);
    }
  }

  return result;
}

/**
 * JSON Schema type definition
 */
interface JsonSchema {
  type?:
    | "object"
    | "string"
    | "number"
    | "integer"
    | "boolean"
    | "array"
    | "null";
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: string[];
  // Union combinators. A frontend tool authored with `z.discriminatedUnion`
  // (or any `z.union`) serializes to a node carrying `anyOf` / `oneOf` and
  // usually NO top-level `type`.
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
}

/**
 * Converts JSON Schema to Zod schema
 */
export function convertJsonSchemaToZodSchema(
  jsonSchema: JsonSchema,
  required: boolean,
): z.ZodSchema {
  if (jsonSchema.type === "null") {
    const schema = z.null().describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  }

  // Handle `anyOf` / `oneOf` unions (e.g. `z.discriminatedUnion` or `z.union`
  // on a frontend tool) as `z.union`. These nodes usually carry no top-level
  // `type`, so they MUST be handled before the empty-schema guard below —
  // otherwise the union collapses to an empty object (`z.object({})`), the
  // reconstructed tool schema loses the union-typed field entirely, and the
  // model can never emit it. This is especially load-bearing for a union
  // nested inside array `items`, which OpenAI otherwise silently drops.
  const unionVariants = jsonSchema.anyOf ?? jsonSchema.oneOf;
  if (Array.isArray(unionVariants) && unionVariants.length > 0) {
    // A single-variant union is just that variant.
    if (unionVariants.length === 1) {
      return convertJsonSchemaToZodSchema(unionVariants[0], required);
    }
    const variantSchemas = unionVariants.map((variant) =>
      convertJsonSchemaToZodSchema(variant, true),
    );
    const schema = z
      .union(variantSchemas as [z.ZodSchema, z.ZodSchema, ...z.ZodSchema[]])
      .describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  }

  // Handle empty schemas {} (no input required) - treat as empty object
  if (!jsonSchema.type) {
    return required ? z.object({}) : z.object({}).optional();
  }
  if (jsonSchema.type === "object") {
    const spec: { [key: string]: z.ZodSchema } = {};

    if (!jsonSchema.properties || !Object.keys(jsonSchema.properties).length) {
      return !required ? z.object(spec).optional() : z.object(spec);
    }

    for (const [key, value] of Object.entries(jsonSchema.properties)) {
      spec[key] = convertJsonSchemaToZodSchema(
        value,
        jsonSchema.required ? jsonSchema.required.includes(key) : false,
      );
    }
    const schema = z.object(spec).describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  } else if (jsonSchema.type === "string") {
    if (jsonSchema.enum && jsonSchema.enum.length > 0) {
      const schema = z
        .enum(jsonSchema.enum as [string, ...string[]])
        .describe(jsonSchema.description ?? "");
      return required ? schema : schema.optional();
    }
    const schema = z.string().describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  } else if (jsonSchema.type === "number" || jsonSchema.type === "integer") {
    const schema = z.number().describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  } else if (jsonSchema.type === "boolean") {
    const schema = z.boolean().describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  } else if (jsonSchema.type === "array") {
    if (!jsonSchema.items) {
      throw new Error("Array type must have items property");
    }
    const itemSchema = convertJsonSchemaToZodSchema(jsonSchema.items, true);
    const schema = z.array(itemSchema).describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  }
  console.error("Invalid JSON schema:", JSON.stringify(jsonSchema, null, 2));
  throw new Error("Invalid JSON schema");
}

/**
 * Converts AG-UI tools to Vercel AI SDK ToolSet
 */
function isJsonSchema(obj: unknown): obj is JsonSchema {
  if (typeof obj !== "object" || obj === null) return false;
  const schema = obj as Record<string, unknown>;
  // Empty objects {} are valid JSON schemas (no input required)
  if (Object.keys(schema).length === 0) return true;
  return (
    typeof schema.type === "string" &&
    ["object", "string", "number", "integer", "boolean", "array"].includes(
      schema.type,
    )
  );
}

/**
 * Type-only pass-through for handing a Zod schema to the AI SDK's `tool()`.
 * The raw Zod schema is returned unchanged at runtime — the SDK's `asSchema()`
 * converts and validates it internally exactly as before.
 *
 * The Zod type is erased through `unknown` deliberately: letting tsc relate
 * Zod schema types to the AI SDK's `FlexibleSchema` union (conditional types
 * spanning zod v3/v4) makes type instantiation explode (TS2589 / compiler
 * OOM) under this package's `moduleResolution: node`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toLanguageModelSchema(schema: z.ZodSchema): Schema<any> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return schema as unknown as Schema<any>;
}

/** Preserve AG-UI tool schemas when passing them to the model provider. */
export function convertToolsToVercelAITools(
  tools: RunAgentInput["tools"],
): ToolSet {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result: Record<string, any> = {};

  for (const tool of tools) {
    if (!isJsonSchema(tool.parameters)) {
      throw new Error(`Invalid JSON schema for tool ${tool.name}`);
    }
    result[tool.name] = createVercelAISDKTool({
      description: tool.description,
      // AG-UI already supplies JSON Schema. A Zod round trip loses open object
      // fields (including A2UI components), references, and other constraints.
      inputSchema: aiJsonSchema(tool.parameters, {
        // The schema comes from the client, so the check on it is bounded.
        validate: (value) =>
          toolArgumentsFit(tool.parameters, value)
            ? { success: true, value }
            : {
                success: false,
                error: new Error(`Invalid arguments for tool ${tool.name}`),
              },
      }),
      // A2UI components require open objects. Other tools keep the provider's
      // existing strictness default instead of opting every tool out.
      ...(tool.name === RENDER_A2UI_TOOL.name ? { strict: false } : {}),
    });
  }

  return result;
}

/**
 * Check whether a schema is a Zod schema by inspecting its Standard Schema vendor.
 */
function isZodSchema(schema: StandardSchemaV1): boolean {
  return schema["~standard"]?.vendor === "zod";
}

/**
 * Converts ToolDefinition array to Vercel AI SDK ToolSet.
 *
 * For Zod schemas, passes them directly to the AI SDK (Zod satisfies FlexibleSchema).
 * For non-Zod schemas, converts to JSON Schema via schemaToJsonSchema() and wraps
 * with the AI SDK's jsonSchema() helper, wiring the original schema's Standard
 * Schema `validate` so tool-call arguments are validated (and any defaults or
 * transforms applied) before `execute` runs — the same guarantee the Zod branch
 * gets from the AI SDK.
 */
export function convertToolDefinitionsToVercelAITools(
  tools: ToolDefinition[],
): ToolSet {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result: Record<string, any> = {};

  for (const tool of tools) {
    if (isZodSchema(tool.parameters)) {
      // Zod schemas can be passed directly to AI SDK (satisfies FlexibleSchema)
      result[tool.name] = createVercelAISDKTool({
        description: tool.description,
        inputSchema: tool.parameters as any,
        execute: tool.execute,
      });
    } else {
      // Non-Zod: convert to JSON Schema and wrap with AI SDK's jsonSchema().
      // jsonSchema() alone performs no validation, so attach the original
      // schema's Standard Schema validate. Success is keyed on the absence
      // of `issues` per the Standard Schema spec: some libraries (e.g.
      // Valibot) return a partial `value` alongside `issues` on failure,
      // so the presence of `value` is not a success signal. On success the
      // validated value is forwarded, preserving defaults/transforms.
      const standard = tool.parameters["~standard"];
      const jsonSchemaObj = schemaToJsonSchema(tool.parameters);
      result[tool.name] = createVercelAISDKTool({
        description: tool.description,
        inputSchema: aiJsonSchema(jsonSchemaObj, {
          validate: async (value) => {
            const validation = await standard.validate(value);
            if (validation.issues) {
              return {
                success: false,
                error: new Error(
                  `Invalid arguments for tool ${tool.name}: ${validation.issues
                    .map((issue) => {
                      // Prefix the field path when the schema library
                      // reports one: Valibot/ArkType messages alone do not
                      // name the offending argument, and this error is
                      // returned to the model as the tool error. Path
                      // segments are PropertyKeys (possibly wrapped in
                      // `{ key }` objects), so stringify each segment —
                      // a bare join would throw on symbol keys.
                      const path = issue.path
                        ?.map((segment) =>
                          String(
                            typeof segment === "object" ? segment.key : segment,
                          ),
                        )
                        .join(".");
                      return path ? `${path}: ${issue.message}` : issue.message;
                    })
                    .join("; ")}`,
                ),
              };
            }
            return {
              success: true,
              value: (validation as StandardSchemaV1.SuccessResult<unknown>)
                .value,
            };
          },
        }),
        execute: tool.execute,
      });
    }
  }

  return result;
}

/**
 * Context passed to the user-supplied factory function in factory mode.
 */
export interface AgentFactoryContext {
  /** Verified catalog and AI SDK tools for this run; empty when disabled or no skills exist. */
  learnedSkills: BuiltInAgentLearnedSkills;
  input: RunAgentInput;
  /**
   * Prefer `abortSignal` for most use cases (AI SDK, fetch, custom backends).
   * Provided for backends like TanStack AI that require the full AbortController.
   * Do NOT call `.abort()` on this controller — use `abortRun()` on the agent instead.
   */
  abortController: AbortController;
  abortSignal: AbortSignal;
  /**
   * Pause the run for human input (AG-UI standard interrupt). On a fresh run
   * this throws an InterruptSignal (caught by the runtime) and the run finishes
   * with `outcome:{type:"interrupt",interrupts}`. On the resume run (when
   * `input.resume` covers these interrupts) it returns the matching ResumeEntry
   * responses so the factory can continue. Each `interrupts[i].id` is matched to
   * `input.resume[].interruptId`.
   */
  interrupt: (interrupts: Interrupt[]) => Promise<ResumeEntry[]>;
}

/** Public name that avoids the runtime's request-scoped AgentFactoryContext. */
export type BuiltInAgentFactoryContext = AgentFactoryContext;

/**
 * Factory config for AI SDK backend.
 * The factory must return an object with a `fullStream` async iterable
 * (compatible with the result of `streamText()` — only `fullStream` is consumed).
 *
 * You own the `streamText()` call, so you also own its URL downloads. Pass
 * `experimental_download: createSafeUrlDownload({ signal: ctx.abortSignal })`
 * (imported from `@copilotkit/runtime/v2`) to keep the server from fetching
 * internal addresses named in request attachments, and to stop the downloads
 * when the run is aborted. BuiltInAgent's `urlDownload` setting does not apply
 * here: setting it in factory mode throws when the agent is constructed.
 */
export interface BuiltInAgentAISDKFactoryConfig {
  /** Human-readable display name, independent of the agent's ID. */
  name?: string;

  /** Opt in to automatic snapshot acquisition before each run, including resumes. */
  learnedSkills?: BuiltInAgentLearnedSkillsOptions;
  type: "aisdk";
  factory: (
    ctx: AgentFactoryContext,
  ) =>
    | { fullStream: AsyncIterable<unknown> }
    | Promise<{ fullStream: AsyncIterable<unknown> }>;
}

/**
 * Factory config for TanStack AI backend.
 * The factory must return an async iterable of TanStack AI stream chunks.
 */
export interface BuiltInAgentTanStackFactoryConfig {
  /** Human-readable display name, independent of the agent's ID. */
  name?: string;
  /** Opt in to automatic snapshot acquisition before each run, including resumes. */
  learnedSkills?: BuiltInAgentLearnedSkillsOptions;
  type: "tanstack";
  factory: (
    ctx: AgentFactoryContext,
  ) => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>;
}

/**
 * Factory config for a custom backend that directly yields AG-UI events.
 */
export interface BuiltInAgentCustomFactoryConfig {
  /** Human-readable display name, independent of the agent's ID. */
  name?: string;
  /** Opt in to automatic snapshot acquisition before each run, including resumes. */
  learnedSkills?: BuiltInAgentLearnedSkillsOptions;
  type: "custom";
  factory: (
    ctx: AgentFactoryContext,
  ) => AsyncIterable<BaseEvent> | Promise<AsyncIterable<BaseEvent>>;
}

/**
 * Union of all factory-mode configurations.
 */
export type BuiltInAgentFactoryConfig =
  | BuiltInAgentAISDKFactoryConfig
  | BuiltInAgentTanStackFactoryConfig
  | BuiltInAgentCustomFactoryConfig;

/**
 * Classic config — BuiltInAgent handles streamText, tools, MCP, state tools, prompt building.
 */
export interface BuiltInAgentClassicConfig {
  /** Human-readable display name, independent of the agent's ID. */
  name?: string;
  /** Opt in to automatic snapshot acquisition before each run, including resumes. */
  learnedSkills?: BuiltInAgentLearnedSkillsOptions;
  /**
   * The model to use
   */
  model: BuiltInAgentModel | LanguageModel;
  /**
   * API key for the model provider (OpenAI, Anthropic, Google)
   * If not provided, falls back to environment variables:
   * - OPENAI_API_KEY for OpenAI models
   * - ANTHROPIC_API_KEY for Anthropic models
   * - GOOGLE_API_KEY for Google models
   * - MINIMAX_API_KEY for MiniMax models
   */
  apiKey?: string;
  /**
   * Maximum number of steps/iterations for tool calling (default: 1, or 10 when learned skills are available)
   */
  maxSteps?: number;
  /**
   * Tool choice setting - how tools are selected for execution (default: "auto")
   */
  toolChoice?: ToolChoice<Record<string, unknown>>;
  /**
   * Maximum number of tokens to generate
   */
  maxOutputTokens?: number;
  /**
   * Temperature setting (range depends on provider)
   */
  temperature?: number;
  /**
   * Nucleus sampling (topP)
   */
  topP?: number;
  /**
   * Top K sampling
   */
  topK?: number;
  /**
   * Presence penalty
   */
  presencePenalty?: number;
  /**
   * Frequency penalty
   */
  frequencyPenalty?: number;
  /**
   * Sequences that will stop the generation
   */
  stopSequences?: string[];
  /**
   * Seed for deterministic results
   */
  seed?: number;
  /**
   * Maximum number of retries
   */
  maxRetries?: number;
  /**
   * Prompt for the agent
   */
  prompt?: string;
  /**
   * List of properties that can be overridden by forwardedProps.
   */
  overridableProperties?: OverridableProperty[];
  /**
   * Optional list of MCP server configurations
   */
  mcpServers?: MCPClientConfig[];
  /**
   * Optional list of user-managed MCP clients.
   * Unlike mcpServers, the agent does NOT create or close these clients.
   * The user controls the lifecycle, persistence, auth, and caching.
   *
   * Compatible with @ai-sdk/mcp's createMCPClient() return type:
   * ```typescript
   * const client = await createMCPClient({ transport });
   * const agent = new BuiltInAgent({ model: "...", mcpClients: [client] });
   * ```
   */
  mcpClients?: MCPClientProvider[];
  /**
   * Optional tools available to the agent
   */
  tools?: ToolDefinition[];
  /**
   * Forward system-role messages from input to the LLM.
   * Default: false
   */
  forwardSystemMessages?: boolean;
  /**
   * Forward developer-role messages from input to the LLM (as system messages).
   * Default: false
   */
  forwardDeveloperMessages?: boolean;
  /**
   * Provider-specific options passed to the model (e.g., OpenAI reasoningEffort).
   * Example: `{ openai: { reasoningEffort: "high" } }`
   */
  providerOptions?: Record<string, any>;
  /**
   * How the server downloads URL attachments (image and file parts) that the
   * model cannot take as a URL. The URL comes from the request, so the server
   * must not fetch it blindly.
   *
   * - Not set or an options object (default): download only from public
   *   internet addresses. The hostname is resolved and every address must be
   *   public; the connection uses only the checked addresses; each redirect is
   *   checked again, and a redirect from https to http is refused; the size
   *   (default 20 MiB) and the time (default 30 s) of each download, and the
   *   number of distinct URLs (20) and total size (50 MiB) of the downloads
   *   for one model call are limited. The AI SDK downloads the attachments
   *   again for each step of a multi-step run. `allowedHosts` limits
   *   downloads to the hostnames you list: `cdn.example.com` matches exactly,
   *   `*.example.com` matches subdomains only. Invalid options, including an
   *   unknown option name, throw when the agent is constructed.
   * - `"disabled"`: never download from the network. Any attachment URL other
   *   than `data:` that the model cannot take directly fails the run.
   * - A function: your own AI SDK download function. You are responsible for
   *   what it fetches.
   *
   * URLs that the model takes directly are sent to the provider unchanged and
   * are not downloaded by the server. `data:` URLs are decoded locally by the
   * AI SDK in every mode. Classic config only: in factory mode, see
   * {@link BuiltInAgentAISDKFactoryConfig}.
   */
  urlDownload?:
    | "disabled"
    | SafeUrlDownloadOptions
    | Experimental_DownloadFunction;
  /**
   * Explicit agent capabilities. **Shallow-merged** at the category level on
   * top of auto-inferred defaults — providing a category (e.g. `tools`)
   * replaces that entire category, not individual fields within it.
   *
   * For example, `{ tools: { supported: true } }` will drop the inferred
   * `clientProvided` value. Include all fields for any category you override.
   */
  capabilities?: Partial<AgentCapabilities>;
}

/**
 * Configuration for BuiltInAgent.
 *
 * Two modes:
 * - **Classic** (model + params): BuiltInAgent handles everything — streamText, tools, MCP, state tools.
 * - **Factory** (type + factory): You own the LLM call. BuiltInAgent handles lifecycle only.
 */
export type BuiltInAgentConfiguration =
  | BuiltInAgentClassicConfig
  | BuiltInAgentFactoryConfig;

/**
 * Type guard: returns true if this is a factory-mode config.
 */
function isFactoryConfig(
  config: BuiltInAgentConfiguration,
): config is BuiltInAgentFactoryConfig {
  return "factory" in config;
}

export class BuiltInAgent extends AbstractAgent {
  name?: string;
  private abortController?: AbortController;
  private skillRegistry?: SkillRegistry;

  /**
   * Which vendor this agent's configured model reaches. Read by the SSE layer
   * onto `agent_execution_stream_*` telemetry.
   *
   * Computed once, from the configured model, because that is what holds for
   * the agent's lifetime. A per-request `forwardedProps.model` override
   * (handled further down in `run`) can point somewhere else for one run and
   * is not reflected here — overrides are rare and the field describes the
   * agent, not the call.
   *
   * Factory-mode configs own their own LLM call, so there is no model for us
   * to classify.
   */
  readonly modelHostClass: ModelHostClass;

  /**
   * Gives the download function for URL attachments for one run (classic
   * config only). Resolved in the constructor so a bad setting fails fast.
   */
  private readonly urlDownload?: (
    runSignal: AbortSignal,
  ) => Experimental_DownloadFunction;

  constructor(private config: BuiltInAgentConfiguration) {
    super();
    this.name = config.name;
    if (!isFactoryConfig(config)) {
      this.urlDownload = resolveUrlDownloadSetting(config.urlDownload);
    } else if ("urlDownload" in config) {
      // The factory owns its model call, so the setting could not take effect
      // and the AI SDK's default downloader would run instead. Fail loudly.
      throw new Error(
        "BuiltInAgent: urlDownload has no effect in factory mode. Pass " +
          "experimental_download: createSafeUrlDownload({ signal: ctx.abortSignal }) " +
          "(from @copilotkit/runtime/v2) to your own streamText() call instead.",
      );
    }
    this.skillRegistry =
      config.learnedSkills === undefined
        ? undefined
        : new SkillRegistry(config.learnedSkills);
    this.modelHostClass = isFactoryConfig(config)
      ? "unknown"
      : classifyModelSpec(config.model);
  }

  /**
   * Check if a property can be overridden by forwardedProps
   */
  canOverride(property: OverridableProperty): boolean {
    if (isFactoryConfig(this.config)) return false;
    return this.config?.overridableProperties?.includes(property) ?? false;
  }

  async getCapabilities(): Promise<AgentCapabilities> {
    const inferred: AgentCapabilities = {
      tools: {
        supported: true,
        clientProvided: true,
      },
      transport: {
        streaming: true,
      },
      humanInTheLoop: {
        interrupts: true,
      },
      // The framework this agent runs on. The runtime reports it in
      // `oss.runtime.agent_identified`; the version is the runtime's own.
      identity: {
        type: "built-in",
      },
    };

    // Factory-mode configs have no `capabilities` property.
    const capabilities = isFactoryConfig(this.config)
      ? undefined
      : this.config.capabilities;

    if (!capabilities) {
      return inferred;
    }

    // Shallow merge at the category level — explicit overrides replace
    // entire categories when provided, inferred defaults fill the rest.
    // Identity merges one level deeper, so setting only a display name keeps
    // the framework type.
    return {
      ...inferred,
      ...capabilities,
      identity: { ...inferred.identity, ...capabilities.identity },
    };
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    if (isFactoryConfig(this.config)) {
      return this.runFactory(input, this.config);
    }

    // Capture the narrowed classic config — the narrowing of `this.config`
    // above does not survive into the Observable/async closures below.
    const config = this.config;

    if (this.abortController) {
      throw new Error(
        "Agent is already running. Call abortRun() first or create a new instance.",
      );
    }

    // Set synchronously before Observable creation to close TOCTOU window
    this.abortController = new AbortController();
    const abortController = this.abortController;

    return new Observable<BaseEvent>((subscriber) => {
      // Emit RUN_STARTED event
      const startEvent: RunStartedEvent = {
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
        // AG-UI 1.0: a producer states its own protocol version.
        protocolVersion: PROTOCOL_VERSION,
      };
      subscriber.next(startEvent);

      // Resolve the model, passing API key if provided
      const model = resolveModel(config.model, config.apiKey);

      // Build prompt based on conditions
      let systemPrompt: string | undefined = undefined;

      // Check if we should build a prompt:
      // - config.prompt is set, OR
      // - input.context is non-empty, OR
      // - input.state is non-empty and not an empty object
      const hasPrompt = !!config.prompt;
      const hasContext = input.context && input.context.length > 0;
      const hasState =
        input.state !== undefined &&
        input.state !== null &&
        !(
          typeof input.state === "object" &&
          Object.keys(input.state).length === 0
        );

      if (hasPrompt || hasContext || hasState) {
        const parts: string[] = [];

        // First: the prompt if any
        if (hasPrompt) {
          parts.push(config.prompt!);
        }

        // Second: context from the application
        if (hasContext) {
          parts.push("\n## Context from the application\n");
          for (const ctx of input.context) {
            parts.push(`${ctx.description}:\n${ctx.value}\n`);
          }
        }

        // Third: state from the application that can be edited
        if (hasState) {
          parts.push(
            "\n## Application State\n" +
              "This is state from the application that you can edit by calling AGUISendStateSnapshot or AGUISendStateDelta.\n" +
              `\`\`\`json\n${JSON.stringify(input.state, null, 2)}\n\`\`\`\n`,
          );
        }

        systemPrompt = parts.join("");
      }

      // The agent's own system messages go through streamText's `system`
      // option rather than `messages`: the AI SDK warns about system messages
      // in `messages` (prompt-injection risk), and keeping them apart leaves
      // `messages` with only what the client sent.
      const systemMessages: SystemModelMessage[] = [];
      if (systemPrompt) {
        systemMessages.push({
          role: "system",
          content: systemPrompt,
        });
      }

      const messages = convertMessagesToVercelAISDKMessages(input.messages, {
        forwardSystemMessages: config.forwardSystemMessages,
        forwardDeveloperMessages: config.forwardDeveloperMessages,
      });

      // Resume injection: each ResumeEntry maps to the interrupt tool call it
      // addresses (interruptId === toolCallId) and is appended as that call's
      // tool-role result so the model can continue the agentic loop.
      const resumeEntries: ResumeEntry[] = input.resume ?? [];
      if (resumeEntries.length > 0) {
        // Recover the originating tool name for each interrupt tool call so the
        // injected tool-result carries the real name. Providers like Anthropic
        // and Google reject a tool-result whose name doesn't match the prior
        // tool-call; an empty name fails there (OpenAI tolerates it).
        const toolNameById = new Map<string, string>();
        for (const m of input.messages) {
          if (m.role !== "assistant") continue;
          for (const tc of m.toolCalls ?? []) {
            if (tc.id && tc.function?.name) {
              toolNameById.set(tc.id, tc.function.name);
            }
          }
        }
        // Idempotent: a client (useInterrupt) may already have appended the
        // resolution as a tool message — converted into a tool-result above.
        // Skip those so we don't answer the same tool call twice.
        const alreadyAnswered = new Set<string>();
        for (const m of messages) {
          if (m.role !== "tool" || !Array.isArray(m.content)) continue;
          for (const part of m.content) {
            if (part && typeof part === "object" && "toolCallId" in part) {
              alreadyAnswered.add((part as { toolCallId: string }).toolCallId);
            }
          }
        }
        for (const entry of resumeEntries) {
          if (alreadyAnswered.has(entry.interruptId)) continue;
          const value =
            entry.status === "cancelled"
              ? { status: "cancelled" }
              : (entry.payload ?? { status: "resolved" });
          const toolResultMessage: ToolModelMessage = {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: entry.interruptId,
                toolName: toolNameById.get(entry.interruptId) ?? "",
                output: { type: "json", value },
              },
            ],
          };
          messages.push(toolResultMessage);
        }
      }

      // Merge tools from input and config
      let allTools: ToolSet = convertToolsToVercelAITools(input.tools);
      if (config.tools && config.tools.length > 0) {
        const configTools = convertToolDefinitionsToVercelAITools(config.tools);
        allTools = { ...allTools, ...configTools };
      }

      const streamTextParams: Parameters<typeof streamText>[0] = {
        model,
        messages,
        tools: allTools,
        toolChoice: config.toolChoice,
        stopWhen: config.maxSteps ? stepCountIs(config.maxSteps) : undefined,
        maxOutputTokens: config.maxOutputTokens,
        temperature: config.temperature,
        topP: config.topP,
        topK: config.topK,
        presencePenalty: config.presencePenalty,
        frequencyPenalty: config.frequencyPenalty,
        stopSequences: config.stopSequences,
        seed: config.seed,
        providerOptions: config.providerOptions,
        maxRetries: config.maxRetries,
        experimental_download: this.urlDownload?.(abortController.signal),
        // Every step's `start-step` part and step result carry that step's
        // whole request body (the full conversation), and AI SDK keeps every
        // part of the run in an unread tee branch until the run ends. Keeping
        // them makes a long tool loop hold one copy of the conversation per
        // step. Nothing here reads them, so drop them.
        experimental_include: { requestBody: false },
      };

      // Apply forwardedProps overrides (if allowed)
      if (input.forwardedProps && typeof input.forwardedProps === "object") {
        const props = input.forwardedProps as Record<string, unknown>;

        // Check and apply each overridable property
        if (props.model !== undefined && this.canOverride("model")) {
          if (
            typeof props.model === "string" ||
            typeof props.model === "object"
          ) {
            // Accept any string or LanguageModel instance for model override
            // Use the configured API key when resolving overridden models
            streamTextParams.model = resolveModel(
              props.model as string | LanguageModel,
              config.apiKey,
            );
          }
        }
        if (props.toolChoice !== undefined && this.canOverride("toolChoice")) {
          // ToolChoice can be 'auto', 'required', 'none', or { type: 'tool', toolName: string }
          const toolChoice = props.toolChoice;
          if (
            toolChoice === "auto" ||
            toolChoice === "required" ||
            toolChoice === "none" ||
            (typeof toolChoice === "object" &&
              toolChoice !== null &&
              "type" in toolChoice &&
              toolChoice.type === "tool")
          ) {
            streamTextParams.toolChoice = toolChoice as ToolChoice<
              Record<string, unknown>
            >;
          }
        }
        if (
          typeof props.maxOutputTokens === "number" &&
          this.canOverride("maxOutputTokens")
        ) {
          streamTextParams.maxOutputTokens = props.maxOutputTokens;
        }
        if (
          typeof props.temperature === "number" &&
          this.canOverride("temperature")
        ) {
          streamTextParams.temperature = props.temperature;
        }
        if (typeof props.topP === "number" && this.canOverride("topP")) {
          streamTextParams.topP = props.topP;
        }
        if (typeof props.topK === "number" && this.canOverride("topK")) {
          streamTextParams.topK = props.topK;
        }
        if (
          typeof props.presencePenalty === "number" &&
          this.canOverride("presencePenalty")
        ) {
          streamTextParams.presencePenalty = props.presencePenalty;
        }
        if (
          typeof props.frequencyPenalty === "number" &&
          this.canOverride("frequencyPenalty")
        ) {
          streamTextParams.frequencyPenalty = props.frequencyPenalty;
        }
        if (
          Array.isArray(props.stopSequences) &&
          this.canOverride("stopSequences")
        ) {
          // Validate all elements are strings
          if (
            props.stopSequences.every(
              (item): item is string => typeof item === "string",
            )
          ) {
            streamTextParams.stopSequences = props.stopSequences;
          }
        }
        if (typeof props.seed === "number" && this.canOverride("seed")) {
          streamTextParams.seed = props.seed;
        }
        if (
          typeof props.maxRetries === "number" &&
          this.canOverride("maxRetries")
        ) {
          streamTextParams.maxRetries = props.maxRetries;
        }
        if (
          props.providerOptions !== undefined &&
          this.canOverride("providerOptions")
        ) {
          if (
            typeof props.providerOptions === "object" &&
            props.providerOptions !== null
          ) {
            streamTextParams.providerOptions = props.providerOptions as Record<
              string,
              any
            >;
          }
        }
      }

      // Set up MCP clients if configured and process the stream
      const mcpClients: MCPClient[] = [];

      (async () => {
        let terminalEventEmitted = false;
        // Usage of every finished model step, for a RUN_ERROR mid-loop.
        const stepUsage: AgentRunFinishedDetails = {};
        let messageId = randomUUID();
        let reasoningMessageId = randomUUID();
        let isInReasoning = false;
        let reasoningMetadata: Record<string, string> | undefined;

        // Auto-close an open reasoning lifecycle.
        // Some AI SDK providers (notably @ai-sdk/anthropic) never emit "reasoning-end",
        // which leaves downstream state machines stuck. This helper emits the
        // missing REASONING_MESSAGE_END + REASONING_END events so the stream
        // can transition to text, tool-call, or finish phases.
        // Declared before try/catch so it is accessible in the catch block.
        const closeReasoningIfOpen = () => {
          if (!isInReasoning) return;
          isInReasoning = false;
          const encryptedValueEvent = reasoningMessageEncryptedValueEvent(
            reasoningMessageId,
            reasoningMetadata,
          );
          reasoningMetadata = undefined;
          if (encryptedValueEvent) {
            subscriber.next(encryptedValueEvent);
            // A tool call that follows needs its own assistant message. On the
            // earlier one it would come before this block in the history.
            messageId = randomUUID();
          }
          const reasoningMsgEnd: ReasoningMessageEndEvent = {
            type: EventType.REASONING_MESSAGE_END,
            messageId: reasoningMessageId,
          };
          subscriber.next(reasoningMsgEnd);
          const reasoningEnd: ReasoningEndEvent = {
            type: EventType.REASONING_END,
            messageId: reasoningMessageId,
          };
          subscriber.next(reasoningEnd);
        };

        try {
          const learnedSkills = await prepareLearnedSkills(
            this.skillRegistry,
            abortController.signal,
          );
          abortController.signal.throwIfAborted();
          if (learnedSkills.catalog) {
            systemMessages.unshift({
              role: "system",
              content: learnedSkills.catalog,
            });
            // Loading a skill must leave room for a model step that uses it.
            if (config.maxSteps === undefined)
              streamTextParams.stopWhen = stepCountIs(10);
          }
          // Add AG-UI state update tools
          streamTextParams.tools = {
            ...streamTextParams.tools,
            AGUISendStateSnapshot: createVercelAISDKTool({
              description:
                "Replace the entire application state with a new snapshot",
              inputSchema: toLanguageModelSchema(
                z.object({
                  snapshot: z.any().describe("The complete new state object"),
                }),
              ),
              execute: async ({ snapshot }: { snapshot?: unknown }) => {
                return { success: true, snapshot };
              },
            }),
            AGUISendStateDelta: createVercelAISDKTool({
              description:
                "Apply incremental updates to application state using JSON Patch operations",
              inputSchema: toLanguageModelSchema(
                z.object({
                  delta: z
                    .array(
                      z.object({
                        op: z
                          .enum(["add", "replace", "remove"])
                          .describe("The operation to perform"),
                        path: z
                          .string()
                          .describe("JSON Pointer path (e.g., '/foo/bar')"),
                        value: z
                          .any()
                          .optional()
                          .describe(
                            "The value to set. Required for 'add' and 'replace' operations, ignored for 'remove'.",
                          ),
                      }),
                    )
                    .describe("Array of JSON Patch operations"),
                }),
              ),
              execute: async ({
                delta,
              }: {
                delta: {
                  op: "add" | "replace" | "remove";
                  path: string;
                  value?: unknown;
                }[];
              }) => {
                return { success: true, delta };
              },
            }),
          };

          // MCP tools are collected per source and merged once, so a name
          // that two sources share keeps both tools instead of the later one
          // replacing the earlier.
          const mcpToolSources: MCPToolSource[] = [];
          const userMcpClients = config.mcpClients ?? [];

          // Tools from user-managed MCP clients (user controls lifecycle)
          for (const [index, client] of userMcpClients.entries()) {
            const mcpTools = await client.tools();
            abortController.signal.throwIfAborted();
            mcpToolSources.push({ label: `mcp${index + 1}`, tools: mcpTools });
          }

          // Initialize MCP clients and get their tools from
          // `config.mcpServers` — the user-supplied static array.
          const allMcpServers: MCPClientConfig[] = [
            ...(config.mcpServers ?? []),
          ];
          if (allMcpServers.length > 0) {
            for (const [index, serverConfig] of allMcpServers.entries()) {
              const label = serverConfig.name
                ? toToolNamePrefix(serverConfig.name)
                : `mcp${userMcpClients.length + index + 1}`;
              let transport: MCPTransport | undefined;

              if (serverConfig.type === "http") {
                const url = new URL(serverConfig.url);
                transport = new StreamableHTTPClientTransport(
                  url,
                  serverConfig.options,
                );
              } else if (serverConfig.type === "sse") {
                // Imported lazily: the SDK's SSE transport pulls in
                // `eventsource`, whose `bun` export condition resolves to ESM
                // and breaks the SDK's own CJS `require()` under Bun. Keeping
                // it out of this module's static graph means only configs that
                // actually ask for SSE ever load it.
                const { SSEClientTransport } =
                  await import("@modelcontextprotocol/sdk/client/sse.js");
                abortController.signal.throwIfAborted();
                // SSEClientTransport's second arg is SSEClientTransportOptions
                // (`requestInit.headers`), not a raw header map. Passing
                // `{ Authorization: ... }` as options is silently ignored.
                transport = new SSEClientTransport(
                  new URL(serverConfig.url),
                  serverConfig.headers
                    ? { requestInit: { headers: serverConfig.headers } }
                    : undefined,
                );
              }

              if (transport) {
                // A single MCP server being unavailable (down, 5xx, timeout,
                // bad auth) must NOT fail the whole run — skip it and continue
                // with the healthy servers and the agent's own tools. The run
                // degrades gracefully instead of erroring out.
                let mcpClient: MCPClient;
                try {
                  mcpClient = await createMCPClient({ transport });
                } catch (err) {
                  abortController.signal.throwIfAborted();
                  console.error(
                    `[CopilotKit] MCP server ${describeEndpoint(serverConfig.url)} failed to connect — skipping it for this run:`,
                    err,
                  );
                  continue;
                }
                // Unsubscribe may have already cleaned up while connection was pending.
                if (abortController.signal.aborted) {
                  await mcpClient.close();
                  abortController.signal.throwIfAborted();
                }
                // Track it so it's closed on cleanup even if tools() fails.
                mcpClients.push(mcpClient);
                try {
                  const mcpTools = await mcpClient.tools();
                  abortController.signal.throwIfAborted();
                  mcpToolSources.push({ label, tools: mcpTools as ToolSet });
                } catch (err) {
                  abortController.signal.throwIfAborted();
                  console.error(
                    `[CopilotKit] MCP server ${describeEndpoint(serverConfig.url)} tools() failed — skipping its tools for this run:`,
                    err,
                  );
                }
              }
            }
          }

          if (mcpToolSources.length > 0) {
            streamTextParams.tools = mergeMCPTools(
              streamTextParams.tools ?? {},
              mcpToolSources,
            );
          }

          if (this.skillRegistry) {
            assertNoSkillToolConflicts(streamTextParams.tools ?? {});
            streamTextParams.tools = {
              ...streamTextParams.tools,
              ...learnedSkills.tools,
            };
          }
          abortController.signal.throwIfAborted();

          // Luna supports tools in Chat Completions only with reasoning disabled.
          // Inspect the final model after forwarded overrides; Responses keeps
          // its configured reasoning effort.
          const requestModel = streamTextParams.model;
          if (
            typeof requestModel === "object" &&
            requestModel.modelId === "gpt-6-luna" &&
            requestModel.provider === "openai.chat"
          ) {
            streamTextParams.providerOptions = {
              ...streamTextParams.providerOptions,
              openai: {
                ...streamTextParams.providerOptions?.openai,
                reasoningEffort: "none",
              },
            };
          }

          // Call streamText and process the stream. The AI SDK rejects an
          // empty `messages` even when `system` is set, so a run with no
          // conversation yet (e.g. started without a user message) sends the
          // system messages as the conversation instead.
          const response = streamText({
            ...streamTextParams,
            ...(messages.length > 0
              ? {
                  system:
                    systemMessages.length > 0 ? systemMessages : undefined,
                }
              : { messages: systemMessages }),
            abortSignal: abortController.signal,
            // The default prints the whole error, including a download URL's
            // query; the error still reaches the client as RUN_ERROR.
            onError: ({ error }) => logModelCallError(error),
          });

          // Names of tools flagged as interrupt tools (classic config only).
          const interruptToolNames = new Set(
            (isFactoryConfig(this.config) ? [] : (this.config.tools ?? []))
              .filter((t) => t.interrupt)
              .map((t) => t.name),
          );
          const interruptToolMeta = new Map(
            (isFactoryConfig(this.config) ? [] : (this.config.tools ?? []))
              .filter((t) => t.interrupt)
              .map((t) => [
                t.name,
                {
                  reason: t.interruptReason ?? "tool_call",
                  message: t.interruptMessage,
                },
              ]),
          );
          const pendingInterrupts: Interrupt[] = [];
          const normalizeStateEvent = createStateEventNormalizer(input.state);
          const toolCallStates = new Map<
            string,
            {
              started: boolean;
              hasArgsDelta: boolean;
              ended: boolean;
              toolName?: string;
            }
          >();

          const ensureToolCallState = (toolCallId: string) => {
            let state = toolCallStates.get(toolCallId);
            if (!state) {
              state = { started: false, hasArgsDelta: false, ended: false };
              toolCallStates.set(toolCallId, state);
            }
            return state;
          };

          // Process fullStream events
          const warnedUnknownPartTypes = new Set<string>();
          for await (const part of response.fullStream) {
            // Close any open reasoning lifecycle on every event except
            // reasoning-delta, which arrives mid-block and must not interrupt it.
            if (part.type !== "reasoning-delta") {
              closeReasoningIfOpen();
            }

            switch (part.type) {
              case "abort": {
                const abortEndEvent: RunFinishedEvent = {
                  type: EventType.RUN_FINISHED,
                  threadId: input.threadId,
                  runId: input.runId,
                  // A stopped run is cancelled, not a success. A client that
                  // declares no protocolVersion predates 1.0 and cannot parse
                  // the cancelled outcome, so it keeps the plain event.
                  ...(input.protocolVersion !== undefined
                    ? { outcome: { type: "cancelled" as const } }
                    : {}),
                };
                subscriber.next(abortEndEvent);
                terminalEventEmitted = true;

                // Complete the observable
                subscriber.complete();
                break;
              }
              case "reasoning-start": {
                reasoningMessageId = resolveStreamPartMessageId(
                  "id" in part ? part.id : undefined,
                );
                const reasoningStartEvent: ReasoningStartEvent = {
                  type: EventType.REASONING_START,
                  messageId: reasoningMessageId,
                };
                subscriber.next(reasoningStartEvent);
                const reasoningMessageStart: ReasoningMessageStartEvent = {
                  type: EventType.REASONING_MESSAGE_START,
                  messageId: reasoningMessageId,
                  role: "reasoning",
                };
                subscriber.next(reasoningMessageStart);
                isInReasoning = true;
                reasoningMetadata = collectReasoningMetadata(
                  undefined,
                  part.providerMetadata,
                );
                break;
              }
              case "reasoning-delta": {
                reasoningMetadata = collectReasoningMetadata(
                  reasoningMetadata,
                  part.providerMetadata,
                );
                const delta = part.text ?? "";
                if (!delta) break; // skip — @ag-ui/core schema requires delta to be non-empty
                const reasoningDeltaEvent: ReasoningMessageContentEvent = {
                  type: EventType.REASONING_MESSAGE_CONTENT,
                  messageId: reasoningMessageId,
                  delta,
                };
                subscriber.next(reasoningDeltaEvent);
                break;
              }
              case "reasoning-end": {
                // closeReasoningIfOpen() already called before the switch — no-op here
                // if the SDK never emits this event (e.g. @ai-sdk/anthropic).
                break;
              }
              case "tool-input-start": {
                const toolCallId = part.id;
                const state = ensureToolCallState(toolCallId);
                state.toolName = part.toolName;
                if (!state.started) {
                  state.started = true;
                  const startEvent: ToolCallStartEvent = {
                    type: EventType.TOOL_CALL_START,
                    parentMessageId: messageId,
                    toolCallId,
                    toolCallName: part.toolName,
                  };
                  subscriber.next(startEvent);
                }
                break;
              }

              case "tool-input-delta": {
                const toolCallId = part.id;
                const state = ensureToolCallState(toolCallId);
                state.hasArgsDelta = true;
                const argsEvent: ToolCallArgsEvent = {
                  type: EventType.TOOL_CALL_ARGS,
                  toolCallId,
                  delta: part.delta,
                };
                subscriber.next(argsEvent);
                break;
              }

              case "tool-input-end": {
                // No direct event – the subsequent "tool-call" part marks completion.
                break;
              }

              case "text-start": {
                messageId = resolveStreamPartMessageId(
                  "id" in part ? part.id : undefined,
                );
                break;
              }

              case "text-delta": {
                // Accumulate text content - in AI SDK 5.0, the property is 'text'
                const textDelta = "text" in part ? part.text : "";
                // Emit text chunk event
                const textEvent: TextMessageChunkEvent = {
                  type: EventType.TEXT_MESSAGE_CHUNK,
                  role: "assistant",
                  messageId,
                  delta: textDelta,
                };
                subscriber.next(textEvent);
                break;
              }

              case "tool-call": {
                const toolCallId = part.toolCallId;
                const state = ensureToolCallState(toolCallId);
                state.toolName = part.toolName ?? state.toolName;

                if (!state.started) {
                  state.started = true;
                  const startEvent: ToolCallStartEvent = {
                    type: EventType.TOOL_CALL_START,
                    parentMessageId: messageId,
                    toolCallId,
                    toolCallName: part.toolName,
                  };
                  subscriber.next(startEvent);
                }

                if (
                  !state.hasArgsDelta &&
                  "input" in part &&
                  part.input !== undefined
                ) {
                  let serializedInput = "";
                  if (typeof part.input === "string") {
                    serializedInput = part.input;
                  } else {
                    try {
                      serializedInput = JSON.stringify(part.input);
                    } catch {
                      serializedInput = String(part.input);
                    }
                  }

                  if (serializedInput.length > 0) {
                    const argsEvent: ToolCallArgsEvent = {
                      type: EventType.TOOL_CALL_ARGS,
                      toolCallId,
                      delta: serializedInput,
                    };
                    subscriber.next(argsEvent);
                    state.hasArgsDelta = true;
                  }
                }

                if (!state.ended) {
                  const signatureEvent = toolCallThoughtSignatureEvent(
                    toolCallId,
                    part.providerMetadata,
                  );
                  if (signatureEvent) subscriber.next(signatureEvent);
                  state.ended = true;
                  const endEvent: ToolCallEndEvent = {
                    type: EventType.TOOL_CALL_END,
                    toolCallId,
                  };
                  subscriber.next(endEvent);
                }

                if (state.toolName && interruptToolNames.has(state.toolName)) {
                  const meta = interruptToolMeta.get(state.toolName);
                  pendingInterrupts.push({
                    id: toolCallId,
                    toolCallId,
                    reason: meta?.reason ?? "tool_call",
                    ...(meta?.message ? { message: meta.message } : {}),
                  });
                }
                break;
              }

              case "tool-result": {
                // Prefer the accumulated tool name (some providers omit toolName
                // on the result part); fall back to the tool-call state so
                // interrupt-tool suppression below can't desync from detection.
                const toolName =
                  ("toolName" in part && part.toolName) ||
                  toolCallStates.get(part.toolCallId)?.toolName ||
                  "";
                // Suppress result events for interrupt tools — they have no execute
                // and the result is provided by the human on the resume run.
                if (toolName && interruptToolNames.has(toolName)) {
                  toolCallStates.delete(part.toolCallId);
                  break;
                }
                // AI SDK tool-result uses "output"; older versions used
                // "result" (which current typings no longer declare) — check both
                const legacyPart = part as {
                  output?: unknown;
                  result?: unknown;
                };
                const toolResult =
                  "output" in part
                    ? part.output
                    : "result" in legacyPart
                      ? legacyPart.result
                      : null;
                toolCallStates.delete(part.toolCallId);

                // Check if this is a state update tool
                if (
                  toolName === "AGUISendStateSnapshot" &&
                  toolResult &&
                  typeof toolResult === "object"
                ) {
                  const snapshot = toolResult.snapshot;
                  if (snapshot !== undefined) {
                    const stateSnapshotEvent: BaseEvent = {
                      type: EventType.STATE_SNAPSHOT,
                      snapshot,
                    };
                    for (const event of normalizeStateEvent(
                      stateSnapshotEvent,
                    )) {
                      subscriber.next(event);
                    }
                  }
                } else if (
                  toolName === "AGUISendStateDelta" &&
                  toolResult &&
                  typeof toolResult === "object"
                ) {
                  const delta = toolResult.delta;
                  if (delta !== undefined) {
                    const stateDeltaEvent: BaseEvent = {
                      type: EventType.STATE_DELTA,
                      delta,
                    };
                    for (const event of normalizeStateEvent(stateDeltaEvent)) {
                      subscriber.next(event);
                    }
                  }
                }

                // Always emit the tool result event for the LLM
                let serializedResult: string;
                try {
                  serializedResult = JSON.stringify(toolResult);
                } catch {
                  serializedResult = `[Unserializable tool result from ${toolName || part.toolCallId}]`;
                }
                const resultEvent: ToolCallResultEvent = {
                  type: EventType.TOOL_CALL_RESULT,
                  role: "tool",
                  messageId: randomUUID(),
                  toolCallId: part.toolCallId,
                  content: serializedResult,
                };
                subscriber.next(resultEvent);
                break;
              }

              case "tool-error": {
                const toolCallId = part.toolCallId;
                const toolName =
                  ("toolName" in part && part.toolName) ||
                  toolCallStates.get(toolCallId)?.toolName ||
                  "";

                // Interrupt tools do not execute on the server. Their result
                // is supplied by the human on the resume run.
                if (toolName && interruptToolNames.has(toolName)) {
                  toolCallStates.delete(toolCallId);
                  break;
                }

                toolCallStates.delete(toolCallId);
                const resultEvent: ToolCallResultEvent = {
                  type: EventType.TOOL_CALL_RESULT,
                  role: "tool",
                  messageId: randomUUID(),
                  toolCallId,
                  // Keep tool exceptions as tool results so the client and the
                  // next model step both receive the failure.
                  content: `Error: ${formatToolError(part.error)}`,
                };
                subscriber.next(resultEvent);
                break;
              }

              case "finish-step": {
                collectAISDKStepUsage(
                  part as unknown as Record<string, unknown>,
                  stepUsage,
                  aisdkModelIdentity(streamTextParams.model),
                );
                break;
              }

              case "finish": {
                // Emit run finished event
                const finishedEvent = {
                  type: EventType.RUN_FINISHED,
                  threadId: input.threadId,
                  runId: input.runId,
                  ...getAISDKRunFinishedDetails(
                    part as unknown as Record<string, unknown>,
                    aisdkModelIdentity(streamTextParams.model),
                  ),
                  ...(pendingInterrupts.length > 0
                    ? {
                        outcome: {
                          type: "interrupt",
                          interrupts: pendingInterrupts,
                        },
                      }
                    : {}),
                } as RunFinishedEvent;
                subscriber.next(finishedEvent);
                terminalEventEmitted = true;

                // Complete the observable
                subscriber.complete();
                break;
              }

              case "error": {
                if (abortController.signal.aborted) {
                  break;
                }
                // Current typings only declare `error`; older stream shapes
                // also carried `message`/`cause`.
                const err =
                  part.error ??
                  ("message" in part ? part.message : undefined) ??
                  ("cause" in part ? part.cause : undefined);
                const runErrorEvent: RunErrorEvent = {
                  type: EventType.RUN_ERROR,
                  message:
                    err instanceof Error
                      ? err.message
                      : typeof err === "string"
                        ? err
                        : `AI SDK stream error: ${JSON.stringify(part)}`,
                  threadId: input.threadId,
                  runId: input.runId,
                  ...accruedUsage(stepUsage),
                } as RunErrorEvent;
                subscriber.next(runErrorEvent);
                terminalEventEmitted = true;

                // Handle error
                if (err instanceof Error) subscriber.error(err);
                else
                  subscriber.error(
                    new Error(
                      typeof err === "string" ? err : `AI SDK stream error`,
                    ),
                  );
                break;
              }

              // These AI SDK fullStream parts carry metadata that has no AG-UI
              // event equivalent. They are known and intentionally ignored.
              // `tool-approval-request` cannot occur here: the tools built for
              // this path never set `needsApproval`.
              case "start":
              case "start-step":
              case "text-end":
              case "source":
              case "file":
              case "tool-output-denied":
              case "tool-approval-request":
              case "raw":
                break;

              default: {
                // The exhaustiveness check catches parts the pinned `ai`
                // version adds. At runtime a newer `ai` can still send a part
                // we do not know; warn and keep the run alive.
                const _exhaustive: never = part;
                const unknownType = String(
                  (_exhaustive as { type?: unknown }).type,
                );
                if (!warnedUnknownPartTypes.has(unknownType)) {
                  warnedUnknownPartTypes.add(unknownType);
                  console.warn(
                    `[BuiltInAgent] Ignoring unhandled AI SDK stream part: ${unknownType}`,
                  );
                }
                break;
              }
            }
          }

          if (!terminalEventEmitted) {
            closeReasoningIfOpen();
            if (abortController.signal.aborted) {
              // Let the runner finalize the stream on stop requests so it can
              // inject consistent closing events and a RUN_FINISHED marker.
            } else {
              const finishedEvent: RunFinishedEvent = {
                type: EventType.RUN_FINISHED,
                threadId: input.threadId,
                runId: input.runId,
                ...accruedUsage(stepUsage),
                ...(pendingInterrupts.length > 0
                  ? {
                      outcome: {
                        type: "interrupt",
                        interrupts: pendingInterrupts,
                      },
                    }
                  : {}),
              };
              subscriber.next(finishedEvent);
            }

            terminalEventEmitted = true;
            subscriber.complete();
          }
        } catch (error) {
          closeReasoningIfOpen();
          if (abortController.signal.aborted) {
            subscriber.complete();
          } else {
            const runErrorEvent: RunErrorEvent = {
              type: EventType.RUN_ERROR,
              message: error instanceof Error ? error.message : String(error),
              threadId: input.threadId,
              runId: input.runId,
              ...accruedUsage(stepUsage),
            } as RunErrorEvent;
            subscriber.next(runErrorEvent);
            terminalEventEmitted = true;
            subscriber.error(error);
          }
        } finally {
          if (this.abortController === abortController)
            this.abortController = undefined;
          await Promise.all(mcpClients.map((client) => client.close()));
        }
      })();

      // Cleanup function
      return () => {
        abortController.abort();
        if (this.abortController === abortController)
          this.abortController = undefined;
        // Cleanup MCP clients if stream is unsubscribed
        Promise.all(mcpClients.map((client) => client.close())).catch(() => {
          // Ignore cleanup errors
        });
      };
    });
  }

  private runFactory(
    input: RunAgentInput,
    config: BuiltInAgentFactoryConfig,
  ): Observable<BaseEvent> {
    if (this.abortController) {
      throw new Error(
        "Agent is already running. Call abortRun() first or create a new instance.",
      );
    }

    // Set synchronously before Observable creation to close TOCTOU window
    this.abortController = new AbortController();
    const controller = this.abortController;

    return new Observable<BaseEvent>((subscriber) => {
      const startEvent: RunStartedEvent = {
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
        // AG-UI 1.0: a producer states its own protocol version.
        protocolVersion: PROTOCOL_VERSION,
      };
      subscriber.next(startEvent);

      const ctx: Omit<AgentFactoryContext, "learnedSkills"> = {
        input,
        abortController: controller,
        abortSignal: controller.signal,
        interrupt: async (interrupts: Interrupt[]) => {
          const resume = input.resume ?? [];
          const ids = new Set(interrupts.map((i) => i.id));
          const matching = resume.filter((r) => ids.has(r.interruptId));
          // All requested interrupts addressed → resume: return responses.
          if (interrupts.length > 0 && matching.length === interrupts.length) {
            return matching;
          }
          // Fresh run (or not yet addressed) → pause.
          throw new InterruptSignal(interrupts);
        },
      };

      (async () => {
        const runFinishedDetails: AgentRunFinishedDetails = {};
        try {
          // Resume injection (aisdk/tanstack): map each ResumeEntry to a tool-role
          // message keyed by interruptId (=== the paused tool call's id) and append
          // it to the messages the factory sees. Both SDK converters
          // (convertMessagesToVercelAISDKMessages / convertInputToTanStackAI) turn a
          // tool-role message into that SDK's native tool-result, so the model
          // continues — no SDK-specific approval-response wiring needed. The `custom`
          // factory reads input.resume itself via ctx.interrupt(), so leave it alone.
          // Idempotent: skip entries the client already recorded as a tool-result
          // message in the thread (useInterrupt persists resolutions so the
          // conversation stays well-formed across turns). Only synthesize results
          // for entries that aren't already answered, so we never double-answer a
          // tool call.
          const toolCallIds = new Set(
            input.messages.flatMap((message) =>
              message.role === "assistant"
                ? (message.toolCalls ?? []).map((call) => call.id)
                : [],
            ),
          );
          const answeredToolMessages = input.messages.filter(
            (message): message is ToolMessage => message.role === "tool",
          );
          const answeredToolCallIds = new Set(
            answeredToolMessages.map((message) => message.toolCallId),
          );
          const nativeResume =
            config.type === "custom" ? [] : (input.resume ?? []);
          const resumeToolMessages: ToolMessage[] = [];
          const decisionsByCall = new Map<string, string>();
          for (const entry of nativeResume) {
            if (!toolCallIds.has(entry.interruptId)) continue;
            const content = JSON.stringify(
              entry.status === "cancelled"
                ? { status: "cancelled" }
                : (entry.payload ?? { status: "resolved" }),
            );
            if (decisionsByCall.has(entry.interruptId)) {
              if (decisionsByCall.get(entry.interruptId) !== content) {
                throw new Error(
                  `Conflicting decisions for resumed tool call ${entry.interruptId}`,
                );
              }
              continue;
            }
            decisionsByCall.set(entry.interruptId, content);
            if (answeredToolCallIds.has(entry.interruptId)) continue;
            resumeToolMessages.push({
              id: randomUUID(),
              role: "tool",
              toolCallId: entry.interruptId,
              content,
            });
          }
          const resumedIds = new Set(
            nativeResume.map((entry) => entry.interruptId),
          );
          const resumedResults = new Map(
            [...answeredToolMessages, ...resumeToolMessages]
              .filter((message) => resumedIds.has(message.toolCallId))
              .map((message) => [message.toolCallId, message.content]),
          );
          // Save accepted answers before model work, so Stop cannot discard them.
          for (const message of resumeToolMessages) {
            const event: ToolCallResultEvent = {
              type: EventType.TOOL_CALL_RESULT,
              messageId: message.id,
              toolCallId: message.toolCallId,
              role: "tool",
              content: message.content,
            };
            subscriber.next(event);
          }
          const factoryInput: RunAgentInput =
            resumeToolMessages.length > 0 && config.type !== "custom"
              ? {
                  ...input,
                  messages: [...input.messages, ...resumeToolMessages],
                }
              : input;

          const learnedSkills = await prepareLearnedSkills(
            this.skillRegistry,
            controller.signal,
          );
          controller.signal.throwIfAborted();
          const factoryCtx: AgentFactoryContext = {
            ...ctx,
            input: factoryInput,
            learnedSkills,
          };
          let events: AsyncIterable<BaseEvent>;
          let customRunFinishedEvent: RunFinishedEvent | undefined;
          // Filled by the converters with one Interrupt per native approval
          // request; a non-empty array after the stream drains pauses the run.
          const pendingInterrupts: Interrupt[] = [];

          switch (config.type) {
            case "aisdk": {
              const result = await config.factory(factoryCtx);
              events = convertAISDKStream(
                result.fullStream,
                controller.signal,
                pendingInterrupts,
                input.state,
                runFinishedDetails,
              );
              break;
            }
            case "tanstack": {
              const stream = await config.factory(factoryCtx);
              events = convertTanStackStream(
                stream,
                controller.signal,
                pendingInterrupts,
                input.state,
                runFinishedDetails,
              );
              break;
            }
            case "custom": {
              events = await config.factory(factoryCtx);
              break;
            }
            default: {
              const _exhaustive: never = config;
              throw new Error(
                `Unknown agent config type: ${(_exhaustive as BuiltInAgentFactoryConfig).type}`,
              );
            }
          }

          for await (const event of events) {
            if (
              event.type === EventType.TOOL_CALL_RESULT &&
              "toolCallId" in event &&
              typeof event.toolCallId === "string" &&
              "content" in event &&
              resumedResults.has(event.toolCallId)
            ) {
              if (resumedResults.get(event.toolCallId) !== event.content) {
                throw new Error(
                  `Conflicting result for resumed tool call ${event.toolCallId}`,
                );
              }
              continue;
            }
            if (
              config.type === "custom" &&
              event.type === EventType.RUN_FINISHED
            ) {
              customRunFinishedEvent = event as RunFinishedEvent;
              collectStandardRunFinishedDetails(
                event as unknown as Record<string, unknown>,
                runFinishedDetails,
              );
              continue;
            }
            subscriber.next(event);
          }

          // A native approval request pauses the run: reuse the same
          // InterruptSignal path the `custom` factory's ctx.interrupt() uses,
          // which the catch below turns into RUN_FINISHED outcome:interrupt.
          if (pendingInterrupts.length > 0 && !controller.signal.aborted) {
            throw new InterruptSignal(pendingInterrupts);
          }

          if (!controller.signal.aborted) {
            const finishedEvent = {
              ...customRunFinishedEvent,
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
              ...runFinishedDetails,
            } as RunFinishedEvent;
            subscriber.next(finishedEvent);
          }
          subscriber.complete();
        } catch (error) {
          if (error instanceof InterruptSignal) {
            const finishedEvent = {
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
              ...runFinishedDetails,
              outcome: { type: "interrupt", interrupts: error.interrupts },
            } as RunFinishedEvent;
            subscriber.next(finishedEvent);
            subscriber.complete();
          } else if (controller.signal.aborted) {
            subscriber.complete();
          } else {
            const runErrorEvent: RunErrorEvent = {
              type: EventType.RUN_ERROR,
              message: error instanceof Error ? error.message : String(error),
              threadId: input.threadId,
              runId: input.runId,
              ...accruedUsage(runFinishedDetails),
            } as RunErrorEvent;
            subscriber.next(runErrorEvent);
            subscriber.error(error);
          }
        } finally {
          if (this.abortController === controller)
            this.abortController = undefined;
        }
      })();

      return () => {
        controller.abort();
        if (this.abortController === controller)
          this.abortController = undefined;
      };
    });
  }

  clone() {
    // Reuse resolved delivery configuration; cloning must not re-read environment.
    const cloned = new BuiltInAgent({
      ...this.config,
      learnedSkills: undefined,
    });
    cloned.config = this.config;
    cloned.skillRegistry = this.skillRegistry;
    // AbstractAgent.middlewares is protected in @ag-ui/client, with no public
    // accessor. clone() must preserve middleware chains.
    cloned.middlewares = [...this.middlewares];
    return cloned;
  }

  abortRun(): void {
    this.abortController?.abort();
  }
}

/**
 * @deprecated Use BuiltInAgent instead
 */
export class BasicAgent extends BuiltInAgent {
  constructor(config: BuiltInAgentConfiguration) {
    super(config);
    console.warn("BasicAgent is deprecated, use BuiltInAgent instead");
  }
}

/** @deprecated Use BuiltInAgentClassicConfig instead */
export type BasicAgentConfiguration = BuiltInAgentClassicConfig;

export * from "./converters";
export { createSafeUrlDownload } from "./url-download";
export type {
  CreateSafeUrlDownloadOptions,
  SafeUrlDownloadOptions,
} from "./url-download";
