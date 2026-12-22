import type { Catalog } from "../catalog/catalog";
import {
  BASIC_CATALOG_ID,
  BASIC_CATALOG_ID_V09,
  BASIC_CATALOG_ID_V09_ALIAS,
} from "../catalogs/basic/catalog";
import {
  A2uiCatalogError,
  A2uiError,
  A2uiIntegrityError,
  A2uiValidationError,
} from "../errors";
import { ComponentModel } from "../state/component-model";
import { DataModel } from "../state/data-model";
import {
  MAX_GLOBAL_DEPTH,
  SurfaceComponentsModel,
} from "../state/surface-components-model";
import { SurfaceGroupModel } from "../state/surface-group-model";
import { SurfaceModel } from "../state/surface-model";
import type {
  A2uiErrorPayload,
  ActionListener,
  ActionPayload,
} from "../state/surface-model";
import type { A2uiMessage, ComponentInstance, ProtocolVersion } from "../types";
import { isRecord } from "../utils";
import { protocolVersionOf, toOperation } from "./adapters";
import type {
  A2uiOperation,
  CreateSurfaceOperation,
  UpdateDataModelOperation,
} from "./adapters";
import {
  buildActionMessage,
  buildClientDataModel,
  buildErrorMessage,
  toWireVersion,
} from "./outbound";
import type {
  ClientDataModel,
  ErrorMessage,
  OutboundMessage,
  WireVersion,
} from "./outbound";
import { checkMessage, surfaceIdOf } from "./validate-message";

/** What `processMessages` takes: one message, a list, or `{ messages: [...] }`. */
export type ProcessableMessagePayload =
  | A2uiMessage
  | readonly A2uiMessage[]
  | { readonly messages: readonly A2uiMessage[] };

/**
 * Receives each message for the agent, with the client data model to send in
 * the transport metadata when a surface of that version has `sendDataModel`.
 */
export type OutboundMessageListener = (
  message: OutboundMessage,
  dataModel: ClientDataModel | undefined,
) => void;

/** Options for a {@link MessageProcessor}. */
export interface MessageProcessorOptions {
  /**
   * Reject a whole `updateComponents` when one component is invalid, and
   * require a complete tree (root present, no dangling references, no
   * orphans) after every message. Defaults to `false`: invalid components are
   * skipped, their valid siblings render, and partial trees are allowed while
   * the agent streams. Cycles are rejected in both modes.
   */
  strict?: boolean;
  /** Receives each action message and each error message for the agent. */
  outboundListener?: OutboundMessageListener;
  /** Receives each processing error, as the message the agent would get. */
  errorHandler?: (error: ErrorMessage) => void;
}

/** Options for {@link MessageProcessor.getClientCapabilities}. */
export interface CapabilitiesOptions {
  /** The protocol versions to describe. Defaults to `["v0.9"]`. */
  versions?: readonly ProtocolVersion[];
}

/** The catalogs a renderer supports, keyed by wire version (`"v0.9"`, `"1.0"`). */
export type ClientCapabilities = Partial<
  Record<WireVersion, { supportedCatalogIds: string[] }>
>;

const V09_BASIC_IDS = [BASIC_CATALOG_ID_V09, BASIC_CATALOG_ID_V09_ALIAS];

/** Keys of a v1.0 component that are not props. */
const V10_ENVELOPE = new Set(["id", "component", "@catalogId", "@metadata"]);
const V09_ENVELOPE = new Set(["id", "component"]);

const RELAXED = {
  allowMissingRoot: true,
  allowDanglingReferences: true,
  allowOrphanComponents: true,
};

/**
 * Applies A2UI v0.9 and v1.0 agent-to-renderer messages to a
 * {@link SurfaceGroupModel}, and builds the messages that go back to the
 * agent. Each message is checked first; a bad message is reported (through
 * the surface's `onError`, `model.onError`, `errorHandler` and
 * `outboundListener`) and never stops the rest of a batch.
 *
 * @example
 * ```ts
 * const processor = new MessageProcessor([basicCatalog], (action) => send(action));
 * processor.onSurfaceCreated((surface) => renderSurface(surface, element));
 * processor.processMessages(messagesFromAgent);
 * ```
 */
export class MessageProcessor {
  /** The surfaces and their events. */
  readonly model = new SurfaceGroupModel();
  private readonly registeredCatalogs: Catalog[];
  private readonly strict: boolean;
  private readonly outboundListener?: OutboundMessageListener;
  private readonly errorHandler?: (error: ErrorMessage) => void;
  private disposed = false;

