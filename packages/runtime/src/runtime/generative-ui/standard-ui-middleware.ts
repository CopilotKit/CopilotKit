import { EventType } from "@ag-ui/client";
import type {
  AbstractAgent,
  ActivityMessage,
  BaseEvent,
  Message,
  MessagesSnapshotEvent,
  RunAgentInput,
} from "@ag-ui/client";
import { Observable, concatMap, defer } from "rxjs";
import { A2UI_MEDIA_TYPE } from "@standard_ui/a2ui";
import {
  ActivityEncoder,
  StandardUIProducer,
  renderToolDefinition,
  surfaceIdOf,
} from "@standard_ui/ag-ui";
import type {
  StandardUIProducerOptions,
  StandardUIV1,
} from "@standard_ui/ag-ui";
import { StandardUIMiddleware } from "@standard_ui/ag-ui/middleware";
import {
  GENERATIVE_UI_CHAT_TARGET,
  GENERATIVE_UI_CONTEXT_DESCRIPTION,
  GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
  GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
  GENERATIVE_UI_RENDER_TOOL,
  envelopeToManifest,
  logger as consoleLogger,
  readCopilotKitUIEnvelope,
} from "@copilotkit/shared";
import type { GenerativeUITarget } from "@copilotkit/shared";
import { isRecord } from "@copilotkit/shared/generative-ui";
import type { GenerativeUIAdapterFactory } from "./formats";

/** The short fence name of A2UI 1.0. */
const A2UI_FENCE_NAME = "a2ui";

/**
 * A language in one form for comparing: no spaces around `;`, lower case,
 * as the producer compares languages.
 */
function normalLanguage(language: string) {
  return language
    .replaceAll(/\s*;\s*/g, ";")
    .trim()
    .toLowerCase();
}

/** The most threads that one {@link StandardUIThreads} keeps. */
const MAX_THREADS = 1000;

/**
 * @experimental The surfaces of each thread, for every agent of one runtime.
 * Each agent and thread gets its own `ActivityEncoder`, so a later run on
 * the thread updates the same surfaces, and its `MESSAGES_SNAPSHOT` keeps
 * them.
 *
 * It keeps at most 1000 threads. Past that, it drops the thread that was
 * used the longest time ago.
 *
 * @example
 * ```ts
 * const threads = new StandardUIThreads();
 * agent.use(new CopilotKitStandardUIMiddleware({ format, agentId, threads }));
 * ```
 */
export class StandardUIThreads {
  private readonly encoders = new Map<string, ActivityEncoder>();

  /**
   * The encoder of one thread of one agent. The first call makes it.
   *
   * @param agentId - The id of the agent.
   * @param threadId - The id of the thread.
   */
  encoder(agentId: string, threadId: string) {
    const key = JSON.stringify([agentId, threadId]);
    const encoder = this.encoders.get(key) ?? new ActivityEncoder();
    // Delete and set again, so the map keeps the threads in order of use.
    this.encoders.delete(key);
    this.encoders.set(key, encoder);
    if (this.encoders.size > MAX_THREADS) {
      const oldest = this.encoders.keys().next().value;
      if (oldest !== undefined) this.encoders.delete(oldest);
    }
    return encoder;
  }
}

/** The options of {@link CopilotKitStandardUIMiddleware}. */
export interface CopilotKitStandardUIMiddlewareOptions {
  /**
   * The Standard UI adapter of the language that the agent writes, or a
   * factory that makes the adapter from the client's catalog on each run.
   */
  format: StandardUIV1 | GenerativeUIAdapterFactory;
  /** The id of the agent. The surfaces of each agent stay apart. */
  agentId: string;
  /** The surfaces of each thread. Use one store for each runtime. */
  threads: StandardUIThreads;
  /** Gets the warnings of the middleware. Default: the console. */
  logger?: { warn(message: string): void };
}

/** The agents of each thread store that got the no-catalog warning. */
const warnedAgents = new WeakMap<StandardUIThreads, Set<string>>();

