import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "./events";

function recordingEmitter() {
  const emitter = new EventEmitter<number>();
  const calls: string[] = [];
  const listen = (name: string) =>
    emitter.subscribe((value) => {
      calls.push(`${name}:${value}`);
    });
  return { emitter, calls, listen };
}

describe("EventEmitter", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("calls listeners in subscription order with the emitted value", () => {
    const { emitter, calls, listen } = recordingEmitter();
    listen("a");
    listen("b");
    emitter.emit(1);
    emitter.emit(2);
    expect(calls).toEqual(["a:1", "b:1", "a:2", "b:2"]);
  });

  it("stops calling a listener after unsubscribe", () => {
    const { emitter, calls, listen } = recordingEmitter();
    const sub = listen("a");
    listen("b");
    emitter.emit(1);
    sub.unsubscribe();
    emitter.emit(2);
    expect(calls).toEqual(["a:1", "b:1", "b:2"]);
  });

  it("keeps calling other listeners when one throws and reports the error", () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const { emitter, calls, listen } = recordingEmitter();
    const failure = new Error("boom");
    emitter.subscribe(() => {
      throw failure;
    });
    listen("b");
    emitter.emit(1);
    expect(calls).toEqual(["b:1"]);
    expect(report).toHaveBeenCalledWith("EventEmitter error:", failure);
  });

  it("reports a rejected async listener", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const emitter = new EventEmitter<number>();
    const failure = new Error("async boom");
    emitter.subscribe(async () => {
      throw failure;
    });
    emitter.emit(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(report).toHaveBeenCalledWith("EventEmitter error:", failure);
  });

  it("drops every listener on dispose", () => {
    const { emitter, calls, listen } = recordingEmitter();
    listen("a");
    emitter.dispose();
    emitter.emit(1);
    expect(calls).toEqual([]);
  });
});
