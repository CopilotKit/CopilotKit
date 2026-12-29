import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { createHmac } from "node:crypto";
import { request } from "node:http";
import type { OutgoingHttpHeaders } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import {
  WebhookServer,
  DEFAULT_MAX_BODY_BYTES,
  REJECTION_LOG_INTERVAL_MS,
} from "./webhook-server.js";
import type { WebhookServerArgs } from "./webhook-server.js";
import type { IngressSink } from "@copilotkit/channels-core";
import { whatsapp } from "./adapter.js";

const MiB = 1024 * 1024;
const SECRET = "SECRET";
const LOG_413 = "[whatsapp] webhook body over limit, answered 413:";
const LOG_503 = "[whatsapp] webhook buffer budget full, answered 503:";
const LOG_STREAM = "[whatsapp] webhook request stream failed:";

const sign = (body: Buffer | string) =>
  "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");

/**
 * Loopback address matching the family the server binds (`listen(port)` binds
 * "::" when IPv6 is available). Dialing 127.0.0.1 can reach another process
 * that holds 127.0.0.1 on the same ephemeral port.
 */
let HOST = "127.0.0.1";

beforeAll(async () => {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, resolve));
  const addr = probe.address();
  if (addr && typeof addr === "object" && addr.family === "IPv6") HOST = "::1";
  await new Promise<void>((resolve) => probe.close(() => resolve()));
});

function portOf(server: WebhookServer): number {
  const addr = server.address();
  if (!addr) throw new Error("server not listening");
  return addr.port;
}

/** A valid JSON webhook body of exactly `size` bytes. */
function jsonOfSize(size: number): Buffer {
  const head = '{"object":"';
  const tail = '","entry":[]}';
  const pad = size - head.length - tail.length;
  if (pad < 0) throw new Error(`size ${size} too small`);
  const buf = Buffer.from(head + "x".repeat(pad) + tail);
  expect(buf.length).toBe(size);
  return buf;
}

async function startServer(
  maxBodyBytes?: number,
  extra: Partial<WebhookServerArgs> = {},
) {
  const onEvent = vi.fn(async () => {});
  const server = new WebhookServer({
    path: "/webhook",
    verifyToken: "V",
    appSecret: SECRET,
    onEvent,
    ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
    ...extra,
  });
  await server.start(0);
  return { server, onEvent, port: portOf(server) };
}

/** console.warn calls whose first argument is `message`. */
function warnCalls(
  warn: { mock: { calls: unknown[][] } },
  message: string,
): unknown[][] {
  return warn.mock.calls.filter((call) => call[0] === message);
}

interface PostResult {
  status: number;
  sawContinue: boolean;
}

/**
 * Matches raw response bytes that hold a complete 413 status line, after an
 * optional 100 Continue.
 */
const FULL_413_STATUS_LINE =
  /^(HTTP\/1\.1 100 [^\r\n]*\r\n\r\n)?HTTP\/1\.1 413 [^\r\n]*\r\n/;

interface PostOpts {
  body: Buffer;
  /** Send with Transfer-Encoding: chunked (no Content-Length). */
  chunked?: boolean;
  /** Sign the body with the app secret. */
  signed?: boolean;
  /** Send Expect: 100-continue and write the body only on 100. */
  expectContinue?: boolean;
  /** Override the declared Content-Length (non-chunked only). */
  declaredLength?: number;
  /** HTTP method (default POST). */
  method?: string;
  /** Request path (default /webhook). */
  path?: string;
}

/**
 * Sends a request with raw `node:http` so the test controls Content-Length,
 * Transfer-Encoding and Expect: 100-continue, and can see the `continue`
 * event. Resolves with `{ status, sawContinue }`: the HTTP status the server
 * answered, and whether a 100 Continue arrived first. A socket error
 * before the response is parsed rejects, so a reset or refused connection can
 * never pass as a rejection. The one exception: when the client already
 * received a complete 413 status line, a reset that follows (for example
 * EPIPE while the client still writes the body) resolves as that 413.
 * Destroys the client request once the response arrives, so the test does
 * not wait for the server to close the connection.
 */
function post(port: number, opts: PostOpts): Promise<PostResult> {
  return new Promise((resolve, reject) => {
    const headers: OutgoingHttpHeaders = { "content-type": "application/json" };
    if (opts.signed) headers["x-hub-signature-256"] = sign(opts.body);
    if (opts.chunked) headers["transfer-encoding"] = "chunked";
    else
      headers["content-length"] = String(
        opts.declaredLength ?? opts.body.length,
      );
    if (opts.expectContinue) headers.expect = "100-continue";
    let sawContinue = false;
    let settled = false;
    const req = request({
      host: HOST,
      port,
      method: opts.method ?? "POST",
      path: opts.path ?? "/webhook",
      headers,
    });
    const writeBody = () => {
      if (opts.chunked) {
        for (let i = 0; i < opts.body.length; i += 16) {
          req.write(opts.body.subarray(i, i + 16));
        }
        req.end();
      } else {
        req.end(opts.body);
      }
    };
    req.on("continue", () => {
      sawContinue = true;
      writeBody();
    });
    let raw = "";
    req.on("socket", (socket) => {
      socket.on("data", (c: Buffer) => {
        raw += c.toString("latin1");
      });
    });
    req.on("response", (res) => {
      settled = true;
      res.resume();
      resolve({ status: res.statusCode ?? 0, sawContinue });
      req.destroy();
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (FULL_413_STATUS_LINE.test(raw)) {
        resolve({ status: 413, sawContinue });
        return;
      }
      reject(err);
    });
    if (opts.expectContinue) req.flushHeaders();
    else writeBody();
  });
}

