import type {
  A2uiMessage,
  A2uiMetadata,
  ComponentInstance,
  ProtocolVersion,
} from "../types";

/** Create a surface. v1.0 may carry the first components and data inline. */
export interface CreateSurfaceOperation {
  type: "createSurface";
  surfaceId: string;
  /** Omitted only in v1.0: the processor picks the default catalog. */
  catalogId?: string;
  version: ProtocolVersion;
  /** v0.9 only. */
  theme?: Record<string, unknown>;
  sendDataModel: boolean;
  components?: ComponentInstance[];
  dataModel?: Record<string, unknown>;
  metadata?: A2uiMetadata;
}

/** Add or replace components on a surface. */
export interface UpdateComponentsOperation {
  type: "updateComponents";
  surfaceId: string;
  components: ComponentInstance[];
}

/** Write or delete one data model path. */
export interface UpdateDataModelOperation {
  type: "updateDataModel";
  surfaceId: string;
  /** A JSON Pointer; `"/"` is the whole data model. */
  path: string;
  /** The value to store. `undefined` deletes `path`; `null` is stored (v0.9 only). */
  value: unknown;
}

/** Delete a surface. */
export interface DeleteSurfaceOperation {
  type: "deleteSurface";
  surfaceId: string;
}

/** One message of either protocol version, in one internal shape. */
export type A2uiOperation =
  | CreateSurfaceOperation
  | UpdateComponentsOperation
  | UpdateDataModelOperation
  | DeleteSurfaceOperation;

/**
 * The protocol version of a message: `"v1.0"` for `"1.0"`, else `"v0.9"`.
 *
 * @param wireVersion - The `version` field of the message.
 */
export function protocolVersionOf(wireVersion: unknown) {
  const version: ProtocolVersion = wireVersion === "1.0" ? "v1.0" : "v0.9";
  return version;
}

/**
 * Turns a well-formed v0.9 or v1.0 message into an internal operation.
 * Deletion is the same in both: v0.9 deletes when `value` is absent, v1.0
 * when it is `null`; both become `value: undefined`.
 *
 * @param message - A message that passed `checkMessage`.
 */
export function toOperation(message: A2uiMessage) {
  const version = protocolVersionOf(message.version);
  if ("createSurface" in message) {
    if (message.version === "1.0") {
      const { surfaceId, catalogId, sendDataModel, components, dataModel } =
        message.createSurface;
      return {
        type: "createSurface",
        surfaceId,
        catalogId,
        version,
        sendDataModel: sendDataModel ?? false,
        components,
        dataModel,
        metadata: message.createSurface.metadata,
      } satisfies CreateSurfaceOperation;
    }
    const { surfaceId, catalogId, theme, sendDataModel } =
      message.createSurface;
    return {
      type: "createSurface",
      surfaceId,
      catalogId,
      version,
      theme,
      sendDataModel: sendDataModel ?? false,
    } satisfies CreateSurfaceOperation;
  }
  if ("updateComponents" in message) {
    const { surfaceId, components } = message.updateComponents;
    return {
      type: "updateComponents",
      surfaceId,
      components,
    } satisfies UpdateComponentsOperation;
  }
  if ("updateDataModel" in message) {
    const { surfaceId, path, value } = message.updateDataModel;
    const deletes = version === "v1.0" && value === null;
    return {
      type: "updateDataModel",
      surfaceId,
      path: path || "/",
      value: deletes ? undefined : value,
    } satisfies UpdateDataModelOperation;
  }
  return {
    type: "deleteSurface",
    surfaceId: message.deleteSurface.surfaceId,
  } satisfies DeleteSurfaceOperation;
}
