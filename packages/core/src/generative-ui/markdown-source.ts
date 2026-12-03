import type { ChildRef } from "@copilotkit/shared";
import type { Message } from "@ag-ui/client";
import {
  A2UI_FENCE_LANGUAGE,
  extractFenceOperations,
  flattenInformationalCards,
  getMarkdownOperationSurfaceId,
  prepareSurfaceOperations,
  segmentSurfaceProse,
  splitA2UIMarkdown,
} from "../a2ui-markdown";
import type { A2UIMarkdownOperation, ChildIdsOf } from "../a2ui-markdown";
import {
  A2UI_VERSION,
  GENERATIVE_UI_CHAT_TARGET,
  GENERATIVE_UI_ROOT_ID,
  getOperationKind,
  validateOperation,
  childIdsAtRefs,
  cloneValue,
  collectChildRefs,
  hasBoundChildRef,
} from "@copilotkit/shared";
import type {
  A2UIOperation,
  GenerativeUIFunctionManifest,
  GenerativeUIManifest,
  GenerativeUIRejectedOperation,
  GenerativeUISurfaceContent,
  ValidateOperationOptions,
} from "@copilotkit/shared";
import { A2UI_FORMAT_ID, catalogIdsOf } from "@copilotkit/shared/generative-ui";
import type {
  GenerativeUI,
  GenerativeUIFormat,
} from "@copilotkit/shared/generative-ui";
import { toJsonSchema } from "@copilotkit/shared/generative-ui";
import { builtInFunctionManifests } from "./manifest";
import type { GenerativeUISurfaceManager } from "./surface-manager";
import { hasOwnKey, isRecord } from "@copilotkit/shared/generative-ui";

/** What renders in place of one ```a2ui fence, in order. */
export type MarkdownFenceBlock =
  | { kind: "markdown"; markdown: string }
  | { kind: "surface"; surfaceId: string };

/** The part of a generative UI that the markdown source reads. */
type MarkdownSourceUI = Pick<GenerativeUI, "id" | "manifestComponents">;

export interface BuildMarkdownSurfacesOptions {
  ui: MarkdownSourceUI;
  /** The declared functions. A `functionCall` must name one of them. */
  functions: Record<string, GenerativeUIFunctionManifest>;
  /**
   * The last message can still grow. Then an open fence in it is still
   * streaming: its last, unfinished operation is left out, and the surface
   * it creates has the status "streaming". Else an open fence is final.
   */
  running: boolean;
  /**
   * The results of the earlier builds of the same thread. A build then
   * parses only the fences that changed, and builds only the surfaces whose
   * operations changed. Left out, everything is built again.
   */
  cache?: MarkdownBuildCache;
  /**
   * The format that the model writes its fences in. Left out, or
   * `a2ui()`, the fences are ```a2ui fences of A2UI 1.0 operations. With
   * another format, only the fences of `format.fence` make surfaces, and
   * the format translates each one into A2UI 1.0 operations. A format with
   * no `fence` makes no surfaces.
   *
   * @experimental
   * @example
   * ```ts
   * buildMarkdownSurfaces(messages, {
   *   ui,
   *   functions: {},
   *   running: false,
   *   format: jsonRender(),
   * });
   * ```
   */
  format?: GenerativeUIFormat;
}

/**
 * Values by key, from the latest build. A value that a build does not use
 * is dropped at the end of that build, so the cache does not grow.
 */
class BuildMemo<V> {
  private previous = new Map<string, V>();
  private current = new Map<string, V>();

  /**
   * The value of `key`. It is computed when no earlier value is there, or
   * when `isFresh` says that the earlier value is out of date.
   */
  get(
    key: string,
    compute: () => V,
    isFresh: (value: V) => boolean = () => true,
  ) {
    let value = this.current.get(key) ?? this.previous.get(key);
    if (value === undefined || !isFresh(value)) value = compute();
    this.current.set(key, value);
    return value;
  }

  endBuild() {
    this.previous = this.current;
    this.current = new Map();
  }
}

/** The surfaces that one draft gives, and the operations it was built from. */
interface BuiltDraft {
  operations: A2UIMarkdownOperation[];
  rejected: GenerativeUIRejectedOperation[];
  target: string;
  streaming: boolean;
  parts: SurfacePart[];
  contents: GenerativeUISurfaceContent[];
}

