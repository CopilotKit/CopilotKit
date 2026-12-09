import { randomUUID } from "node:crypto";
import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/client";
import { AbstractAgent, EventType, HttpAgent } from "@ag-ui/client";
import { splitA2UIMarkdown, extractFenceOperations } from "@copilotkit/core";
import { BuiltInAgent, GenerativeUIMiddleware } from "@copilotkit/runtime/v2";
import {
  GENERATIVE_UI_ACTIVITY_TYPE,
  GENERATIVE_UI_CONTEXT_DESCRIPTION,
  GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
  GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
  GENERATIVE_UI_RENDER_TOOL,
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
  GenerativeUIFunctionManifest,
  GenerativeUIPromptSpec,
  GenerativeUIRejectedOperation,
  GenerativeUISurfaceContent,
} from "@copilotkit/shared";
import { wrapLanguageModel } from "ai";
import type { LanguageModel } from "ai";
import type { LanguageModelV3, LanguageModelV3Prompt } from "@ai-sdk/provider";
import type { Observable } from "rxjs";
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
import { MAX_OUTPUT_TOKENS, estimateTokens, tokenBound } from "./cost";
import { agentUrl, isAgentModel, isFakeModel } from "./models";
import { appFunctions, loadCatalog } from "./catalog";
import {
  callCompose,
  composeArgs,
  composeHeaders,
  composeReply,
  isComposeModel,
} from "./compose";
import type { EvalCatalog } from "./catalog";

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
  /**
   * When the UI could first and last render. `runSample` always sets it;
   * an output built by hand may leave it out.
   */
  timing?: SampleTiming;
  /**
   * What generative UI cost the developer's agent. `runSample` always sets
   * it; an output built by hand may leave it out.
   */
  agentCost?: AgentCost;
}

/**
 * When the UI of a sample could render, in ms since the run was
 * subscribed. This is stream timing, not browser paint: a surface "can
 * render" once the client holds it with a component of id "root".
 *
 * - Tool transport: the surfaces of the ACTIVITY_SNAPSHOT and
 *   ACTIVITY_DELTA events.
 * - Markdown transport: the reply text, parsed again by the client's code
 *   on each text delta that holds a new line (and once at the end).
 * - Compose: one response, so first = final = the whole cold call (handshake, tool list and `tools/call`).
 */
export interface SampleTiming {
  /** The first moment a surface with a root could render. Null when none could. */
  firstRenderMs: number | null;
  /** The last moment such a surface changed. Null when none could render. */
  finalRenderMs: number | null;
  /** The whole run, until its last event. */
  totalMs: number;
}

/**
 * What generative UI costs the developer's agent, measured on the input
 * the agent receives after GenerativeUIMiddleware. Tokens are estimated
 * (characters / 4, see `estimateTokens`).
 *
 * A `runtime:` endpoint runs the middleware remotely, so its tools and
 * context are unknown (null).
 */
export interface AgentCost {
  /** The tools generative UI adds: render_ui on the tool transport, 0 on markdown, 1 for Compose. */
  tools: number | null;
  /** The size of those tool definitions. */
  toolTokens: number | null;
  /** The generative UI context the agent receives (guide, schema, catalog), not the case data. */
  contextTokens: number | null;
  /**
   * The UI the agent writes, which also stays in later turns: the a2ui
   * fence text (markdown), the render_ui arguments (tool), or the intent
   * and data sent to Compose.
   */
  outputTokens: number;
}

/**
 * The parts of the catalog that one run uses, with the description
 * overrides. The overrides name standard components; on another catalog
 * the ones it does not have are reported in `unknownDescriptions`.
 * `functions` are the app functions the client exposes (see `appFunctions`).
 */
export function catalogFor(
  spec: GenerativeUIPromptSpec,
  ui: GenerativeUI = standardUI,
  functions: Record<string, GenerativeUIFunctionManifest> = {},
) {
  const base = buildCatalogManifest(ui, { functions });
  const { manifest, unknown } = applyDescriptionOverrides(
    base,
    spec.descriptions,
  );
  return { ui, functions, manifest, unknownDescriptions: unknown };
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
 * counts of the call without changing its tools or tool choice. The
 * production BuiltInAgent offers state tools even in markdown mode.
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
          record.input = estimateTokens(promptToText(params.prompt));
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
 * other wording). It hands the input the inner agent receives to
 * `onInput`, then runs the inner agent.
 */
