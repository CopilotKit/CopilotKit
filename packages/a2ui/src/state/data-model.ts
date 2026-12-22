import { A2uiDataError } from "../errors";
import type { Subscription } from "../events";
import {
  cloneJson,
  isRecord,
  joinJsonPointer,
  normalizeJsonPointer,
  parseJsonPointer,
} from "../utils";

/** The largest array index that a write creates or extends to. */
export const MAX_ARRAY_INDEX = 10000;

/** The number of notification rounds after which a write fails. */
const MAX_NOTIFICATION_ROUNDS = 100;

/** A subscription to one path of a {@link DataModel}. */
export interface DataSubscription<T> extends Subscription {
  /** The value at the path: the one at subscribe time, then the last one delivered. */
  readonly value: T | undefined;
}

type Container = Record<string, unknown> | unknown[];

function isContainer(value: unknown): value is Container {
  return typeof value === "object" && value !== null;
}

function isIndex(segment: string) {
  return /^(0|[1-9]\d*)$/.test(segment);
}

function hasOwn(target: object, key: string) {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function parsePath(path: string) {
  try {
    return parseJsonPointer(path);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new A2uiDataError(message, path);
  }
}

function arrayIndex(segment: string, path: string) {
  if (!isIndex(segment)) {
    throw new A2uiDataError(
      `Cannot use non-numeric segment '${segment}' on an array in path '${path}'.`,
      path,
    );
  }
  const index = Number.parseInt(segment, 10);
  if (index > MAX_ARRAY_INDEX) {
    throw new A2uiDataError(
      `Cannot set path '${path}': array index '${segment}' exceeds maximum supported index (${MAX_ARRAY_INDEX}).`,
      path,
    );
  }
  return index;
}

function put(target: Container, segment: string, value: unknown, path: string) {
  if (Array.isArray(target)) target[arrayIndex(segment, path)] = value;
  else target[segment] = value;
}

/** Builds the missing containers off the data, so a bad index leaves the data as it was. */
function buildSubtree(segments: string[], value: unknown, path: string) {
  let node = value;
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i]!;
    const container: Container = isIndex(segment) ? [] : {};
    put(container, segment, node, path);
    node = container;
  }
  return node;
}

/** What a subscriber is given: a shallow copy of an object or an array. */
function snapshot(value: unknown) {
  if (Array.isArray(value)) return value.slice();
  if (isRecord(value)) return { ...value };
  return value;
}

/** The last value seen at one path, and the subscribers of that path. */
interface PathState {
  value: unknown;
  watchers: Watcher[];
}

interface Watcher {
  state: PathState;
  onChange: (value: unknown) => void;
  value: unknown;
  active: boolean;
  queued: boolean;
}

// Shared by every data model, so a write made by a subscriber of one model
// to another model joins the same rounds.
let batchDepth = 0;
let round = 0;
let queue: Watcher[] = [];

function enqueue(watcher: Watcher) {
  if (watcher.queued) return;
  watcher.queued = true;
  queue.push(watcher);
}

function batch(write: () => void) {
  batchDepth++;
  try {
    write();
  } finally {
    endBatch();
  }
}

/** Runs the queued subscribers, round after round, once the outer batch ends. */
function endBatch() {
  if (batchDepth > 1) {
    batchDepth--;
    return;
  }
  let error: unknown;
  let hasError = false;
  while (queue.length > 0) {
    const current = queue;
    queue = [];
    round++;
    // Last queued runs first.
    for (let i = current.length - 1; i >= 0; i--) {
      const watcher = current[i]!;
      watcher.queued = false;
      if (!watcher.active) continue;
      watcher.value = watcher.state.value;
      try {
        watcher.onChange(watcher.value);
      } catch (thrown) {
        if (!hasError) {
          error = thrown;
          hasError = true;
        }
      }
    }
  }
  round = 0;
  batchDepth--;
  if (hasError) throw error;
}

function isDescendant(child: string, parent: string) {
  return parent === "/" ? child !== "/" : child.startsWith(`${parent}/`);
}

