import { A2uiRecursionError, A2uiValidationError } from "../errors";
import { MAX_GLOBAL_DEPTH } from "../state/surface-components-model";
import type { A2uiMessage } from "../types";
import { isRecord, parseJsonPointer } from "../utils";

/** The most components one `updateComponents` or `createSurface` may carry. */
export const MAX_COMPONENTS_PER_MESSAGE = 1000;

/** The message kinds this package processes, one per message. */
export const MESSAGE_KINDS = [
  "createSurface",
  "updateComponents",
  "updateDataModel",
  "deleteSurface",
] as const;

const VERSIONS = ["v0.9", "v0.9.1", "1.0"];

/** A `~` that is not `~0` or `~1` breaks a JSON Pointer. */
const BAD_ESCAPE = /~(?![01])/;

type Report = (message: string, path: string) => void;

/**
 * The `surfaceId` of a message, read without trusting its shape.
 *
 * @param message - The message as received.
 */
export function surfaceIdOf(message: unknown) {
  if (!isRecord(message)) return undefined;
  const kind = MESSAGE_KINDS.find((key) => Object.hasOwn(message, key));
  const body = kind === undefined ? undefined : message[kind];
  return isRecord(body) && typeof body.surfaceId === "string"
    ? body.surfaceId
    : undefined;
}

/**
 * Checks the structure of one agent-to-renderer message of A2UI v0.9 or v1.0
 * and adds what is wrong to `errors`. It checks the version, that there is
 * exactly one message kind, the surface id, the component ids and types,
 * data paths, the nesting depth and the component count. It does not check
 * component props against a catalog.
 *
 * @param message - The message as received.
 * @param errors - Receives one error per problem. Paths are relative to the
 *   message body, for example `"/components/0/id"`.
 * @returns True when the message is well formed.
 */
export function checkMessage(
  message: unknown,
  errors: A2uiValidationError[],
): message is A2uiMessage {
  const start = errors.length;
  const surfaceId = surfaceIdOf(message);
  const report: Report = (text, path) => {
    errors.push(
      new A2uiValidationError(text, undefined, undefined, { path, surfaceId }),
    );
  };
  const depth = deepestLevel(message, 0);
  if (depth > MAX_GLOBAL_DEPTH) {
    errors.push(
      new A2uiRecursionError(
        `Global recursion limit exceeded: Depth > ${MAX_GLOBAL_DEPTH}`,
        { depth },
        undefined,
        { surfaceId },
      ),
    );
    return false;
  }
  checkEnvelope(message, report);
  return errors.length === start;
}

function checkEnvelope(message: unknown, report: Report) {
  if (!isRecord(message)) return report("A message must be an object.", "/");
  const { version } = message;
  if (typeof version !== "string" || !VERSIONS.includes(version)) {
    return report(
      `Unsupported version ${JSON.stringify(version)}; use "v0.9" or "1.0".`,
      "/version",
    );
  }
  const kinds = MESSAGE_KINDS.filter((key) => Object.hasOwn(message, key));
  const kind = kinds[0];
  if (kinds.length !== 1 || kind === undefined) {
    return report(
      `A message must contain exactly one of ${MESSAGE_KINDS.join(", ")}.`,
      "/",
    );
  }
  const body = message[kind];
  if (!isRecord(body)) return report(`${kind} must be an object.`, "/");
  if (typeof body.surfaceId !== "string" || body.surfaceId === "") {
    return report("surfaceId must be a non-empty string.", "/surfaceId");
  }
  const isV10 = version === "1.0";
  switch (kind) {
    case "createSurface":
      return checkCreateSurface(body, isV10, report);
    case "updateComponents":
      return checkComponents(body.components, report);
    case "updateDataModel":
      return checkDataModelUpdate(body, isV10, report);
    case "deleteSurface":
      return;
  }
}

function checkCreateSurface(
  body: Record<string, unknown>,
  isV10: boolean,
  report: Report,
) {
  const { catalogId, sendDataModel, theme, components, dataModel, metadata } =
    body;
  const hasCatalogId = typeof catalogId === "string" && catalogId !== "";
  if (!hasCatalogId && (!isV10 || catalogId !== undefined)) {
    report("catalogId must be a non-empty string.", "/catalogId");
  }
  if (sendDataModel !== undefined && typeof sendDataModel !== "boolean") {
    report("sendDataModel must be a boolean.", "/sendDataModel");
  }
  if (!isV10) {
    if (theme !== undefined && !isRecord(theme)) {
      report("theme must be an object.", "/theme");
    }
    return;
  }
  if (dataModel !== undefined && !isRecord(dataModel)) {
    report("dataModel must be an object.", "/dataModel");
  }
  if (metadata !== undefined && !isRecord(metadata)) {
    report("metadata must be an object.", "/metadata");
  }
  if (components !== undefined) checkComponents(components, report);
}

function checkComponents(components: unknown, report: Report) {
  if (!Array.isArray(components) || components.length === 0) {
    return report("components must be a non-empty array.", "/components");
  }
  if (components.length > MAX_COMPONENTS_PER_MESSAGE) {
    return report(
      `A message may carry at most ${MAX_COMPONENTS_PER_MESSAGE} components.`,
      "/components",
    );
  }
  const ids = new Set<string>();
  components.forEach((component: unknown, index) => {
    const path = `/components/${index}`;
    if (!isRecord(component))
      return report("A component must be an object.", path);
    const { id, component: type } = component;
    if (typeof id !== "string" || id === "") {
      report("A component id must be a non-empty string.", `${path}/id`);
    } else if (ids.has(id)) {
      report(`Duplicate component id '${id}' in one message.`, `${path}/id`);
    } else {
      ids.add(id);
    }
    if (typeof type !== "string" || type === "") {
      report("component must name a component type.", `${path}/component`);
    }
  });
}

function checkDataModelUpdate(
  body: Record<string, unknown>,
  isV10: boolean,
  report: Report,
) {
  const { path } = body;
  if (isV10 && !Object.hasOwn(body, "value")) {
    report('value is required; send "value": null to delete.', "/value");
  }
  if (path === undefined || path === "") return;
  const problem = pointerProblem(path);
  if (problem) report(problem, "/path");
}

function pointerProblem(path: unknown) {
  if (typeof path !== "string" || !path.startsWith("/")) {
    return "path must be a JSON Pointer that starts with '/'.";
  }
  if (BAD_ESCAPE.test(path)) return `Invalid JSON Pointer escape in '${path}'.`;
  try {
    parseJsonPointer(path);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The deepest nesting level of `value`; stops one level past the limit. */
// The return type is explicit because the function calls itself (TS7023).
function deepestLevel(value: unknown, level: number): number {
  if (level > MAX_GLOBAL_DEPTH) return level;
  if (typeof value !== "object" || value === null) return level;
  const items = Array.isArray(value) ? value : Object.values(value);
  let deepest = level;
  for (const item of items) {
    deepest = Math.max(deepest, deepestLevel(item, level + 1));
    if (deepest > MAX_GLOBAL_DEPTH) break;
  }
  return deepest;
}