  /**
   * @param catalogs - The catalogs surfaces can use, found by `catalogId`. The
   *   array is copied.
   * @param actionHandler - Called with every action of every surface.
   * @param options - Strict mode, the outbound listener and the error handler.
   */
  constructor(
    catalogs: readonly Catalog[],
    actionHandler?: ActionListener,
    options: MessageProcessorOptions = {},
  ) {
    this.registeredCatalogs = [...catalogs];
    this.strict = options.strict ?? false;
    this.outboundListener = options.outboundListener;
    this.errorHandler = options.errorHandler;
    if (actionHandler) this.model.onAction.subscribe(actionHandler);
    if (this.outboundListener) {
      this.model.onAction.subscribe((action) => this.sendAction(action));
    }
  }

  /** A copy of the catalogs, in lookup order. */
  get catalogs() {
    return [...this.registeredCatalogs];
  }

  /**
   * Adds a catalog. Surfaces created from now on can use it.
   *
   * @param catalog - The catalog to add.
   * @throws A2uiCatalogError when a catalog with the same id is registered.
   */
  addCatalog(catalog: Catalog) {
    if (this.registeredCatalogs.some(({ id }) => id === catalog.id)) {
      throw new A2uiCatalogError(`Catalog already registered: ${catalog.id}`);
    }
    this.registeredCatalogs.push(catalog);
  }

  /**
   * Processes agent messages in order. Accepts one message, an array, or a
   * `{ messages: [...] }` wrapper. Never throws for a bad message: each
   * problem is reported and the next message runs.
   *
   * @param payload - The messages, as parsed from JSON.
   */
  processMessages(payload: ProcessableMessagePayload) {
    const messages = flattenPayload(payload, 0);
    for (const message of messages) this.processMessage(message);
  }

  /** The surface with this id, if it exists. */
  getSurface(id: string) {
    return this.model.getSurface(id);
  }

  /** The surfaces by id. */
  getSurfaces() {
    return this.model.surfacesMap;
  }

  /**
   * Calls `handler` with each surface after it is created.
   *
   * @returns A subscription; call `unsubscribe()` to stop.
   */
  onSurfaceCreated(handler: (surface: SurfaceModel) => void) {
    return this.model.onSurfaceCreated.subscribe(handler);
  }

  /**
   * Calls `handler` with the id of each surface after it is deleted.
   *
   * @returns A subscription; call `unsubscribe()` to stop.
   */
  onSurfaceDeleted(handler: (id: string) => void) {
    return this.model.onSurfaceDeleted.subscribe(handler);
  }

  /**
   * The catalogs this renderer supports, per protocol version, in the shape
   * of the spec's client (v0.9) and renderer (v1.0) capabilities.
   *
   * @param options - The versions to describe. Defaults to `["v0.9"]`.
   * @example
   * ```ts
   * processor.getClientCapabilities({ versions: ["v1.0"] });
   * // { "1.0": { supportedCatalogIds: ["https://a2ui.org/..."] } }
   * ```
   */
  getClientCapabilities(options: CapabilitiesOptions = {}) {
    const versions = options.versions ?? ["v0.9"];
    const capabilities: ClientCapabilities = {};
    for (const version of versions) {
      capabilities[toWireVersion(version)] = {
        supportedCatalogIds: this.registeredCatalogs.map(({ id }) => id),
      };
    }
    return capabilities;
  }

  /**
   * The data models of the surfaces created with `sendDataModel: true`, to
   * send in the transport metadata with every message to the agent.
   *
   * @param version - Only surfaces of this version. Needed when surfaces of
   *   both versions send their data model.
   * @returns The client data model, or `undefined` when no surface sends one.
   * @throws A2uiValidationError when `version` is omitted and the surfaces
   *   that send their data model speak different versions.
   */
  getClientDataModel(version?: ProtocolVersion) {
    const all = [...this.model.surfacesMap.values()];
    const surfaces = all.filter(
      (surface) =>
        surface.sendDataModel &&
        (version === undefined || surface.version === version),
    );
    const first = surfaces[0];
    if (first === undefined) return undefined;
    const isMixed = surfaces.some(
      (surface) => surface.version !== first.version,
    );
    if (isMixed) {
      throw new A2uiValidationError(
        "Surfaces of several protocol versions send their data model. Pass a version to getClientDataModel(version).",
      );
    }
    return buildClientDataModel(surfaces, first.version);
  }

  /**
   * Resolves `path` against `contextPath`, as `DataModel.resolvePath` does.
   *
   * @param path - An absolute or relative path.
   * @param contextPath - The base path.
   */
  resolvePath(path: string, contextPath?: string) {
    return DataModel.resolvePath(path, contextPath);
  }