interface RawOutcome {
  /** Everything the server sent. */
  response: string;
  /** The server ended the connection (FIN), not the client. */
  serverClosed: boolean;
  /** Milliseconds from the first write to the server closing. */
  elapsedMs: number;
}

/**
 * Writes `payload` on a raw TCP connection and never ends the client side.
 * Resolves when the server ends or closes the connection. Rejects on a socket
 * error, such as a reset.
 */
function rawExchange(
  port: number,
  payload: string | Buffer,
): Promise<RawOutcome> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let serverClosed = false;
    let start = 0;
    const socket = connect({ host: HOST, port }, () => {
      start = Date.now();
      socket.write(payload);
    });
    socket.on("data", (c: Buffer) => chunks.push(c));
    socket.on("end", () => {
      serverClosed = true;
      socket.destroy();
    });
    socket.on("error", reject);
    socket.on("close", () =>
      resolve({
        response: Buffer.concat(chunks).toString("latin1"),
        serverClosed,
        elapsedMs: Date.now() - start,
      }),
    );
  });
}

interface StallOutcome {
  /** Everything the server sent. */
  response: string;
  /** Milliseconds from the first write to the server's FIN or reset. */
  elapsedMs: number;
}

/**
 * Writes `payload` on a raw TCP connection, then stalls: the client never
 * sends FIN, even after the server's FIN. Resolves only when the server has
 * dropped the connection completely. After the server's FIN, the client
 * writes one byte every 10 ms; a server that destroyed its socket answers
 * with a reset, which closes the client. A server that only half-closes
 * keeps taking the bytes, so this never resolves and the test times out.
 * Rejects when the connection fails before it is established.
 */
function stallExchange(
  port: number,
  payload: string | Buffer,
): Promise<StallOutcome> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let start = 0;
    let droppedAt = 0;
    let connectError: Error | undefined;
    let probe: ReturnType<typeof setInterval> | undefined;
    const socket = connect({ host: HOST, port, allowHalfOpen: true }, () => {
      start = Date.now();
      socket.write(payload);
    });
    const markDropped = () => {
      if (droppedAt === 0) droppedAt = Date.now();
    };
    socket.on("data", (c: Buffer) => chunks.push(c));
    socket.on("end", () => {
      markDropped();
      probe = setInterval(() => socket.write("x"), 10);
    });
    // A reset is the expected way for this exchange to end. An error before
    // the connection is up is a test failure.
    socket.on("error", (err) => {
      if (start === 0) connectError = err;
      markDropped();
    });
    socket.on("close", () => {
      clearInterval(probe);
      if (start === 0) {
        reject(connectError ?? new Error("connection closed before connect"));
        return;
      }
      markDropped();
      resolve({
        response: Buffer.concat(chunks).toString("latin1"),
        elapsedMs: droppedAt - start,
      });
    });
  });
}

interface StreamOutcome {
  /** HTTP status the server answered with, if it answered at all. */
  status: number | undefined;
  /** Error raised on the request before any response (e.g. ECONNRESET). */
  error: string | undefined;
  /**
   * Bytes handed to `req.write` before the server answered / reset / we gave
   * up. Counts queued bytes, not bytes on the wire, so it is an upper bound.
   */
  bytesSent: number;
}

/**
 * Opens an unsigned chunked POST (no Content-Length) and keeps writing
 * `chunkSize` chunks without ever sending the terminating chunk: a body that
 * never ends. Stops as soon as the server answers or errors, or after
 * `maxBytes` have been written.
 */
function streamEndlessBody(
  port: number,
  maxBytes: number,
  chunkSize: number,
): Promise<StreamOutcome> {
  return new Promise((resolve) => {
    const chunk = Buffer.alloc(chunkSize, 0x61);
    let bytesSent = 0;
    let done = false;
    let status: number | undefined;
    let error: string | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      req.destroy();
      resolve({ status, error, bytesSent });
    };
    const req = request({
      host: HOST,
      port,
      method: "POST",
      path: "/webhook",
      headers: {
        "content-type": "application/json",
        "transfer-encoding": "chunked",
      },
    });
    req.on("response", (res) => {
      status = res.statusCode;
      res.resume();
      finish();
    });
    req.on("error", (err: NodeJS.ErrnoException) => {
      error = err.code ?? err.message;
      finish();
    });
    const pump = () => {
      for (;;) {
        if (done) return;
        if (bytesSent >= maxBytes) return finish();
        bytesSent += chunk.length;
        if (!req.write(chunk)) {
          req.once("drain", pump);
          return;
        }
      }
    };
    pump();
  });
}

interface LingerOutcome {
  /** Everything the server sent. */
  response: string;
  /** Milliseconds from the first response byte to the connection closing. */
  msResponseToClose: number;
}

