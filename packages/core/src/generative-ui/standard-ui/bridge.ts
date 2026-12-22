// The render side of Standard UI in CopilotKit: the surface events of the
// Standard UI client become the surfaces that the generative UI surface
// manager holds. The default bridge converts each surface to A2UI 1.0
// operations, the format the manager and the renderers already read.
import { A2UI_VERSION, GENERATIVE_UI_CHAT_TARGET } from "@copilotkit/shared";
import type {
  A2UIComponentNode,
  A2UIOperation,
  GenerativeUIRejectedOperation,
  GenerativeUISurfaceStatus,
} from "@copilotkit/shared";
import {
  exportA2UICatalog,
  isRecord,
  ɵapplyA2UIBasicCatalogChanges,
} from "@copilotkit/shared/generative-ui";
import type {
  GenerativeUI,
  GenerativeUIErrorInfo,
} from "@copilotkit/shared/generative-ui";
import { diffDocuments } from "@standard_ui/ag-ui";
import { managerComponent, projectDocument } from "./project-document";
import {
  BASIC_CATALOG_ID,
  META_KEY,
  createA2uiAdapter,
  toA2uiCatalog,
} from "@standard_ui/a2ui";
import type { A2uiFromCoreConverter, A2uiMessage } from "@standard_ui/a2ui";
import type {
  ClientEvent,
  IssueMessage,
  SurfaceEvent,
  SurfaceState,
  SurfaceStatus,
} from "@standard_ui/client";
import { surfaceKey } from "../surface-manager";
import type { GenerativeUISurfaceManager } from "../surface-manager";

/** Where a client event belongs: the thread and the agent of its client. */
export interface StandardUIRenderScope {
  threadId: string;
  agentId: string | undefined;
}

/**
 * Takes the events of a Standard UI client and shows their surfaces. The
 * default is {@link createA2UIRenderBridge}. An app can give its own bridge
 * to `createStandardUISession` to draw the surfaces another way.
 */
export interface StandardUIRenderBridge {
  /** Takes one event of the Standard UI client. */
  receive(event: ClientEvent, scope: StandardUIRenderScope): void;
  /** Frees what the bridge holds. */
  dispose(): void;
}

/** What {@link createA2UIRenderBridge} needs. */
export interface A2UIRenderBridgeOptions {
  /** The manager that holds the surfaces. */
  manager: GenerativeUISurfaceManager;
  /** The generative UI of the app. Its A2UI catalog reads the documents. */
  ui: GenerativeUI;
  /**
   * Gets each issue with severity `error`, once: for example a component or
   * a function that the catalog does not have. The roots pass their
   * `reportError`, which calls `errorBoundary.onError` and warns in
   * development.
   */
  reportError?: (info: GenerativeUIErrorInfo) => void;
}

/** The state of one surface in the bridge. */
interface BridgedSurface {
  /** Keeps the A2UI mirror of the surface, so updates convert to small operations. */
  converter: A2uiFromCoreConverter<A2uiMessage>;
  projection: ReturnType<typeof projectDocument>;
  conversionErrors: string[];
  /** The cumulative A2UI operations that the manager gets. */
  operations: A2UIOperation[];
  /** The document data that the operations already hold. */
  documentData: Record<string, unknown>;
}

/** The starting values of a surface: the `data` of its document. */
function documentDataOf(state: SurfaceState): Record<string, unknown> {
  const data = state.document?.data;
  return isRecord(data) ? data : {};
}

