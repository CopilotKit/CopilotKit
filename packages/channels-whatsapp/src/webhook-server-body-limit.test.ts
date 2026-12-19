import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { createHmac } from "node:crypto";
import { request } from "node:http";
import type { OutgoingHttpHeaders } from "node:http";
import { createServer as createNetServer } from "node:net";
import { WebhookServer, DEFAULT_MAX_BODY_BYTES } from "./webhook-server.js";
import type { IngressSink } from "@copilotkit/channels-core";
import { whatsapp } from "./adapter.js";

const MiB = 1024 * 1024;
const SECRET = "SECRET";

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

async function startServer(maxBodyBytes?: number) {
  const onEvent = vi.fn(async () => {});
  const server = new WebhookServer({
    path: "/webhook",
    verifyToken: "V",
    appSecret: SECRET,
    onEvent,
    ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
  });
  await server.start(0);
  return { server, onEvent, port: portOf(server) };
}

interface PostResult {
  status: number;
  sawContinue: boolean;
}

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
}

/**
 * POST with raw `node:http` (fetch always sets Content-Length). Resolves with
 * the HTTP status the server answered; rejects on any socket error before a
 * response, so a reset or refused connection can never pass as a rejection.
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
      method: "POST",
      path: "/webhook",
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
    req.on("response", (res) => {
      settled = true;
      res.resume();
      resolve({ status: res.statusCode ?? 0, sawContinue });
    });
    req.on("error", (err) => {
      if (!settled) reject(err);
    });
    if (opts.expectContinue) req.flushHeaders();
    else writeBody();
  });
}

interface StreamOutcome {
  /** HTTP status the server answered with, if it answered at all. */
  status: number | undefined;
  /** Error raised on the request before any response (e.g. ECONNRESET). */
  error: string | undefined;
  /** Bytes written before the server answered / reset / we gave up. */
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

/** Asks the OS for a free TCP port (for the adapter, which takes a port). */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, () => {
      const addr = s.address();
      if (!addr || typeof addr !== "object")
        return reject(new Error("no port"));
      s.close(() => resolve(addr.port));
    });
  });
}

describe("WebhookServer request body limit", () => {
  afterEach(() => {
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
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("[whatsapp]"),
          expect.anything(),
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain("xxxx");
      } finally {
        await server.stop();
      }
    });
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

  it("rejects a declared Content-Length over the limit without reading the body", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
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
    const port = await freePort();
    const a = whatsapp({ ...opts, port, maxBodyBytes: 64 });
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
