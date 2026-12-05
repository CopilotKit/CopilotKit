import { useCopilotKit } from "../providers";
import type { ReactActivityMessageRenderer } from "../types/react-activity-message-renderer";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  A2UIProvider,
  useA2UIActions,
  useA2UIError,
  A2UIRenderer,
  initializeDefaultCatalog,
  injectStyles,
  DEFAULT_SURFACE_ID,
  ROOT_COMPONENT_ID,
  CreateSurfaceMessageSchemaV1,
} from "@copilotkit/a2ui-renderer";
import type { Theme, A2UIClientEventMessage } from "@copilotkit/a2ui-renderer";
import {
  A2UILifecycleFields,
  A2UIBuildingState,
  A2UIRetryingState,
  A2UIRecoveryFailure,
  resolveDebugExposure,
} from "./A2UIRecoveryStates";
import type { A2UIRecoveryRendererOptions } from "./A2UIRecoveryStates";

/**
 * The container key used to wrap A2UI operations for explicit detection.
 * Must match A2UI_OPERATIONS_KEY in @ag-ui/a2ui-middleware and copilotkit.a2ui (Python).
 */
const A2UI_OPERATIONS_KEY = "a2ui_operations";

// Initialize the React renderer's component catalog and styles once
let initialized = false;
function ensureInitialized() {
  if (!initialized) {
    initializeDefaultCatalog();
    injectStyles();
    initialized = true;
  }
}

/**
 * User action with dataContextPath, as dispatched by A2UI components.
 */
export type A2UIUserAction = {
  name: string;
  sourceComponentId: string;
  surfaceId: string;
  timestamp: string;
  context?: Record<string, unknown>;
  dataContextPath?: string;
  /** Optional native action details retained when forwarding to the agent. */
  catalogId?: string;
  userMessage?: string;
  metadata?: { extensions?: Record<string, unknown> };
};

/**
 * Intercept an A2UI user action before it reaches the agent.
 *
 * Called with the dispatched action and a `forward` helper that runs the agent
 * with the (optionally modified) action. The return value drives the default
 * forwarding:
 * - return `null` → the app handled it client-side (e.g. a `navigate` event);
 *   the action is NOT forwarded to the agent.
 * - return an `A2UIUserAction` → that (possibly modified) action is forwarded.
 * - return `undefined` / `void` → the original action is forwarded unchanged.
 *
 * `forward` is provided for advanced cases where you want to do async work and
 * forward manually; if you call it yourself, return `null` to suppress the
 * default forward and avoid running the agent twice.
 */
export type A2UIActionInterceptor = (
  action: A2UIUserAction,
  forward: (action?: A2UIUserAction) => Promise<void>,
) => void | A2UIUserAction | null | Promise<void | A2UIUserAction | null>;

export type A2UIMessageRendererOptions = {
  theme: Theme;
  /** Optional component catalog to pass to A2UIProvider */
  catalog?: any;
  /** Optional custom loading component shown while the A2UI surface is building. */
  loadingComponent?: React.ComponentType;
  /**
   * Pre-paint recovery/loading UX options (OSS-162): timing before the
   * "Retrying…" sub-label appears + how much retry/debug detail to surface.
   */
  recovery?: A2UIRecoveryRendererOptions;
  /**
   * Intercept actions before they reach the agent. Lets an app handle an action
   * client-side (e.g. `navigate`) instead of forwarding every action. See
   * {@link A2UIActionInterceptor}.
   */
  onAction?: A2UIActionInterceptor;
};

/**
 * The `a2ui-surface` activity carries the WHOLE generative-UI lifecycle on one
 * stable messageId (OSS-162): pre-paint `status` ("building" | "retrying" |
 * "failed") with recovery detail, then `a2ui_operations` on paint. The states
 * swap in place, so the painted surface replaces the skeleton with no extra
 * coordination. `.passthrough()` preserves operations + any future fields.
 */