  /** Deletes every surface and stops every listener and outbound message. */
  dispose() {
    this.disposed = true;
    this.model.dispose();
  }

  private processMessage(message: unknown) {
    const version = protocolVersionOf(
      isRecord(message) ? message.version : undefined,
    );
    const errors: A2uiValidationError[] = [];
    if (!checkMessage(message, errors)) {
      for (const error of errors) this.report(error, version);
      return;
    }
    const operation = toOperation(message);
    try {
      this.apply(operation);
    } catch (error) {
      this.report(error, version, surfaceIdOf(message));
    }
  }

  private apply(operation: A2uiOperation) {
    switch (operation.type) {
      case "createSurface":
        return this.createSurface(operation);
      case "updateComponents":
        return this.updateComponents(
          this.requireSurface(operation.surfaceId),
          operation.components,
        );
      case "updateDataModel":
        return this.updateDataModel(operation);
      case "deleteSurface":
        this.requireSurface(operation.surfaceId);
        return this.model.deleteSurface(operation.surfaceId);
    }
  }

  private createSurface(operation: CreateSurfaceOperation) {
    const { surfaceId, components } = operation;
    if (this.model.getSurface(surfaceId)) {
      throw new A2uiIntegrityError(
        `Surface ${surfaceId} already exists.`,
        undefined,
        undefined,
        { surfaceId },
      );
    }
    const catalog = this.surfaceCatalog(operation);
    const surface = new SurfaceModel(surfaceId, catalog, {
      version: operation.version,
      theme: operation.theme,
      sendDataModel: operation.sendDataModel,
      metadata: operation.metadata,
      dataModel: new DataModel(operation.dataModel),
    });
    this.model.addSurface(surface);
    if (components) this.updateComponents(surface, components);
  }

  private surfaceCatalog({ catalogId, surfaceId }: CreateSurfaceOperation) {
    const catalog =
      catalogId === undefined
        ? (this.findCatalog(BASIC_CATALOG_ID) ?? this.registeredCatalogs[0])
        : this.findCatalog(catalogId);
    if (catalog) return catalog;
    const message =
      catalogId === undefined
        ? `No default catalog available for surface '${surfaceId}'.`
        : `Catalog not found: ${catalogId}`;
    throw new A2uiCatalogError(message, undefined, {
      surfaceId,
      path: "/catalogId",
    });
  }

  /** The catalog with this id; the two v0.9 basic catalog ids stand for each other. */
  private findCatalog(id: string) {
    const exact = this.registeredCatalogs.find((catalog) => catalog.id === id);
    if (exact || !V09_BASIC_IDS.includes(id)) return exact;
    return this.registeredCatalogs.find((catalog) =>
      V09_BASIC_IDS.includes(catalog.id),
    );
  }

  private requireSurface(surfaceId: string) {
    const surface = this.model.getSurface(surfaceId);
    if (surface) return surface;
    throw new A2uiIntegrityError(
      `Surface not found for message: ${surfaceId}`,
      undefined,
      undefined,
      { surfaceId },
    );
  }

  private updateComponents(
    surface: SurfaceModel,
    components: readonly ComponentInstance[],
  ) {
    const accepted: ComponentInstance[] = [];
    components.forEach((component, index) => {
      const error = this.componentError(surface, component, index);
      if (error) this.report(error, surface.version, surface.id);
      else accepted.push(component);
    });
    const isRejected = this.strict && accepted.length < components.length;
    if (isRejected) return;
    const graphErrors = this.graphErrors(surface, accepted);
    if (graphErrors.length > 0) {
      for (const error of graphErrors) {
        this.report(error, surface.version, surface.id);
      }
      return;
    }
    for (const component of accepted) upsertComponent(surface, component);
  }

  private componentError(
    surface: SurfaceModel,
    component: ComponentInstance,
    index: number,
  ) {
    const path = `/components/${index}`;
    const catalogId =
      surface.version === "v1.0" ? component["@catalogId"] : undefined;
    const catalog =
      catalogId === undefined ? surface.catalog : this.findCatalog(catalogId);
    if (!catalog) {
      return new A2uiCatalogError(
        `Catalog not found: ${catalogId}`,
        undefined,
        {
          surfaceId: surface.id,
          path: `${path}/@catalogId`,
        },
      );
    }
    const issues = catalog.validateProps(component.component, component);
    const first = issues[0];
    if (first === undefined) return undefined;
    const reasons = issues.map((issue) => `${issue.path}: ${issue.message}`);
    return new A2uiValidationError(
      `Component '${component.id}' (${component.component}) is invalid: ${reasons.join("; ")}`,
      { componentId: component.id, issues },
      undefined,
      {
        surfaceId: surface.id,
        path: first.path === "/" ? path : `${path}${first.path}`,
      },
    );
  }