/**
 * The warning for a tool-transport run without the client's catalog, when
 * the format builds its adapter from that catalog.
 */
function noCatalogWarning(agentId: string) {
  return (
    `[CopilotKit] Agent "${agentId}": the client sent generative UI without its catalog ` +
    "(includeCatalog: false), but generativeUI.format builds its adapter from that catalog. " +
    "The agent gets no render_ui tool. Backend tool results still show. " +
    "Give generativeUI.format a Standard UI adapter with its own catalog, " +
    "or remove includeCatalog: false from the client."
  );
}

/** The setup of one run. */
interface RunPlan {
  /** The agent input, with the render tool and the guide. */
  input: RunAgentInput;
  options: Omit<StandardUIProducerOptions, "encoder">;
  /**
   * The targets that `render_ui` can name, by id. Empty when the only target
   * is `chat`: then the args have no `target`.
   */
  targetIds: Set<string>;
  /** The target of each surface, by surface id (the tool call id). */
  surfaceTargets: Map<string, string>;
}

/** The `"target"` member at the start of the `render_ui` args. */
const TARGET_PREFIX = /^\s*\{\s*"target"\s*:\s*"([^"\\]*)"\s*(,|(?=\}))/;
/** The start of the args, with no white space, when a target comes first. */
const TARGET_OPENER = '{"target":"';
/** After this many characters with no complete target, the runtime stops. */
const MAX_TARGET_PREFIX = 200;

function stringField(event: BaseEvent, key: string) {
  const value = event[key];
  return typeof value === "string" ? value : undefined;
}

function isMessagesSnapshot(event: BaseEvent): event is MessagesSnapshotEvent {
  return (
    event.type === EventType.MESSAGES_SNAPSHOT && Array.isArray(event.messages)
  );
}

/** True while the args text can still start with a `target` member. */
function mayStartWithTarget(text: string) {
  if (text.length > MAX_TARGET_PREFIX) return false;
  const head = text.replace(/\s+/g, "");
  return head.length <= TARGET_OPENER.length
    ? TARGET_OPENER.startsWith(head)
    : head.startsWith(TARGET_OPENER);
}

/**
 * The top level of the adapter's output schema: the property names, their
 * types and descriptions, and the required list. Nested definitions are
 * removed.
 *
 * The full schema of a large catalog is too large for a model tool (more
 * than 200 KB for the standard catalog). The adapter instructions describe
 * the full shape, and the producer validates every call with the adapter.
 *
 * @example
 * ```ts
 * topLevelSchema({
 *   type: "object",
 *   properties: { messages: { type: "array", items: { $ref: "#/definitions/message" } } },
 *   required: ["messages"],
 *   definitions: { message: { ... } },
 * });
 * // { type: "object", properties: { messages: { type: "array", items: {} } }, required: ["messages"] }
 * ```
 */
function topLevelSchema(parameters: unknown): Record<string, unknown> {
  const schema = isRecord(parameters) ? parameters : {};
  const properties = isRecord(schema.properties) ? schema.properties : {};
  return {
    type: "object",
    ...(typeof schema.description === "string"
      ? { description: schema.description }
      : {}),
    properties: Object.fromEntries(
      Object.entries(properties).map(([name, property]) => [
        name,
        topLevelProperty(property),
      ]),
    ),
    ...(Array.isArray(schema.required) ? { required: schema.required } : {}),
  };
}

/** One property of {@link topLevelSchema}: its type and description only. */
function topLevelProperty(property: unknown) {
  if (!isRecord(property)) return {};
  const items = isRecord(property.items) ? property.items : {};
  return {
    ...(typeof property.type === "string" ? { type: property.type } : {}),
    ...(typeof property.description === "string"
      ? { description: property.description }
      : {}),
    ...(property.type === "array"
      ? { items: typeof items.type === "string" ? { type: items.type } : {} }
      : {}),
  };
}

