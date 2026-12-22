import { EventType, Middleware } from "@ag-ui/client";
import type {
  AbstractAgent,
  BaseEvent,
  Message,
  RunAgentInput,
  AGUIEventOf,
  ToolMessage,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import {
  A2UI_VERSION,
  GENERATIVE_UI_ACTIVITY_TYPE,
  GENERATIVE_UI_CONTEXT_DESCRIPTION,
  GENERATIVE_UI_FUNCTION_CALL_ACTIVITY_TYPE,
  GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
  GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
  GENERATIVE_UI_RENDER_TOOL,
  RenderUIArgsStream,
  buildGenerativeUIMarkdownGuidelines,
  buildGenerativeUIPrompt,
  defaultGenerativeUIPromptSpec,
  envelopeToManifest,
  generativeUIFunctionCallMessageId,
  generativeUIGuideFeatures,
  generativeUISurfaceMessageId,
  getOperationKind,
  getOperationSurfaceId,
  randomUUID,
  readCopilotKitUIEnvelope,
  renderGenerativeUISchema,
  validateOperation,
} from "@copilotkit/shared";
import type {
  A2UIOperation,
  GenerativeUIFunctionCallContent,
  GenerativeUIManifest,
  GenerativeUIRejectedOperation,
  GenerativeUISurfaceContent,
} from "@copilotkit/shared";
import { isRecord } from "@copilotkit/shared/generative-ui";

type EventWithState = { event: BaseEvent; messages: Message[] };
type JsonPatchOperation = {
  op: "add" | "replace";
  path: string;
  value: unknown;
};

interface RenderCallState {
  stream: RenderUIArgsStream;
  target?: string;
  buffered: Array<Record<string, unknown> | null>;
  nextIndex: number;
  /** Accepted surface operations. */
  applied: number;
  /** Accepted `callRendererFunction` operations. */
  calls: number;
  rejected: GenerativeUIRejectedOperation[];
  touched: Set<string>;
  finished: boolean;
}

type EnvelopeManifest = ReturnType<typeof envelopeToManifest>;

/** Narrows an event of the stream to one event type. */
function isEventOf<T extends EventType>(
  event: BaseEvent,
  type: T,
): event is AGUIEventOf<T> & BaseEvent {
  return event.type === type;
}

/**
 * The input of a markdown run, with the two context entries that the client
 * sent before CopilotKit 2.0: the ```a2ui fence guide and the component
 * schema. The guide is the `instructions` of the envelope, or the default
 * guide for the components and functions of the catalog. Entries with the
 * same descriptions are replaced, so the model gets each one once.
 */
function withMarkdownGuide(input: RunAgentInput, manifest: EnvelopeManifest) {
  const {
    instructions: guide = buildGenerativeUIMarkdownGuidelines(
      generativeUIGuideFeatures(manifest),
    ),
  } = manifest;
  const schema = renderGenerativeUISchema(
    manifest,
    defaultGenerativeUIPromptSpec().schema.markdown,
  );
  const { context: clientContext = [] } = input;
  const context = clientContext.filter(
    (c) =>
      c.description !== GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION &&
      c.description !== GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
  );
  context.push(
    {
      description: GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
      value: guide,
    },
    {
      description: GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
      value: schema,
    },
  );
  return { ...input, context };
}

/**
 * One A2UI v1.0 operation, as the render_ui tool declares it. It names the
 * operation keys: with a bare `{ type: "object" }`, some models (Gemini) drop
 * the key and write its fields at the top level.
 */
const OPERATION_SCHEMA = {
  type: "object",
  properties: {
    version: { type: "string", enum: [A2UI_VERSION] },
    createSurface: { type: "object" },
    updateComponents: { type: "object" },
    updateDataModel: { type: "object" },
    deleteSurface: { type: "object" },
    callRendererFunction: { type: "object" },
  },
  required: ["version"],
};

function prepareInput(input: RunAgentInput, manifest: GenerativeUIManifest) {
  const { tools: clientTools = [], context: clientContext = [] } = input;
  const tools = clientTools.filter((t) => t.name !== GENERATIVE_UI_RENDER_TOOL);
  tools.push({
    name: GENERATIVE_UI_RENDER_TOOL,
    description:
      "Render or update generative UI surfaces, or call app functions, with A2UI v1.0 operations. Follow the generative UI guide in context.",
    parameters: {
      type: "object",
      properties: {
        target: {
          type: "string",
          enum: manifest.targets.map((t) => t.id),
          description:
            'Where the surface is shown: "chat" or a named inline target.',
        },
        operations: {
          type: "array",
          description:
            "A2UI v1.0 operations, applied in order. Each one has the version and exactly one operation key.",
          items: OPERATION_SCHEMA,
        },
      },
      required: ["target", "operations"],
    },
  });
  const context = clientContext.filter(
    (c) => c.description !== GENERATIVE_UI_CONTEXT_DESCRIPTION,
  );
  context.push({
    description: GENERATIVE_UI_CONTEXT_DESCRIPTION,
    value: buildGenerativeUIPrompt(manifest),
  });
  return { ...input, tools, context };
}

/**
 * Experimental. Passes plain A2UI v1.0 through to a client that draws it
 * with its own renderer (`generativeUI.renderer`). It reads the generative
 * UI envelope of the run (`forwardedProps.copilotkit.ui`):
 *
 * - **"tool" transport:** the agent gets the `render_ui` tool and its guide.
 *   Each complete operation in the streamed arguments is validated against
 *   the catalog of the envelope and sent at once:
 *   - `ACTIVITY_SNAPSHOT` for a new surface, `ACTIVITY_DELTA` for every
 *     further operation on it (activity type `generative-ui-surface`).
 *   - One `ACTIVITY_SNAPSHOT` of type `generative-ui-function-call` for each
 *     `callRendererFunction`. The client runs the function.
 *   - A `TOOL_CALL_RESULT` for each `render_ui` call that the agent did not
 *     answer, before `RUN_FINISHED`.
 * - **"markdown" transport:** the model writes ```a2ui fences, which the
 *   client parses. When the client asks for context
 *   (`copilotkit_contextSent`), the agent gets the fence guide and the
 *   component schema as context entries.
 * - **No envelope, or a "tool" envelope with no component schemas:** the run
 *   passes through unchanged.
 *
 * The runtime adds it to the runs that have `copilotkit_renderer: "a2ui"`
 * in the envelope.
 *
 * @example
 * ```ts
 * agent.use(new A2UIPassThroughMiddleware());
 * ```
 */
export class A2UIPassThroughMiddleware extends Middleware {
  run(input: RunAgentInput, next: AbstractAgent): Observable<BaseEvent> {
    const envelope = readCopilotKitUIEnvelope(input.forwardedProps);
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- the package compiles without strictNullChecks, so the type leaves out undefined
    if (envelope === undefined) return this.runNext(input, next);
    const manifest = envelopeToManifest(envelope);
    if (manifest.transport === "markdown") {
      const runInput = manifest.contextSent
        ? withMarkdownGuide(input, manifest)
        : input;
      return this.runNext(runInput, next);
    }
    if (!manifest.hasComponents) return this.runNext(input, next);
    return processStream(
      this.runNextWithState(prepareInput(input, manifest), next),
      manifest,
    );
  }
}

/**
 * The first time a render_ui call touches an existing surface, mark it
 * streaming and clear its rejection list: earlier calls' rejections were
 * already reported to the model in their own tool results, and a repaired
 * surface must not keep showing them. A surface created by this call starts
 * with an empty list in its snapshot.
 */
function beginSurfaceUpdate(
  state: RenderCallState,
  surfaceId: string,
): JsonPatchOperation[] {
  if (state.touched.has(surfaceId)) return [];
  state.touched.add(surfaceId);
  return [
    { op: "replace", path: "/status", value: "streaming" },
    { op: "replace", path: "/rejected", value: [] },
  ];
}

function processStream(
  source: Observable<EventWithState>,
  manifest: GenerativeUIManifest,
) {
  return new Observable<BaseEvent>((subscriber) => {
    const entries = Object.entries(manifest.surfaces);
    // Only live surfaces take updates. A surface that the client deleted, or
    // that was never created, has a `status`.
    const surfaces = new Map<string, string>(
      entries.filter(([, s]) => !s.status).map(([id, s]) => [id, s.target]),
    );
    // A surface id is unique for the life of the page. Keep the ids that were
    // created, also after deleteSurface (in this run or an earlier one), so a
    // second createSurface is rejected. A failed create can be sent again.
    const createdSurfaces = new Set(
      entries.filter(([, s]) => s.status !== "failed").map(([id]) => id),
    );
    // The targets that limit their components, by target id.
    const targetComponents = new Map(
      manifest.targets
        .filter((t) => t.components !== undefined)
        .map((t) => [t.id, new Set(t.components)]),
    );
    const functionCallIds = new Set<string>();
    const calls = new Map<string, RenderCallState>();
    // RUN_FINISHED waits here (at most one) until the tool results are sent.
    const heldFinish: EventWithState[] = [];

    const emit = (event: BaseEvent) => subscriber.next(event);
    const patch = (surfaceId: string, ops: JsonPatchOperation[]) =>
      emit({
        type: EventType.ACTIVITY_DELTA,
        messageId: generativeUISurfaceMessageId(surfaceId),
        activityType: GENERATIVE_UI_ACTIVITY_TYPE,
        patch: ops,
      });

    const processOperation = (
      state: RenderCallState,
      op: Record<string, unknown> | null,
    ) => {
      const index = state.nextIndex++;
      const reject = (reason: string, surfaceId?: string) => {
        const entry = { index, reason };
        state.rejected.push(entry);
        if (surfaceId && surfaces.has(surfaceId)) {
          patch(surfaceId, [
            ...beginSurfaceUpdate(state, surfaceId),
            { op: "add", path: "/rejected/-", value: entry },
          ]);
        }
      };
      if (op === null) return reject("operation is not valid JSON");
      let surfaceId: string | undefined;
      try {
        surfaceId = getOperationSurfaceId(op);
        applyOperation(
          state,
          withCatalogId(withVersion(op)),
          surfaceId,
          reject,
        );
      } catch (error) {
        // Never let one bad operation take down the run: report it to the
        // model through the tool result instead.
        reject(
          `operation could not be processed: ${error instanceof Error ? error.message : String(error)}`,
          surfaceId,
        );
      }
    };

    /**
     * render_ui takes A2UI v1.0 only, so an operation without a version is a
     * v1.0 operation. Models often leave the version out. Any other version
     * stays as written, and validation rejects it.
     */
    const withVersion = (op: Record<string, unknown>) =>
      op.version === undefined ? { ...op, version: A2UI_VERSION } : op;

    /**
     * The model does not have to name the catalog. A createSurface keeps a
     * catalogId that the envelope lists, and gets the catalog id of the run
     * for any other value. The whole operation, with its inline components
     * and data model, stays in the snapshot.
     */
    const catalogIds = manifest.catalogIds ?? [manifest.catalogId];
    const withCatalogId = (op: Record<string, unknown>) => {
      const create = op.createSurface;
      if (!isRecord(create)) return op;
      const isListedCatalog =
        typeof create.catalogId === "string" &&
        catalogIds.includes(create.catalogId);
      const catalogId = isListedCatalog ? create.catalogId : manifest.catalogId;
      return { ...op, createSurface: { ...create, catalogId } };
    };

    /**
     * The components that the target of the surface takes. A createSurface
     * goes to the target of the render_ui call. Every other operation goes to
     * the target that the surface was created on.
     */
    const allowedComponentsFor = (
      state: RenderCallState,
      op: Record<string, unknown>,
      surfaceId: string | undefined,
    ) => {
      const target =
        getOperationKind(op) === "createSurface"
          ? state.target
          : surfaces.get(surfaceId);
      return targetComponents.has(target)
        ? { target, names: targetComponents.get(target) }
        : undefined;
    };

    const applyOperation = (
      state: RenderCallState,
      op: Record<string, unknown>,
      surfaceId: string | undefined,
      reject: (reason: string, surfaceId?: string) => void,
    ) => {
      const validation = validateOperation(op, {
        manifest,
        knownSurfaces: new Set(surfaces.keys()),
        createdSurfaces,
        functions: manifest.functions,
        allowedComponents: allowedComponentsFor(state, op, surfaceId),
      });
      // `in` (not `!ok`): runtime is compiled non-strict, where `!ok` does
      // not narrow the discriminated union.
      if ("reason" in validation) return reject(validation.reason, surfaceId);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validateOperation checked the shape of the operation
      const accepted = op as A2UIOperation;
      if ("callRendererFunction" in accepted) {
        return callRendererFunction(
          state,
          accepted.callRendererFunction,
          reject,
        );
      }
      if ("createSurface" in accepted) {
        return createSurface(state, surfaceId, accepted, reject);
      }
      patch(surfaceId, [
        ...beginSurfaceUpdate(state, surfaceId),
        { op: "add", path: "/operations/-", value: accepted },
      ]);
      if ("deleteSurface" in accepted) surfaces.delete(surfaceId);
      state.applied++;
    };

    const createSurface = (
      state: RenderCallState,
      surfaceId: string,
      op: A2UIOperation,
      reject: (reason: string) => void,
    ) => {
      const { target } = state;
      if (target === undefined) {
        return reject("render_ui was called without a target");
      }
      if (!manifest.targets.some((t) => t.id === target)) {
        return reject(`target "${target}" is not mounted`);
      }
      surfaces.set(surfaceId, target);
      createdSurfaces.add(surfaceId);
      const content: GenerativeUISurfaceContent = {
        surfaceId,
        target,
        catalogId:
          ("createSurface" in op && op.createSurface.catalogId) ||
          manifest.catalogId,
        operations: [op],
        status: "streaming",
        rejected: [],
      };
      emit({
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: generativeUISurfaceMessageId(surfaceId),
        activityType: GENERATIVE_UI_ACTIVITY_TYPE,
        content,
        replace: true,
      });
      state.touched.add(surfaceId);
      state.applied++;
    };

    /**
     * Sends one function call to the client, which runs it. A function call
     * needs no target and no surface. Each `functionCallId` runs once.
     */
    const callRendererFunction = (
      state: RenderCallState,
      content: GenerativeUIFunctionCallContent,
      reject: (reason: string) => void,
    ) => {
      const { functionCallId } = content;
      if (functionCallIds.has(functionCallId)) {
        return reject(
          `functionCallId "${functionCallId}" was used before; use a new functionCallId`,
        );
      }
      functionCallIds.add(functionCallId);
      emit({
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: generativeUIFunctionCallMessageId(functionCallId),
        activityType: GENERATIVE_UI_FUNCTION_CALL_ACTIVITY_TYPE,
        content: {
          functionCallId,
          callFunction: content.callFunction,
        } satisfies GenerativeUIFunctionCallContent,
        replace: true,
      });
      state.calls++;
    };

    /** Same buffering rule as streamed ops: hold them until the target is known. */
    const acceptOperation = (
      state: RenderCallState,
      op: Record<string, unknown> | null,
    ) => {
      if (state.target === undefined) state.buffered.push(op);
      else processOperation(state, op);
    };

    /**
     * The streaming parser found no operations at all. Models sometimes send
     * `operations` as a JSON-encoded string; recover those from the complete
     * arguments. Anything still unusable leaves the call with zero operations,
     * which the tool result reports as an error.
     */
    const recoverOperations = (state: RenderCallState) => {
      let args: unknown;
      try {
        args = JSON.parse(state.stream.text);
      } catch {
        return;
      }
      if (!isRecord(args)) return;
      if (state.target === undefined && typeof args.target === "string") {
        state.target = args.target;
      }
      let operations = args.operations;
      if (typeof operations === "string") {
        try {
          operations = JSON.parse(operations);
        } catch {
          return;
        }
      }
      if (!Array.isArray(operations)) return;
      for (const op of operations)
        acceptOperation(state, isRecord(op) ? op : null);
    };

    const finishCall = (state: RenderCallState) => {
      if (state.finished) return;
      state.finished = true;
      if (state.nextIndex === 0 && state.buffered.length === 0)
        recoverOperations(state);
      if (state.target === undefined) {
        // A function call needs no target, so it still runs. Every other
        // operation is rejected.
        const buffered = state.buffered;
        state.buffered = [];
        for (const op of buffered) {
          if (getOperationKind(op) === "callRendererFunction") {
            processOperation(state, op);
            continue;
          }
          state.rejected.push({
            index: state.nextIndex++,
            reason: "render_ui was called without a target",
          });
        }
      }
      if (state.stream.hasIncompleteOperation) {
        // The arguments ended inside an element (for example the model hit its
        // output limit): report it instead of silently dropping it.
        state.rejected.push({
          index: state.nextIndex++,
          reason: "operation was truncated",
        });
      }
      for (const id of state.touched) {
        patch(id, [{ op: "replace", path: "/status", value: "ready" }]);
      }
    };

    const flushFinish = () => {
      for (const held of heldFinish.splice(0)) emit(held.event);
    };

    const handleEvent = ({ event, messages }: EventWithState) => {
      flushFinish();
      if (event.type === EventType.RUN_FINISHED) {
        heldFinish.push({ event, messages });
        return;
      }
      emit(event);
      if (isEventOf(event, EventType.TOOL_CALL_START)) {
        if (event.toolCallName === GENERATIVE_UI_RENDER_TOOL) {
          calls.set(event.toolCallId, {
            stream: new RenderUIArgsStream(),
            buffered: [],
            nextIndex: 0,
            applied: 0,
            calls: 0,
            rejected: [],
            touched: new Set(),
            finished: false,
          });
        }
      } else if (isEventOf(event, EventType.TOOL_CALL_ARGS)) {
        if (!calls.has(event.toolCallId)) return;
        const state = calls.get(event.toolCallId);
        if (state.finished) return;
        const { target, newOperations } = state.stream.push(event.delta);
        if (target !== undefined && state.target === undefined) {
          state.target = target;
          const buffered = state.buffered;
          state.buffered = [];
          for (const op of buffered) processOperation(state, op);
        }
        for (const op of newOperations) acceptOperation(state, op);
      } else if (isEventOf(event, EventType.TOOL_CALL_END)) {
        if (calls.has(event.toolCallId))
          finishCall(calls.get(event.toolCallId));
      }
    };

    const completeRun = () => {
      for (const state of calls.values()) finishCall(state);
      for (const held of heldFinish.splice(0)) {
        const answered = new Set(
          held.messages
            .filter((m): m is ToolMessage => m.role === "tool")
            .map((m) => m.toolCallId),
        );
        for (const [toolCallId, state] of calls) {
          if (answered.has(toolCallId)) continue;
          const nothingParsed =
            state.applied === 0 &&
            state.calls === 0 &&
            state.rejected.length === 0;
          // `applied` counts the surface operations, `calls` the function calls.
          emit({
            type: EventType.TOOL_CALL_RESULT,
            messageId: randomUUID(),
            toolCallId,
            content: JSON.stringify(
              nothingParsed
                ? {
                    status: "error",
                    applied: 0,
                    calls: 0,
                    rejected: [],
                    reason:
                      "operations must be a JSON array of A2UI operation objects; nothing was rendered",
                  }
                : {
                    status: "rendered",
                    applied: state.applied,
                    calls: state.calls,
                    rejected: state.rejected,
                  },
            ),
          });
        }
        emit(held.event);
      }
      subscriber.complete();
    };

    let failed = false;
    const subscription = source.subscribe({
      next: (item) => {
        if (failed) return;
        try {
          handleEvent(item);
        } catch (error) {
          // Anything unexpected must reach the consumer as an error instead of
          // escaping this callback, where RxJS would rethrow it asynchronously
          // as an uncaught exception.
          failed = true;
          subscriber.error(error);
        }
      },
      error: (error) => {
        flushFinish();
        subscriber.error(error);
      },
      complete: () => {
        if (failed) return;
        try {
          completeRun();
        } catch (error) {
          failed = true;
          subscriber.error(error);
        }
      },
    });
    return () => subscription.unsubscribe();
  });
}