class SpecAgent extends AbstractAgent {
  constructor(
    private readonly inner: AbstractAgent,
    private readonly spec: GenerativeUIPromptSpec | undefined,
    private readonly onInput: (input: RunAgentInput) => void,
  ) {
    super();
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    const agentInput = this.withSpecGuide(input);
    this.onInput(agentInput);
    return this.inner.run(agentInput);
  }

  private withSpecGuide(input: RunAgentInput) {
    if (!this.spec) return input;
    const envelope = readCopilotKitUIEnvelope(input.forwardedProps);
    if (!envelope) return input;
    const prompt = buildGenerativeUIPrompt(
      envelopeToManifest(envelope),
      this.spec,
    );
    const context = input.context.map((entry) =>
      entry.description === GENERATIVE_UI_CONTEXT_DESCRIPTION
        ? { ...entry, value: prompt }
        : entry,
    );
    return { ...input, context };
  }
}

/** The key of a context entry, to find the case's own entries in an input. */
const contextKey = (entry: { description: string; value: string }) =>
  JSON.stringify([entry.description, entry.value]);

/**
 * The tools and context that generative UI adds to the input of the agent,
 * in estimated tokens. The eval's client sends no tools of its own, so
 * every tool in the input is generative UI's. A context entry is generative
 * UI's unless it is one of the case's own entries (`caseEntries`, keys of
 * `caseContext` by `contextKey`): the guide, the schema and the catalog,
 * whether the middleware added them (tool) or the client did (markdown).
 */
function inputCost(input: RunAgentInput, caseEntries: ReadonlySet<string>) {
  const added = input.context.filter(
    (entry) => !caseEntries.has(contextKey(entry)),
  );
  return {
    tools: input.tools.length,
    toolTokens: estimateTokens(
      input.tools.map((tool) => JSON.stringify(tool)).join(""),
    ),
    contextTokens: estimateTokens(
      added.map((entry) => `${entry.description}:\n${entry.value}\n`).join(""),
    ),
  };
}

/** True when a surface has a component with id "root", so it can render. */
function hasRoot(content: GenerativeUISurfaceContent) {
  return content.operations.some((op) => {
    if ("createSurface" in op) {
      return (op.createSurface.components ?? []).some((c) => c.id === "root");
    }
    if ("updateComponents" in op) {
      return op.updateComponents.components.some((c) => c.id === "root");
    }
    return false;
  });
}

/** A reply text as the one assistant message the client parses. */
function replyMessage(text: string) {
  const message: Message = { id: "reply", role: "assistant", content: text };
  return message;
}

/**
 * The surfaces with a root that a reply text renders on a mounted target,
 * parsed by the client's code as the text streams in, as a key that
 * changes when they change. Null when no such surface renders yet.
 */
function markdownRenderKey(
  text: string,
  catalog: ReturnType<typeof catalogFor>,
) {
  const targets = new Set(catalog.manifest.targets.map((target) => target.id));
  const { surfaces } = buildMarkdownSurfaces([replyMessage(text)], {
    ui: catalog.ui,
    functions: catalog.functions,
    running: true,
  });
  const shown = surfaces.filter((s) => targets.has(s.target) && hasRoot(s));
  return shown.length === 0 ? null : JSON.stringify(shown);
}

/** The text of the a2ui fences of a reply, without the prose around them. */
function fenceText(text: string) {
  return splitA2UIMarkdown(text)
    .filter((segment) => segment.type === "a2ui")
    .map((segment) => segment.text)
    .join("");
}

/** Applies the JSON Patch ops the middleware sends in ACTIVITY_DELTA. */
export function applyPatch(
  target: Record<string, unknown>,
  ops: Array<{ op: string; path: string; value?: unknown }>,
) {
  for (const { op, path, value } of ops) {
    const keys = path
      .split("/")
      .slice(1)
      .map((k) => k.replace(/~1/g, "/").replace(/~0/g, "~"));
    const last = keys.pop();
    if (last === undefined) continue;
    let node: any = target;
    for (const key of keys) node = node[key];
    if (Array.isArray(node) && last === "-") node.push(value);
    else if (op === "remove") {
      if (Array.isArray(node)) node.splice(Number(last), 1);
      else delete node[last];
    } else node[Array.isArray(node) ? Number(last) : last] = value;
  }
  return target;
}