/**
 * Sends a chunked POST whose first chunk (80 bytes) is over a 64-byte limit,
 * then keeps sending a 16-byte chunk every 20 ms and never ends the body.
 * Resolves when the connection closes, by FIN or by reset.
 */
function lingerExchange(port: number): Promise<LingerOutcome> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let firstByteAt = 0;
    let connected = false;
    let pump: ReturnType<typeof setInterval> | undefined;
    const socket = connect({ host: HOST, port }, () => {
      connected = true;
      socket.write(
        "POST /webhook HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n" +
          `50\r\n${"a".repeat(0x50)}\r\n`,
      );
      pump = setInterval(() => socket.write(`10\r\n${"b".repeat(16)}\r\n`), 20);
    });
    socket.on("data", (c: Buffer) => {
      if (firstByteAt === 0) firstByteAt = Date.now();
      chunks.push(c);
    });
    // The server may close with a reset while bytes are still in flight.
    socket.on("error", (err) => {
      if (!connected) reject(err);
    });
    socket.on("close", () => {
      clearInterval(pump);
      resolve({
        response: Buffer.concat(chunks).toString("latin1"),
        msResponseToClose: firstByteAt === 0 ? -1 : Date.now() - firstByteAt,
      });
    });
  });
}

interface SlowPost {
  /** Bytes the server has sent so far. */
  response(): string;
  /** Sends more raw bytes. */
  write(data: string): void;
  destroy(): void;
  /** The server ended the connection (FIN). */
  serverEnded(): boolean;
  /** Resolves when the connection is closed, by either side. */
  closed: Promise<void>;
}

/**
 * Opens a raw connection and sends `head` (request headers plus part of the
 * body) in one write, then waits. Resolves once connected and written.
 */
function slowPost(port: number, head: string): Promise<SlowPost> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let ended = false;
    const socket = connect({ host: HOST, port }, () => {
      socket.write(head, () =>
        resolve({
          response: () => Buffer.concat(chunks).toString("latin1"),
          write: (data) => socket.write(data),
          destroy: () => socket.destroy(),
          serverEnded: () => ended,
          closed,
        }),
      );
    });
    const closed = new Promise<void>((r) => socket.on("close", () => r()));
    socket.on("data", (c: Buffer) => chunks.push(c));
    socket.on("end", () => (ended = true));
    socket.on("error", reject);
  });
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Headers of a POST that declares a 64-byte body. */
const HEAD_64 =
  "POST /webhook HTTP/1.1\r\nHost: x\r\nContent-Length: 64\r\n\r\n";

/**
 * Checks that the whole buffer budget of a server with maxBodyBytes 64 (512
 * bytes) is free. Opens 8 concurrent POSTs that each declare 64 bytes and
 * send 63, so 504 bytes are buffered at once. Then it finishes each body.
 * All 8 must get 401 (unsigned). If more than 8 bytes of the budget leaked,
 * one of them gets 503 instead.
 */
async function expectFullBudgetFree(port: number): Promise<void> {
  const clients: SlowPost[] = [];
  try {
    for (let i = 0; i < 8; i++) {
      clients.push(await slowPost(port, HEAD_64 + "a".repeat(63)));
    }
    // Let the server buffer all 504 bytes before any body ends.
    await delay(200);
    for (const c of clients) expect(c.response()).toBe("");
    for (const c of clients) c.write("a");
    await vi.waitFor(
      () => {
        for (const c of clients) {
          expect(c.response()).toMatch(/^HTTP\/1\.1 401 /);
        }
      },
      { timeout: 5_000 },
    );
  } finally {
    for (const c of clients) c.destroy();
  }
}