const A2UISurfaceContentSchema = z
  .object({
    a2ui_operations: z.array(z.any()).optional(),
    ...A2UILifecycleFields,
  })
  .passthrough();

const IS_DEVELOPMENT = process.env.NODE_ENV !== "production";

/**
 * How long to wait for a surface to report its first paint before giving up on
 * the loader cross-over. Reaching it also means `onReady` never fired, which is
 * the signal the warning below reports.
 */
const PAINT_FALLBACK_MS = 8000;

/**
 * Names the operation kinds a surface received, for a warning that has to say
 * what did arrive as well as what did not.
 *
 * @param operations - The operations grouped under one surface.
 * @returns A comma-separated list of operation keys, or "none".
 */
function describeOperationKinds(operations: any[]): string {
  const kinds = new Set<string>();
  for (const operation of operations) {
    if (!operation || typeof operation !== "object") continue;
    for (const key of Object.keys(operation)) {
      if (key !== "version") kinds.add(key);
    }
  }
  return kinds.size === 0 ? "none" : Array.from(kinds).join(", ");
}

/**
 * Reports surfaces that received operations and never painted.
 *
 * Reaching {@link PAINT_FALLBACK_MS} with no `onReady` means the operations were
 * accepted, were not malformed enough to raise the provider's error state, and
 * still put nothing on screen. Left alone that is invisible: the loader drops,
 * the turn finishes, and the only trace is an empty placeholder above the reply.
 *
 * `surfaceHasRenderableContent` already knows which half is missing, so the
 * warning says which rather than making the reader re-derive it.
 *
 * @param grouped - Operations grouped by surface id.
 */
function warnAboutUnpaintedSurfaces(grouped: Map<string, any[]>): void {
  for (const [surfaceId, operations] of grouped) {
    if (surfaceHasRenderableContent(operations)) continue;

    const components = operations.flatMap(getOperationComponents);
    const cause =
      components.length === 0
        ? "no updateComponents operation arrived, so the surface was never given anything to draw"
        : 'its components address their values by "path" and no updateDataModel carried a non-empty value, so every bound component drew empty';

    console.warn(
      `[CopilotKit] A2UI surface "${surfaceId}" received operations and never ` +
        `painted after ${String(PAINT_FALLBACK_MS)}ms: ${cause}. ` +
        `Operations received: ${describeOperationKinds(operations)}. ` +
        `The payload was accepted, so check what the agent sent rather than the ` +
        `client wiring. This warning is development-only.`,
    );
  }
}

/**
 * Names the component ids a surface was sent, for a warning about the one id
 * that is missing.
 *
 * @param operations - The operations grouped under one surface.
 * @returns A quoted, comma-separated list of ids, or "none".
 */
function describeComponentIds(operations: any[]): string {
  const ids: string[] = [];
  for (const operation of operations) {
    for (const component of getOperationComponents(operation)) {
      const id = component?.id;
      if (typeof id === "string" && !ids.includes(id)) ids.push(id);
    }
  }
  return ids.length === 0 ? "none" : ids.map((id) => `"${id}"`).join(", ");
}

/**
 * Reports a surface that is still waiting for its {@link ROOT_COMPONENT_ID}
 * component once its operations have stopped arriving.
 *
 * Both renderers begin walking a surface at that one id, and treat an id they
 * cannot find as not arrived yet — an animated placeholder. That is right while
 * operations stream. Once they have stopped it is not waiting, it is stuck, and
 * every other check calls it healthy: the surface exists, `processMessages` did
 * not throw, the component types were never reached, and
 * `surfaceHasRenderableContent` says yes on the strength of components plus a
 * data model, so `onReady` fires and the never-painted report is suppressed.
 * A complete, accepted payload therefore animates a grey box forever in silence.
 *
 * Reads the live components model rather than scanning the operations for the
 * id, so it covers every way the root can fail to resolve — not only a payload
 * that never named one.
 *
 * @param surfaceId - The surface the operations were addressed to.
 * @param operations - The operations processed for that surface.
 * @param surface - The live surface model, already known to exist.
 */