/** Rejections without repeats (a surface's list and the tool result can name the same one). */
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
  // The descriptions of the spec and the app functions reach the runtime
  // through the catalog.
  const inline = envelope["1.0"].inlineCatalogs?.[0];
  if (inline) {
    inline.components = manifest.components;
    inline.functions = manifest.functions;
  }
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
    // One thread per sample: samples of a case can run at the same time, and
    // a runtime refuses a second run on a thread that is running.
    threadId: `eval-${c.id}-${randomUUID()}`,
    runId: randomUUID(),
    messages,
    tools: [],
    context,
    state: {},
    forwardedProps: { copilotkit: { ui: envelope } },
  };
}

/** What a run sent back: the reply, the tool calls and the surfaces. */
interface Collected {
  text: string;
  /** The arguments of each render_ui call (not other tools). */
  toolArgs: string[];
  surfaces: Map<string, GenerativeUISurfaceContent>;
  /** What the runtime told the model about each render_ui call (not other tools). */
  toolResults: Array<{
    rejected: GenerativeUIRejectedOperation[];
    reason?: string;
  }>;
  error?: string;
  timing: SampleTiming;
}

/**
 * Collects the events of a run into the reply, the tool calls, the
 * surfaces and the timing (see `SampleTiming`). The clock starts when the
 * run is subscribed.
 *
 * @param events - The events of the run.
 * @param options - `renderKey`, for the markdown transport: the surfaces
 *   with a root that a reply text renders, as a key, or null when none
 *   does (see `markdownRenderKey`). It runs on each text delta that holds a
 *   new line, and once at the end if the text grew since. Without it, only
 *   activity events (tool transport) count as renders.
 */
export function collect(
  events: Observable<BaseEvent>,
  options: { renderKey?: (text: string) => string | null } = {},
) {
  return new Promise<Collected>((resolve) => {
    const { renderKey } = options;
    let text = "";
    let t0 = 0;
    const since = () => performance.now() - t0;
    let firstRenderMs: number | null = null;
    let finalRenderMs: number | null = null;
    const markRender = (at: number) => {
      firstRenderMs ??= at;
      finalRenderMs = at;
    };
    /** An activity event changed a surface: a render once any surface has a root. */
    const surfaceChanged = (content: GenerativeUISurfaceContent) => {
      if (firstRenderMs !== null || hasRoot(content)) markRender(since());
    };
    let lastKey: string | null = null;
    let probedLength = 0;
    let lastTextAt = 0;
    const probeText = (at: number) => {
      if (!renderKey) return;
      probedLength = text.length;
      const key = renderKey(text);
      if (key === null || key === lastKey) return;
      lastKey = key;
      markRender(at);
    };
    const args = new Map<string, string>();
    const toolNames = new Map<string, string>();
    const surfaces = new Map<string, GenerativeUISurfaceContent>();
    const toolResults: Array<{
      rejected: GenerativeUIRejectedOperation[];
      reason?: string;
    }> = [];
    let error: string | undefined;
    const renderArgs = () =>
      [...args]
        .filter(([id]) => toolNames.get(id) === GENERATIVE_UI_RENDER_TOOL)
        .map(([, value]) => value);
    t0 = performance.now();
    events.subscribe({
      next: (event: any) => {
        switch (event.type) {
          case EventType.TEXT_MESSAGE_CONTENT: {
            const delta: string = event.delta ?? "";
            text += delta;
            lastTextAt = since();
            if (delta.includes("\n")) probeText(lastTextAt);
            break;
          }
          case EventType.TOOL_CALL_START:
            args.set(event.toolCallId, "");
            toolNames.set(event.toolCallId, event.toolCallName);
            break;
          case EventType.TOOL_CALL_ARGS:
            args.set(
              event.toolCallId,
              (args.get(event.toolCallId) ?? "") + (event.delta ?? ""),
            );
            break;
          case EventType.ACTIVITY_SNAPSHOT:
            if (event.activityType === GENERATIVE_UI_ACTIVITY_TYPE) {
              const content = structuredClone(event.content);
              surfaces.set(event.messageId, content);
              surfaceChanged(content);
            }
            break;
          case EventType.ACTIVITY_DELTA: {
            const content = surfaces.get(event.messageId);
            if (content) {
              applyPatch(
                content as unknown as Record<string, unknown>,
                event.patch,
              );
              surfaceChanged(content);
            }
            break;
          }
          case EventType.TOOL_CALL_RESULT: {
            // An endpoint's own tools (a lookup that fails, say) say
            // nothing about the UI.
            if (toolNames.get(event.toolCallId) !== GENERATIVE_UI_RENDER_TOOL)
              break;
            try {
              const result = JSON.parse(event.content) as {
                status?: string;
                rejected?: GenerativeUIRejectedOperation[];
                reason?: string;
              };
              toolResults.push({
                rejected: result.rejected ?? [],
                ...(result.status === "error" && result.reason
                  ? { reason: result.reason }
                  : {}),
              });
            } catch {
              // Not a generative UI result.
            }
            break;
          }
          case EventType.RUN_ERROR:
            error = event.message ?? "run error";
            break;
        }
      },
      error: (e: unknown) => finish(String((e as Error)?.message ?? e)),
      complete: () => finish(error),
    });
    function finish(runError: string | undefined) {
      // The last line of a fence may end without a new line.
      if (text.length !== probedLength) probeText(lastTextAt);
      resolve({
        text,
        toolArgs: renderArgs(),
        surfaces,
        toolResults,
        error: runError,
        timing: { firstRenderMs, finalRenderMs, totalMs: since() },
      });
    }
  });
}