/** The `render_ui` parameters with a `target` enum as the first property. */
function withTargetParameter(
  parameters: unknown,
  targets: readonly GenerativeUITarget[],
) {
  const schema = isRecord(parameters) ? parameters : { type: "object" };
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  return {
    ...schema,
    properties: {
      target: {
        type: "string",
        enum: targets.map((target) => target.id),
        description:
          "Where the UI shows. Write this property first, before the UI.",
      },
      ...properties,
      surfaceId: {
        type: "string",
        description:
          "To edit an existing surface, write its id immediately after target. Omit for a new surface.",
      },
    },
    required: [
      "target",
      ...required.filter((name: unknown) => name !== "target"),
    ],
  };
}

/** One line for each target, for the model. */
function targetLines(targets: readonly GenerativeUITarget[]) {
  return targets.map((target) => {
    const place =
      target.kind === "chat"
        ? "inside the chat transcript"
        : "a named area of the app";
    const description = target.description ? `: ${target.description}` : "";
    return `- ${target.id} (${place})${description}`;
  });
}

/** The input with one generative UI guide. A guide of the client is replaced. */
function withGuide(input: RunAgentInput, parts: (string | undefined)[]) {
  const context = (input.context ?? []).filter(
    (c) =>
      c.description !== GENERATIVE_UI_CONTEXT_DESCRIPTION &&
      c.description !== GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION &&
      c.description !== GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
  );
  context.push({
    description: GENERATIVE_UI_CONTEXT_DESCRIPTION,
    value: parts
      .filter((part) => part !== undefined && part !== "")
      .join("\n\n"),
  });
  return { ...input, context };
}

/**
 * The setup of one run. Without an envelope, the run gets no tool and no
 * guide. The producer still turns backend tool results
 * (`{ "standard-ui": [messages] }`) into surfaces.
 *
 * An envelope with no components (`includeCatalog: false` on the client):
 *
 * - Markdown transport: no tool and no guide. The client reads the fences.
 * - Tool transport with an adapter: the adapter has its own catalog, so the
 *   run gets the render tool and the guide.
 * - Tool transport with a factory: there is no catalog to make the adapter
 *   from. The run gets no tool, and `onNoCatalog` is called.
 */