describe("WebhookServer request body limit", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("defaults the limit to 5 MiB (above Meta's ~3 MB webhook maximum)", () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBe(5 * MiB);
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["a non-integer", 1.5],
    ["zero", 0],
    ["a negative value", -1],
  ])("throws at construction when maxBodyBytes is %s", (_label, value) => {
    expect(
      () =>
        new WebhookServer({
          path: "/webhook",
          verifyToken: "V",
          appSecret: SECRET,
          onEvent: async () => {},
          maxBodyBytes: value,
        }),
    ).toThrow(/maxBodyBytes/);
  });

  it("throws at construction when maxBodyBytes is above the 64 MiB ceiling", () => {
    const make = (maxBodyBytes: number) =>
      new WebhookServer({
        path: "/webhook",
        verifyToken: "V",
        appSecret: SECRET,
        onEvent: async () => {},
        maxBodyBytes,
      });
    expect(() => make(64 * MiB + 1)).toThrow(/maxBodyBytes.*64 MiB/);
    expect(() => make(2 ** 30)).toThrow(/maxBodyBytes/);
    expect(() => make(64 * MiB)).not.toThrow();
  });

  it.each([
    ["requestMs is zero", { requestMs: 0, headersMs: 0 }],
    ["headersMs is not an integer", { requestMs: 400, headersMs: 1.5 }],
    ["headersMs is NaN", { requestMs: 400, headersMs: Number.NaN }],
    ["headersMs is above requestMs", { requestMs: 200, headersMs: 400 }],
  ])("throws at construction when timeouts %s", (_label, timeouts) => {
    expect(
      () =>
        new WebhookServer({
          path: "/webhook",
          verifyToken: "V",
          appSecret: SECRET,
          onEvent: async () => {},
          timeouts,
        }),
    ).toThrow(/timeouts/);
  });

  describe.each([
    ["Content-Length", false],
    ["chunked", true],
  ])("%s body", (_label, chunked) => {
    it("accepts a signed body exactly at the limit", async () => {
      const { server, port, onEvent } = await startServer(64);
      try {
        const out = await post(port, {
          body: jsonOfSize(64),
          chunked,
          signed: true,
        });
        expect(out.status).toBe(200);
        await vi.waitFor(() => expect(onEvent).toHaveBeenCalledOnce());
      } finally {
        await server.stop();
      }
    });

    it("rejects a body one byte over the limit with 413 before any signature check", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { server, port, onEvent } = await startServer(64);
      try {
        // Unsigned: a 401 here would mean the signature was checked first.
        const out = await post(port, { body: jsonOfSize(65), chunked });
        expect(out.status).toBe(413);
        expect(onEvent).not.toHaveBeenCalled();
        const calls = warnCalls(warn, LOG_413);
        expect(calls).toHaveLength(1);
        const detail = calls[0]![1];
        if (chunked) {
          expect(detail).toEqual({
            reason: "received-bytes",
            limit: 64,
            receivedBytes: expect.any(Number),
            remoteAddress: expect.stringMatching(/\S/),
            hasSignature: false,
          });
          expect(
            (detail as { receivedBytes: number }).receivedBytes,
          ).toBeGreaterThan(64);
        } else {
          expect(detail).toEqual({
            reason: "declared-length",
            limit: 64,
            declaredBytes: 65,
            remoteAddress: expect.stringMatching(/\S/),
            hasSignature: false,
          });
        }
        expect(JSON.stringify(warn.mock.calls)).not.toContain("xxxx");
      } finally {
        await server.stop();
      }
    });

    it("answers 401 to an unsigned body under the limit", async () => {
      const { server, port, onEvent } = await startServer(64);
      try {
        const out = await post(port, { body: jsonOfSize(40), chunked });
        expect(out.status).toBe(401);
        expect(onEvent).not.toHaveBeenCalled();
      } finally {
        await server.stop();
      }
    });
  });

  it("logs that a signature header was present, never its value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port } = await startServer(64);
    try {
      const body = jsonOfSize(65);
      const out = await post(port, { body, signed: true });
      expect(out.status).toBe(413);
      const calls = warnCalls(warn, LOG_413);
      expect(calls).toHaveLength(1);
      expect(calls[0]![1]).toMatchObject({ hasSignature: true });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(sign(body));
    } finally {
      await server.stop();
    }
  });

  it("rate-limits the 413 log: a burst logs one line, the next line carries the suppressed count", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port } = await startServer(64);
    try {
      const burst = 20;
      for (let i = 0; i < burst; i++) {
        const out = await post(port, { body: jsonOfSize(65) });
        expect(out.status).toBe(413);
      }
      expect(warnCalls(warn, LOG_413)).toHaveLength(1);

      vi.advanceTimersByTime(REJECTION_LOG_INTERVAL_MS);
      const out = await post(port, { body: jsonOfSize(65) });
      expect(out.status).toBe(413);
      const calls = warnCalls(warn, LOG_413);
      expect(calls).toHaveLength(2);
      expect(calls[1]![1]).toMatchObject({ suppressedSinceLastLog: burst - 1 });
    } finally {
      await server.stop();
    }
  });

  it("keeps logging on the monotonic clock when the wall clock steps back", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port } = await startServer(64);
    try {
      expect((await post(port, { body: jsonOfSize(65) })).status).toBe(413);
      expect(warnCalls(warn, LOG_413)).toHaveLength(1);
      // An NTP step or VM resume moves the wall clock back one hour. setSystemTime
      // does not move performance.now().
      vi.setSystemTime(Date.now() - 60 * 60 * 1000);
      vi.advanceTimersByTime(REJECTION_LOG_INTERVAL_MS);
      expect((await post(port, { body: jsonOfSize(65) })).status).toBe(413);
      expect(warnCalls(warn, LOG_413)).toHaveLength(2);
    } finally {
      await server.stop();
    }
  });

  it("logs the suppressed count when the interval ends with no later rejection", async () => {
    // The fake setTimeout also catches the 413 linger timer; that is safe here
    // because post() sends the whole body, so the request end closes the socket.
    vi.useFakeTimers({
      toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port } = await startServer(64);
    try {
      for (let i = 0; i < 5; i++) {
        const out = await post(port, { body: jsonOfSize(65) });
        expect(out.status).toBe(413);
      }
      expect(warnCalls(warn, LOG_413)).toHaveLength(1);
      vi.advanceTimersByTime(REJECTION_LOG_INTERVAL_MS);
      const calls = warnCalls(warn, LOG_413);
      expect(calls).toHaveLength(2);
      expect(calls[1]![1]).toEqual({ suppressedSinceLastLog: 4 });
    } finally {
      await server.stop();
    }
  });

  it("logs the suppressed count on stop()", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port } = await startServer(64);
    let stopped = false;
    try {
      for (let i = 0; i < 5; i++) {
        const out = await post(port, { body: jsonOfSize(65) });
        expect(out.status).toBe(413);
      }
      expect(warnCalls(warn, LOG_413)).toHaveLength(1);
      stopped = true;
      await server.stop();
      const calls = warnCalls(warn, LOG_413);
      expect(calls).toHaveLength(2);
      expect(calls[1]![1]).toEqual({ suppressedSinceLastLog: 4 });
    } finally {
      if (!stopped) await server.stop();
    }
  });

  it("answers 400 to a Content-Length above 2^64, with no 100 Continue", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port, onEvent } = await startServer(64);
    try {
      // Node's parser rejects the header before the handler runs, and its
      // default clientError handler closes the connection at once.
      const out = await rawExchange(
        port,
        "POST /webhook HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\n" +
          "Content-Length: 99999999999999999999999\r\n\r\n",
      );
      expect(out.response).not.toContain("100 Continue");
      expect(out.response).toMatch(/^HTTP\/1\.1 400 /);
      expect(out.serverClosed).toBe(true);
      expect(onEvent).not.toHaveBeenCalled();
      expect(warnCalls(warn, LOG_413)).toHaveLength(0);
      const ok = await post(port, { body: jsonOfSize(40), signed: true });
      expect(ok.status).toBe(200);
    } finally {
      await server.stop();
    }
  });

  it("answers 413 to an unsafe-integer Content-Length, with no 100 Continue, and logs the header as sent", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port, onEvent } = await startServer(64);
    // Above Number.MAX_SAFE_INTEGER: Number() rounds it to 9007199254740992.
    const length = "9007199254740993";
    try {
      // No body is sent, so the server closes the connection only when the
      // 413 linger ends.
      const out = await rawExchange(
        port,
        "POST /webhook HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\n" +
          `Content-Length: ${length}\r\n\r\n`,
      );
      expect(out.response).not.toContain("100 Continue");
      expect(out.response).toMatch(/^HTTP\/1\.1 413 /);
      expect(out.serverClosed).toBe(true);
      expect(onEvent).not.toHaveBeenCalled();
      const calls = warnCalls(warn, LOG_413);
      expect(calls).toHaveLength(1);
      expect(calls[0]![1]).toMatchObject({
        reason: "declared-length",
        declaredBytes: length,
      });
      const ok = await post(port, { body: jsonOfSize(40), signed: true });
      expect(ok.status).toBe(200);
    } finally {
      await server.stop();
    }
  }, 20_000);

  it("closes a 413 connection after the linger when the client keeps sending", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port } = await startServer(64);
    try {
      const out = await lingerExchange(port);
      expect(out.response).toMatch(/^HTTP\/1\.1 413 /);
      // REJECT_LINGER_MS is 2 s, and a timer never fires early. The upper
      // bound leaves room for a slow CI machine, and it is still far below
      // the 30 s request timeout, which must not be what closes it.
      expect(out.msResponseToClose).toBeGreaterThanOrEqual(1_500);
      expect(out.msResponseToClose).toBeLessThan(10_000);
      expect(warnCalls(warn, LOG_STREAM)).toHaveLength(0);
    } finally {
      await server.stop();
    }
  }, 20_000);

  it("does not log a stream failure when a 413 connection is torn down", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port } = await startServer(1024);
    let stopped = false;
    try {
      // The client destroys the connection as soon as the 413 arrives, while
      // the server still expects more body.
      const out = await streamEndlessBody(port, 16 * MiB, 4096);
      expect(out.status).toBe(413);
      // The server sees the reset and aborts the request after the client is
      // gone; give that time to happen (and to log, if it wrongly would).
      await new Promise((r) => setTimeout(r, 300));
      stopped = true;
      await server.stop();
      expect(warnCalls(warn, LOG_413)).toHaveLength(1);
      expect(warnCalls(warn, LOG_STREAM)).toHaveLength(0);
    } finally {
      if (!stopped) await server.stop();
    }
  });

  it("caps the bytes buffered across all in-flight requests at 8x maxBodyBytes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // maxBodyBytes 64: the server-wide budget is 512 bytes.
    const { server, port, onEvent } = await startServer(64);
    const clients: SlowPost[] = [];
    try {
      // Ten slow POSTs each declare 64 bytes and send 60: 600 bytes would be
      // buffered at once. Eight fit in the budget (480); two do not.
      for (let i = 0; i < 10; i++) {
        clients.push(await slowPost(port, HEAD_64 + "a".repeat(60)));
      }
      await vi.waitFor(
        () =>
          expect(
            clients.filter((c) => c.response().startsWith("HTTP/1.1 503 ")),
          ).toHaveLength(2),
        { timeout: 5_000 },
      );
      const waiting = clients.filter((c) => c.response() === "");
      expect(waiting).toHaveLength(8);
      const rejected = clients.filter((c) => c.response() !== "");
      const calls = warnCalls(warn, LOG_503);
      expect(calls).toHaveLength(1);
      expect(calls[0]![1]).toEqual({
        reason: "server-buffer-full",
        limit: 512,
        bufferedBytes: expect.any(Number),
        remoteAddress: expect.stringMatching(/\S/),
        hasSignature: false,
      });
      // A rejected chunk holds at most 60 bytes, so the budget was nearly
      // full when it was rejected.
      const { bufferedBytes } = calls[0]![1] as { bufferedBytes: number };
      expect(bufferedBytes).toBeGreaterThan(512 - 60);
      expect(bufferedBytes).toBeLessThanOrEqual(512);
      // The eight that fit finish their bodies and reach the signature check.
      for (const c of waiting) c.write("aaaa");
      await vi.waitFor(
        () => {
          for (const c of waiting) {
            expect(c.response()).toMatch(/^HTTP\/1\.1 401 /);
          }
        },
        { timeout: 5_000 },
      );
      // The 503s say Connection: close, and the server closes them (after
      // the linger, since their bodies never end).
      await Promise.all(rejected.map((c) => c.closed));
      for (const c of rejected) {
        expect(c.response().toLowerCase()).toContain("connection: close");
        expect(c.serverEnded()).toBe(true);
      }
      // Their bytes were released: 504 bytes can be buffered at once again.
      await expectFullBudgetFree(port);
      expect(onEvent).not.toHaveBeenCalled();
    } finally {
      for (const c of clients) c.destroy();
      await server.stop();
    }
  }, 20_000);

  it("releases a request's bytes as soon as it is answered 503", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // maxBodyBytes 64: the server-wide budget is 512 bytes.
    const { server, port, onEvent } = await startServer(64);
    const clients: SlowPost[] = [];
    try {
      // Eight POSTs hold 480 bytes.
      for (let i = 0; i < 8; i++) {
        clients.push(await slowPost(port, HEAD_64 + "a".repeat(60)));
      }
      // A ninth holds 30 more (510), then sends 10 more and gets 503.
      const ninth = await slowPost(port, HEAD_64 + "b".repeat(30));
      clients.push(ninth);
      await delay(200);
      for (const c of clients) expect(c.response()).toBe("");
      ninth.write("b".repeat(10));
      await vi.waitFor(
        () => expect(ninth.response()).toMatch(/^HTTP\/1\.1 503 /),
        {
          timeout: 5_000,
        },
      );
      // The log shows the ninth's 30 bytes were held when it was rejected.
      expect(
        (warnCalls(warn, LOG_503)[0]![1] as { bufferedBytes: number })
          .bufferedBytes,
      ).toBeGreaterThanOrEqual(510);
      // Its connection lingers for up to 2 s, but its 30 bytes are free now:
      // a signed 32-byte body fits (480 + 32 = 512).
      expect(ninth.serverEnded()).toBe(false);
      const ok = await post(port, { body: jsonOfSize(32), signed: true });
      expect(ok.status).toBe(200);
      await vi.waitFor(() => expect(onEvent).toHaveBeenCalledOnce(), {
        timeout: 5_000,
      });
      for (const c of clients.slice(0, 8)) c.write("aaaa");
      await vi.waitFor(
        () => {
          for (const c of clients.slice(0, 8)) {
            expect(c.response()).toMatch(/^HTTP\/1\.1 401 /);
          }
        },
        { timeout: 5_000 },
      );
    } finally {
      for (const c of clients) c.destroy();
      await server.stop();
    }
  }, 20_000);

  it("releases the budget held by requests the client aborts", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // maxBodyBytes 64: the server-wide budget is 512 bytes.
    const { server, port } = await startServer(64);
    const clients: SlowPost[] = [];
    try {
      for (let i = 0; i < 8; i++) {
        clients.push(await slowPost(port, HEAD_64 + "a".repeat(63)));
      }
      await delay(200);
      // All 504 bytes are buffered: none of them was rejected.
      for (const c of clients) expect(c.response()).toBe("");
      for (const c of clients) c.destroy();
      await Promise.all(clients.map((c) => c.closed));
      // Give the server time to see the aborts.
      await delay(500);
      await expectFullBudgetFree(port);
    } finally {
      for (const c of clients) c.destroy();
      await server.stop();
    }
  }, 20_000);

  it("closes the connection after a 413 (Connection: close, then server FIN)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port } = await startServer(64);
    try {
      const body = jsonOfSize(65);
      const out = await rawExchange(
        port,
        Buffer.concat([
          Buffer.from(
            "POST /webhook HTTP/1.1\r\nHost: x\r\n" +
              `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`,
          ),
          body,
        ]),
      );
      expect(out.response).toMatch(/^HTTP\/1\.1 413 /);
      expect(out.response.toLowerCase()).toContain("connection: close");
      expect(out.serverClosed).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("answers 413 to a never-ending chunked body over a custom limit", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port, onEvent } = await startServer(1024);
    try {
      const out = await streamEndlessBody(port, 64 * MiB, 4096);
      expect(out.error).toBeUndefined();
      expect(out.status).toBe(413);
      expect(out.bytesSent).toBeLessThan(16 * MiB);
      expect(onEvent).not.toHaveBeenCalled();
    } finally {
      await server.stop();
    }
  });

  it("answers 413 to a never-ending chunked body over the default limit", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port, onEvent } = await startServer();
    try {
      const out = await streamEndlessBody(port, 256 * MiB, MiB);
      expect(out.error).toBeUndefined();
      expect(out.status).toBe(413);
      expect(out.bytesSent).toBeLessThan(64 * MiB);
      expect(onEvent).not.toHaveBeenCalled();
    } finally {
      await server.stop();
    }
  }, 60_000);

  it("applies the default limit end to end: a declared 5 MiB + 1 gets 413, a signed 5 MiB body gets 200", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port, onEvent } = await startServer();
    try {
      // Headers only: the 5 MiB + 1 body is never sent.
      const over = await post(port, {
        body: Buffer.alloc(0),
        declaredLength: DEFAULT_MAX_BODY_BYTES + 1,
        expectContinue: true,
      });
      expect(over.status).toBe(413);
      expect(over.sawContinue).toBe(false);
      expect(warnCalls(warn, LOG_413)[0]![1]).toMatchObject({
        reason: "declared-length",
        limit: DEFAULT_MAX_BODY_BYTES,
        declaredBytes: DEFAULT_MAX_BODY_BYTES + 1,
      });

      const atLimit = await post(port, {
        body: jsonOfSize(DEFAULT_MAX_BODY_BYTES),
        signed: true,
      });
      expect(atLimit.status).toBe(200);
      await vi.waitFor(() => expect(onEvent).toHaveBeenCalledOnce());
    } finally {
      await server.stop();
    }
  });

  it("answers 413 to a 10 GiB declared Content-Length (no Expect) without waiting for the body", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port, onEvent } = await startServer();
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = request({
          host: HOST,
          port,
          method: "POST",
          path: "/webhook",
          headers: {
            "content-type": "application/json",
            "content-length": String(10 * 1024 * MiB),
          },
        });
        req.on("response", (res) => {
          res.resume();
          req.destroy();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        // Send headers only; never send the 10 GiB body.
        req.flushHeaders();
      });
      expect(status).toBe(413);
      expect(onEvent).not.toHaveBeenCalled();
      // The log carries the full declared length, which is above 2^32.
      expect(warnCalls(warn, LOG_413)[0]![1]).toMatchObject({
        reason: "declared-length",
        declaredBytes: 10 * 1024 * MiB,
      });
    } finally {
      await server.stop();
    }
  });

  it("answers Expect: 100-continue with 413 (and no 100) when Content-Length is over the limit", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port, onEvent } = await startServer(64);
    try {
      const out = await post(port, {
        body: jsonOfSize(65),
        expectContinue: true,
      });
      expect(out.sawContinue).toBe(false);
      expect(out.status).toBe(413);
      expect(onEvent).not.toHaveBeenCalled();
    } finally {
      await server.stop();
    }
  });

  it("answers Expect: 100-continue with 100 and then 200 when Content-Length is within the limit", async () => {
    const { server, port, onEvent } = await startServer(64);
    try {
      const out = await post(port, {
        body: jsonOfSize(64),
        expectContinue: true,
        signed: true,
      });
      expect(out.sawContinue).toBe(true);
      expect(out.status).toBe(200);
      await vi.waitFor(() => expect(onEvent).toHaveBeenCalledOnce());
    } finally {
      await server.stop();
    }
  });

  it("answers Expect: 100-continue with 100 and then 413 when a chunked body goes over the limit", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port, onEvent } = await startServer(64);
    try {
      const out = await post(port, {
        body: jsonOfSize(65),
        chunked: true,
        expectContinue: true,
      });
      expect(out.sawContinue).toBe(true);
      expect(out.status).toBe(413);
      expect(onEvent).not.toHaveBeenCalled();
    } finally {
      await server.stop();
    }
  });

  it.each([
    ["GET / (health)", "GET", "/", 200],
    [
      "GET /webhook (verify)",
      "GET",
      "/webhook?hub.mode=subscribe&hub.verify_token=V&hub.challenge=C",
      200,
    ],
    ["POST to an unknown path", "POST", "/nope", 404],
    ["PUT /webhook", "PUT", "/webhook", 405],
  ])(
    "still answers Expect: 100-continue with 100 for %s",
    async (_label, method, path, status) => {
      const { server, port } = await startServer(64);
      try {
        const out = await post(port, {
          body: Buffer.alloc(0),
          expectContinue: true,
          method,
          path,
        });
        expect(out.sawContinue).toBe(true);
        expect(out.status).toBe(status);
      } finally {
        await server.stop();
      }
    },
  );

  it("still accepts a valid signed request after rejecting an oversized one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port, onEvent } = await startServer(1024);
    try {
      const rejected = await streamEndlessBody(port, 16 * MiB, 4096);
      expect(rejected.status).toBe(413);
      const ok = await post(port, { body: jsonOfSize(100), signed: true });
      expect(ok.status).toBe(200);
      await vi.waitFor(() => expect(onEvent).toHaveBeenCalledOnce());
    } finally {
      await server.stop();
    }
  });
});