/**
 * The events of one run. A model runs in the built-in agent behind the
 * runtime's GenerativeUIMiddleware, as a CopilotKit runtime runs it.
 *
 * An agent endpoint gets the same input over HTTP:
 *
 * - `agui:<url>`: any AG-UI agent. The middleware runs here, as the
 *   runtime in front of the agent would run it.
 * - `runtime:<url>`: the agent run route of a CopilotKit runtime, which
 *   runs the middleware itself.
 *
 * An endpoint does not show its prompt or its token counts, so `record`
 * stays empty for it. `onAgentInput` gets the input the agent receives
 * after the middleware; a `runtime:` endpoint never calls it.
 */
function runAgent(
  input: Parameters<typeof runSample>[0],
  runInput: RunAgentInput,
  record: Parameters<typeof recordingModel>[1],
  onAgentInput: (input: RunAgentInput) => void,
): Observable<BaseEvent> {
  const { entry } = input;
  if (isAgentModel(entry.model)) {
    const endpoint = new HttpAgent({
      url: agentUrl(entry.model),
      headers: entry.headers ?? {},
    });
    if (entry.model.startsWith("runtime:")) return endpoint.run(runInput);
    return new GenerativeUIMiddleware().run(
      runInput,
      new SpecAgent(endpoint, input.spec, onAgentInput),
    );
  }
  if (!input.model) {
    throw new Error(`runSample: "${entry.model}" needs a model`);
  }
  const agent = new BuiltInAgent({
    model: recordingModel(input.model, record),
    maxSteps: 1,
    temperature: entry.params?.temperature,
    maxOutputTokens: entry.params?.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
  });
  return new GenerativeUIMiddleware().run(
    runInput,
    new SpecAgent(agent, input.spec, onAgentInput),
  );
}

/**
 * One case through an agent (see `runAgent`): what it sent back, with the
 * timing and the cost to the agent. The tools and context are measured on
 * the input the agent receives; the output is the UI it wrote, as it wrote
 * it (before any repair).
 */
async function runAgentSample(
  input: Parameters<typeof runSample>[0],
  runInput: RunAgentInput,
  record: Parameters<typeof recordingModel>[1],
  catalog: ReturnType<typeof catalogFor>,
) {
  const caseEntries = new Set(caseContext(input.case).map(contextKey));
  let measured: Omit<AgentCost, "outputTokens"> = {
    tools: null,
    toolTokens: null,
    contextTokens: null,
  };
  const events = runAgent(input, runInput, record, (agentInput) => {
    measured = inputCost(agentInput, caseEntries);
  });
  const isMarkdown = input.transport === "markdown";
  const collected = await collect(
    events,
    isMarkdown ? { renderKey: (text) => markdownRenderKey(text, catalog) } : {},
  );
  const ui = isMarkdown
    ? fenceText(collected.text)
    : collected.toolArgs.join("");
  const agentCost: AgentCost = {
    ...measured,
    outputTokens: estimateTokens(ui),
  };
  return { ...collected, agentCost };
}