/** The results of the builds of one thread. See `BuildMarkdownSurfacesOptions.cache`. */
export class MarkdownBuildCache {
  readonly segments = new BuildMemo<ReturnType<typeof splitA2UIMarkdown>>();
  readonly fences = new BuildMemo<{
    operations: A2UIMarkdownOperation[];
    functionCalls: A2UIMarkdownOperation[];
    /** The items that the format translator did not translate. */
    rejected: GenerativeUIRejectedOperation[];
  }>();
  readonly drafts = new BuildMemo<BuiltDraft>();
  /** The copies of an operation for other surface ids, by operation. */
  readonly readdressed = new WeakMap<
    object,
    Map<string, A2UIMarkdownOperation>
  >();

  endBuild() {
    this.segments.endBuild();
    this.fences.endBuild();
    this.drafts.endBuild();
  }
}

/** True when both lists hold the same objects in the same order. */
function sameItems<T>(a: readonly T[], b: readonly T[]) {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/** One surface, collected from the fences of all messages. */
interface SurfaceDraft {
  surfaceId: string;
  target: string;
  operations: A2UIMarkdownOperation[];
  /**
   * The items of its fences that the format translator rejected, with
   * their position in the outputs of the fence. Empty for ```a2ui fences.
   */
  rejected: GenerativeUIRejectedOperation[];
  /** The fence that created the surface is still streaming. */
  streaming: boolean;
}

/** The surface content, or one surface of it after the prose lift. */
type SurfacePart =
  | { kind: "markdown"; markdown: string }
  | {
      kind: "surface";
      surfaceId: string;
      operations: A2UIMarkdownOperation[];
    };

function isString(value: unknown): value is string {
  return typeof value === "string";
}

/** The key of one fence of one message. */
export function fenceKey(messageId: string, fenceIndex: number) {
  return `${messageId}:${fenceIndex}`;
}

/** One `callRendererFunction` line of a fence, in the order of the fences. */
export interface MarkdownFunctionCall {
  messageId: string;
  fenceIndex: number;
  /** The operation as the model wrote it. It is not validated yet. */
  operation: A2UIMarkdownOperation;
}

/**
 * The operations of a fence body. While the fence streams, the last object
 * can be unfinished. Of an unfinished updateComponents or createSurface, the
 * components that are complete render at once (a createSurface also keeps
 * its data model when all of it arrived). Any other unfinished object is
 * left out, because a part of a data model value can still change. A final
 * fence keeps what can be saved from an unfinished object.
 */
function fenceOperations(text: string, isStreaming: boolean) {
  const parsed = extractFenceOperations(text);
  if (!isStreaming || parsed.partialObject === null) return parsed.operations;
  // The unfinished object is always the end of the text.
  const complete = extractFenceOperations(
    text.slice(0, text.length - parsed.partialObject.length),
  ).operations;
  const partial =
    parsed.operations.length > complete.length
      ? parsed.operations[parsed.operations.length - 1]
      : undefined;
  const canRenderPartial =
    partial !== undefined &&
    (isRecord(partial.updateComponents) || isRecord(partial.createSurface));
  return canRenderPartial ? [...complete, partial] : complete;
}

const TRUNCATED_FENCE_REASON = "the fence ended inside an unfinished item";

/**
 * The operations of a fence of a translated format. A new translator reads
 * the whole body. While the fence streams, `end()` is not called, so the
 * translator holds back an unfinished last item. A final fence calls
 * `end()`, so an unfinished last item is translated or rejected.
 *
 * A rejected item keeps its position in the outputs of the fence as its
 * index.
 */
function translateFence(
  format: GenerativeUIFormat,
  text: string,
  context: {
    manifest: GenerativeUIManifest;
    fallbackSurfaceId: string;
    isStreaming: boolean;
  },
) {
  const { manifest, fallbackSurfaceId, isStreaming } = context;
  const translator = format.createTranslator({
    transport: "markdown",
    manifest,
    fallbackSurfaceId,
  });
  const outputs = [...translator.push(text).outputs];
  let truncated = false;
  if (!isStreaming) {
    const end = translator.end();
    outputs.push(...end.outputs);
    truncated = end.truncated;
  }
  const operations: A2UIMarkdownOperation[] = [];
  const rejected: GenerativeUIRejectedOperation[] = [];
  outputs.forEach((output, index) => {
    if ("operation" in output) operations.push(output.operation);
    else rejected.push({ index, reason: output.rejected });
  });
  if (truncated) {
    rejected.push({ index: outputs.length, reason: TRUNCATED_FENCE_REASON });
  }
  return { operations, rejected };
}

/**
 * The manifest that a format translator reads: the catalog, the built-in
 * functions and the declared functions, like the manifest of a run. The
 * markdown source does not know the mounted targets and the surfaces of the
 * run, so both are empty.
 */
function translatorManifest(options: BuildMarkdownSurfacesOptions) {
  const { ui, functions } = options;
  const manifest: GenerativeUIManifest = {
    catalogId: ui.id,
    catalogIds: catalogIdsOf(ui),
    components: ui.manifestComponents,
    // A declared function replaces the built-in function of the same name.
    functions: { ...builtInFunctionManifests(), ...functions },
    targets: [],
    surfaces: {},
  };
  return manifest;
}

/**
 * A cache key for `text` read in the format `formatId`, so that a build
 * with another format does not reuse the result.
 */
function formatKey(formatId: string, text: string) {
  return `${formatId}\n${text}`;
}

/**
 * An inline createSurface becomes a createSurface with only its surfaceId
 * and catalog, then an updateDataModel for its data model, then an
 * updateComponents for its components. The prose lift and the split per
 * component read only updateComponents, so they then work for an inline
 * surface too. A createSurface with a data model or components of a wrong
 * shape does not change, so that validation rejects it with the reason.
 */
function expandInlineCreate(operations: A2UIMarkdownOperation[]) {
  return operations.flatMap((op) => {
    const create = op.createSurface;
    if (!isRecord(create)) return [op];
    const { dataModel, components, ...rest } = create;
    const hasData = isRecord(dataModel);
    const hasComponents = Array.isArray(components) && components.length > 0;
    const isWellFormed =
      (dataModel === undefined || hasData) &&
      (components === undefined || hasComponents);
    if (!isWellFormed || (!hasData && !hasComponents)) return [op];
    const { surfaceId } = create;
    const expanded: A2UIMarkdownOperation[] = [{ ...op, createSurface: rest }];
    if (hasData) {
      expanded.push({
        version: op.version,
        updateDataModel: { surfaceId, path: "/", value: dataModel },
      });
    }
    if (hasComponents) {
      expanded.push({
        version: op.version,
        updateComponents: { surfaceId, components },
      });
    }
    return expanded;
  });
}

/**
 * Each updateComponents becomes one operation per component, in order. The
 * complete components of a streaming line then give the same first
 * operations as the finished line, so the operation list only grows and the
 * manager never has to start the surface again.
 */
function splitComponentUpdates(operations: A2UIMarkdownOperation[]) {
  return operations.flatMap((op) => {
    const update = op.updateComponents;
    if (!isRecord(update) || !Array.isArray(update.components)) return [op];
    if (update.components.length <= 1) return [op];
    return update.components.map((component) => ({
      ...op,
      updateComponents: { ...update, components: [component] },
    }));
  });
}

/** createSurface first, the other operations after it in their order. */
function createSurfaceFirst(operations: A2UIMarkdownOperation[]) {
  const creates = operations.filter((op) => isRecord(op.createSurface));
  const others = operations.filter((op) => !isRecord(op.createSurface));
  return [...creates, ...others];
}

/** True when the component of `name` has the prop `prop`. */
function hasProp(ui: MarkdownSourceUI, name: string, prop: string) {
  const properties = ui.manifestComponents[name]?.props.properties;
  return isRecord(properties) && hasOwnKey(properties, prop);
}

const childRefCache = new WeakMap<object, readonly ChildRef[]>();

/** The ids in a slot value: an id, a list of ids, or a template. */
function slotIds(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter(isString);
  return isRecord(value) && isString(value.componentId)
    ? [value.componentId]
    : [];
}

/**
 * A reader of the ids a component renders beyond `child` and `children`:
 * its declared slots (the `trigger` and `content` of a Modal) and its typed
 * child references (the `child` of each entry of `tabs`), from its catalog
 * entry. The prose lift follows these ids like `children`, so a panel is
 * never cut off from its Tabs. A reference that is bound to the data
 * model is "unknown": its ids exist only at render time.
 */
function childIdsReader(ui: MarkdownSourceUI): ChildIdsOf {
  return (component) => {
    const name = component.component;
    // An own property only: "constructor" is not a component.
    const entry =
      typeof name === "string" && hasOwnKey(ui.manifestComponents, name)
        ? ui.manifestComponents[name]
        : undefined;
    if (!entry) return [];
    const ids: string[] = [];
    for (const slot of Object.keys(entry.slots ?? {})) {
      if (slot !== "child" && slot !== "children") {
        ids.push(...slotIds(component[slot]));
      }
    }
    let refs = childRefCache.get(entry.props);
    if (!refs) {
      refs = collectChildRefs(entry.props);
      childRefCache.set(entry.props, refs);
    }
    if (refs.length === 0) return ids;
    if (hasBoundChildRef(component, refs)) return "unknown";
    return [...ids, ...childIdsAtRefs(component, refs)];
  };
}

/** Every component of the operations by id, last definition wins. */
function collectComponents(operations: A2UIMarkdownOperation[]) {
  const byId = new Map<string, Record<string, unknown>>();
  for (const op of operations) {
    const update = op.updateComponents;
    const list = isRecord(update) ? update.components : undefined;
    if (!Array.isArray(list)) continue;
    for (const component of list) {
      if (isRecord(component) && isString(component.id)) {
        byId.set(component.id, component);
      }
    }
  }
  return [...byId.values()];
}

/**
 * The data model must not be shared between two surfaces. A data model
 * keeps the object it gets, so an input in one surface would change the
 * data of the other one.
 */
function cloneData(value: unknown) {
  return cloneValue(value);
}

/** The operation sent to `surfaceId`, with a copy of its data model value. */
function readdress(op: A2UIMarkdownOperation, surfaceId: string) {
  const kind = getOperationKind(op);
  const payload = kind ? op[kind] : undefined;
  if (!kind || !isRecord(payload)) return op;
  const next: Record<string, unknown> = { ...payload, surfaceId };
  if (kind === "updateDataModel" && "value" in payload) {
    next.value = cloneData(payload.value);
  }
  return { ...op, [kind]: next };
}

/**
 * The operations of one sub-surface. Each updateComponents keeps only the
 * components of the sub-surface, with its own root. The other operations
 * are sent to the sub-surface. The order stays the same, so a new operation
 * of the fence only adds operations at the end.
 */
function subSurfaceOperations(
  operations: A2UIMarkdownOperation[],
  components: Record<string, unknown>[],
  surfaceId: string,
) {
  const root = components.find((c) => c.id === GENERATIVE_UI_ROOT_ID);
  const ids = new Set(components.map((c) => c.id));
  const out: A2UIMarkdownOperation[] = [];
  for (const op of operations) {
    const update = op.updateComponents;
    if (!isRecord(update) || !Array.isArray(update.components)) {
      out.push(readdress(op, surfaceId));
      continue;
    }
    const kept = update.components
      .filter((c) => isRecord(c) && ids.has(c.id))
      .map((c) => (isRecord(c) && c.id === GENERATIVE_UI_ROOT_ID ? root : c));
    if (kept.length === 0) continue;
    out.push({
      ...op,
      updateComponents: { ...update, surfaceId, components: kept },
    });
  }
  return out;
}

/**
 * Prose lift. Text components in the main stack of the surface (titles,
 * paragraphs, text lists and the dividers between them) become chat
 * markdown. The surface splits around them: the first surface keeps
 * `surfaceId`, the next ones are `<surfaceId>#1`, `<surfaceId>#2`, and so
 * on. A surface with no prose comes back as one part with the same
 * operations.
 */
function liftProse(
  operations: A2UIMarkdownOperation[],
  surfaceId: string,
  childIds: ChildIdsOf,
) {
  const components = collectComponents(operations);
  const segments = segmentSurfaceProse(components, { childIds });
  const [first] = segments;
  const isUnchanged =
    segments.length === 1 &&
    first?.kind === "surface" &&
    first.components === components;
  if (isUnchanged) {
    const whole: SurfacePart[] = [{ kind: "surface", surfaceId, operations }];
    return whole;
  }
  let surfaceIndex = 0;
  return segments.map((segment): SurfacePart => {
    if (segment.kind === "markdown") return segment;
    const id = surfaceIndex === 0 ? surfaceId : `${surfaceId}#${surfaceIndex}`;
    surfaceIndex++;
    return {
      kind: "surface",
      surfaceId: id,
      operations: subSurfaceOperations(operations, segment.components, id),
    };
  });
}

/** `validateOperation`, with the operation typed when it is valid. */
function checkOperation(
  op: A2UIMarkdownOperation,
  options: ValidateOperationOptions,
) {
  const validation = validateOperation(op, options);
  if (!validation.ok) return validation;
  // validateOperation checked the shape of `op`.
  return { ok: true as const, operation: op as A2UIOperation };
}

/**
 * The content of one surface. Each operation is validated against the
 * manifest. A valid operation goes in `operations`. A rejected one goes in
 * `rejected`, with its position and the reason. The first part of a draft
 * (the one with the surface id of the draft) also lists the items that the
 * format translator rejected, first.
 */
function surfaceContent(
  surfaceId: string,
  draft: SurfaceDraft,
  operations: A2UIMarkdownOperation[],
  options: BuildMarkdownSurfacesOptions,
) {
  const { ui, functions } = options;
  const knownSurfaces = new Set<string>();
  const manifest = {
    catalogId: ui.id,
    catalogIds: catalogIdsOf(ui),
    components: ui.manifestComponents,
  };
  const valid: A2UIOperation[] = [];
  const rejected: GenerativeUIRejectedOperation[] =
    surfaceId === draft.surfaceId ? [...draft.rejected] : [];
  operations.forEach((op, index) => {
    const result = checkOperation(op, { manifest, knownSurfaces, functions });
    if (!result.ok) {
      rejected.push({ index, reason: result.reason });
      return;
    }
    valid.push(result.operation);
    const kind = getOperationKind(result.operation);
    if (kind === "createSurface") knownSurfaces.add(surfaceId);
    if (kind === "deleteSurface") knownSurfaces.delete(surfaceId);
  });
  const create = valid.find(
    (op): op is Extract<A2UIOperation, { createSurface: unknown }> =>
      "createSurface" in op,
  );
  const content: GenerativeUISurfaceContent = {
    surfaceId,
    target: draft.target,
    catalogId: create?.createSurface.catalogId ?? ui.id,
    operations: valid,
    status: draft.streaming ? "streaming" : "ready",
    rejected,
  };
  return content;
}

/**
 * Builds the surfaces of a thread from the ```a2ui fences of its assistant
 * messages, in message order.
 *
 * - Operations are grouped by surfaceId across all messages. An operation
 *   with no surfaceId goes to the first surface of its fence, else to
 *   `<messageId>-<fenceIndex>`.
 * - The fence that first writes a surface creates it. The `target=<id>` of
 *   that fence sets the target. With no target, the surface goes to the
 *   chat.
 * - A later fence of the same reply for the same surfaceId updates it. A
 *   later reply that reuses the id of a chat surface gets a surface of its
 *   own, `<id>@<messageId>`. A page target is updated from any reply.
 * - The status is "streaming" while the creating fence streams, else
 *   "ready".
 * - Each operation is validated with `validateOperation`. Rejected ones are
 *   left out and listed in `rejected`.
 * - Chat surfaces get the prose lift: informational cards lose their box,
 *   and prose becomes markdown that renders between sub-surfaces
 *   (`<surfaceId>#<n>`). An inline createSurface is split into its
 *   createSurface, updateDataModel and updateComponents first.
 * - A `callRendererFunction` line is not part of a surface. It goes to
 *   `functionCalls`. A streaming line gives nothing, so a function never
 *   runs with a part of its args.
 * - With a `format` that is not A2UI 1.0, the fences of `format.fence` are
 *   read instead. The format translates each fence into A2UI 1.0
 *   operations, with `<messageId>-<fenceIndex>` as the surface id for a
 *   fence that names none. The steps above then run on those operations.
 *   The items that the translator rejects are listed in `rejected` of the
 *   fence surface, with their position in the outputs of the fence. A fence
 *   with only rejected items still makes a surface, so the reasons reach
 *   the model.
 *
 * The function is pure. Call it again on each stream update. The manager
 * applies only the new operations, so unchanged surfaces do not render
 * again.
 *
 * @param messages - The messages of one thread.
 * @param options - The generative UI, its declared functions, and whether
 *   the last message can still grow.
 * @returns `surfaces`, one content for each surface and sub-surface;
 *   `fences`, the blocks that each fence renders, by `fenceKey` (a fence
 *   that is not in `fences` renders nothing); `functionCalls`, the function
 *   calls of the fences in order; and `parts`, the surface ids of the parts
 *   of each surface, by surface id.
 *
 * @example
 * ```ts
 * const { surfaces } = buildMarkdownSurfaces(agent.messages, {
 *   ui,
 *   functions: {},
 *   running: agent.isRunning,
 * });
 * for (const content of surfaces) manager.ingest(threadId, agentId, content);
 * ```
 */
export function buildMarkdownSurfaces(
  messages: readonly Message[],
  options: BuildMarkdownSurfacesOptions,
) {
  const { ui, cache, format } = options;
  // The native A2UI 1.0 fences need no translator.
  const translated =
    format === undefined || format.id === A2UI_FORMAT_ID ? undefined : format;
  const formatId = format?.id ?? A2UI_FORMAT_ID;
  const fenceLanguage = translated ? translated.fence : A2UI_FENCE_LANGUAGE;
  const splitContent = (content: string) =>
    fenceLanguage === undefined
      ? []
      : splitA2UIMarkdown(content, fenceLanguage);
  let manifest: GenerativeUIManifest | undefined;
  const drafts = new Map<string, SurfaceDraft>();
  // The same copy for the same operation and surface, so an unchanged draft
  // holds the same objects as in the last build.
  const readdressOnce = (op: A2UIMarkdownOperation, surfaceId: string) => {
    if (!cache) return readdress(op, surfaceId);
    let copies = cache.readdressed.get(op);
    if (!copies) {
      copies = new Map();
      cache.readdressed.set(op, copies);
    }
    let copy = copies.get(surfaceId);
    if (!copy) {
      copy = readdress(op, surfaceId);
      copies.set(surfaceId, copy);
    }
    return copy;
  };
  /** The surfaces that each fence created, in order. */
  const created = new Map<string, string[]>();
  const functionCalls: MarkdownFunctionCall[] = [];
  /** The message that owns each chat surface id, by the id the model wrote. */
  const chatOwners = new Map<string, string>();
  const lastMessage = messages[messages.length - 1];

  /**
   * A chat surface belongs to the reply that wrote it: the chat is a
   * transcript, so a later reply that reuses an id gets a surface of its
   * own (`<id>@<messageId>`) instead of changing the earlier reply. A fence
   * for a page target keeps its id, because a target is a place on the
   * page that a later reply updates on purpose.
   */
  const scopedSurfaceId = (
    requested: string,
    messageId: string,
    target: string | undefined,
  ) => {
    if (target !== undefined) return requested;
    const owner = chatOwners.get(requested);
    if (owner === undefined) {
      chatOwners.set(requested, messageId);
      return requested;
    }
    return owner === messageId ? requested : `${requested}@${messageId}`;
  };

  for (const message of messages) {
    if (message.role !== "assistant" || !isString(message.content)) continue;
    const isLastMessage = message === lastMessage;
    const content = message.content;
    const segments = cache
      ? cache.segments.get(formatKey(formatId, content), () =>
          splitContent(content),
        )
      : splitContent(content);
    for (const segment of segments) {
      if (segment.type !== "a2ui") continue;
      const isStreaming = !segment.closed && isLastMessage && options.running;
      const fallbackSurfaceId = `${message.id}-${segment.index}`;
      const parseFence = () => {
        const parsed = translated
          ? translateFence(translated, segment.text, {
              manifest: (manifest ??= translatorManifest(options)),
              fallbackSurfaceId,
              isStreaming,
            })
          : {
              operations: fenceOperations(segment.text, isStreaming),
              rejected: [],
            };
        // The function calls do not depend on the surface id.
        const prepared = prepareSurfaceOperations({
          operations: parsed.operations,
          fallbackSurfaceId: "",
          catalogId: ui.id,
        });
        return { ...parsed, functionCalls: prepared.functionCalls };
      };
      // A translated fence names its surface from the fallback id, so the
      // id is part of the key.
      const fenceText = translated
        ? `${fallbackSurfaceId}\n${segment.text}`
        : segment.text;
      const fence = cache
        ? cache.fences.get(
            formatKey(formatId, `${isStreaming}:${fenceText}`),
            parseFence,
          )
        : parseFence();
      const { operations } = fence;
      const key = fenceKey(message.id, segment.index);
      const fenceSurfaceId =
        operations.map(getMarkdownOperationSurfaceId).find(isString) ??
        fallbackSurfaceId;
      /** The draft of `surfaceId`. The first fence that writes it creates it. */
      const draftOf = (surfaceId: string) => {
        let draft = drafts.get(surfaceId);
        if (!draft) {
          draft = {
            surfaceId,
            target: segment.target ?? GENERATIVE_UI_CHAT_TARGET,
            operations: [],
            rejected: [],
            streaming: isStreaming,
          };
          drafts.set(surfaceId, draft);
          created.set(key, [...(created.get(key) ?? []), surfaceId]);
        }
        return draft;
      };
      for (const operation of fence.functionCalls) {
        functionCalls.push({
          messageId: message.id,
          fenceIndex: segment.index,
          operation,
        });
      }
      // A function call is not part of a surface. A fence with only
      // function calls makes no surface and renders nothing.
      const surfaceOperations = operations.filter(
        (op) => getOperationKind(op) !== "callRendererFunction",
      );
      for (const op of surfaceOperations) {
        const requested = getMarkdownOperationSurfaceId(op) ?? fenceSurfaceId;
        const surfaceId = scopedSurfaceId(
          requested,
          message.id,
          segment.target,
        );
        draftOf(surfaceId).operations.push(
          surfaceId === requested ? op : readdressOnce(op, surfaceId),
        );
      }
      if (fence.rejected.length > 0) {
        const surfaceId = scopedSurfaceId(
          fenceSurfaceId,
          message.id,
          segment.target,
        );
        draftOf(surfaceId).rejected.push(...fence.rejected);
      }
    }
  }

  // Only a Card with a `variant` prop can become a section.
  const canFlattenCards = hasProp(ui, "Card", "variant");
  const surfaces: GenerativeUISurfaceContent[] = [];
  const partsBySurface = new Map<string, SurfacePart[]>();
  const childIds = childIdsReader(ui);
  const buildDraft = (draft: SurfaceDraft): BuiltDraft => {
    const prepared = prepareSurfaceOperations({
      operations: draft.operations,
      fallbackSurfaceId: draft.surfaceId,
      catalogId: ui.id,
      catalogIds: catalogIdsOf(ui),
    });
    const operations = splitComponentUpdates(
      expandInlineCreate(createSurfaceFirst(prepared.operations)),
    );
    const isChat = draft.target === GENERATIVE_UI_CHAT_TARGET;
    const parts: SurfacePart[] = isChat
      ? liftProse(
          canFlattenCards
            ? flattenInformationalCards(operations, { childIds })
            : operations,
          draft.surfaceId,
          childIds,
        )
      : [{ kind: "surface", surfaceId: draft.surfaceId, operations }];
    const contents = parts.flatMap((part) =>
      part.kind === "surface"
        ? [surfaceContent(part.surfaceId, draft, part.operations, options)]
        : [],
    );
    return { ...draft, parts, contents };
  };
  for (const draft of drafts.values()) {
    // A draft with the same operations, target and status as in the last
    // build gives the same surfaces, so they are not built again.
    const built = cache
      ? cache.drafts.get(
          draft.surfaceId,
          () => buildDraft(draft),
          (last) =>
            last.target === draft.target &&
            last.streaming === draft.streaming &&
            sameItems(last.operations, draft.operations) &&
            sameItems(last.rejected, draft.rejected),
        )
      : buildDraft(draft);
    partsBySurface.set(draft.surfaceId, built.parts);
    surfaces.push(...built.contents);
  }
  cache?.endBuild();

  /** The surface ids of the parts of each split surface, by surface id. */
  const parts = new Map<string, string[]>();
  for (const [surfaceId, surfaceParts] of partsBySurface) {
    const ids = surfaceParts.flatMap((part) =>
      part.kind === "surface" ? [part.surfaceId] : [],
    );
    parts.set(surfaceId, ids);
  }

  const fences = new Map<string, MarkdownFenceBlock[]>();
  for (const [key, surfaceIds] of created) {
    const blocks: MarkdownFenceBlock[] = [];
    for (const surfaceId of surfaceIds) {
      if (drafts.get(surfaceId)?.target !== GENERATIVE_UI_CHAT_TARGET) continue;
      for (const part of partsBySurface.get(surfaceId) ?? []) {
        blocks.push(
          part.kind === "markdown"
            ? part
            : { kind: "surface", surfaceId: part.surfaceId },
        );
      }
    }
    if (blocks.length > 0) fences.set(key, blocks);
  }

  return { surfaces, fences, functionCalls, parts };
}

/** The declared functions, as `validateOperation` takes them. */
function declaredFunctions(ui: GenerativeUI) {
  const functions: Record<string, GenerativeUIFunctionManifest> = {};
  for (const [name, fn] of ui.functions) {
    try {
      functions[name] = {
        ...(fn.description ? { description: fn.description } : {}),
        parameters: toJsonSchema(fn.parameters),
      };
    } catch {
      // A schema that cannot become JSON Schema still names a function.
      functions[name] = { parameters: {} };
    }
  }
  return functions;
}

/** True when `list` starts with all the items of `prefix`. */
function startsWith(list: string[], prefix: string[]) {
  return (
    list.length >= prefix.length &&
    prefix.every((item, index) => item === list[index])
  );
}

/** A content that deletes a surface that the fences no longer write. */
function removalContent(surfaceId: string, catalogId: string) {
  const content: GenerativeUISurfaceContent = {
    surfaceId,
    target: GENERATIVE_UI_CHAT_TARGET,
    catalogId,
    status: "ready",
    rejected: [],
    operations: [
      { version: A2UI_VERSION, createSurface: { surfaceId, catalogId } },
      { version: A2UI_VERSION, deleteSurface: { surfaceId } },
    ],
  };
  return content;
}

/**
 * The markdown transport source of one surface manager. It turns the
 * messages of a thread into surfaces in the manager, and keeps the blocks
 * that each fence renders.
 */
export class MarkdownSurfaceSource {
  private readonly functions: Record<string, GenerativeUIFunctionManifest>;
  /** By thread: the blocks of each fence, from the latest sync. */
  private readonly fences = new Map<
    string,
    Map<string, MarkdownFenceBlock[]>
  >();
  /** By thread, then surface: the operations last ingested, as JSON. */
  private readonly ingested = new Map<string, Map<string, string[]>>();
  /** By thread, then surface: the content last ingested. */
  private readonly contents = new Map<
    string,
    Map<string, GenerativeUISurfaceContent>
  >();
  /** By thread: the results of the earlier builds. */
  private readonly caches = new Map<string, MarkdownBuildCache>();

  constructor(
    private readonly manager: GenerativeUISurfaceManager,
    private readonly ui: GenerativeUI,
  ) {
    this.functions = declaredFunctions(ui);
  }

  /**
   * Builds the surfaces of `threadId` from `messages` and gives them to the
   * manager. A surface that an earlier sync of the thread made, and that the
   * messages no longer write, is deleted. Other threads do not change.
   *
   * @param threadId - The thread of the messages.
   * @param agentId - The agent that owns the thread.
   * @param messages - All messages of the thread.
   * @param options - `running`: the last message can still grow.
   *   `format` (experimental): the format of the fences, see
   *   `BuildMarkdownSurfacesOptions.format`. Left out, ```a2ui fences.
   * @returns The function calls of the fences, in order. The source does
   *   not run them.
   *
   * @example
   * ```ts
   * const calls = getMarkdownSurfaceSource(runtime).sync(
   *   threadId,
   *   agentId,
   *   agent.messages,
   *   { running: agent.isRunning, format: jsonRender() },
   * );
   * ```
   */
  sync(
    threadId: string,
    agentId: string | undefined,
    messages: readonly Message[],
    options: { running: boolean; format?: GenerativeUIFormat },
  ) {
    let cache = this.caches.get(threadId);
    if (!cache) {
      cache = new MarkdownBuildCache();
      this.caches.set(threadId, cache);
    }
    const result = buildMarkdownSurfaces(messages, {
      ui: this.ui,
      functions: this.functions,
      running: options.running,
      cache,
      format: options.format,
    });
    this.fences.set(threadId, result.fences);
    // The parts of a split surface share one data model, so an input in one
    // part drives a binding in another.
    for (const parts of result.parts.values()) {
      this.manager.linkSurfaces(threadId, parts);
    }
    const previous = this.ingested.get(threadId) ?? new Map<string, string[]>();
    const previousContents =
      this.contents.get(threadId) ??
      new Map<string, GenerativeUISurfaceContent>();
    const next = new Map<string, string[]>();
    const nextContents = new Map<string, GenerativeUISurfaceContent>();
    for (const content of result.surfaces) {
      nextContents.set(content.surfaceId, content);
      const before = previous.get(content.surfaceId);
      // The cache gives the same content object for a surface that did not
      // change, and the manager already has it.
      if (before && previousContents.get(content.surfaceId) === content) {
        next.set(content.surfaceId, before);
        continue;
      }
      const fingerprints = content.operations.map((op) => JSON.stringify(op));
      // The manager checks only the last operation that it applied. When an
      // earlier one changed (for example, the prose lift moved a split), an
      // empty content makes it start the surface again.
      if (before && !startsWith(fingerprints, before)) {
        this.manager.ingest(threadId, agentId, { ...content, operations: [] });
      }
      this.manager.ingest(threadId, agentId, content);
      next.set(content.surfaceId, fingerprints);
    }
    for (const surfaceId of previous.keys()) {
      if (next.has(surfaceId)) continue;
      this.manager.ingest(
        threadId,
        agentId,
        removalContent(surfaceId, this.ui.id),
      );
    }
    this.ingested.set(threadId, next);
    this.contents.set(threadId, nextContents);
    return result.functionCalls;
  }

  /**
   * The blocks that a fence renders in the chat, from the latest sync of the
   * thread. `undefined` when the fence renders nothing: it updates a surface
   * of an earlier fence, its surface is for a named target, or it has no
   * complete operation yet.
   */
  getFenceBlocks(threadId: string, messageId: string, fenceIndex: number) {
    return this.fences.get(threadId)?.get(fenceKey(messageId, fenceIndex));
  }
}

const sources = new WeakMap<
  GenerativeUISurfaceManager,
  MarkdownSurfaceSource
>();

/**
 * The markdown source of a generative UI runtime. There is one source for
 * each surface manager. The root syncs it, and the chat messages read the
 * fence blocks from it.
 */
export function getMarkdownSurfaceSource(runtime: {
  manager: GenerativeUISurfaceManager;
  ui: GenerativeUI;
}) {
  let source = sources.get(runtime.manager);
  if (!source) {
    source = new MarkdownSurfaceSource(runtime.manager, runtime.ui);
    sources.set(runtime.manager, source);
  }
  return source;
}
