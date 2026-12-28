import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// ─── MockXHR ──────────────────────────────────────────────────────────────────

class MockXHR {
  open = vi.fn();
  send = vi.fn();
  abort = vi.fn();
  setRequestHeader = vi.fn();
  getAllResponseHeaders = vi.fn(() => "");

  readyState = 0;
  status = 0;
  statusText = "";
  responseText = "";
  responseType = "";
  timeout = 0;

  onreadystatechange: (() => void) | null = null;
  onprogress: (() => void) | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
}

let mockXhr: MockXHR;

/**
 * Flush pending setTimeout(fn, 0) callbacks and microtasks.
 * The streaming-fetch polyfill defers all XHR callbacks via setTimeout(fn, 0)
 * to ensure they run on the JS thread in React Native. In tests we need to
 * flush these timers after each simulated XHR event.
 *
 * We flush multiple ticks to ensure all chained timers and microtasks settle.
 */
async function flushTimers() {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

async function simulateHeaders(
  xhr: MockXHR,
  status: number,
  headers = "content-type: text/plain\r\n",
  statusText = "OK",
) {
  xhr.readyState = 2;
  xhr.status = status;
  xhr.statusText = statusText;
  xhr.getAllResponseHeaders.mockReturnValue(headers);
  xhr.onreadystatechange?.();
  await flushTimers();
}

async function simulateProgress(xhr: MockXHR, text: string) {
  xhr.responseText = text;
  xhr.onprogress?.();
  await flushTimers();
}

async function simulateLoad(xhr: MockXHR) {
  xhr.readyState = 4;
  xhr.onload?.();
  await flushTimers();
}

async function simulateError(xhr: MockXHR) {
  xhr.onerror?.();
  await flushTimers();
}

async function simulateTimeout(xhr: MockXHR) {
  xhr.ontimeout?.();
  await flushTimers();
}

// ─── Globals save/restore ─────────────────────────────────────────────────────

let savedFetch: typeof globalThis.fetch;
let savedXHR: typeof globalThis.XMLHttpRequest;
let savedResponse: typeof globalThis.Response;

beforeEach(() => {
  savedFetch = globalThis.fetch;
  savedXHR = globalThis.XMLHttpRequest;
  savedResponse = globalThis.Response;

  mockXhr = new MockXHR();
  // Must use a regular function (not arrow) so it can be called with `new`
  (globalThis as any).XMLHttpRequest = vi.fn(function () {
    return mockXhr;
  });

  // Make feature detection fail so the polyfill installs
  (globalThis as any).Response = class {
    body = null;
  };
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  (globalThis as any).XMLHttpRequest = savedXHR;
  (globalThis as any).Response = savedResponse;
});

// ─── Helper: import fresh module ──────────────────────────────────────────────

async function install() {
  // Reset module cache so installStreamingFetch runs fresh
  vi.resetModules();
  // Ensure __DEV__ survives module reset (React Native global)
  (globalThis as any).__DEV__ = true;
  const mod = await import("../streaming-fetch");
  mod.installStreamingFetch();
}

// Helper: make a fetch call and capture the mockXhr for lifecycle simulation
async function fetchAndCapture(
  input: string | URL = "https://api.test/stream",
  init?: RequestInit,
) {
  await install();
  const fetchPromise = globalThis.fetch(input, init);
  return { fetchPromise, xhr: mockXhr };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("installStreamingFetch", () => {
  // ── Feature detection ─────────────────────────────────────────────────────

  describe("feature detection", () => {
    it("skips installation when native fetch already supports ReadableStream body", async () => {
      const originalFetch = globalThis.fetch;
      (globalThis as any).Response = class {
        body = {
          getReader: () => ({}),
        };
      };
      await install();
      expect(globalThis.fetch).toBe(originalFetch);
    });

    it("installs replacement when Response constructor is unavailable", async () => {
      const originalFetch = globalThis.fetch;
      delete (globalThis as any).Response;
      await install();
      expect(globalThis.fetch).not.toBe(originalFetch);
    });

    it("installs replacement when Response.body is null", async () => {
      const originalFetch = globalThis.fetch;
      await install();
      expect(globalThis.fetch).not.toBe(originalFetch);
    });

    it("installs replacement when Response.body.getReader is not a function", async () => {
      const originalFetch = globalThis.fetch;
      (globalThis as any).Response = class {
        body = {};
      };
      await install();
      expect(globalThis.fetch).not.toBe(originalFetch);
    });
  });

  // ── Basic request lifecycle ───────────────────────────────────────────────

  describe("basic request lifecycle", () => {
    it("opens XHR with correct method and URL for string input", async () => {
      const { xhr } = await fetchAndCapture("https://api.test/data", {
        method: "POST",
      });
      expect(xhr.open).toHaveBeenCalledWith("POST", "https://api.test/data");
    });

    it("opens XHR with correct URL for URL input", async () => {
      const { xhr } = await fetchAndCapture(new URL("https://api.test/path"));
      expect(xhr.open).toHaveBeenCalledWith("GET", "https://api.test/path");
    });

    it("defaults to GET when no method specified", async () => {
      const { xhr } = await fetchAndCapture("https://api.test");
      expect(xhr.open).toHaveBeenCalledWith("GET", "https://api.test");
    });

    it("sets request headers from plain object", async () => {
      const { xhr } = await fetchAndCapture("https://api.test", {
        headers: { "Content-Type": "application/json", "X-Custom": "val" },
      });
      expect(xhr.setRequestHeader).toHaveBeenCalledWith(
        "Content-Type",
        "application/json",
      );
      expect(xhr.setRequestHeader).toHaveBeenCalledWith("X-Custom", "val");
    });

    it("sets request headers from Headers instance", async () => {
      const headers = new Headers({ Authorization: "Bearer tok" });
      const { xhr } = await fetchAndCapture("https://api.test", { headers });
      expect(xhr.setRequestHeader).toHaveBeenCalledWith(
        "authorization",
        "Bearer tok",
      );
    });

    it("sets request headers from array of tuples", async () => {
      const { xhr } = await fetchAndCapture("https://api.test", {
        headers: [["X-Key", "val"]],
      });
      expect(xhr.setRequestHeader).toHaveBeenCalledWith("X-Key", "val");
    });

    it("sends the request body", async () => {
      const { xhr } = await fetchAndCapture("https://api.test", {
        method: "POST",
        body: '{"key":"value"}',
      });
      expect(xhr.send).toHaveBeenCalledWith('{"key":"value"}');
    });

    it("does not set a total XHR timeout", async () => {
      const { xhr } = await fetchAndCapture();
      expect(xhr.timeout).toBe(0);
    });
  });

  // ── Idle timeout ──────────────────────────────────────────────────────────

  describe("idle timeout", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function openStream() {
      const { fetchPromise, xhr } = await fetchAndCapture();
      xhr.readyState = 2;
      xhr.status = 200;
      xhr.getAllResponseHeaders.mockReturnValue(
        "content-type: text/event-stream\r\n",
      );
      xhr.onreadystatechange?.();
      await vi.advanceTimersByTimeAsync(0);
      return { resp: await fetchPromise, xhr };
    }

    // MockXHR does not model the native total timeout, so this also passes
    // without the idle timer. It guards that progress events reset the timer.
    it("keeps a stream open past 60 seconds while data keeps arriving", async () => {
      const { resp, xhr } = await openStream();
      let text = "";
      for (let i = 1; i <= 4; i++) {
        await vi.advanceTimersByTimeAsync(50_000);
        text += `: tick ${i}\n\n`;
        xhr.responseText = text;
        xhr.onprogress?.();
        await vi.advanceTimersByTimeAsync(0);
      }
      xhr.readyState = 4;
      xhr.onload?.();
      await vi.advanceTimersByTimeAsync(0);

      expect(await resp.text()).toBe(text);
      expect(xhr.abort).not.toHaveBeenCalled();
    });

    it("fails the stream after 60 seconds without data", async () => {
      const { resp, xhr } = await openStream();
      const read = expect(resp.body!.getReader().read()).rejects.toThrow(
        "Network request timed out",
      );
      await vi.advanceTimersByTimeAsync(59_999);
      expect(xhr.abort).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await read;
      expect(xhr.abort).toHaveBeenCalled();
    });

    it("clears the idle timer when the response finishes", async () => {
      const { resp, xhr } = await openStream();
      xhr.readyState = 4;
      xhr.onload?.();
      await vi.advanceTimersByTimeAsync(0);
      await resp.text();

      await vi.advanceTimersByTimeAsync(120_000);
      expect(xhr.abort).not.toHaveBeenCalled();
    });

    it("ignores queued and late XHR events after cancelling a reader", async () => {
      const { resp, xhr } = await openStream();
      const reader = resp.body!.getReader();
      const lateProgress = xhr.onprogress;
      const lateReadyState = xhr.onreadystatechange;
      xhr.responseText = "queued";
      xhr.onprogress?.();
      await reader.cancel();
      expect(xhr.onprogress).toBeNull();
      expect(xhr.onreadystatechange).toBeNull();
      expect(xhr.onload).toBeNull();
      expect(xhr.onerror).toBeNull();
      expect(xhr.ontimeout).toBeNull();
      const readText = vi.fn(() => {
        throw new Error("response released");
      });
      Object.defineProperty(xhr, "responseText", { get: readText });
      xhr.readyState = 3;
      lateReadyState?.();
      lateProgress?.();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(xhr.abort).toHaveBeenCalledTimes(1);
      expect(readText).not.toHaveBeenCalled();
      await expect(reader.read()).resolves.toMatchObject({ done: true });
      await expect(resp.text()).rejects.toThrow(/aborted/i);
    });

    it("clears the idle timer when the stream is cancelled", async () => {
      const { resp, xhr } = await openStream();
      await resp.body!.getReader().cancel();
      expect(xhr.abort).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(xhr.abort).toHaveBeenCalledTimes(1);
    });
  });

  // ── Response resolution ───────────────────────────────────────────────────

  describe("response resolution", () => {
    it("resolves when headers arrive with non-zero status", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;
      expect(resp.status).toBe(200);
    });

    it("exposes correct status, statusText, url, and ok", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture(
        "https://api.test/not-found",
      );
      await simulateHeaders(xhr, 404, "", "Not Found");
      const resp = await fetchPromise;
      expect(resp.ok).toBe(false);
      expect(resp.status).toBe(404);
      expect(resp.statusText).toBe("Not Found");
      expect(resp.url).toBe("https://api.test/not-found");
    });

    it("parses response headers into a Headers object", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(
        xhr,
        200,
        "content-type: application/json\r\nx-request-id: abc123\r\n",
      );
      const resp = await fetchPromise;
      expect(resp.headers.get("content-type")).toBe("application/json");
      expect(resp.headers.get("x-request-id")).toBe("abc123");
    });

    it("provides a ReadableStream body on the response", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;
      expect(resp.body).toBeInstanceOf(ReadableStream);
    });
  });

  // ── Streaming chunks ──────────────────────────────────────────────────────

  describe("streaming chunks", () => {
    it("delivers chunks incrementally as XHR fires onprogress", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;
      const reader = resp.body!.getReader();

      await simulateProgress(xhr, "chunk1");
      const { value: c1 } = await reader.read();
      expect(new TextDecoder().decode(c1)).toBe("chunk1");

      await simulateProgress(xhr, "chunk1chunk2");
      const { value: c2 } = await reader.read();
      expect(new TextDecoder().decode(c2)).toBe("chunk2");
    });

    it("closes stream on onload after delivering final chunks", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;
      const reader = resp.body!.getReader();

      xhr.responseText = "all data";
      await simulateLoad(xhr);

      const { value, done } = await reader.read();
      expect(new TextDecoder().decode(value)).toBe("all data");
      const final = await reader.read();
      expect(final.done).toBe(true);
    });

    it("encodes chunks as Uint8Array", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;
      const reader = resp.body!.getReader();

      await simulateProgress(xhr, "hello");
      const { value } = await reader.read();
      // Cross-realm safe check (jsdom TextEncoder may produce a different Uint8Array)
      expect(ArrayBuffer.isView(value)).toBe(true);
      expect(value!.constructor.name).toBe("Uint8Array");
    });
  });

  // ── Convenience methods ───────────────────────────────────────────────────

  describe("convenience methods", () => {
    it("text() returns full response text after XHR completes", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;

      xhr.responseText = "hello world";
      await simulateLoad(xhr);

      expect(await resp.text()).toBe("hello world");
    });

    it("json() parses full response text as JSON", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;

      xhr.responseText = '{"key":"value"}';
      await simulateLoad(xhr);

      expect(await resp.json()).toEqual({ key: "value" });
    });

    it("json() throws TypeError with descriptive message on invalid JSON", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture(
        "https://api.test/bad",
        { method: "POST" },
      );
      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;

      xhr.responseText = "not json";
      await simulateLoad(xhr);

      await expect(resp.json()).rejects.toThrow(TypeError);
      await expect(resp.json()).rejects.toThrow(/api\.test\/bad/);
    });

    it("clone() always throws", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;
      expect(() => resp.clone()).toThrow(/not supported/);
    });

    it("formData() always throws", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;
      await expect(resp.formData()).rejects.toThrow(/not supported/);
    });

    it("marks bodyUsed after calling text()", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;
      expect(resp.bodyUsed).toBe(false);

      xhr.responseText = "data";
      await simulateLoad(xhr);
      await resp.text();

      expect(resp.bodyUsed).toBe(true);
    });
  });

  // ── Abort handling ────────────────────────────────────────────────────────

  describe("abort handling", () => {
    it("rejects immediately when signal is already aborted", async () => {
      await install();
      const controller = new AbortController();
      controller.abort();

      await expect(
        globalThis.fetch("https://api.test", { signal: controller.signal }),
      ).rejects.toThrow(/aborted/i);
    });

    it("aborts XHR and rejects when signal fires before headers", async () => {
      const controller = new AbortController();
      const { fetchPromise, xhr } = await fetchAndCapture("https://api.test", {
        signal: controller.signal,
      });

      controller.abort();

      await expect(fetchPromise).rejects.toThrow(/aborted/i);
      expect(xhr.abort).toHaveBeenCalled();
    });

    it("aborts XHR mid-stream when signal fires after headers arrive", async () => {
      const controller = new AbortController();
      const { fetchPromise, xhr } = await fetchAndCapture("https://api.test", {
        signal: controller.signal,
      });

      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;
      const reader = resp.body!.getReader();

      controller.abort();

      await expect(reader.read()).rejects.toThrow(/aborted/i);
      expect(xhr.abort).toHaveBeenCalled();
    });

    it("cancelling the ReadableStream aborts the XHR", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;
      const reader = resp.body!.getReader();

      await reader.cancel();

      expect(xhr.abort).toHaveBeenCalled();
    });

    it("keeps cancellation final when a load callback is already queued", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(xhr, 200);
      const response = await fetchPromise;
      xhr.responseText = "final";
      xhr.readyState = 4;
      xhr.onload?.();
      await response.body!.cancel();
      await flushTimers();
      await expect(response.text()).rejects.toThrow(/aborted/i);
      expect(xhr.abort).toHaveBeenCalledTimes(1);
    });

    it("detaches the signal before cancelling the underlying request", async () => {
      const controller = new AbortController();
      const remove = vi.spyOn(controller.signal, "removeEventListener");
      const { fetchPromise, xhr } = await fetchAndCapture("https://api.test", {
        signal: controller.signal,
      });
      await simulateHeaders(xhr, 200);
      const response = await fetchPromise;
      await response.body!.cancel();
      expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
      controller.abort();
      expect(xhr.abort).toHaveBeenCalledTimes(1);
      await expect(response.text()).rejects.toThrow(/aborted/i);
    });

    it("keeps repeated headers in wire order and preserves colons in values", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(
        xhr,
        200,
        "X-Trace: first\r\nx-trace: second: part\r\nX-Trace:third\r\nX-Empty:\r\n",
      );
      const resp = await fetchPromise;
      expect(resp.headers.get("x-trace")).toBe("first, second: part, third");
      expect(resp.headers.get("x-empty")).toBe("");
      await simulateLoad(xhr);
    });

    it("retains empty, tab-separated and repeated fields in a final-only response", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      xhr.readyState = 4;
      xhr.status = 200;
      xhr.responseText = "done";
      xhr.getAllResponseHeaders.mockReturnValue(
        "X-Empty:\r\nX-Label:\tfirst\r\nX-Label: second\r\nDate: 12:00:00\r\n",
      );
      xhr.onreadystatechange?.();
      await simulateLoad(xhr);
      const response = await fetchPromise;
      expect(response.headers.get("x-empty")).toBe("");
      expect(response.headers.get("x-label")).toBe("first, second");
      expect(response.headers.get("date")).toBe("12:00:00");
      expect(await response.text()).toBe("done");
    });

    it("resolves final headers even when load is queued first", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      xhr.readyState = 4;
      xhr.status = 200;
      xhr.responseText = "done";
      xhr.getAllResponseHeaders.mockReturnValue("X-Label: final\r\n");
      xhr.onload?.();
      xhr.onreadystatechange?.();
      await flushTimers();
      const response = await Promise.race([
        fetchPromise,
        Promise.resolve(undefined),
      ]);
      expect(response?.headers.get("x-label")).toBe("final");
      expect(await response?.text()).toBe("done");
    });

    it("combines long runs of repeated fields without losing their order", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      const values = Array.from({ length: 4096 }, (_, i) => String(i));
      await simulateHeaders(
        xhr,
        200,
        values.map((v) => "X-Trace: " + v).join("\r\n"),
      );
      expect((await fetchPromise).headers.get("x-trace")).toBe(
        values.join(", "),
      );
      await simulateLoad(xhr);
    });

    it("handles field whitespace without treating continuations as headers", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(
        xhr,
        200,
        "X-Trace : first\r\n ignored: folded\r\nX-Trace:\tsecond\r\n",
      );
      const response = await fetchPromise;
      expect(response.headers.get("x-trace")).toBe("first, second");
      expect(response.headers.has("ignored")).toBe(false);
      await simulateLoad(xhr);
    });

    it("uses the platform Headers rules for repeated Set-Cookie fields", async () => {
      const cookies = new Headers([
        ["Set-Cookie", "a=1; Path=/"],
        ["Set-Cookie", "b=2; Path=/"],
      ]);
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(
        xhr,
        200,
        "Set-Cookie: a=1; Path=/\r\nSet-Cookie: b=2; Path=/\r\nContent-Type: text/plain\r\n",
      );
      const response = await fetchPromise;
      expect(response.headers.get("set-cookie")).toBe(
        cookies.get("set-cookie"),
      );
      expect(response.headers.get("content-type")).toBe("text/plain");
      xhr.responseText = "ok";
      await simulateLoad(xhr);
      expect(await response.text()).toBe("ok");
      expect(xhr.abort).not.toHaveBeenCalled();
    });

    it("rejects invalid headers and stops the underlying request", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      const rejected = expect(fetchPromise).rejects.toThrow();
      await simulateHeaders(xhr, 200, "X-Trace: ok\r\nBad Name: invalid\r\n");
      await rejected;
      expect(xhr.abort).toHaveBeenCalledTimes(1);
    });

    it("removes abort listener after terminal XHR event (onload)", async () => {
      const controller = new AbortController();
      const removeSpy = vi.spyOn(controller.signal, "removeEventListener");

      const { fetchPromise, xhr } = await fetchAndCapture("https://api.test", {
        signal: controller.signal,
      });
      await simulateHeaders(xhr, 200);
      await fetchPromise;

      xhr.responseText = "done";
      await simulateLoad(xhr);

      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    });
  });

  // ── Error handling ────────────────────────────────────────────────────────

  describe("error handling", () => {
    it("rejects with TypeError on XHR onerror", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      // Attach rejection handler BEFORE triggering error to avoid
      // Node's unhandled rejection warning (setTimeout defers the rejection)
      const rejection = expect(fetchPromise).rejects.toThrow(
        "Network request failed",
      );
      await simulateError(xhr);
      await rejection;
    });

    it("rejects with TypeError on XHR ontimeout", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      const rejection = expect(fetchPromise).rejects.toThrow(
        "Network request timed out",
      );
      await simulateTimeout(xhr);
      await rejection;
    });

    it("rejects with descriptive error on readyState=4 with status=0 (CORS/DNS)", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      const rejection = expect(fetchPromise).rejects.toThrow(/CORS failure/);
      xhr.readyState = 4;
      xhr.status = 0;
      xhr.onreadystatechange?.();
      await flushTimers();
      await rejection;
    });

    it("resolves a 200 response when Android only reports readyState 4", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      xhr.readyState = 4;
      xhr.status = 200;
      xhr.statusText = "OK";
      xhr.responseText = '{"ok":true}';
      xhr.getAllResponseHeaders.mockReturnValue(
        "content-type: application/json\r\n",
      );
      xhr.onreadystatechange?.();
      await flushTimers();

      const response = await fetchPromise;
      expect(response.status).toBe(200);

      xhr.onload?.();
      await flushTimers();
      await expect(response.json()).resolves.toEqual({ ok: true });
    });

    it("rejects instead of hanging when response headers are invalid", async () => {
      const NativeHeaders = globalThis.Headers;
      (globalThis as any).Headers = class {
        constructor() {
          throw new TypeError("invalid header");
        }
      };
      try {
        const { fetchPromise, xhr } = await fetchAndCapture();
        const rejection =
          expect(fetchPromise).rejects.toThrow("invalid header");
        xhr.readyState = 2;
        xhr.status = 200;
        xhr.statusText = "OK";
        xhr.getAllResponseHeaders.mockReturnValue(
          "content-type: text/plain\r\n",
        );
        xhr.onreadystatechange?.();
        await flushTimers();
        await rejection;
      } finally {
        (globalThis as any).Headers = NativeHeaders;
      }
    });

    it("errors stream and rejects text() when onerror fires after headers", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();
      await simulateHeaders(xhr, 200);
      const resp = await fetchPromise;

      // text() rejection handler must be attached before triggering error
      const textRejection = expect(resp.text()).rejects.toThrow(
        "Network request failed",
      );
      await simulateError(xhr);
      await textRejection;
    });

    it("does not double-reject (settled guard)", async () => {
      const { fetchPromise, xhr } = await fetchAndCapture();

      // Attach rejection handler before triggering error
      const rejection = expect(fetchPromise).rejects.toThrow(
        "Network request failed",
      );
      await simulateError(xhr);
      await rejection;

      // Second error should not throw unhandled rejection
      await simulateTimeout(xhr);
    });
  });

  // ── __originalFetch ───────────────────────────────────────────────────────

  describe("__originalFetch", () => {
    it("exposes original fetch on the replacement", async () => {
      const originalFetch = globalThis.fetch;
      await install();
      expect((globalThis.fetch as any).__originalFetch).toBe(originalFetch);
    });
  });
});