/**
 * One case through the `compose` tool of a Compose MCP server. Compose
 * gives operations and no prose; they come back as one a2ui fence, for the
 * client's markdown path.
 */
async function runCompose(
  input: Parameters<typeof runSample>[0],
  catalog: ReturnType<typeof catalogFor>,
) {
  const { entry } = input;
  const args = composeArgs(input.case, catalog.manifest);
  const result = await callCompose(
    agentUrl(entry.model),
    args,
    composeHeaders(entry.headers),
  );
  const text = "operations" in result ? composeReply(result.operations) : "";
  const ms = result.ms ?? 0;
  // One response: the UI renders, whole, when it arrives.
  const renderMs = markdownRenderKey(text, catalog) === null ? null : ms;
  const agentCost: AgentCost = {
    tools: 1,
    // The same estimate as `estimateTokens`, from the definition's length.
    toolTokens:
      result.toolChars === undefined ? null : Math.ceil(result.toolChars / 4),
    contextTokens: 0,
    // The intent and data the agent sends. The catalog is not counted: in
    // production it is a reference, not text the agent writes.
    outputTokens: estimateTokens(
      JSON.stringify({ intent: args.intent, data: args.data }),
    ),
  };
  const collected: Collected = {
    text,
    toolArgs: [],
    surfaces: new Map(),
    toolResults: [],
    ...("error" in result ? { error: result.error } : {}),
    timing: { firstRenderMs: renderMs, finalRenderMs: renderMs, totalMs: ms },
  };
  return { ...collected, agentCost };
}

/**
 * Runs one case on one model and transport, through the code that ships:
 * the client's envelope and context entries, the runtime's
 * GenerativeUIMiddleware (tool transport), and the built-in agent or an
 * agent endpoint (see `runAgent`). The surfaces come out as the client
 * receives them. A Compose server (`compose:<url>`) gets the case as its
 * `compose` arguments instead (see `runCompose`).
 */
export async function runSample(input: {
  case: EvalCase;
  transport: Transport;
  entry: Pick<ModelEntry, "model" | "params" | "headers">;
  /** The model of the built-in agent. Not used by an agent endpoint. */
  model?: LanguageModel;
  spec?: GenerativeUIPromptSpec;
  /** Repair broken fence lines with jsonrepair before the client parses them. */
  repair?: boolean;
  /** The catalog the client offers. Defaults to the standard catalog. */
  catalog?: EvalCatalog;
}): Promise<SampleOutput> {
  const spec = input.spec ?? defaultGenerativeUIPromptSpec();
  const evalCatalog = input.catalog ?? loadCatalog();
  const catalog = catalogFor(spec, evalCatalog.ui, appFunctions(evalCatalog));
  // Only a fake needs to know the case, to pick its scripted reply.
  const marker = isFakeModel(input.entry.model)
    ? ` [case:${input.case.id}] [transport:${input.transport}]`
    : "";
  const record: Parameters<typeof recordingModel>[1] = {
    system: "",
    input: 0,
    output: 0,
  };
  const runInput = buildInput(
    input.case,
    input.transport,
    spec,
    catalog,
    marker,
  );
  if (isComposeModel(input.entry.model) && input.transport !== "markdown") {
    throw new Error(
      `runSample: "${input.entry.model}" is a Compose server: it has no transports, run it as markdown`,
    );
  }
  const collected = isComposeModel(input.entry.model)
    ? await runCompose(input, catalog)
    : await runAgentSample(input, runInput, record, catalog);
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
    const result = buildMarkdownSurfaces([replyMessage(collected.text)], {
      ui: catalog.ui,
      functions: catalog.functions,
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
      ...collected.toolResults.flatMap((r) => r.rejected),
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
    timing: collected.timing,
    agentCost: collected.agentCost,
  };
}

/**
 * The guide text each transport sends for a spec, as the model reads it:
 * the markdown guideline and the component schema (two context entries),
 * or the render_ui guide. For `prompt`, hashing and the token trade-off.
 */
export function renderedPrompts(
  spec: GenerativeUIPromptSpec = defaultGenerativeUIPromptSpec(),
  ui: GenerativeUI = standardUI,
  functions: Record<string, GenerativeUIFunctionManifest> = {},
) {
  const { manifest } = catalogFor(spec, ui, functions);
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