async function planRun(
  input: RunAgentInput,
  format: StandardUIV1 | GenerativeUIAdapterFactory,
  onNoCatalog: () => void,
) {
  const targetIds = new Set<string>();
  const surfaceTargets = new Map<string, string>();
  const envelope = readCopilotKitUIEnvelope(input.forwardedProps);
  const manifest = envelope && envelopeToManifest(envelope);
  const passThrough = {
    input,
    options: {},
    targetIds,
    surfaceTargets,
  } satisfies RunPlan;
  if (!manifest) return passThrough;
  if (!manifest.hasComponents) {
    if (manifest.transport === "markdown") return passThrough;
    if (typeof format === "function") {
      onNoCatalog();
      return passThrough;
    }
  }
  const adapter =
    typeof format === "function" ? await format(manifest) : format;
  const props = adapter["~standard-ui"];
  const catalog = { id: manifest.catalogId };
  // `syncData: "always"`: the client sends the values that the user set on
  // every run, so the agent always knows them.
  const create = (surfaceId: string) => ({
    target: surfaceTargets.get(surfaceId) ?? GENERATIVE_UI_CHAT_TARGET,
    catalog,
    options: { syncData: "always" as const },
  });
  const guide = [props.instructions?.(), manifest.instructions];

  if (manifest.transport === "markdown") {
    const isA2UI =
      normalLanguage(props.language) === normalLanguage(A2UI_MEDIA_TYPE);
    const opener = isA2UI ? A2UI_FENCE_NAME : `ui language="${props.language}"`;
    const fenceLine = `To show UI to the user, write it in a code fence that opens with the line \`\`\`${opener} and closes with the line \`\`\`. Each fence shows a new surface.`;
    // The markdown guide of the client (`manifest.instructions`) is for
    // ```a2ui fences, so another language does not get it.
    const markdownGuide = isA2UI
      ? [...guide, fenceLine]
      : [props.instructions?.(), fenceLine];
    return {
      input: withGuide(input, markdownGuide),
      options: {
        adapters: [adapter],
        // Every language reads ```ui language="...". A2UI also reads its
        // short fence. No other short name: the client knows only these.
        ...(isA2UI ? { fences: { [A2UI_FENCE_NAME]: props.language } } : {}),
        create,
      },
      targetIds,
      surfaceTargets,
    } satisfies RunPlan;
  }

  // A JSON language takes the whole args as the document. A text language
  // takes the text of one string arg.
  const field = props.outputSchema === undefined ? "ui" : undefined;
  const fullDefinition = renderToolDefinition({
    adapter,
    name: GENERATIVE_UI_RENDER_TOOL,
    field,
    edits: true,
  });
  const definition = {
    ...fullDefinition,
    parameters: topLevelSchema(fullDefinition.parameters),
  };
  const hasOtherTargets = manifest.targets.some(
    (target) => target.id !== GENERATIVE_UI_CHAT_TARGET,
  );
  guide.push(
    `Call ${GENERATIVE_UI_RENDER_TOOL} to show UI to the user. Omit surfaceId for a new surface. To edit a surface, reuse the top-level surfaceId from its tool result and the same component ids. Write surfaceId before the UI, after target if present.`,
  );
  let tool = definition;
  if (hasOtherTargets) {
    for (const target of manifest.targets) targetIds.add(target.id);
    tool = {
      ...definition,
      parameters: withTargetParameter(definition.parameters, manifest.targets),
    };
    guide.push(
      [
        `Write "target" first in the ${GENERATIVE_UI_RENDER_TOOL} arguments. The targets are:`,
        ...targetLines(manifest.targets),
      ].join("\n"),
    );
  }
  const tools = (input.tools ?? []).filter((t) => t.name !== tool.name);
  tools.push(tool);
  return {
    input: { ...withGuide(input, guide), tools },
    options: {
      renderTool: {
        adapter,
        name: GENERATIVE_UI_RENDER_TOOL,
        field,
        edits: true,
      },
      create,
    },
    targetIds,
    surfaceTargets,
  } satisfies RunPlan;
}

/**
 * What the producer gets for one agent event.
 *
 * @param replacement - What the producer sees in place of the agent event.
 *   `undefined`: the producer does not see it. The client always gets the
 *   agent event.
 * @param hidden - Events that only the producer sees, before the agent event.
 */
function feed(replacement: BaseEvent | undefined, hidden: BaseEvent[] = []) {
  return { hidden, replacement };
}

/** A `render_ui` call whose target the reader does not know yet. */
interface HeldCall {
  /** The `TOOL_CALL_START` of the call. */
  start: BaseEvent;
  /** The args text so far. */
  text: string;
}

/**
 * Reads the `target` at the start of the `render_ui` args before the
 * producer sees them. The producer makes the surface at `TOOL_CALL_START`,
 * so the reader holds the start and the args deltas of a call until the
 * target is complete. Then it records the target of the surface (the
 * surface id is the tool call id), and gives the producer the start and the
 * args without the target. When the args do not start with a target, the
 * producer gets them as they are, and the surface goes to `chat`.
 */
class TargetReader {
  private readonly held = new Map<string, HeldCall>();

  constructor(
    private readonly targetIds: ReadonlySet<string>,
    private readonly surfaceTargets: Map<string, string>,
  ) {}

  read(event: BaseEvent) {
    const toolCallId = stringField(event, "toolCallId") ?? "";
    switch (event.type) {
      case EventType.TOOL_CALL_START: {
        const name = stringField(event, "toolCallName");
        if (name !== GENERATIVE_UI_RENDER_TOOL) {
          return feed(event);
        }
        this.held.set(toolCallId, { start: event, text: "" });
        return feed(undefined);
      }
      case EventType.TOOL_CALL_ARGS:
        return this.args(event, toolCallId);
      case EventType.TOOL_CALL_END:
      case EventType.TOOL_CALL_RESULT:
        return feed(event, this.flush(toolCallId));
      case EventType.RUN_FINISHED:
      case EventType.RUN_ERROR: {
        const ids = [...this.held.keys()];
        const hidden = ids.flatMap((id) => this.flush(id));
        return feed(event, hidden);
      }
      default:
        return feed(event);
    }
  }