export function warnAboutUnresolvedRoot(
  surfaceId: string,
  operations: any[],
  surface: any,
): void {
  if (surface?.componentsModel?.get?.(ROOT_COMPONENT_ID)) return;

  // No components at all is the never-painted report's case, and it names the
  // cause better than this one can. Reporting both would say it twice.
  const components = operations.flatMap(getOperationComponents);
  if (components.length === 0) return;

  const rootWasSent = components.some((c) => c?.id === ROOT_COMPONENT_ID);

  const cause = rootWasSent
    ? `a component with id "${ROOT_COMPONENT_ID}" WAS sent, so the components ` +
      `did not reach the surface's model — check for an A2UI render error above, ` +
      `or a catalog that took none of them`
    : `the components it received are named ${describeComponentIds(operations)}, ` +
      `and none of them is "${ROOT_COMPONENT_ID}" — rename the entry-point ` +
      `component to "${ROOT_COMPONENT_ID}", and make every other component ` +
      `reachable from it through child/children`;

  console.warn(
    `[CopilotKit] A2UI surface "${surfaceId}" has no "${ROOT_COMPONENT_ID}" ` +
      `component ${String(PAINT_FALLBACK_MS)}ms after its last operations were ` +
      `processed, so it is showing the placeholder for a component that has not ` +
      `arrived yet and will keep showing it: ${cause}. Operations received: ` +
      `${describeOperationKinds(operations)}. This warning is development-only.`,
  );
}