describe("WebhookServer request targets", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["a plain request", ""],
    ["Expect: 100-continue", "Expect: 100-continue\r\nContent-Length: 0\r\n"],
  ])(
    "answers 400 to an unparsable target (%s) and keeps serving",
    async (_label, extraHeaders) => {
      const { server, port } = await startServer(64);
      try {
        // llhttp accepts this target; WHATWG URL rejects the port.
        const out = await rawExchange(
          port,
          "GET //x:99999 HTTP/1.1\r\nHost: x\r\n" +
            extraHeaders +
            "Connection: close\r\n\r\n",
        );
        expect(out.response).toMatch(/^HTTP\/1\.1 400 /);
        const health = await post(port, {
          body: Buffer.alloc(0),
          method: "GET",
          path: "/",
        });
        expect(health.status).toBe(200);
      } finally {
        await server.stop();
      }
    },
    5_000,
  );
});

describe("WebhookServer request timeouts", () => {
  const timeouts = { headersMs: 200, requestMs: 400 };
  // A stalled request is dropped within requestMs plus one 1 s
  // connections-check interval. The bound leaves room for a slow CI machine
  // and is still far below Node's default 30 s check interval.
  const STALL_BOUND_MS = 6_000;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("drops a connection whose headers stall, without logging", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port } = await startServer(64, { timeouts });
    try {
      const out = await stallExchange(
        port,
        "POST /webhook HTTP/1.1\r\nHost: x\r\n",
      );
      expect(out.elapsedMs).toBeLessThan(STALL_BOUND_MS);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await server.stop();
    }
  }, 15_000);

  it("drops a connection whose body stalls, logging exactly one line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port, onEvent } = await startServer(64, { timeouts });
    try {
      const out = await stallExchange(
        port,
        "POST /webhook HTTP/1.1\r\nHost: x\r\nContent-Length: 50\r\n\r\n{",
      );
      expect(out.elapsedMs).toBeLessThan(STALL_BOUND_MS);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
      expect(warnCalls(warn, LOG_STREAM)).toHaveLength(1);
      const detail = warn.mock.calls[0]![1] as {
        remoteAddress?: string;
        error?: string;
        code?: string;
      };
      expect(detail.remoteAddress).toMatch(/\S/);
      // How Node reports a body cut off by the timeout differs by version:
      // accept any reset or abort, not one exact error code.
      expect(`${detail.error} ${detail.code}`).toMatch(/reset|abort/i);
      expect(onEvent).not.toHaveBeenCalled();
    } finally {
      await server.stop();
    }
  }, 15_000);

  it("releases the budget held by requests the request timeout drops", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // maxBodyBytes 64: the server-wide budget is 512 bytes. requestMs is long
    // enough for expectFullBudgetFree to finish its own requests.
    const { server, port } = await startServer(64, {
      timeouts: { headersMs: 500, requestMs: 1_000 },
    });
    const clients: SlowPost[] = [];
    try {
      for (let i = 0; i < 8; i++) {
        clients.push(await slowPost(port, HEAD_64 + "a".repeat(63)));
      }
      await delay(200);
      // All 504 bytes are buffered: none of them was rejected.
      for (const c of clients) expect(c.response()).toBe("");
      // The bodies never end, so the request timeout drops them.
      await Promise.all(clients.map((c) => c.closed));
      await delay(100);
      await expectFullBudgetFree(port);
    } finally {
      for (const c of clients) c.destroy();
      await server.stop();
    }
  }, 20_000);

  it("drops a burst of stalled requests and logs one line for all of them", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, port } = await startServer(64, { timeouts });
    let stopped = false;
    try {
      const outs = await Promise.all(
        Array.from({ length: 10 }, () =>
          stallExchange(
            port,
            "POST /webhook HTTP/1.1\r\nHost: x\r\nContent-Length: 50\r\n\r\n{",
          ),
        ),
      );
      for (const out of outs)
        expect(out.elapsedMs).toBeLessThan(STALL_BOUND_MS);
      expect(warnCalls(warn, LOG_STREAM)).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
      stopped = true;
      await server.stop();
      const calls = warnCalls(warn, LOG_STREAM);
      expect(calls).toHaveLength(2);
      expect(calls[1]![1]).toEqual({ suppressedSinceLastLog: 9 });
    } finally {
      if (!stopped) await server.stop();
    }
  }, 15_000);
});

