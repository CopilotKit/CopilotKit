import {
  A2uiCatalogError,
  A2uiDataError,
  A2uiError,
  A2uiExpressionError,
  A2uiIntegrityError,
  A2uiRecursionError,
  A2uiStateError,
  A2uiValidationError,
} from "../errors";
import type { ActionPayload, SurfaceModel } from "../state/surface-model";
import type { A2uiMetadata, ProtocolVersion } from "../types";
import { cloneJson, isRecord } from "../utils";

/** The `version` field of a renderer-to-agent message. */
export type WireVersion = "v0.9" | "1.0";

/** The `action` of a renderer-to-agent action message. */
export interface OutboundAction {
  name: string;
  surfaceId: string;
  sourceComponentId: string;
  /** ISO 8601 time of the action. */
  timestamp: string;
  context: Record<string, unknown>;
  userMessage?: string;
  catalogId?: string;
  metadata?: A2uiMetadata;
}

/** A user action, sent to the agent. */
export interface ActionMessage {
  version: WireVersion;
  action: OutboundAction;
}

/** The `error` of a renderer-to-agent error message. */
export interface OutboundError {
  /** `"VALIDATION_FAILED"`, `"INTEGRITY_ERROR"`, `"CATALOG_NOT_FOUND"`, ... */
  code: string;
  surfaceId: string;
  /** JSON Pointer to the failed field. Always set for `"VALIDATION_FAILED"`. */
  path?: string;
  message: string;
}

/** A processing error, sent to the agent. */
export interface ErrorMessage {
  version: WireVersion;
  error: OutboundError;
}

/** A message this package sends to the agent. */
export type OutboundMessage = ActionMessage | ErrorMessage;

/**
 * The data models of the surfaces created with `sendDataModel: true`. Send it
 * in the transport metadata (A2A: `a2uiClientDataModel`), not in a message.
 */
export interface ClientDataModel {
  version: WireVersion;
  /** Surface id to the surface's whole data model. */
  surfaces: Record<string, unknown>;
}

/**
 * The wire `version` of a protocol version.
 *
 * @param version - `"v0.9"` or `"v1.0"`.
 */
export function toWireVersion(version: ProtocolVersion) {
  const wire: WireVersion = version === "v1.0" ? "1.0" : "v0.9";
  return wire;
}

/**
 * Builds the renderer-to-agent message of one action. The optional fields
 * (`userMessage`, `catalogId`, `metadata`) are sent only when set.
 *
 * @param action - The action a surface dispatched.
 * @param version - The protocol version of the surface.
 * @example
 * ```ts
 * buildActionMessage(action, "v1.0"); // { version: "1.0", action: { name, ... } }
 * ```
 */
export function buildActionMessage(
  action: ActionPayload,
  version: ProtocolVersion,
) {
  const { name, surfaceId, sourceComponentId, timestamp, context } = action;
  const body: OutboundAction = {
    name,
    surfaceId,
    sourceComponentId,
    timestamp,
    context,
  };
  if (action.userMessage !== undefined) body.userMessage = action.userMessage;
  if (action.catalogId !== undefined) body.catalogId = action.catalogId;
  if (action.metadata !== undefined) body.metadata = action.metadata;
  const message: ActionMessage = {
    version: toWireVersion(version),
    action: body,
  };
  return message;
}

/**
 * Builds the renderer-to-agent message of a processing error. The code
 * follows the error class: `A2uiRecursionError` gives
 * `"RECURSION_LIMIT_EXCEEDED"`, integrity and state errors
 * `"INTEGRITY_ERROR"`, catalog errors `"CATALOG_NOT_FOUND"`, data errors
 * `"DATA_ERROR"`, expression errors `"EXPRESSION_ERROR"`, other validation
 * errors `"VALIDATION_FAILED"` (with `path`, `"/"` by default), any other
 * `A2uiError` its own code, and anything else `"INTERNAL_ERROR"`.
 *
 * @param error - The error that was raised.
 * @param version - The protocol version of the message that failed.
 * @param surfaceId - The surface, when the error does not name one.
 */
export function buildErrorMessage(
  error: unknown,
  version: ProtocolVersion,
  surfaceId?: string,
) {
  const a2uiError = error instanceof A2uiError ? error : undefined;
  const code = errorCode(error);
  const path =
    a2uiError?.path ?? (code === "VALIDATION_FAILED" ? "/" : undefined);
  const body: OutboundError = {
    code,
    surfaceId: a2uiError?.surfaceId ?? surfaceId ?? "",
    message: error instanceof Error ? error.message : String(error),
  };
  if (path !== undefined) body.path = path;
  const message: ErrorMessage = {
    version: toWireVersion(version),
    error: body,
  };
  return message;
}

function errorCode(error: unknown) {
  if (error instanceof A2uiRecursionError) return "RECURSION_LIMIT_EXCEEDED";
  if (error instanceof A2uiIntegrityError || error instanceof A2uiStateError) {
    return "INTEGRITY_ERROR";
  }
  if (error instanceof A2uiCatalogError) return "CATALOG_NOT_FOUND";
  if (error instanceof A2uiDataError) return "DATA_ERROR";
  if (error instanceof A2uiExpressionError) return "EXPRESSION_ERROR";
  if (error instanceof A2uiValidationError) return "VALIDATION_FAILED";
  if (error instanceof A2uiError) return error.code;
  return "INTERNAL_ERROR";
}

/**
 * Collects the data models of surfaces into the spec's client data model
 * shape. The data is copied.
 *
 * @param surfaces - The surfaces to include.
 * @param version - The protocol version of those surfaces.
 */
export function buildClientDataModel(
  surfaces: Iterable<SurfaceModel>,
  version: ProtocolVersion,
) {
  const dataModel: ClientDataModel = {
    version: toWireVersion(version),
    surfaces: {},
  };
  for (const surface of surfaces) {
    dataModel.surfaces[surface.id] = cloneJson(surface.dataModel.get("/"));
  }
  return dataModel;
}

/**
 * Reads an action message back from text, for example to show a user
 * message that holds one as the action it stands for.
 *
 * @param text - A message's text.
 * @returns The action message, or `undefined` when the text is not one.
 */
export function readActionMessage(text: string): ActionMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed.action)) return undefined;
  const { version, action } = parsed;
  if (version !== "v0.9" && version !== "1.0") return undefined;
  if (typeof action.name !== "string") return undefined;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the checks above cover the fields a reader relies on
  return parsed as unknown as ActionMessage;
}