export function createA2UIMessageRenderer(
  options: A2UIMessageRendererOptions,
): ReactActivityMessageRenderer<any> {
  const { theme, catalog, loadingComponent, recovery, onAction } = options;
  const showAfterMs = recovery?.showAfterMs ?? 2000;
  const showAfterAttempts = recovery?.showAfterAttempts ?? 2;
  const optionDebugExposure = recovery?.debugExposure ?? "collapsed";
  // Messages whose surface this renderer has already shown. A message that
  // mounts again (a virtualized row scrolled back into view, a list re-keyed)
  // shows its surface at once rather than crossing over from the loader again.
  const shownMessageIds = new Set<string>();

  return {
    activityType: "a2ui-surface",
    content: A2UISurfaceContentSchema,
    render: ({ content, agent, message }) => {
      ensureInitialized();
      const messageId = message?.id;

      // Start from the operations the message already carries: a message
      // that mounts again has them from its first render.
      const [operations, setOperations] = useState<any[]>(() => {
        const incoming = content?.[A2UI_OPERATIONS_KEY];
        return Array.isArray(incoming) ? incoming : [];
      });
      const { copilotkit } = useCopilotKit();

      const lastContentRef = useRef<unknown>(null);
      useEffect(() => {
        // Skip if same content reference
        if (content === lastContentRef.current) return;
        lastContentRef.current = content;

        const incoming = content?.[A2UI_OPERATIONS_KEY];
        if (!content || !Array.isArray(incoming)) {
          setOperations([]);
          return;
        }

        setOperations(incoming);
      }, [content]);

      // Group operations by surface ID
      const groupedOperations = useMemo(() => {
        const groups = new Map<string, any[]>();

        for (const operation of operations) {
          const surfaceId =
            getOperationSurfaceId(operation) ?? DEFAULT_SURFACE_ID;

          if (!groups.has(surfaceId)) {
            groups.set(surfaceId, []);
          }
          groups.get(surfaceId)!.push(operation);
        }

        return groups;
      }, [operations]);

      const hasOps = groupedOperations.size > 0;

      // Read by the paint-fallback timer below, whose effect deliberately does
      // not depend on the grouping (see there). Assigned during render, like
      // `lastLoaderContentRef` further down.
      const groupedOperationsRef = useRef(groupedOperations);
      groupedOperationsRef.current = groupedOperations;

      // Renders the pre-paint lifecycle state for a given content snapshot.
      const renderLifecycle = (c: any) => {
        const status = c?.status;
        const debugExposure = resolveDebugExposure(c, optionDebugExposure);
        if (status === "failed") {
          return (
            <A2UIRecoveryFailure content={c} debugExposure={debugExposure} />
          );
        }
        if (status === "retrying") {
          return (
            <A2UIRetryingState
              content={c}
              showAfterMs={showAfterMs}
              showAfterAttempts={showAfterAttempts}
              debugExposure={debugExposure}
            />
          );
        }
        // "building" / default: a host-supplied loader wins; else the skeleton.
        if (loadingComponent) {
          const LoadingComponent = loadingComponent;
          return <LoadingComponent />;
        }
        return <A2UIBuildingState content={c} />;
      };

      // Remember the last pre-paint snapshot so the hand-off below keeps showing
      // exactly what was on screen (building skeleton w/ its count, or the retry
      // status) instead of flickering to a generic one.
      const lastLoaderContentRef = useRef<any>(null);
      // Track from the CONTENT (not the lagging operations state) so a paint
      // snapshot never clobbers the last genuine pre-paint snapshot.
      const contentHasOps =
        Array.isArray(content?.[A2UI_OPERATIONS_KEY]) &&
        content[A2UI_OPERATIONS_KEY].length > 0;
      if (!contentHasOps) lastLoaderContentRef.current = content;

      // Cross-over: hold the loader in-flow while the surface mounts + paints
      // OFFSCREEN, then swap the instant the surface reports its first painted
      // content (onReady). That makes the card REPLACE the skeleton with no gap,
      // independent of stream latency / payload size / machine speed — a fixed
      // delay can't, since the "right" delay varies with all of those. The timer
      // below is only a safety fallback if onReady never fires. (OSS-162)
      //
      //
      // A surface already shown for this message (see `shownMessageIds`) has
      // nothing to cross over from: it shows at once, with no loader.
      const [surfaceReady, setSurfaceReady] = useState(
        () =>
          hasOps && messageId !== undefined && shownMessageIds.has(messageId),
      );
      const readyRef = useRef(false);
      useEffect(() => {
        if (messageId === undefined) return;
        if (surfaceReady) shownMessageIds.add(messageId);
        else if (!hasOps) shownMessageIds.delete(messageId);
      }, [messageId, surfaceReady, hasOps]);
      const markSurfaceReady = useCallback(() => {
        if (readyRef.current) return;
        readyRef.current = true;
        // One frame so the painted surface is on-screen before the loader drops.
        requestAnimationFrame(() => setSurfaceReady(true));
      }, []);
      useEffect(() => {
        if (!hasOps) {
          setSurfaceReady(false);
          readyRef.current = false;
          return;
        }
        const t = setTimeout(() => {
          setSurfaceReady(true); // fallback only
          // Reaching the fallback means `onReady` never fired. The timer is not
          // cleared when a surface does paint, so `readyRef` is what separates a
          // late tick after a healthy paint from a surface that never painted.
          if (IS_DEVELOPMENT && !readyRef.current) {
            warnAboutUnpaintedSurfaces(groupedOperationsRef.current);
          }
        }, PAINT_FALLBACK_MS);
        return () => clearTimeout(t);
      }, [hasOps]);

      if (!hasOps) {
        // No painted surface yet → render the pre-paint lifecycle state. These
        // share this activity's messageId, so the painted surface below replaces
        // them in place once operations arrive.
        return renderLifecycle(content);
      }

      const surfaces = (
        <div className="cpk:flex cpk:min-h-0 cpk:flex-1 cpk:flex-col cpk:gap-6 cpk:overflow-auto cpk:py-6">
          {Array.from(groupedOperations.entries()).map(([surfaceId, ops]) => (
            <ReactSurfaceHost
              key={surfaceId}
              surfaceId={surfaceId}
              operations={ops}
              theme={theme}
              agent={agent}
              copilotkit={copilotkit}
              catalog={catalog}
              onAction={onAction}
              onReady={markSurfaceReady}
            />
          ))}
        </div>
      );

      // Stable tree: ReactSurfaceHost stays MOUNTED in the same position across
      // the hold→ready swap (only its wrapper styling toggles), so the surface
      // painted OFFSCREEN during the hold is preserved — not remounted, which
      // would reintroduce the very gap we're closing. The loader sits on top
      // until ready, then is removed and the surface drops into normal flow.
      return (
        <div style={{ position: "relative" }}>
          <div
            aria-hidden={!surfaceReady}
            style={
              surfaceReady
                ? undefined
                : {
                    position: "absolute",
                    inset: 0,
                    opacity: 0,
                    pointerEvents: "none",
                  }
            }
          >
            {surfaces}
          </div>
          {!surfaceReady &&
            renderLifecycle(lastLoaderContentRef.current ?? content)}
        </div>
      );
    },
  };
}