  private args(event: BaseEvent, toolCallId: string) {
    const call = this.held.get(toolCallId);
    if (call === undefined) return feed(event);
    const text = call.text + (stringField(event, "delta") ?? "");
    const match = TARGET_PREFIX.exec(text);
    if (match) {
      this.held.delete(toolCallId);
      const [prefix, target = ""] = match;
      if (this.targetIds.has(target)) {
        this.surfaceTargets.set(toolCallId, target);
      }
      const delta = `{${text.slice(prefix.length)}`;
      return feed({ ...event, delta }, [call.start]);
    }
    if (!mayStartWithTarget(text)) {
      this.held.delete(toolCallId);
      return feed({ ...event, delta: text }, [call.start]);
    }
    call.text = text;
    return feed(undefined);
  }

  /** The held start of a call, and its args text as it came. */
  private flush(toolCallId: string) {
    const call = this.held.get(toolCallId);
    this.held.delete(toolCallId);
    const events: BaseEvent[] = [];
    if (call === undefined) return events;
    events.push(call.start);
    if (call.text !== "") {
      events.push({
        type: EventType.TOOL_CALL_ARGS,
        toolCallId,
        delta: call.text,
      });
    }
    return events;
  }
}

/** The index of the message that made a surface, or -1. */
function sourceIndexOf(
  messages: readonly Message[],
  activity: ActivityMessage,
) {
  const { attribution } = activity.content;
  const toolCallId =
    isRecord(attribution) && typeof attribution.toolCallId === "string"
      ? attribution.toolCallId
      : undefined;
  if (toolCallId !== undefined) {
    const caller = messages.findIndex(
      (m) =>
        m.role === "assistant" &&
        (m.toolCalls ?? []).some((call) => call.id === toolCallId),
    );
    if (caller !== -1) return caller;
    const result = messages.findIndex(
      (m) => m.role === "tool" && m.toolCallId === toolCallId,
    );
    if (result !== -1) return result;
  }
  const surfaceId = surfaceIdOf(activity.id);
  return messages.findIndex((m) => m.id === surfaceId);
}

/**
 * The snapshot with the stored activities of the thread that it does not
 * hold. Each one goes right after the message that made it, else at the end.
 */
function withActivities(
  event: MessagesSnapshotEvent,
  encoder: ActivityEncoder,
) {
  const known = new Set(event.messages.map((m) => m.id));
  const activities = encoder.activityMessages();
  const missing = activities.filter((m) => !known.has(m.id));
  if (missing.length === 0) return event;
  const after = new Map<number, Message[]>();
  for (const activity of missing) {
    const index = sourceIndexOf(event.messages, activity);
    const list = after.get(index) ?? [];
    list.push(activity);
    after.set(index, list);
  }
  const messages = event.messages.flatMap((m, index) => [
    m,
    ...(after.get(index) ?? []),
  ]);
  return { ...event, messages: [...messages, ...(after.get(-1) ?? [])] };
}

