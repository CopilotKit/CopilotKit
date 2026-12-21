import { EventEmitter } from "../events";
import type { EventSource } from "../events";
import type { A2uiMetadata } from "../types";
import { jsonEqual } from "../utils";

/**
 * The state of one component on a surface: its id, its catalog type, its
 * props and its metadata. Renderers subscribe to `onUpdated` to redraw.
 *
 * @example
 * ```ts
 * const text = new ComponentModel("title", "Text", { text: "Hello" });
 * text.onUpdated.subscribe((model) => console.log(model.properties));
 * text.applyUpdate({ text: "Hi" }, undefined);
 * ```
 */
export class ComponentModel {
  readonly id: string;
  readonly type: string;
  private _properties: Record<string, unknown>;
  private _metadata: A2uiMetadata | undefined;
  private readonly _onUpdated = new EventEmitter<ComponentModel>();
  private readonly _onMetadataChanged = new EventEmitter<
    A2uiMetadata | undefined
  >();

  /** Fires with this model after its props change. */
  readonly onUpdated: EventSource<ComponentModel> = this._onUpdated;
  /** Fires with the new metadata after it changes. */
  readonly onMetadataChanged: EventSource<A2uiMetadata | undefined> =
    this._onMetadataChanged;

  /**
   * @param id - The component id, unique on its surface.
   * @param type - The catalog type name, for example `"Button"`.
   * @param initialProperties - The props, without the `id` and `component` keys.
   * @param metadata - Optional component-level metadata, for example `{ extensions }`.
   */
  constructor(
    id: string,
    type: string,
    initialProperties: Record<string, unknown>,
    metadata?: A2uiMetadata,
  ) {
    this.id = id;
    this.type = type;
    this._properties = initialProperties;
    this._metadata = metadata;
  }

  /** The current props. Setting them always fires `onUpdated`. */
  get properties() {
    return this._properties;
  }

  set properties(properties: Record<string, unknown>) {
    this._properties = properties;
    this._onUpdated.emit(this);
  }

  /** The current metadata. Setting a different value fires `onMetadataChanged`. */
  get metadata() {
    return this._metadata;
  }

  set metadata(metadata: A2uiMetadata | undefined) {
    if (jsonEqual(this._metadata, metadata)) return;
    this._metadata = metadata;
    this._onMetadataChanged.emit(metadata);
  }

  /**
   * Replaces the props and the metadata. Fires `onUpdated` only when the props
   * differ by value, and `onMetadataChanged` only when the metadata differs.
   *
   * @param newProperties - The new props.
   * @param newMetadata - The new metadata, or `undefined` to clear it.
   */
  applyUpdate(
    newProperties: Record<string, unknown>,
    newMetadata: A2uiMetadata | undefined,
  ) {
    const propsChanged = !jsonEqual(this._properties, newProperties);
    const metadataChanged = !jsonEqual(this._metadata, newMetadata);
    if (propsChanged) this._properties = newProperties;
    if (metadataChanged) this._metadata = newMetadata;
    if (propsChanged) this._onUpdated.emit(this);
    if (metadataChanged) this._onMetadataChanged.emit(newMetadata);
  }

  /** Removes every listener. */
  dispose() {
    this._onUpdated.dispose();
    this._onMetadataChanged.dispose();
  }
}