describe("whatsapp() adapter maxBodyBytes", () => {
  const opts = {
    accessToken: "TOK",
    phoneNumberId: "PNID",
    appSecret: SECRET,
    verifyToken: "VTOK",
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("throws when maxBodyBytes is invalid", () => {
    expect(() => whatsapp({ ...opts, maxBodyBytes: Number.NaN })).toThrow(
      /maxBodyBytes/,
    );
  });

  it("passes maxBodyBytes through to the webhook server", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // Port 0: the OS picks a free port; read it back from the started server.
    const startSpy = vi.spyOn(WebhookServer.prototype, "start");
    const a = whatsapp({ ...opts, port: 0, maxBodyBytes: 64 });
    const sink: IngressSink = {
      onTurn: vi.fn(),
      onInteraction: vi.fn(),
      onWelcome: vi.fn(),
      onCommand: vi.fn(),
      onThreadStarted: vi.fn(),
      onReaction: vi.fn(),
      onModalSubmit: vi.fn(async () => {}),
      onModalClose: vi.fn(),
    };
    await a.start(sink);
    try {
      const started = startSpy.mock.contexts[0];
      if (!(started instanceof WebhookServer))
        throw new Error("webhook server not started");
      const port = portOf(started);
      const over = await post(port, { body: jsonOfSize(65), chunked: true });
      expect(over.status).toBe(413);
      const atLimit = await post(port, {
        body: jsonOfSize(64),
        chunked: true,
        signed: true,
      });
      expect(atLimit.status).toBe(200);
    } finally {
      await a.stop();
    }
  });
});
