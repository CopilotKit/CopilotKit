import type { Catalog } from "../catalog/catalog";
import { EventEmitter } from "../events";
import type { EventListener, EventSource } from "../events";
import type { A2uiMetadata, ProtocolVersion } from "../types";
import { cloneJson, jsonEqual } from "../utils";
import { DataModel } from "./data-model";
import { SurfaceComponentsModel } from "./surface-components-model";

/** An action that a component on a surface dispatched. */
export interface ActionPayload {
  /** The action name. */
  name: string;
  /** The surface the action came from. */
  surfaceId: string;
  /** The component that dispatched the action. */
  sourceComponentId: string;
  /** ISO 8601 time of the dispatch. */
  timestamp: string;
  /** The resolved action context. */
  context: Record<string, unknown>;
  /** The id of the surface's catalog. */
  catalogId?: string;
  /** A message for the user that explains the action. */
  userMessage?: string;
  /** Extension metadata sent with the action. */
  metadata?: A2uiMetadata;
  [key: string]: unknown;
}

/** An error that a surface reports to its listeners. */
export interface A2uiErrorPayload {
  /** A machine-readable code, for example `"VALIDATION_FAILED"`. */
  code: string;
  message: string;
  surfaceId?: string;
  /** The expression or function name that failed. */
  expression?: string;
  details?: Record<string, unknown>;
  [key: string]: unknown;
}

/** A non-fatal problem that a surface reports, for example a missing bound path. */
export interface A2uiWarningPayload {
  code: "MISSING_DATA_BINDING" | (string & {});
  /** The JSON Pointer the warning is about. */
  path?: string;
  message: string;
  surfaceId?: string;
  [key: string]: unknown;
}

/** Handler for the actions of a surface or a surface group. */
export type ActionListener = (action: ActionPayload) => void | Promise<void>;

/**
 * An {@link EventEmitter} whose `emitAndSettle` also waits for the promises
 * that its listeners return. Internal: the surface models use it so that
 * `dispatchAction` settles after asynchronous listeners finish.
 */
export class SettlingEventEmitter<T> extends EventEmitter<T> {
  private pending: unknown[] | undefined;

  subscribe(listener: EventListener<T>) {
    return super.subscribe((data) => {
      const result = listener(data);
      this.pending?.push(result);
      return result;
    });
  }

  /**
   * Calls every listener with `data`, then waits for the promises they
   * returned. A rejected promise is reported by `emit` and does not reject.
   *
   * @param data - The value passed to each listener.
   */
  async emitAndSettle(data: T) {
    const outer = this.pending;
    const pending: unknown[] = [];
    this.pending = pending;
    try {
      this.emit(data);
    } finally {
      this.pending = outer;
    }
    await Promise.allSettled(pending);
  }
}

/** Options for a {@link SurfaceModel}. */
export interface SurfaceModelOptions {
  /** The protocol version the surface speaks. Defaults to `"v1.0"`. */
  version?: ProtocolVersion;
  /** v0.9 theme parameters, for example `{ primaryColor: "#FF0000" }`. Defaults to `{}`. */
  theme?: Record<string, unknown>;
  /** Send the full data model with every outbound message. Defaults to `false`. */
  sendDataModel?: boolean;
  /** Surface-level metadata, for example `{ extensions }`. It is copied. */
  metadata?: A2uiMetadata;
  /** The id of the root component. Defaults to `"root"`. */
  rootId?: string;
  /** A data model to use. The surface owns it and disposes it. Defaults to an empty one. */
  dataModel?: DataModel;
}

/**
 * The state of one UI surface: its catalog, data model, components and
 * events. A `MessageProcessor` creates surfaces; renderers read them and
 * dispatch actions through them.
 *
 * @example
 * ```ts
 * const surface = new SurfaceModel("main", catalog, { version: "v1.0" });
 * surface.onAction.subscribe((action) => console.log(action.name));
 * surface.dataModel.set("/user/name", "Ada");
 * ```
 */
