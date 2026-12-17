import { randomUUID } from "node:crypto";
import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/client";
import { AbstractAgent, EventType } from "@ag-ui/client";
import {
  CopilotKitCore,
  splitA2UIMarkdown,
  extractFenceOperations,
} from "@copilotkit/core";
import {
  GenerativeUISurfaceManager as ClientSurfaceManager,
  createStandardUISession,
} from "@copilotkit/core/generative-ui";
import {
  CopilotKitStandardUIMiddleware,
  StandardUIThreads,
  a2uiFromCatalog,
} from "@copilotkit/runtime";
import {
  BuiltInAgent,
  convertInputToTanStackAI,
} from "@copilotkit/runtime/agent";
import { convertMessagesToVercelAISDKMessages } from "@copilotkit/runtime/agent/ai-sdk";
import {
  GENERATIVE_UI_CONTEXT_DESCRIPTION,
  GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
  GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
  applyDescriptionOverrides,
  buildGenerativeUIMarkdownGuidelines,
  buildGenerativeUIPrompt,
  defaultGenerativeUIPromptSpec,
  envelopeToManifest,
  generativeUIGuideFeatures,
  readCopilotKitUIEnvelope,
  renderGenerativeUISchema,
  validateOperation,
} from "@copilotkit/shared";
import type {
  GenerativeUIPromptSpec,
  GenerativeUIRejectedOperation,
  GenerativeUISurfaceContent,
} from "@copilotkit/shared";
import { jsonSchema, streamText, tool, wrapLanguageModel } from "ai";
import type { LanguageModel } from "ai";
import type { LanguageModelV3, LanguageModelV3Prompt } from "@ai-sdk/provider";
import type { Observable } from "rxjs";
import { tap } from "rxjs";
import { caseContext } from "./cases";
import { repairFences } from "./repair";
import type { EvalCase } from "./cases";
import type { ModelEntry, Transport } from "./config";
import {
  GenerativeUISurfaceManager,
  buildCatalogManifest,
  buildGenerativeUIEnvelope,
  buildMarkdownSurfaces,
  createGenerativeUIDispatcher,
  fenceKey,
  standardUI,
} from "./engine";
import type { GenerativeUI } from "./engine";
import { MAX_OUTPUT_TOKENS, tokenBound } from "./cost";
import { isFakeModel } from "./models";

/** What one model reply produced. */
export interface SampleOutput {
  /** The text of the reply. */
  text: string;
  /**
   * The reply as the user reads it: prose, with each fence replaced by the
   * prose the client lifts out of it and a marker per surface.
   */
  visibleText: string;
  /** The arguments of each render_ui call (tool transport). */
  toolCalls: unknown[];
  /** The surfaces as the client receives them. */
  surfaces: GenerativeUISurfaceContent[];
  /** Operations the runtime rejected (tool transport). */
  rejected: GenerativeUIRejectedOperation[];
  /** Fence lines or tool arguments that are not valid JSON. */
  parseErrors: string[];
  /** Fence lines that were not valid JSON and were repaired (with `repair`). */
  repairedLines?: string[];
  /** A run error, when the run failed. */
  error?: string;
  /** True when the model stopped at the output token cap (finish reason "length"). */
  cut?: boolean;
  /** Prompt tokens of the model call (the model's own count when it gives one). */
  promptTokens: number;
  outputTokens: number;
  /** The system prompt the model saw. */
  systemPrompt: string;
}

/** The parts of the catalog that one run uses, with the description overrides. */
export function catalogFor(
  spec: GenerativeUIPromptSpec,
  ui: GenerativeUI = standardUI,
) {
  const base = buildCatalogManifest(ui);
  const { manifest, unknown } = applyDescriptionOverrides(
    base,
    spec.descriptions,
  );
  return { ui, manifest, unknownDescriptions: unknown };
}

/** The text of a model prompt, for the record and the token estimate. */
function promptToText(prompt: LanguageModelV3Prompt) {
  return prompt
    .map((message) =>
      typeof message.content === "string"
        ? `${message.role}: ${message.content}`
        : `${message.role}: ${message.content.map((p) => ("text" in p ? p.text : "")).join("")}`,
    )
    .join("\n\n");
}

/**
 * Wraps the model so the harness sees the exact prompt and the token
 * counts of the call without changing its tools or tool choice.
 */