type ReactSurfaceHostProps = {
  surfaceId: string;
  operations: any[];
  theme: Theme;
  agent: any;
  copilotkit: any;
  /** Optional component catalog to pass to A2UIProvider */
  catalog?: any;
  /** Optional interceptor run before an action is forwarded to the agent. */
  onAction?: A2UIActionInterceptor;
  /** Fired once the surface has processed its first operations (painted). */
  onReady?: () => void;
};

/**
 * Orchestrates a single A2UI user action: runs the optional `onAction`
 * interceptor first, then forwards to the agent unless the interceptor
 * suppressed it (returned `null`). Exported for unit testing; the wiring lives
 * in {@link ReactSurfaceHost}.
 */
export async function runA2UIAction({
  message,
  agent,
  copilotkit,
  onAction,
}: {
  message: A2UIClientEventMessage;
  agent: any;
  copilotkit: any;
  onAction?: A2UIActionInterceptor;
}): Promise<void> {
  if (!agent) return;

  const action = message.userAction as A2UIUserAction | undefined;

  // Forward to the agent, swapping in the (possibly modified) userAction while
  // preserving the rest of the original client-event envelope. Always restores
  // the prior properties afterwards so `a2uiAction` does not leak into later
  // runs. Called with no argument → the original message is forwarded as-is.
  const forward = async (forwardAction?: A2UIUserAction) => {
    const a2uiAction =
      forwardAction !== undefined
        ? { ...message, userAction: forwardAction }
        : message;
    try {
      copilotkit.setProperties({
        ...copilotkit.properties,
        a2uiAction,
      });

      await copilotkit.runAgent({ agent });
    } finally {
      if (copilotkit.properties) {
        const { a2uiAction: _omit, ...rest } = copilotkit.properties;
        copilotkit.setProperties(rest);
      }
    }
  };

  if (onAction && action) {
    const result = await onAction(action, forward);
    // null → the app handled it client-side; do NOT forward to the agent.
    if (result === null) return;
    // a returned action → forward the (possibly modified) action.
    if (result) {
      await forward(result);
      return;
    }
    // void/undefined falls through → forward unchanged (default preserved).
  }

  await forward();
}

/**
 * Renders a single A2UI surface using the React renderer.
 * Wraps A2UIProvider + A2UIRenderer and bridges actions back to CopilotKit.
 */
function ReactSurfaceHost({
  surfaceId,
  operations,
  theme,
  agent,
  copilotkit,
  catalog,
  onAction,
  onReady,
}: ReactSurfaceHostProps) {
  // Bridge: when the React renderer dispatches an action, forward to CopilotKit
  const handleAction = useCallback(
    (message: A2UIClientEventMessage) =>
      runA2UIAction({ message, agent, copilotkit, onAction }),
    [agent, copilotkit, onAction],
  );

  return (
    <div className="cpk:flex cpk:w-full cpk:flex-none cpk:flex-col cpk:gap-4">
      <A2UIProvider onAction={handleAction} theme={theme} catalog={catalog}>
        <SurfaceMessageProcessor
          surfaceId={surfaceId}
          operations={operations}
          onReady={onReady}
        />
        <A2UISurfaceOrError surfaceId={surfaceId} onReady={onReady} />
      </A2UIProvider>
    </div>
  );
}