export class SurfaceModel {
  readonly id: string;
  /** The catalog that resolves components and functions on this surface. */
  readonly catalog: Catalog;
  readonly version: ProtocolVersion;
  readonly theme: Record<string, unknown>;
  readonly sendDataModel: boolean;
  readonly rootId: string;
  readonly dataModel: DataModel;
  readonly componentsModel: SurfaceComponentsModel;

  private _metadata: A2uiMetadata | undefined;
  private _disposed = false;
  private readonly _onAction = new SettlingEventEmitter<ActionPayload>();
  private readonly _onError = new SettlingEventEmitter<A2uiErrorPayload>();
  private readonly _onWarning = new SettlingEventEmitter<A2uiWarningPayload>();
  private readonly _onMetadataChanged = new EventEmitter<
    A2uiMetadata | undefined
  >();

  /** Fires with each dispatched action. */
  readonly onAction: EventSource<ActionPayload> = this._onAction;
  /** Fires with each reported error. */
  readonly onError: EventSource<A2uiErrorPayload> = this._onError;
  /** Fires with each reported warning. */
  readonly onWarning: EventSource<A2uiWarningPayload> = this._onWarning;
  /** Fires with the new metadata after it changes. */
  readonly onMetadataChanged: EventSource<A2uiMetadata | undefined> =
    this._onMetadataChanged;

  /**
   * @param id - The surface id.
   * @param catalog - The catalog of the surface. Its `refMap` finds child components.
   * @param options - Version, theme, `sendDataModel`, metadata, root id and data model.
   */
  constructor(id: string, catalog: Catalog, options: SurfaceModelOptions = {}) {
    this.id = id;
    this.catalog = catalog;
    this.version = options.version ?? "v1.0";
    this.theme = options.theme ?? {};
    this.sendDataModel = options.sendDataModel ?? false;
    this.rootId = options.rootId ?? "root";
    this._metadata = cloneJson(options.metadata);
    this.dataModel = options.dataModel ?? new DataModel();
    this.componentsModel = new SurfaceComponentsModel(catalog.refMap);
  }

  /** Whether {@link dispose} ran. */
  get disposed() {
    return this._disposed;
  }

  /** The surface metadata. Setting a different value copies it and fires `onMetadataChanged`. */
  get metadata() {
    return this._metadata;
  }

  set metadata(metadata: A2uiMetadata | undefined) {
    if (jsonEqual(this._metadata, metadata)) return;
    this._metadata = cloneJson(metadata);
    this._onMetadataChanged.emit(this._metadata);
  }

  /**
   * Sends an action to the `onAction` listeners.
   *
   * @param action - The action, as `ComponentContext.dispatchAction` builds it.
   * @returns A promise that settles after every listener, and the promises
   * they returned, finished.
   */
  dispatchAction(action: ActionPayload) {
    return this._onAction.emitAndSettle(action);
  }

  /**
   * Sends an error to the `onError` listeners, with `surfaceId` set to this surface.
   *
   * @param error - The error code, message and details.
   * @returns A promise that settles after every listener finished.
   */
  dispatchError(error: A2uiErrorPayload) {
    return this._onError.emitAndSettle({ ...error, surfaceId: this.id });
  }

  /**
   * Sends a warning to the `onWarning` listeners, with `surfaceId` set to this surface.
   *
   * @param warning - The warning code, message and path.
   * @returns A promise that settles after every listener finished.
   */
  dispatchWarning(warning: A2uiWarningPayload) {
    return this._onWarning.emitAndSettle({ ...warning, surfaceId: this.id });
  }

  /** Disposes the data model and the components, and removes every listener. */
  dispose() {
    this._disposed = true;
    this.dataModel.dispose();
    this.componentsModel.dispose();
    this._onAction.dispose();
    this._onError.dispose();
    this._onWarning.dispose();
    this._onMetadataChanged.dispose();
  }
}