/** One JSON Pointer token, escaped. */
function pointerToken(key: string) {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

/**
 * One `updateDataModel` for each top-level key of the document data that
 * changed. A key that did not change is left alone, so a value that the
 * user set stays.
 *
 * The A2UI converter writes data only for patches under `/data/...`. When
 * an update adds the whole document, or replaces `/data`, the starting
 * values do not reach the manager without these operations.
 */
function documentDataOperations(
  surfaceId: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): A2UIOperation[] {
  return Object.keys(after)
    .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .map((key) => ({
      version: A2UI_VERSION,
      updateDataModel: {
        surfaceId,
        path: `/${pointerToken(key)}`,
        value: after[key],
      },
    }));
}

/** The manager status of a Standard UI status. */
function managerStatus(status: SurfaceStatus): GenerativeUISurfaceStatus {
  switch (status) {
    case "streaming":
      return "streaming";
    case "ready":
    case "closed":
      return "ready";
    case "error":
    case "cancelled":
      return "error";
  }
}

/**
 * The CopilotKit operations of an A2UI surface message: none for a message
 * that is not about a surface.
 *
 * The components of a `createSurface` or an `updateComponents` go in one
 * `updateComponents` each, in their order, so a parent still comes before
 * the children it names. The manager rejects a whole operation when one of
 * its components is wrong (for example, a type that the catalog does not
 * have). One component per operation means that it drops only that
 * component, and draws the others.
 *
 * With `basic`, each component gets the changes of the A2UI basic catalog
 * (see `ɵapplyA2UIBasicCatalogChanges`).
 */
function toOperations(message: A2uiMessage, basic: boolean): A2UIOperation[] {
  if ("createSurface" in message) {
    const create = message.createSurface;
    const surface: A2UIOperation = {
      version: message.version,
      createSurface: {
        surfaceId: create.surfaceId,
        ...(create.catalogId === undefined
          ? {}
          : { catalogId: create.catalogId }),
        ...(create.dataModel === undefined
          ? {}
          : { dataModel: create.dataModel }),
        ...(create.sendDataModel === undefined
          ? {}
          : { sendDataModel: create.sendDataModel }),
      },
    };
    const components = create.components ?? [];
    return [
      surface,
      ...componentOperations(
        message.version,
        create.surfaceId,
        components,
        basic,
      ),
    ];
  }
  if ("updateComponents" in message) {
    const update = message.updateComponents;
    return componentOperations(
      message.version,
      update.surfaceId,
      update.components,
      basic,
    );
  }
  if ("updateDataModel" in message) return [message];
  if ("deleteSurface" in message) return [message];
  return [];
}

/** One `updateComponents` operation for each component, in order. */
function componentOperations(
  version: A2uiMessage["version"],
  surfaceId: string,
  components: readonly A2UIComponentNode[],
  basic: boolean,
) {
  return components.map((component): A2UIOperation => {
    const node = managerComponent(component);
    return {
      version,
      updateComponents: {
        surfaceId,
        components: [basic ? ɵapplyA2UIBasicCatalogChanges(node) : node],
      },
    };
  });
}

/**
 * True when the surface came from A2UI written for the A2UI basic catalog:
 * the A2UI adapter keeps the `catalogId` of the agent in the document meta.
 */
function isBasicCatalogSurface(state: SurfaceState) {
  const meta = state.document?.meta;
  const a2ui = isRecord(meta) ? meta[META_KEY] : undefined;
  return isRecord(a2ui) && a2ui.catalogId === BASIC_CATALOG_ID;
}

/** The id of the first catalog of a surface, else the id of the app catalog. */
function catalogIdOf(state: SurfaceState, ui: GenerativeUI) {
  const [first] = [state.catalog ?? []].flat();
  return first?.id ?? ui.id;
}

/** True for an issue that stops a part of the UI: severity `error`. */
function isError(issue: IssueMessage) {
  return issue.severity === "error";
}

/** The text of an issue: its code and its message. */
function issueText(issue: IssueMessage) {
  return `${issue.code}: ${issue.message}`;
}

/**
 * The producer issues of a surface with severity `error`, as rejections. A
 * Standard UI issue does not point at one A2UI operation, so `index` is the
 * position of the issue among these error issues: 0 for the first one.
 */
function rejectionsOf(
  state: SurfaceState,
  bridged: BridgedSurface,
): GenerativeUIRejectedOperation[] {
  const errors = state.issues.filter(isError);
  const reasons = [
    ...errors.map(issueText),
    ...bridged.projection.errors,
    ...bridged.conversionErrors,
  ];
  return reasons.map((reason, index) => ({ index, reason }));
}

/** True for the event of a user write: it has no message and changes only the data. */
function isUserWrite(event: SurfaceEvent) {
  const onlyData = event.changed.length === 1 && event.changed[0] === "data";
  return event.message === undefined && onlyData;
}

/**
 * True when the event needs a new operation list built from the state: a
 * new surface, a revert, a change of `needsSnapshot`, or a change with no
 * message (for example a restore).
 */
function needsRebuild(event: SurfaceEvent) {
  if (event.type === "created") return true;
  if (event.reverted === true) return true;
  if (event.changed.includes("needsSnapshot")) return true;
  return event.message === undefined;
}

/**
 * Creates the default render bridge. It converts each Standard UI surface
 * to A2UI 1.0 operations with the A2UI adapter of `@standard_ui/a2ui`, over
 * the A2UI catalog of `ui`, and gives them to `manager.ingest`.
 *
 * - A new surface, a revert, a change of `needsSnapshot`, or a change with
 *   no message starts a new operation list, built from the surface state:
 *   a `createSurface` with no components, then one `updateComponents` for
 *   each component. The manager then builds the surface again. A component
 *   that the manager rejects is dropped alone: the others still draw.
 * - `surface.update`, `surface.data` and `surface.delete` add their
 *   converted operations to the list. CopilotKit extensions carry visibility
 *   and watch bindings. Features without an equivalent become rejections.
 * - When a surface turns `ready` and the manager rejected some of its
 *   operations, the surface is built again from its final state. So a
 *   component that a later update fixed is no longer reported.
 * - A user write (no message, only the data changed) is skipped: the
 *   manager wrote the value itself.
 * - Status: `streaming`, `ready` and `error` stay. `cancelled` becomes
 *   `error`, and `closed` becomes `ready`.
 * - The producer issues with severity `error` become `rejected` (see
 *   `rejectionsOf` for the index).
 * - Each issue with severity `error` also goes to `reportError`, once for
 *   each thread. An issue with no surface has the surface id "".
 *
 * @param options - The surface manager, the generative UI of the app, and
 *   where the errors go.
 *
 * @example
 * ```ts
 * const bridge = createA2UIRenderBridge({ manager, ui });
 * client.subscribe((event) => bridge.receive(event, { threadId, agentId }));
 * ```
 */
export function createA2UIRenderBridge({
  manager,
  ui,
  reportError,
}: A2UIRenderBridgeOptions): StandardUIRenderBridge {
  const adapter = createA2uiAdapter({
    catalogs: [toA2uiCatalog(exportA2UICatalog(ui))],
  });
  const surfaces = new Map<string, BridgedSurface>();
  /**
   * The issues already reported, by thread. A client that restores a thread
   * from its messages gets the stored issues again.
   */
  const reported = new Set<string>();

  /** Reports an error issue the first time that the thread gets it. */
  const reportIssue = (issue: IssueMessage, scope: StandardUIRenderScope) => {
    if (!isError(issue) || reportError === undefined) return;
    const key = JSON.stringify([scope.threadId, issue]);
    if (reported.has(key)) return;
    reported.add(key);
    reportError({
      kind: "operation",
      surfaceId: issue.surfaceId ?? "",
      ...(issue.componentId === undefined
        ? {}
        : { componentId: issue.componentId }),
      error: new Error(issueText(issue)),
    });
  };

  /** A new converter and operation list for the surface, from its state. */
  const rebuild = (key: string, state: SurfaceState) => {
    const converter = adapter.fromCoreConverter({ onUnsupported: "error" });
    const projection = projectDocument(state.document, ui);
    const create = converter.convert({
      type: "surface.create",
      surfaceId: state.surfaceId,
      ...(state.catalog === undefined ? {} : { catalog: state.catalog }),
      ...(projection.document === undefined
        ? {}
        : { document: projection.document }),
      ...(state.options === undefined ? {} : { options: state.options }),
      data: state.data,
    });
    const bridged: BridgedSurface = {
      converter,
      projection,
      conversionErrors: create.issues.map(
        (issue) => `${issue.code}: ${issue.message}`,
      ),
      operations: create.messages.flatMap((message) =>
        toOperations(message, isBasicCatalogSurface(state)),
      ),
      documentData: documentDataOf(state),
    };
    surfaces.set(key, bridged);
    return bridged;
  };

  /**
   * True when the surface turns `ready` and the manager rejected some of its
   * operations. While the args stream, a component can be invalid for a
   * moment, for example when it points at a component that is not written
   * yet. A rebuild from the final state keeps only the rejections that are
   * still true.
   */
  const isReadyWithRejections = (
    event: SurfaceEvent,
    scope: StandardUIRenderScope,
  ) => {
    if (!event.changed.includes("status")) return false;
    if (event.surface.status !== "ready") return false;
    const current = manager.getSurface(scope.threadId, event.surfaceId);
    return (
      (current?.clientRejected.length ?? 0) > 0 ||
      (surfaces.get(surfaceKey(scope.threadId, event.surfaceId))
        ?.conversionErrors.length ?? 0) > 0
    );
  };

  const receive = (event: ClientEvent, scope: StandardUIRenderScope) => {
    if (event.type === "issue") {
      reportIssue(event.issue, scope);
      return;
    }
    if (isUserWrite(event)) return;
    const state = event.surface;
    const key = surfaceKey(scope.threadId, event.surfaceId);
    const known = surfaces.get(key);
    const isRebuilt =
      known === undefined ||
      needsRebuild(event) ||
      isReadyWithRejections(event, scope);
    const bridged = isRebuilt ? rebuild(key, state) : known;
    const isRemoved = event.type === "removed";
    if (isRebuilt && isRemoved) {
      // A revert removed a surface that never reached `ready`.
      const removal = bridged.converter.convert({
        type: "surface.delete",
        surfaceId: state.surfaceId,
      });
      bridged.operations.push(
        ...removal.messages.flatMap((removed) => toOperations(removed, false)),
      );
    }
    if (!isRebuilt && event.message !== undefined) {
      let message: Record<string, unknown> = event.message;
      if (event.message.type === "surface.update") {
        const next = projectDocument(state.document, ui);
        // Standard UI patches address the original document. After projection
        // (e.g. visible moved into metadata) diff the two A2UI inputs instead.
        if (next.projected || bridged.projection.projected) {
          message = {
            type: "surface.update",
            surfaceId: state.surfaceId,
            patch: diffDocuments(
              bridged.projection.document ?? {},
              next.document ?? {},
            ),
          };
        }
        bridged.projection = next;
      }
      const converted = bridged.converter.convert(message);
      for (const issue of converted.issues) {
        bridged.conversionErrors.push(`${issue.code}: ${issue.message}`);
      }
      const basic = isBasicCatalogSurface(state);
      bridged.operations.push(
        ...converted.messages.flatMap((part) => toOperations(part, basic)),
      );
      const documentData = documentDataOf(state);
      bridged.operations.push(
        ...documentDataOperations(
          state.surfaceId,
          bridged.documentData,
          documentData,
        ),
      );
      bridged.documentData = documentData;
    }
    manager.ingest(scope.threadId, scope.agentId, {
      surfaceId: state.surfaceId,
      target: state.target ?? GENERATIVE_UI_CHAT_TARGET,
      catalogId: catalogIdOf(state, ui),
      // A new array each time: the manager keeps the list it got.
      operations: [...bridged.operations],
      status: managerStatus(state.status),
      rejected: rejectionsOf(state, bridged),
    });
  };

  return {
    receive,
    dispose: () => {
      surfaces.clear();
      reported.clear();
    },
  };
}