/**
 * @experimental Shows generative UI as Standard UI surfaces. The client gets
 * Standard UI core documents as `standard-ui` activities, whatever language
 * the agent writes.
 *
 * Each run reads the generative UI envelope of the client
 * (`forwardedProps.copilotkit.ui`):
 *
 * - Tool transport: the agent gets the `render_ui` tool and a guide. An
 *   optional surfaceId edits an existing surface. When the app has targets other than `chat`,
 *   the first arg is `target`.
 * - Markdown transport: the agent writes the UI in a code fence. Every
 *   language uses ```` ```ui language="<language>" ````, where the language
 *   is the media type of the adapter, for example
 *   ```` ```ui language="text/vnd.openui-lang;version=1.0" ````. A2UI 1.0
 *   also uses ```` ```a2ui ````, and the guide names that one.
 * - Every run: a backend tool result `{ "standard-ui": [messages] }` shows
 *   its messages.
 *
 * The surfaces of a thread stay in `threads`, so a `MESSAGES_SNAPSHOT` of a
 * later run gets them too.
 *
 * @param options - The format, the agent id and the thread store.
 *
 * @example
 * ```ts
 * const threads = new StandardUIThreads();
 * agent.use(
 *   new CopilotKitStandardUIMiddleware({
 *     format: a2uiFromCatalog(),
 *     agentId: "default",
 *     threads,
 *   }),
 * );
 * ```
 */
export class CopilotKitStandardUIMiddleware extends StandardUIMiddleware {
  private readonly format: StandardUIV1 | GenerativeUIAdapterFactory;
  private readonly agentId: string;
  // Not `threads`: the base class has a private field of that name.
  private readonly threadStore: StandardUIThreads;
  private readonly logger: { warn(message: string): void };

  constructor(options: CopilotKitStandardUIMiddlewareOptions) {
    super();
    this.format = options.format;
    this.agentId = options.agentId;
    this.threadStore = options.threads;
    this.logger = options.logger ?? consoleLogger;
  }

  /** Warns once for each agent of the thread store. */
  private warnNoCatalog() {
    // A destructuring default, not `??`: this package is not strict, so
    // the lint gate counts every nullish check.
    const [warned = new Set<string>()] = [warnedAgents.get(this.threadStore)];
    warnedAgents.set(this.threadStore, warned);
    if (warned.has(this.agentId)) return;
    warned.add(this.agentId);
    this.logger.warn(noCatalogWarning(this.agentId));
  }

  /** The encoder of a thread of this agent, from the runtime store. */
  override encoder(threadId: string) {
    return this.threadStore.encoder(this.agentId, threadId);
  }

  override run(input: RunAgentInput, next: AbstractAgent) {
    const encoder = this.encoder(input.threadId);
    encoder.read(input);
    return defer(() =>
      planRun(input, this.format, () => this.warnNoCatalog()),
    ).pipe(concatMap((plan) => this.runPlan(plan, encoder, next)));
  }

  private runPlan(
    plan: RunPlan,
    encoder: ActivityEncoder,
    next: AbstractAgent,
  ) {
    const producer = new StandardUIProducer({ ...plan.options, encoder });
    const reader =
      plan.targetIds.size > 0
        ? new TargetReader(plan.targetIds, plan.surfaceTargets)
        : undefined;

    const transform = async (agentEvent: BaseEvent) => {
      const event = isMessagesSnapshot(agentEvent)
        ? withActivities(agentEvent, encoder)
        : agentEvent;
      const { hidden, replacement } = reader?.read(event) ?? feed(event);
      const out: BaseEvent[] = [];
      for (const extra of hidden) {
        // One at a time: the events must stay in order.
        const produced = await producer.transform(extra);
        out.push(...produced.filter((e) => e !== extra));
      }
      if (replacement === undefined) return [...out, event];
      const produced = await producer.transform(replacement);
      return [...out, ...produced.map((e) => (e === replacement ? event : e))];
    };

    return new Observable<BaseEvent>((subscriber) => {
      // `transform` is async: a chain keeps the events in order.
      let chain = Promise.resolve();
      const after = (step: () => Promise<void> | void) => {
        chain = chain
          .then(step)
          .catch((error: unknown) => subscriber.error(error));
      };
      const subscription = this.runNext(plan.input, next).subscribe({
        next: (event) =>
          after(async () => {
            for (const out of await transform(event)) subscriber.next(out);
          }),
        error: (error: unknown) => after(() => subscriber.error(error)),
        complete: () => after(() => subscriber.complete()),
      });
      return () => subscription.unsubscribe();
    });
  }
}
