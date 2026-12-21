/** Cleanup handle returned by every subscription. */
export interface Subscription {
  /** Stops the listener from receiving further events. */
  unsubscribe(): void;
}

/** Handler called with each emitted value. */
export type EventListener<T> = (data: T) => void | Promise<void>;

/** Read-only side of an event: models expose this, not the emitter. */
export interface EventSource<T> {
  /**
   * Subscribes to the event.
   *
   * @param listener - Called with each emitted value.
   * @returns A subscription; call `unsubscribe()` to stop listening.
   */
  subscribe(listener: EventListener<T>): Subscription;
}

/**
 * A synchronous event emitter. Listeners run in subscription order. A
 * listener that throws, or returns a promise that rejects, is reported with
 * `console.error` and does not stop the other listeners.
 *
 * @example
 * ```ts
 * const changed = new EventEmitter<string>();
 * const sub = changed.subscribe((id) => console.log(id));
 * changed.emit("root");
 * sub.unsubscribe();
 * ```
 */
export class EventEmitter<T> implements EventSource<T> {
  private readonly listeners = new Set<EventListener<T>>();

  subscribe(listener: EventListener<T>) {
    this.listeners.add(listener);
    return { unsubscribe: () => void this.listeners.delete(listener) };
  }

  /**
   * Calls every listener with `data`.
   *
   * @param data - The value passed to each listener.
   */
  emit(data: T) {
    for (const listener of this.listeners) {
      try {
        const result = listener(data);
        if (result instanceof Promise) result.catch(reportListenerError);
      } catch (error) {
        reportListenerError(error);
      }
    }
  }

  /** Removes every listener. */
  dispose() {
    this.listeners.clear();
  }
}

function reportListenerError(error: unknown) {
  console.error("EventEmitter error:", error);
}