/**
 * Renders the A2UI surface, or an error message if processing failed.
 * Must be a child of A2UIProvider to access the error state.
 */
function A2UISurfaceOrError({
  surfaceId,
  onReady,
}: {
  surfaceId: string;
  onReady?: () => void;
}) {
  const error = useA2UIError();
  // A rejected first snapshot can have no live root. Still reveal its error
  // promptly, rather than leaving the failure hidden behind the loader.
  useEffect(() => {
    if (error) onReady?.();
  }, [error, onReady]);
  return (
    <>
      {error && (
        <div
          role="alert"
          className="cpk:rounded-lg cpk:border cpk:border-red-200 cpk:bg-red-50 cpk:p-3 cpk:text-sm cpk:text-red-700"
        >
          A2UI render error: {error}
        </div>
      )}
      <A2UIRenderer surfaceId={surfaceId} className="cpk:flex cpk:flex-1" />
    </>
  );
}

/**
 * Full activity snapshots repeat creation. Native 1.0 can carry the current
 * components and data inline there, so replay changed initialization data and
 * components as updates for an existing surface. Compare against the previous
 * wire snapshot, rather than the SDK's mutable data model, to retain local edits.
 * Retain invalid or version-changing creates for the
 * provider/SDK to reject, instead of sanitizing them while replaying.
 */
function replaySnapshotOperations(
  operations: any[],
  existing: any,
  previousOperations: any[],
): any[] {
  if (!existing) return operations;
  let nativeSurfaceDeleted = false;
  return operations.flatMap((operation) => {
    if (
      operation?.version === "1.0" &&
      operation.deleteSurface?.surfaceId === existing.id
    )
      nativeSurfaceDeleted = true;
    // A native delete ends the existing instance. Subsequent creation must
    // reach the SDK as creation, rather than updates to the removed model.
    if (nativeSurfaceDeleted) return [operation];
    if (!operation?.createSurface) return [operation];
    const version = String(operation.version ?? "v0.9").replace(/^v/, "");
    if (version !== String(existing.protocolVersion).replace(/^v/, ""))
      return [operation];
    if (version === "0.9") return [];
    if (operation.version !== "1.0") return [operation];
    const validation = CreateSurfaceMessageSchemaV1.safeParse(operation);
    if (!validation.success) return [operation];
    const create = validation.data.createSurface;
    if (
      create.catalogId !== undefined &&
      create.catalogId !== existing.catalog?.id
    )
      return [operation];
    const updates = [];
    const previousCreate = previousOperations.find(
      (previous) =>
        previous?.version === "1.0" &&
        previous.createSurface?.surfaceId === create.surfaceId,
    )?.createSurface;
    // Initial data is applied before components by the native create operation.
    // Repeated unchanged initialization must not replace client-side edits.
    if (
      Object.hasOwn(create, "dataModel") &&
      (!previousCreate ||
        !Object.hasOwn(previousCreate, "dataModel") ||
        JSON.stringify(create.dataModel) !==
          JSON.stringify(previousCreate.dataModel))
    )
      updates.push({
        version: "1.0",
        updateDataModel: {
          surfaceId: create.surfaceId,
          value: create.dataModel,
        },
      });
    if (Object.hasOwn(create, "components"))
      updates.push({
        version: "1.0",
        updateComponents: {
          surfaceId: create.surfaceId,
          components: create.components,
        },
      });
    return updates;
  });
}

