import { EventEmitter } from "../events";
import type { EventSource, Subscription } from "../events";
import { SettlingEventEmitter } from "./surface-model";
import type {
  A2uiErrorPayload,
  ActionPayload,
  SurfaceModel,
} from "./surface-model";

/**
 * The surfaces of one message stream. Forwards the actions and errors of
 * every surface it holds to its own `onAction` and `onError`.
 *
 * @example
 * ```ts
 * const group = new SurfaceGroupModel();
 * group.onAction.subscribe((action) => send(action));
 * group.addSurface(new SurfaceModel("main", catalog));
 * group.deleteSurface("main");
 * ```
 */
export class SurfaceGroupModel {
  private readonly surfaces = new Map<string, SurfaceModel>();
  private readonly forwards = new Map<string, Subscription[]>();
  private readonly _onSurfaceCreated = new EventEmitter<SurfaceModel>();
  private readonly _onSurfaceDeleted = new EventEmitter<string>();
  private readonly _onAction = new SettlingEventEmitter<ActionPayload>();
  private readonly _onError = new EventEmitter<A2uiErrorPayload>();

  /** Fires with each surface after it is added. */
  readonly onSurfaceCreated: EventSource<SurfaceModel> = this._onSurfaceCreated;
  /** Fires with the id of each surface after it is deleted. */
  readonly onSurfaceDeleted: EventSource<string> = this._onSurfaceDeleted;
  /** Fires with each action of every surface in the group. */
  readonly onAction: EventSource<ActionPayload> = this._onAction;
  /** Fires with each error of every surface, and with errors from {@link emitError}. */
  readonly onError: EventSource<A2uiErrorPayload> = this._onError;

  /** The surfaces by id. */
  readonly surfacesMap: ReadonlyMap<string, SurfaceModel> = this.surfaces;

  getSurface(id: string) {
    return this.surfaces.get(id);
  }

  /**
   * Adds a surface and fires `onSurfaceCreated`. A surface whose id is already
   * in the group is ignored with a console warning.
   *
   * @param surface - The surface to add. The group owns it from now on.
   */
  addSurface(surface: SurfaceModel) {
    if (this.surfaces.has(surface.id)) {
      console.warn(`Surface ${surface.id} already exists. Ignoring.`);
      return;
    }
    this.surfaces.set(surface.id, surface);
    this.forwards.set(surface.id, [
      surface.onAction.subscribe((action) =>
        this._onAction.emitAndSettle(action),
      ),
      surface.onError.subscribe((error) => this._onError.emit(error)),
    ]);
    this._onSurfaceCreated.emit(surface);
  }

  /**
   * Stops forwarding the events of a surface, disposes it and fires
   * `onSurfaceDeleted`. An unknown id does nothing.
   *
   * @param id - The surface id.
   */
  deleteSurface(id: string) {
    const surface = this.surfaces.get(id);
    if (!surface) return;
    const subscriptions = this.forwards.get(id) ?? [];
    for (const subscription of subscriptions) subscription.unsubscribe();
    this.forwards.delete(id);
    this.surfaces.delete(id);
    surface.dispose();
    this._onSurfaceDeleted.emit(id);
  }

  /**
   * Sends an error that belongs to no single surface to the `onError` listeners.
   *
   * @param error - The error code, message and details.
   */
  emitError(error: A2uiErrorPayload) {
    this._onError.emit(error);
  }

  /** Deletes every surface, then removes every listener. */
  dispose() {
    const ids = [...this.surfaces.keys()];
    for (const id of ids) this.deleteSurface(id);
    this._onSurfaceCreated.dispose();
    this._onSurfaceDeleted.dispose();
    this._onAction.dispose();
    this._onError.dispose();
  }
}