/**
 * The data model of a surface: a JSON value read and written by JSON
 * Pointer, with subscriptions per path.
 *
 * - Paths are JSON Pointers: `~1` reads as `/`, `~0` as `~`, and empty
 *   segments are ignored (`"/a//b/"` is `"/a/b"`). `""` and `"/"` are the root.
 * - `set` stores a copy of the value and makes the missing containers on its
 *   way: an array when the next segment is an index, else an object.
 * - A write notifies the subscribers of its path, of the paths above it and of
 *   the paths below it, when the value at their path changed. An object or an
 *   array always counts as changed; the subscriber gets a shallow copy.
 * - Notifications run after the write is complete. A write made by a
 *   subscriber is notified in the next round. A subscriber that throws does
 *   not stop the others: `set` throws its error after all of them ran.
 *
 * @example
 * ```ts
 * const model = new DataModel({ user: { name: "Ada" } });
 * const sub = model.subscribe<string>("/user/name", (name) => console.log(name));
 * model.set("/user/name", "Grace"); // logs "Grace"
 * sub.unsubscribe();
 * ```
 */
export class DataModel {
  private data: unknown;
  /** By normalized path. Kept until `dispose`. */
  private readonly paths = new Map<string, PathState>();

  /** @param initialData - The value of the root. It is copied. Defaults to `{}`. */
  constructor(initialData: Record<string, unknown> = {}) {
    this.data = cloneJson(initialData);
  }

  /**
   * Resolves `path` against `contextPath`. An absolute `path` (it starts with
   * `/`) wins; a relative one is appended to `contextPath`, or to the root.
   * The result is normalized.
   *
   * @param path - An absolute or relative path, for example `"name"`.
   * @param contextPath - The base path, for example `"/items/0"`.
   * @example
   * ```ts
   * DataModel.resolvePath("name", "/items/0"); // "/items/0/name"
   * ```
   */
  static resolvePath(path: string, contextPath?: string) {
    return joinJsonPointer(contextPath ?? "/", path);
  }