/**
 * Processes A2UI operations into the provider's message processor.
 * Must be a child of A2UIProvider to access the actions context.
 */
function SurfaceMessageProcessor({
  surfaceId,
  operations,
  onReady,
}: {
  surfaceId: string;
  operations: any[];
  onReady?: () => void;
}) {
  const { processMessages, getSurface } = useA2UIActions();
  const lastHashRef = useRef<string>("");
  useEffect(() => {
    // Skip if operations haven't actually changed (deep compare via hash).
    // ACTIVITY_DELTA + ACTIVITY_SNAPSHOT can trigger multiple renders with
    // the same logical content but different object references.
    const hash = JSON.stringify(operations);
    if (hash === lastHashRef.current) return;
    // Preserve wire values before processing: the SDK may mutate input data
    // objects when a bound control updates the surface's data model.
    const previousOperations = lastHashRef.current
      ? JSON.parse(lastHashRef.current)
      : [];
    lastHashRef.current = hash;

    const existing = getSurface(surfaceId);
    const ops = replaySnapshotOperations(
      operations,
      existing,
      previousOperations,
    );

    // Error handling is done inside A2UIProvider.processMessages
    processMessages(ops.map(stripRoutingSurfaceId));

    // Signal the cross-over to swap ONLY once the surface can actually paint a
    // card. A data-bound list renders nothing until its data model arrives, so
    // for those we wait for the first non-empty updateDataModel; static surfaces
    // are renderable from components alone. Latency-independent. (OSS-162)
    if (
      onReady &&
      getSurface(surfaceId)?.componentsModel.get(ROOT_COMPONENT_ID) &&
      surfaceHasRenderableContent(operations)
    )
      onReady();

    // Everything below only reports; it never changes what renders.
    if (!IS_DEVELOPMENT) return;

    // `processMessages` is synchronous, so a surface missing right after it was
    // never created. A2UIRenderer renders its `fallback` for an unknown surface
    // id, and that defaults to null — nothing on screen and nothing logged. The
    // usual cause is operations addressed to one surface id while the surface
    // was created under another.
    //
    // Deferred a task, and re-checked, so a snapshot that arrives mid-stream
    // without its createSurface yet is not reported as a failure. The cleanup
    // cancels a pending check whenever new operations land, which debounces this
    // to the last snapshot of a stream.
    if (!getSurface(surfaceId)) {
      const missingSurfaceCheck = setTimeout(() => {
        if (getSurface(surfaceId)) return;
        console.warn(
          `[CopilotKit] A2UI processed ${String(ops.length)} operation(s) addressed ` +
            `to surface "${surfaceId}" and no surface by that id exists, so this ` +
            `card rendered nothing. Operations received: ` +
            `${describeOperationKinds(ops)}. A createSurface for "${surfaceId}" has ` +
            `to arrive before, or with, the operations that target it. ` +
            `This warning is development-only.`,
        );
      }, 0);
      return () => clearTimeout(missingSurfaceCheck);
    }

    // The surface exists, so the report above does not apply. What can still be
    // silently wrong is the one component both renderers start from: absent, the
    // card animates a placeholder forever. The deadline is measured from the last
    // operations to land, so a root still missing when it expires is a root that
    // is not coming — the cleanup re-arms the timer on every new snapshot.
    const unresolvedRootCheck = setTimeout(() => {
      warnAboutUnresolvedRoot(surfaceId, operations, getSurface(surfaceId));
    }, PAINT_FALLBACK_MS);
    return () => clearTimeout(unresolvedRootCheck);
  }, [processMessages, getSurface, surfaceId, operations, onReady]);

  return null;
}

/**
 * Whether the surface's operations are enough to paint a visible card yet.
 * A data-bound surface references its data via `path` and renders nothing until
 * the data model has ≥1 value; a static surface (no path refs) paints from its
 * components alone. Used to time the loader→surface cross-over to actual content
 * arrival rather than a fixed delay. (OSS-162)
 */
