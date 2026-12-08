import { EventType } from "@ag-ui/client";
import type { BaseEvent } from "@ag-ui/client";

/** The parts of a Standard UI surface that a test sets. */
export interface StandardUISurfaceOptions {
  /** Default "shop". */
  catalogId?: string;
  /** Default "chat". */
  target?: string;
  /** Default "ready". */
  status?: "streaming" | "ready";
  /** The data model. Default `{}`. */
  data?: Record<string, unknown>;
  /** The revision of the surface. Default 0. */
  rev?: number;
  /** The render-tool call that made the surface. Left out for a fence. */
  toolCallId?: string;
}

/**
 * The `standard-ui` activity content of one surface, as the runtime sends
 * it. `document` is a Standard UI core document.
 */
export function standardUIContent(
  surfaceId: string,
  document: object,
  {
    catalogId = "shop",
    target = "chat",
    status = "ready",
    data = {},
    rev = 0,
    toolCallId,
  }: StandardUISurfaceOptions = {},
) {
  return {
    standardUI: "0.1",
    surfaceId,
    catalog: { id: catalogId },
    target,
    status,
    rev,
    document,
    data,
    options: { syncData: "always" },
    issues: [],
    results: {},
    ...(toolCallId === undefined ? {} : { attribution: { toolCallId } }),
  };
}

/** The `standard-ui` activity snapshot of {@link standardUIContent}. */
export function standardUISnapshot(
  surfaceId: string,
  document: object,
  options: StandardUISurfaceOptions = {},
): BaseEvent {
  return {
    type: EventType.ACTIVITY_SNAPSHOT,
    messageId: `standard-ui:${surfaceId}`,
    activityType: "standard-ui",
    content: standardUIContent(surfaceId, document, options),
    replace: true,
  };
}

/** A core document whose root is a Button labelled `label`. */
export function buttonDocument(label: string) {
  return {
    root: "root",
    components: { root: { type: "Button", props: { label } } },
  };
}
