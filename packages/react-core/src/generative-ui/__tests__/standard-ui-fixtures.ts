// Test fixtures for Standard UI surfaces: the `standard-ui` activity event
// that the runtime sends for one surface, and small documents.
import { activitySnapshotEvent } from "../../__tests__/utils/test-helpers";

/** A component of a Standard UI document, keyed by its id in `components`. */
interface DocumentComponent {
  type: string;
  props?: Record<string, unknown>;
  children?: string[];
  handlers?: Record<string, { do: string; name: string }[]>;
}

/** A Standard UI document with the root component `root`. */
export function standardUIDocument(
  components: Record<string, DocumentComponent>,
) {
  return { root: "root", components };
}

/** A document whose root is a Button with `label`. */
export function buttonDocument(label: string) {
  return standardUIDocument({
    root: { type: "Button", props: { label } },
  });
}

/**
 * The `standard-ui` activity snapshot of a new surface of catalog `shop`,
 * as the runtime sends it. `attribution.toolCallId` marks the surface of a
 * render tool call; a surface of a markdown fence has none.
 */
export function standardUISnapshot({
  surfaceId,
  document,
  target = "chat",
  toolCallId,
}: {
  surfaceId: string;
  document: ReturnType<typeof standardUIDocument>;
  target?: string;
  toolCallId?: string;
}) {
  return activitySnapshotEvent({
    messageId: `standard-ui:${surfaceId}`,
    activityType: "standard-ui",
    content: {
      standardUI: "0.1",
      surfaceId,
      catalog: { id: "shop" },
      target,
      status: "ready",
      rev: 0,
      document,
      data: {},
      options: { syncData: "always" },
      ...(toolCallId === undefined ? {} : { attribution: { toolCallId } }),
    },
  });
}
