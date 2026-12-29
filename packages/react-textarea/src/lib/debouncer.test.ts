import { Debouncer } from "./debouncer";

describe("Debouncer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not let a superseded invocation clear the active AbortController", async () => {
    const debouncer = new Debouncer<[]>(10);
    const seen: AbortSignal[] = [];

    let resolveFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });

    await debouncer.debounce(async (abortSignal) => {
      seen.push(abortSignal);
      await first;
    });
    await vi.advanceTimersByTimeAsync(10);

    await debouncer.debounce(async (abortSignal) => {
      seen.push(abortSignal);
      await new Promise<void>(() => {});
    });
    await vi.advanceTimersByTimeAsync(10);

    // Let the superseded invocation's `await func(...)` continuation finish.
    resolveFirst();
    await vi.advanceTimersByTimeAsync(0);

    debouncer.cancel();

    expect(seen).toHaveLength(2);
    expect(seen[0].aborted).toBe(true);
    expect(seen[1].aborted).toBe(true);
  });

  it("clears the controller once the invocation completes", async () => {
    const debouncer = new Debouncer<[]>(10);
    let abortSignal!: AbortSignal;

    await debouncer.debounce(async (signal) => {
      abortSignal = signal;
    });
    await vi.advanceTimersByTimeAsync(10);

    debouncer.cancel();

    expect(abortSignal.aborted).toBe(false);
  });
});
