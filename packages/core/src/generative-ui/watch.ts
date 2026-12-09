import { readComponentExtensions } from "@copilotkit/shared/generative-ui";
import type { GenerativeUIActionBinding } from "@copilotkit/shared";
import { invokeBoundEvent } from "./events";
import type { GenerativeUIEngine } from "./runtime";
import { reportErrorSafely } from "./runtime";
import type { ManagedSurface } from "./surface-manager";
import type { DataSubscription, SurfaceModel } from "./surface-model";

/** One `watch` entry of one component: a path and its action. */
interface PathWatcher {
  surface: ManagedSurface;
  /** The model the subscription is on. A rebuilt surface has a new one. */
  model: SurfaceModel;
  componentId: string;
  path: string;
  binding: GenerativeUIActionBinding;
  /** The binding as JSON, to see if an update changed it. */
  bindingJson: string;
  /** The value at `path` that the watcher saw last, as JSON. */
  last: string | null;
  /** The action runs now: from the change that starts it until it settles. */
  running: boolean;
  subscription: DataSubscription;
}

/**
 * The value as JSON, for comparison. `"undefined"` for a missing value.
 * `null` when JSON refuses the value (a cycle, a bigint): such a value
 * always counts as changed.
 */
function fingerprintOf(value: unknown) {
  try {
    // JSON.stringify returns undefined for undefined and for a function,
    // though its type says string.
    const text = JSON.stringify(value) as string | undefined;
    return text ?? "undefined";
  } catch {
    return null;
  }
}

function isChanged(last: string | null, next: string | null) {
  return last === null || next === null || last !== next;
}

/** The key of one watcher: the surface, the component and the path. */
function watcherKey(
  surface: ManagedSurface,
  componentId: string,
  path: string,
) {
  return JSON.stringify([surface.key, componentId, path]);
}

/** The surfaces that are not deleted, as the live records of the manager. */
function liveSurfaces(engine: GenerativeUIEngine) {
  const { manager } = engine;
  const entries = manager.debugSurfaces();
  return entries
    .map(({ threadId, surfaceId }) => manager.getSurface(threadId, surfaceId))
    .filter((surface): surface is ManagedSurface => surface !== undefined);
}

/**
 * Runs the `watch` actions of every generated surface. A component sets
 * them at `metadata.extensions.copilotkit.watch`, as a map from a JSON
 * pointer to an action binding. When the value at a path changes, the
 * action runs: an `event` goes to the agent through `forwardEvent`, and a
 * `functionCall` goes through the dispatcher.
 *
 * Rules:
 *
 * - The first value does not run the action. The value at the time the
 *   watch starts is the start value.
 * - The action runs only when the value is different as JSON. A write of
 *   the same value does nothing.
 * - While the action runs (until its promise settles), a change at the path
 *   does not run it again. The watcher keeps that value as the last value.
 *   So an action that writes the path it watches, or an agent run that
 *   writes it, runs one time for each outside change, not in a loop.
 * - Components and surfaces are read again each time the manager changes.
 *   A watch whose surface, component, path and action stay the same keeps
 *   its last value. A new or changed watch starts from the current value.
 *
 * Errors never leave this function or its subscriptions. A failed action is
 * reported through `engine.reportError` by the event runner.
 *
 * @experimental
 *
 * @param engine - The runtime of the framework: the surface manager, the
 *   dispatcher, `forwardEvent` and `reportError`.
 * @returns A function that stops every watch. Calling it again does nothing.
 *
 * @example
 * ```ts
 * const stop = watchGenerativeUISurfaces(engine);
 * // A component with
 * // metadata: { extensions: { copilotkit: { watch: {
 * //   "/country": { event: { name: "countryChanged" } },
 * // } } } }
 * // now sends "countryChanged" each time "/country" changes.
 * stop();
 * ```
 */
export function watchGenerativeUISurfaces(engine: GenerativeUIEngine) {
  const watchers = new Map<string, PathWatcher>();
  let stopped = false;

  const run = (watcher: PathWatcher) => {
    watcher.running = true;
    const settle = () => {
      watcher.running = false;
    };
    invokeBoundEvent({
      runtime: engine,
      surface: watcher.surface,
      componentId: watcher.componentId,
      name: watcher.path,
      args: {},
      binding: watcher.binding,
      basePath: undefined,
    }).then(settle, settle);
  };

  const start = (
    surface: ManagedSurface,
    componentId: string,
    path: string,
    binding: GenerativeUIActionBinding,
  ) => {
    const { model } = surface;
    const { dataModel } = model;
    const last = fingerprintOf(dataModel.get(path));
    // The callback runs after a later write, when `watcher` is set.
    const subscription = dataModel.subscribe(path, (value) => {
      const next = fingerprintOf(value);
      if (!isChanged(watcher.last, next)) return;
      watcher.last = next;
      if (watcher.running) return;
      run(watcher);
    });
    const watcher: PathWatcher = {
      surface,
      model,
      componentId,
      path,
      binding,
      bindingJson: JSON.stringify(binding),
      last,
      running: false,
      subscription,
    };
    return watcher;
  };

  /**
   * The watcher of one `watch` entry: the one there is when nothing
   * changed, else a new one. `undefined` when it cannot start (reported).
   */
  const watcherFor = (
    surface: ManagedSurface,
    componentId: string,
    path: string,
    binding: GenerativeUIActionBinding,
  ) => {
    const existing = watchers.get(watcherKey(surface, componentId, path));
    const isSame =
      existing !== undefined &&
      existing.surface === surface &&
      existing.model === surface.model &&
      existing.bindingJson === JSON.stringify(binding);
    if (isSame) return existing;
    try {
      return start(surface, componentId, path, binding);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      reportErrorSafely(engine, {
        kind: "event",
        surfaceId: surface.surfaceId,
        componentId,
        error: new Error(`watch ${path}: ${message}`),
      });
      return undefined;
    }
  };

  const sync = () => {
    if (stopped) return;
    const wanted = new Map<string, PathWatcher>();
    const surfaces = liveSurfaces(engine);
    for (const surface of surfaces) {
      const components = [...surface.model.componentsModel.entries];
      for (const [componentId, component] of components) {
        const extensions = readComponentExtensions(component.properties);
        const watch = Object.entries(extensions?.watch ?? {});
        for (const [path, binding] of watch) {
          const watcher = watcherFor(surface, componentId, path, binding);
          if (watcher)
            wanted.set(watcherKey(surface, componentId, path), watcher);
        }
      }
    }
    for (const [key, watcher] of watchers) {
      if (wanted.get(key) !== watcher) watcher.subscription.unsubscribe();
    }
    watchers.clear();
    for (const [key, watcher] of wanted) watchers.set(key, watcher);
  };

  const unsubscribeManager = engine.manager.subscribe(sync);
  sync();

  return () => {
    if (stopped) return;
    stopped = true;
    unsubscribeManager();
    for (const watcher of watchers.values()) watcher.subscription.unsubscribe();
    watchers.clear();
  };
}