  /**
   * Checks the tree the surface would have after `components`, without
   * changing the surface: cycles and depth always; root, dangling references
   * and orphans in strict mode.
   */
  private graphErrors(
    surface: SurfaceModel,
    components: readonly ComponentInstance[],
  ) {
    const preview = new SurfaceComponentsModel(surface.catalog.refMap);
    const incoming = new Set(components.map(({ id }) => id));
    const existing = [...surface.componentsModel.values];
    for (const { id, type, properties } of existing) {
      if (!incoming.has(id)) {
        preview.addComponent(new ComponentModel(id, type, properties));
      }
    }
    for (const component of components) {
      const { properties } = splitComponent(component, surface.version);
      preview.addComponent(
        new ComponentModel(component.id, component.component, properties),
      );
    }
    const errors = preview.validateReferences({
      rootId: surface.rootId,
      maxDepth: MAX_GLOBAL_DEPTH,
      ...(this.strict ? {} : RELAXED),
    });
    preview.dispose();
    return errors;
  }

  private updateDataModel({
    surfaceId,
    path,
    value,
  }: UpdateDataModelOperation) {
    const surface = this.requireSurface(surfaceId);
    surface.dataModel.set(path, value, true);
  }

  private report(error: unknown, version: ProtocolVersion, surfaceId?: string) {
    const message = buildErrorMessage(error, version, surfaceId);
    const { code, path } = message.error;
    const details =
      error instanceof A2uiError &&
      "details" in error &&
      isRecord(error.details)
        ? error.details
        : undefined;
    const payload: A2uiErrorPayload = {
      code,
      message: message.error.message,
      ...(path === undefined ? {} : { path }),
      ...(details === undefined ? {} : { details }),
    };
    const surface = this.model.getSurface(message.error.surfaceId);
    if (surface) void surface.dispatchError(payload);
    else
      this.model.emitError({ ...payload, surfaceId: message.error.surfaceId });
    const { errorHandler } = this;
    if (errorHandler) callSafely(() => errorHandler(message));
    this.send(message, version);
  }

  private sendAction(action: ActionPayload) {
    const version = this.model.getSurface(action.surfaceId)?.version ?? "v0.9";
    this.send(buildActionMessage(action, version), version);
  }

  private send(message: OutboundMessage, version: ProtocolVersion) {
    const listener = this.outboundListener;
    if (this.disposed || !listener) return;
    callSafely(() => listener(message, this.getClientDataModel(version)));
  }
}

/** Flattens arrays and `{ messages }` wrappers, in order. */
// The return type is explicit because the function calls itself (TS7023).
function flattenPayload(payload: unknown, depth: number): unknown[] {
  if (depth > MAX_GLOBAL_DEPTH) return [payload];
  if (Array.isArray(payload)) {
    return payload.flatMap((item) => flattenPayload(item, depth + 1));
  }
  if (isRecord(payload) && Array.isArray(payload.messages)) {
    return flattenPayload(payload.messages, depth + 1);
  }
  return [payload];
}

/** A component's props and v1.0 `@metadata`, without the envelope keys. */
function splitComponent(
  component: ComponentInstance,
  version: ProtocolVersion,
) {
  const envelope = version === "v1.0" ? V10_ENVELOPE : V09_ENVELOPE;
  const properties: Record<string, unknown> = {};
  const entries = Object.entries(component);
  for (const [key, value] of entries) {
    if (!envelope.has(key)) properties[key] = value;
  }
  const metadata = version === "v1.0" ? component["@metadata"] : undefined;
  return { properties, metadata };
}

/** Updates a component in place, or replaces it when its type changes. */
function upsertComponent(surface: SurfaceModel, component: ComponentInstance) {
  const { properties, metadata } = splitComponent(component, surface.version);
  const components = surface.componentsModel;
  const existing = components.get(component.id);
  if (existing?.type === component.component) {
    existing.applyUpdate(properties, metadata);
    return;
  }
  if (existing) components.removeComponent(component.id);
  components.addComponent(
    new ComponentModel(component.id, component.component, properties, metadata),
  );
}

function callSafely(listener: () => void) {
  try {
    listener();
  } catch (error) {
    console.error("MessageProcessor listener error:", error);
  }
}