function recordingModel(
  model: LanguageModel,
  record: { system: string; input: number; output: number; cut?: boolean },
) {
  return wrapLanguageModel({
    model: model as LanguageModelV3,
    middleware: {
      specificationVersion: "v3",
      transformParams: async ({ params }) => {
        record.system = params.prompt
          .filter((m) => m.role === "system")
          .map((m) => (typeof m.content === "string" ? m.content : ""))
          .join("\n");
        if (!record.input)
          record.input = Math.ceil(promptToText(params.prompt).length / 4);
        return params;
      },
      wrapStream: async ({ doStream }) => {
        const result = await doStream();
        const transform = new TransformStream({
          transform(chunk, controller) {
            if (chunk.type === "finish") {
              record.input = chunk.usage.inputTokens.total ?? record.input;
              record.output = chunk.usage.outputTokens.total ?? record.output;
              if (chunk.finishReason.unified === "length") record.cut = true;
            }
            controller.enqueue(chunk);
          },
        });
        return { ...result, stream: result.stream.pipeThrough(transform) };
      },
    },
  });
}

/**
 * The agent the middleware calls. With a spec, it swaps the guide that the
 * middleware put in the context for the guide of the spec (same manifest,
 * other wording), then runs the built-in agent.
 */
class SpecAgent extends AbstractAgent {
  constructor(
    private readonly inner: AbstractAgent,
    private readonly spec: GenerativeUIPromptSpec | undefined,
  ) {
    super();
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    if (!this.spec) return this.inner.run(input);
    const envelope = readCopilotKitUIEnvelope(input.forwardedProps);
    if (!envelope) return this.inner.run(input);
    const manifest = envelopeToManifest(envelope);
    // buildInput already put the spec's Markdown instructions in the envelope.
    // Only the tool transport needs a replacement guide.
    if (manifest.transport === "markdown") return this.inner.run(input);
    const prompt = buildGenerativeUIPrompt(manifest, this.spec);
    const context = input.context.map((entry) =>
      entry.description === GENERATIVE_UI_CONTEXT_DESCRIPTION
        ? { ...entry, value: prompt }
        : entry,
    );
    return this.inner.run({ ...input, context });
  }
}

/**
 * The state tools the classic BuiltInAgent offers on every run, with the
 * same names, descriptions, and schemas (`STATE_TOOLS` in
 * packages/runtime/src/agent/classic-tools.ts). The eval keeps them so the
 * model sees the production tool list. They have no `execute`: the eval
 * state is empty and no case reads it back.
 */
const STATE_TOOLS = {
  AGUISendStateSnapshot: tool({
    description: "Replace the entire application state with a new snapshot",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        snapshot: { description: "The complete new state object" },
      },
      required: ["snapshot"],
      additionalProperties: false,
    }),
  }),
  AGUISendStateDelta: tool({
    description:
      "Apply incremental updates to application state using JSON Patch operations",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        delta: {
          type: "array",
          items: {
            type: "object",
            properties: {
              op: {
                type: "string",
                enum: ["add", "replace", "remove"],
                description: "The operation to perform",
              },
              path: {
                type: "string",
                description: "JSON Pointer path (e.g., '/foo/bar')",
              },
              value: {
                description:
                  "The value to set. Required for 'add' and 'replace' operations, ignored for 'remove'.",
              },
            },
            required: ["op", "path"],
            additionalProperties: false,
          },
          description: "Array of JSON Patch operations",
        },
      },
      required: ["delta"],
      additionalProperties: false,
    }),
  }),
};

/**
 * The run's tools as AI SDK tools, built with this package's `ai`: the
 * client tools of the run, then the classic agent's state tools. The
 * runtime's `convertToolsToVercelAITools` builds client tools with its own
 * copy of `ai`, whose types do not match this one (this package uses zod 3).
 * The client tools have no `execute`, so each call goes back to the client.
 */
function runTools(tools: RunAgentInput["tools"]) {
  const client = Object.fromEntries(
    tools.map((t) => [
      t.name,
      tool({
        description: t.description,
        inputSchema: jsonSchema(t.parameters),
      }),
    ]),
  );
  return { ...client, ...STATE_TOOLS };
}