function surfaceHasRenderableContent(operations: any[]): boolean {
  const components = operations.flatMap(getOperationComponents);
  if (!components.length) return false;
  const serialized = JSON.stringify(components);
  const needsData =
    serialized.includes('"path"') || serialized.includes('"@path"');
  if (!needsData) return true;
  return operations.some((o) => {
    const v =
      o?.updateDataModel?.value ??
      (o?.version === "1.0" ? o?.createSurface?.dataModel : undefined);
    if (
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "boolean"
    ) {
      const path = o?.updateDataModel?.path ?? "/";
      const key = o?.version === "1.0" ? "@path" : "path";
      // Match the value binding itself, not a structural {componentId, path}
      // template or a scalar update to an unrelated part of the data model.
      return v !== "" && serialized.includes(JSON.stringify({ [key]: path }));
    }
    if (!v || typeof v !== "object") return false;
    return Object.values(v).some((x) =>
      Array.isArray(x)
        ? x.length > 0
        : x !== null && x !== undefined && x !== "",
    );
  });
}

/** Component definitions can arrive in an update or a native inline create. */
function getOperationComponents(operation: any): any[] {
  const components =
    operation?.updateComponents?.components ??
    (operation?.version === "1.0"
      ? operation?.createSurface?.components
      : undefined);
  return Array.isArray(components) ? components : [];
}

const V0_9_ACTION_KEYS = [
  "createSurface",
  "updateComponents",
  "updateDataModel",
  "deleteSurface",
] as const;

/**
 * Drops a top-level `surfaceId` from a v0.9 message before it reaches
 * `MessageProcessor`.
 *
 * Compatibility with noncanonical agent payloads (see OSS-1048), not a key
 * added by react-core. `getOperationSurfaceId` reads it only as a routing
 * fallback. It is not part of the v0.9 envelope, and `@a2ui/web_core` 0.15
 * validates envelopes strictly, so leaving it in rejects the whole message
 * ("Unrecognized key(s) in object: 'surfaceId'"). The nested action keeps its
 * own `surfaceId`, which is the one the processor uses.
 *
 * @param operation - One A2UI operation, of any shape.
 * @returns The operation without a top-level `surfaceId` when it is a v0.9
 *   message, otherwise the operation unchanged.
 */
function stripRoutingSurfaceId(operation: any): any {
  if (
    !operation ||
    typeof operation !== "object" ||
    !(operation.version === undefined || operation.version === "v0.9") ||
    !("surfaceId" in operation) ||
    !V0_9_ACTION_KEYS.some((key) => key in operation)
  ) {
    return operation;
  }
  const { surfaceId: _routingId, ...message } = operation;
  return message;
}

/**
 * Resolves the surface an operation addresses.
 *
 * The nested v0.9 `surfaceId` wins, because that is the id `MessageProcessor`
 * creates the surface under. Grouping by a top-level `surfaceId` instead files
 * the operations against a surface that never exists, which paints nothing —
 * the silence the missing-surface report above now names. A top-level
 * `surfaceId` is not the v0.9 shape, so it is honoured only when no nested id is
 * present. `getSurfaceId` in `@copilotkit/a2ui-renderer`'s web-components path
 * resolves it in the same order; the two disagreeing is what OSS-1048 recorded.
 *
 * @param operation - One A2UI operation, of any shape.
 * @returns The surface id, or null when the operation names none.
 */
function getOperationSurfaceId(operation: any): string | null {
  if (!operation || typeof operation !== "object") {
    return null;
  }

  // v0.9 message keys
  const nested =
    operation?.createSurface?.surfaceId ??
    operation?.updateComponents?.surfaceId ??
    operation?.updateDataModel?.surfaceId ??
    operation?.deleteSurface?.surfaceId;
  if (typeof nested === "string") {
    return nested;
  }

  if (typeof operation.surfaceId === "string") {
    return operation.surfaceId;
  }

  return null;
}