  /**
   * The value at `path`, or `undefined` when there is none. The value is the
   * stored one, not a copy.
   *
   * @param path - A JSON Pointer, for example `"/items/0/name"`.
   * @throws A2uiDataError when a segment is `__proto__`, `constructor` or `prototype`.
   */
  get<T = unknown>(path: string) {
    const segments = parsePath(path);
    let current = this.data;
    for (const segment of segments) {
      if (!isContainer(current)) return undefined;
      if (Array.isArray(current)) {
        if (!isIndex(segment)) return undefined;
        current = current[Number.parseInt(segment, 10)];
      } else {
        if (!hasOwn(current, segment)) return undefined;
        current = current[segment];
      }
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the caller names the type it stored at this path
    return current as T | undefined;
  }

  /**
   * True when a value is stored at `path`. A stored `null` counts.
   *
   * @param path - A JSON Pointer.
   * @throws A2uiDataError when a segment is forbidden.
   */
  hasPath(path: string) {
    return this.get(path) !== undefined;
  }

  /**
   * Writes a copy of `value` at `path` and notifies the subscribers.
   * `undefined` removes the key (an array index keeps its slot, as
   * `undefined`), and so does `null` unless `preserveNull` is true. At the
   * root, `null` or `undefined` resets the data to `{}`.
   *
   * @param path - A JSON Pointer, for example `"/items/0/name"`.
   * @param value - The value to store.
   * @param preserveNull - Store `null` as a value instead of removing the key.
   *   v0.9 data models store `null`; v1.0 removes the entry.
   * @returns This model, for chaining.
   * @throws A2uiDataError when a segment is forbidden, the path goes through a
   *   primitive, uses a non-index segment on an array, or an index above
   *   {@link MAX_ARRAY_INDEX}. Rethrows the first error a subscriber threw,
   *   after the write and after every subscriber ran.
   */
  set(path: string, value: unknown, preserveNull = false) {
    const segments = parsePath(path);
    const last = segments.pop();
    if (last === undefined) {
      this.data = value === null || value === undefined ? {} : cloneJson(value);
      this.notify("/");
      return this;
    }
    const removes = value === undefined || (!preserveNull && value === null);
    if (removes && this.get(path) === undefined) return this;
    const root = this.data;
    if (!isContainer(root)) {
      throw new A2uiDataError(
        `Cannot set path '${path}': the data model root is a primitive value.`,
        path,
      );
    }
    const copy = removes ? undefined : cloneJson(value);
    let current = root;
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]!;
      const child = Array.isArray(current)
        ? current[arrayIndex(segment, path)]
        : hasOwn(current, segment)
          ? current[segment]
          : undefined;
      if (child === undefined || child === null) {
        const rest = [...segments.slice(i + 1), last];
        put(current, segment, buildSubtree(rest, copy, path), path);
        this.notify(path);
        return this;
      }
      if (!isContainer(child)) {
        throw new A2uiDataError(
          `Cannot set path '${path}': segment '${segment}' is a primitive value.`,
          path,
        );
      }
      current = child;
    }
    if (Array.isArray(current)) {
      const index = arrayIndex(last, path);
      // Removing past the end does not extend the array.
      if (!removes || index < current.length) current[index] = copy;
    } else if (removes) {
      delete current[last];
    } else {
      current[last] = copy;
    }
    this.notify(path);
    return this;
  }

  /**
   * Removes the value at `path`. At the root, resets the data to `{}`.
   *
   * @param path - A JSON Pointer.
   * @returns This model, for chaining.
   * @throws A2uiDataError as {@link DataModel.set} does.
   */
  delete(path: string) {
    return this.set(path, undefined);
  }

  /**
   * Calls `onChange` with the new value when the value at `path` changes:
   * after a write at `path`, above it or below it. It is not called with the
   * current value; read that from the returned `value`.
   *
   * @param path - A JSON Pointer.
   * @param onChange - Called with the new value.
   * @returns A subscription with the current `value` and `unsubscribe()`.
   * @throws A2uiDataError when a segment is forbidden.
   */
  subscribe<T>(path: string, onChange: (value: T | undefined) => void) {
    const key = normalizeJsonPointer(path);
    let state = this.paths.get(key);
    if (!state) {
      state = { value: this.get(key), watchers: [] };
      this.paths.set(key, state);
    }
    const watcher: Watcher = {
      state,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the caller names the type it stored at this path
      onChange: (value) => onChange(value as T | undefined),
      value: state.value,
      active: true,
      queued: false,
    };
    state.watchers.push(watcher);
    const subscription: DataSubscription<T> = {
      get value() {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the caller names the type it stored at this path
        return watcher.value as T | undefined;
      },
      unsubscribe: () => {
        watcher.active = false;
        const index = watcher.state.watchers.indexOf(watcher);
        if (index !== -1) watcher.state.watchers.splice(index, 1);
      },
    };
    return subscription;
  }

  /** Ends every subscription. The data stays. */
  dispose() {
    for (const state of this.paths.values()) {
      for (const watcher of state.watchers) watcher.active = false;
      state.watchers = [];
    }
    this.paths.clear();
  }

  /** Refreshes `key`, the paths above it and the paths below it. */
  private notify(path: string) {
    const key = normalizeJsonPointer(path);
    batch(() => {
      this.refresh(key);
      let parent = key;
      while (parent !== "/") {
        parent = parent.slice(0, parent.lastIndexOf("/")) || "/";
        this.refresh(parent);
      }
      const keys = [...this.paths.keys()];
      for (const other of keys) {
        if (isDescendant(other, key)) this.refresh(other);
      }
    });
  }

  /** Queues the subscribers of `key` when its value changed. */
  private refresh(key: string) {
    const state = this.paths.get(key);
    if (!state) return;
    const next = snapshot(this.get(key));
    if (next === state.value) return;
    if (round > MAX_NOTIFICATION_ROUNDS) {
      throw new A2uiDataError(
        `Cycle detected: more than ${MAX_NOTIFICATION_ROUNDS} notification rounds.`,
        key,
      );
    }
    state.value = next;
    // Newest first, so that the reversed queue runs them oldest first.
    for (let i = state.watchers.length - 1; i >= 0; i--) {
      enqueue(state.watchers[i]!);
    }
  }
}
