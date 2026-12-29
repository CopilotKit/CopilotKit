export type AsyncFunction<T extends any[]> = (
  ...args: [...T, AbortSignal]
) => Promise<void>;

export class Debouncer<T extends any[]> {
  private timeoutId?: ReturnType<typeof setTimeout>;
  private activeAbortController?: AbortController;

  constructor(private wait: number) {}

  debounce = async (func: AsyncFunction<T>, ...args: T) => {
    // Abort the previous promise immediately
    this.cancel();

    this.timeoutId = setTimeout(async () => {
      const abortController = new AbortController();
      this.activeAbortController = abortController;

      try {
        // Pass the signal to the async function, assuming it supports it
        await func(...args, abortController.signal);
      } catch {
      } finally {
        // A superseded invocation must not clear its successor's controller.
        if (this.activeAbortController === abortController) {
          this.activeAbortController = undefined;
        }
      }
    }, this.wait);
  };

  cancel = () => {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = undefined;
    }

    if (this.timeoutId !== undefined) {
      clearTimeout(this.timeoutId);
      this.timeoutId = undefined;
    }
  };
}