/** Rejections without repeats (a surface can name the same one twice). */
function dedupeRejections(rejected: GenerativeUIRejectedOperation[]) {
  const seen = new Set<string>();
  return rejected.filter((r) => {
    const key = `${r.index}|${r.reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The reply as the chat shows it: each a2ui fence becomes the prose the
 * client lifts out of it and a marker for each surface it renders.
 */
function visibleReply(
  text: string,
  fences: ReadonlyMap<
    string,
    ReadonlyArray<{ kind: string; markdown?: string; surfaceId?: string }>
  >,
) {
  return splitA2UIMarkdown(text)
    .map((segment) => {
      if (segment.type !== "a2ui") return segment.text;
      const blocks = fences.get(fenceKey("reply", segment.index)) ?? [];
      return blocks
        .map((block) =>
          block.kind === "markdown"
            ? (block.markdown ?? "")
            : `[surface ${block.surfaceId}]`,
        )
        .join("\n");
    })
    .join("");
}

/**
 * The lines of each fence that the client could not use, and the complete
 * lines that were not valid JSON as written but that the client repaired
 * (a missing or extra closing brace).
 */
export function fenceParseErrors(text: string) {
  const errors: string[] = [];
  const repaired: string[] = [];
  for (const segment of splitA2UIMarkdown(text)) {
    if (segment.type !== "a2ui") continue;
    const parsed = extractFenceOperations(segment.text);
    for (const line of parsed.invalidLines) {
      errors.push(`invalid fence line: ${line.slice(0, 160)}`);
    }
    // In a finished reply, an operation that is still open never closes.
    if (parsed.partialObject?.trim()) {
      errors.push(
        `invalid fence line: ${parsed.partialObject.trim().slice(0, 160)}`,
      );
    }
    repaired.push(...(parsed.repairedLines ?? []));
  }
  return { errors, repaired };
}

/** The input of one run, built the way the client builds it. */
function buildInput(
  c: EvalCase,
  transport: Transport,
  spec: GenerativeUIPromptSpec,
  catalog: ReturnType<typeof catalogFor>,
  marker: string,
): RunAgentInput {
  const { ui, manifest } = catalog;
  const manager = new GenerativeUISurfaceManager(ui);
  const dispatcher = createGenerativeUIDispatcher({
    getDeclared: () => ui.functions,
  });
  const instructions =
    transport === "markdown"
      ? buildGenerativeUIMarkdownGuidelines(
          generativeUIGuideFeatures(manifest),
          spec,
        )
      : undefined;
  const envelope = buildGenerativeUIEnvelope(
    { ui, manager, dispatcher },
    undefined,
    {
      transport,
      includeCatalog: true,
      contextSent: transport === "markdown",
      instructions,
    },
  );
  // The descriptions of the spec reach the runtime through the catalog.
  const inline = envelope["1.0"].inlineCatalogs?.[0];
  if (inline) inline.components = manifest.components;
  const guide =
    transport === "markdown"
      ? [
          {
            description: GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
            value: instructions ?? "",
          },
          {
            description: GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
            value: renderGenerativeUISchema(manifest, spec.schema.markdown),
          },
        ]
      : [];
  const context = [...guide, ...caseContext(c)];
  const messages: Message[] = [
    ...(c.history ?? []).map(
      (turn) =>
        ({
          id: randomUUID(),
          role: turn.role,
          content: turn.content,
        }) as Message,
    ),
    { id: randomUUID(), role: "user", content: `${c.message}${marker}` },
  ];
  return {
    threadId: `eval-${c.id}`,
    runId: randomUUID(),
    messages,
    tools: [],
    context,
    state: {},
    forwardedProps: { copilotkit: { ui: envelope } },
  };
}

/** The agent id of the eval runs. */
const EVAL_AGENT_ID = "default";

/** What the runtime told the model about one render_ui call. */
interface RenderToolResult {
  /** Why the call did not render, when it did not. */
  reason?: string;
}

/** The text of one issue of a render_ui result. */
function issueText(issue: unknown) {
  if (typeof issue === "object" && issue !== null && "message" in issue) {
    return String(issue.message);
  }
  return JSON.stringify(issue);
}

/** Collects the events of a run into the reply, the tool calls and the tool results. */
function eventCollector() {
  const result = {
    text: "",
    args: new Map<string, string>(),
    toolResults: [] as RenderToolResult[],
    error: undefined as string | undefined,
  };
  const onEvent = (event: any) => {
    switch (event.type) {
      case EventType.TEXT_MESSAGE_CONTENT:
        result.text += event.delta ?? "";
        break;
      case EventType.TOOL_CALL_START:
        result.args.set(event.toolCallId, "");
        break;
      case EventType.TOOL_CALL_ARGS:
        result.args.set(
          event.toolCallId,
          (result.args.get(event.toolCallId) ?? "") + (event.delta ?? ""),
        );
        break;
      case EventType.TOOL_CALL_RESULT: {
        if (!result.args.has(event.toolCallId)) break;
        try {
          const content = JSON.parse(event.content) as {
            status?: string;
            issues?: unknown[];
          };
          if (content.status === undefined) break;
          const issues = (content.issues ?? []).map(issueText);
          result.toolResults.push(
            content.status === "rendered"
              ? {}
              : { reason: [content.status, ...issues].join(": ") },
          );
        } catch {
          // Not a generative UI result.
        }
        break;
      }
      case EventType.RUN_ERROR:
        result.error = event.message ?? "run error";
        break;
    }
  };
  return { result, onEvent };
}

/**
 * The surface manager of the client. It keeps the last content that the
 * Standard UI session gives it for each surface: the surfaces as the client
 * draws them. The session is the one that `@copilotkit/core` ships, so the
 * manager is too.
 */
class RecordingSurfaceManager extends ClientSurfaceManager {
  readonly contents = new Map<string, GenerativeUISurfaceContent>();

  override ingest(
    threadId: string,
    agentId: string | undefined,
    content: GenerativeUISurfaceContent,
  ) {
    this.contents.set(content.surfaceId, structuredClone(content));
    super.ingest(threadId, agentId, content);
  }
}

/**
 * The agent of the client. Each run sends the eval input, with the run
 * properties of the client, through the runtime's Standard UI middleware to
 * `inner`, and gives each event to `onEvent`.
 */
class ClientAgent extends AbstractAgent {
  constructor(
    private readonly input: RunAgentInput,
    private readonly middleware: CopilotKitStandardUIMiddleware,
    private readonly inner: AbstractAgent,
    private readonly onEvent: (event: BaseEvent) => void,
  ) {
    super({ agentId: EVAL_AGENT_ID, threadId: input.threadId });
  }

  run(clientInput: RunAgentInput): Observable<BaseEvent> {
    const input = {
      ...this.input,
      forwardedProps: {
        ...clientInput.forwardedProps,
        ...this.input.forwardedProps,
      },
    };
    return this.middleware.run(input, this.inner).pipe(tap(this.onEvent));
  }
}

/**
 * Runs `input` the way the app does: a client core with a Standard UI
 * session runs the agent, the runtime's Standard UI middleware wraps
 * `inner`, and the session gives the surfaces to the surface manager.
 */
async function runOnClient(
  input: RunAgentInput,
  inner: AbstractAgent,
  ui: GenerativeUI,
) {
  const { result, onEvent } = eventCollector();
  const middleware = new CopilotKitStandardUIMiddleware({
    // The eval measures the A2UI 1.0 prompts, not the default A2UI Express.
    format: a2uiFromCatalog({ inferenceFormat: "json" }),
    agentId: EVAL_AGENT_ID,
    threads: new StandardUIThreads(),
  });
  const agent = new ClientAgent(input, middleware, inner, onEvent);
  const copilotkit = new CopilotKitCore({});
  copilotkit.addAgent__unsafe_dev_only({ id: EVAL_AGENT_ID, agent });
  const manager = new RecordingSurfaceManager(ui);
  const session = createStandardUISession({ copilotkit, manager, ui });
  session.attach(agent);
  try {
    await copilotkit.runAgent({ agent });
  } catch (error) {
    result.error ??= String((error as Error)?.message ?? error);
  } finally {
    session.dispose();
  }
  return {
    text: result.text,
    toolArgs: [...result.args.values()],
    surfaces: manager.contents,
    toolResults: result.toolResults,
    error: result.error,
  };
}

/**
 * Runs one case on one model and transport, through the code that ships:
 * the client's envelope and context entries, the runtime's Standard UI
 * middleware, and the built-in agent, run by a client core with a
 * Standard UI session. The surfaces come out as the client draws them.
 */
export async function runSample(input: {
  case: EvalCase;
  transport: Transport;
  entry: Pick<ModelEntry, "model" | "params">;
  model: LanguageModel;
  spec?: GenerativeUIPromptSpec;
  /** Repair broken fence lines with jsonrepair before the client parses them. */
  repair?: boolean;
}): Promise<SampleOutput> {
  const spec = input.spec ?? defaultGenerativeUIPromptSpec();
  const catalog = catalogFor(spec);
  // Only a fake needs to know the case, to pick its scripted reply.
  const marker = isFakeModel(input.entry.model)
    ? ` [case:${input.case.id}] [transport:${input.transport}]`
    : "";
  const record: Parameters<typeof recordingModel>[1] = {
    system: "",
    input: 0,
    output: 0,
  };
  const model = recordingModel(input.model, record);
  // The eval models are AI SDK models, so the agent runs them in an AI SDK
  // factory. The system prompt is the one the classic agent builds from the
  // run's context and state: with no forwarded messages, it is the only
  // entry. streamText makes one model call by default.
  const agent = new BuiltInAgent({
    type: "aisdk",
    factory: ({ input: run, abortSignal }) => {
      const { systemPrompts } = convertInputToTanStackAI(run, {
        format: "classic",
        forwardSystemMessages: false,
        forwardDeveloperMessages: false,
      });
      return streamText({
        model,
        system: systemPrompts[0],
        messages: convertMessagesToVercelAISDKMessages(run.messages),
        tools: runTools(run.tools),
        temperature: input.entry.params?.temperature,
        maxOutputTokens:
          input.entry.params?.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
        abortSignal,
      });
    },
  });
  const runInput = buildInput(
    input.case,
    input.transport,
    spec,
    catalog,
    marker,
  );
  const collected = await runOnClient(
    runInput,
    new SpecAgent(agent, input.spec),
    catalog.ui,
  );
  const repairedLines: string[] = [];
  if (input.repair && input.transport === "markdown") {
    const result = repairFences(collected.text);
    collected.text = result.text;
    repairedLines.push(...result.repaired);
  }

  const parseErrors: string[] = [];
  const toolCalls: unknown[] = [];
  for (const raw of collected.toolArgs) {
    try {
      toolCalls.push(JSON.parse(raw));
    } catch {
      parseErrors.push(`invalid render_ui arguments: ${raw.slice(0, 160)}`);
    }
  }
  for (const result of collected.toolResults) {
    if (result.reason) parseErrors.push(`render_ui rejected: ${result.reason}`);
  }
  let surfaces: GenerativeUISurfaceContent[];
  let visibleText = collected.text;
  const targetRejections: GenerativeUIRejectedOperation[] = [];
  if (input.transport === "markdown") {
    const fence = fenceParseErrors(collected.text);
    parseErrors.push(...fence.errors);
    // The client repairs a line off by one closer; count it apart, so
    // validity as the model wrote it stays readable.
    repairedLines.push(...fence.repaired);
    const message = {
      id: "reply",
      role: "assistant",
      content: collected.text,
    } as Message;
    const result = buildMarkdownSurfaces([message], {
      ui: catalog.ui,
      functions: {},
      running: false,
    });
    const built = result.surfaces;
    visibleText = visibleReply(collected.text, result.fences);
    // Calls of renderer functions from the model: the client validates
    // them like any operation (today the agent path is off, so they fail).
    for (const call of result.functionCalls) {
      const check = validateOperation(call.operation, {
        manifest: catalog.manifest,
        knownSurfaces: new Set(),
        functions: catalog.manifest.functions,
      });
      if (check.ok === false) {
        targetRejections.push({
          index: -1,
          reason: `callRendererFunction: ${check.reason}`,
        });
      }
    }
    // A fence for a target the page does not have shows nothing in the
    // client, so it is a rejected surface, not rendered UI.
    const targets = new Set(
      catalog.manifest.targets.map((target) => target.id),
    );
    surfaces = built.filter((s) => targets.has(s.target));
    for (const s of built.filter((s) => !targets.has(s.target))) {
      targetRejections.push({
        index: -1,
        reason: `surface "${s.surfaceId}" targets "${s.target}", which is not mounted`,
      });
    }
  } else {
    surfaces = [...collected.surfaces.values()];
  }
  return {
    text: collected.text,
    visibleText,
    toolCalls,
    surfaces,
    rejected: dedupeRejections([
      ...targetRejections,
      ...surfaces.flatMap((s) => s.rejected ?? []),
    ]),
    parseErrors,
    repairedLines,
    error: collected.error,
    ...(record.cut ? { cut: true } : {}),
    promptTokens: record.input,
    // A stream that ends before its usage chunk reports no output tokens;
    // then bound them by the bytes received, so the cost is never undercounted.
    outputTokens:
      record.output || tokenBound(collected.text + collected.toolArgs.join("")),
    systemPrompt: record.system,
  };
}

/**
 * The guide text each transport sends for a spec, as the model reads it:
 * the markdown guideline and the component schema (two context entries),
 * or the render_ui guide. For `prompt`, hashing and the token trade-off.
 */
export function renderedPrompts(
  spec: GenerativeUIPromptSpec = defaultGenerativeUIPromptSpec(),
) {
  const { manifest } = catalogFor(spec);
  const guideline = buildGenerativeUIMarkdownGuidelines(
    generativeUIGuideFeatures(manifest),
    spec,
  );
  const schema = renderGenerativeUISchema(manifest, spec.schema.markdown);
  return {
    markdown: `${GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION}:\n${guideline}\n${GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION}:\n${schema}\n`,
    tool: `${GENERATIVE_UI_CONTEXT_DESCRIPTION}:\n${buildGenerativeUIPrompt(manifest, spec)}\n`,
  };
}
