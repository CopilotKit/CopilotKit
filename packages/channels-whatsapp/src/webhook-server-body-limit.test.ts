import { describe, it, expect, vi } from "vitest";
import { createHmac } from "node:crypto";
import { request } from "node:http";
import { WebhookServer } from "./webhook-server.js";

const MiB = 1024 * 1024;

const sign = (secret: string, body: Buffer | string) =>
  "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

function portOf(server: WebhookServer): number {
  const addr = server.address();
  if (!addr) throw new Error("server not listening");
  return addr.port;
}

interface StreamOutcome {
  /** HTTP status the server answered with, if it answered at all. */
  status: number | undefined;
  /** True when the server tore the connection down while we were writing. */
  reset: boolean;
  /** Bytes we managed to write before the server answered / reset / we gave up. */
  bytesSent: number;
}

/**
 * Opens an unsigned chunked POST (no Content-Length) and keeps writing 1 MiB
 * chunks without ever sending the terminating chunk — the shape of a body that
 * never ends. Stops as soon as the server answers or resets, or after
 * `maxBytes` have been written.
 */
function streamEndlessBody(
  port: number,
  maxBytes: number,
): Promise<StreamOutcome> {
  return new Promise((resolve) => {
    const chunk = Buffer.alloc(MiB, 0x61);
    let bytesSent = 0;
    let done = false;
    let status: number | undefined;
    let reset = false;
    const finish = () => {
      if (done) return;
      done = true;
      req.destroy();
      resolve({ status, reset, bytesSent });
    };
    const req = request({
      host: "127.0.0.1",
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
    req.on("error", () => {
      reset = true;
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

describe("WebhookServer request body limit", () => {
  it("stops reading an endless unsigned body instead of buffering it", async () => {
    const onEvent = vi.fn(async () => {});
    const server = new WebhookServer({
      path: "/webhook",
      verifyToken: "V",
      appSecret: "SECRET",
      onEvent,
    });
    await server.start(0);
    try {
      const before = process.memoryUsage();
      const out = await streamEndlessBody(portOf(server), 128 * MiB);
      const after = process.memoryUsage();
      console.log(
        `[body-limit] status=${out.status} reset=${out.reset} ` +
          `sentMiB=${(out.bytesSent / MiB).toFixed(0)} ` +
          `rssDeltaMiB=${((after.rss - before.rss) / MiB).toFixed(0)} ` +
          `arrayBuffersDeltaMiB=${((after.arrayBuffers - before.arrayBuffers) / MiB).toFixed(0)}`,
      );
      // The server must cut the request off (413 or a reset) long before
      // 128 MiB — a webhook payload from Meta is a few KB.
      expect(out.status === 413 || out.reset).toBe(true);
      expect(out.bytesSent).toBeLessThan(16 * MiB);
      expect(onEvent).not.toHaveBeenCalled();
    } finally {
      await server.stop();
    }
  }, 60_000);

  it("rejects a declared Content-Length over the limit with 413 before reading the body", async () => {
    const onEvent = vi.fn(async () => {});
    const server = new WebhookServer({
      path: "/webhook",
      verifyToken: "V",
      appSecret: "SECRET",
      onEvent,
    });
    await server.start(0);
    try {
      const status = await new Promise<number | undefined>((resolve) => {
        const req = request({
          host: "127.0.0.1",
          port: portOf(server),
          method: "POST",
          path: "/webhook",
          headers: {
            "content-type": "application/json",
            "content-length": String(10 * 1024 * MiB),
          },
        });
        const timer = setTimeout(() => {
          req.destroy();
          resolve(undefined);
        }, 2_000);
        req.on("response", (res) => {
          clearTimeout(timer);
          res.resume();
          req.destroy();
          resolve(res.statusCode);
        });
        req.on("error", () => {});
        // Send headers only; never send the 10 GiB body.
        req.flushHeaders();
      });
      expect(status).toBe(413);
      expect(onEvent).not.toHaveBeenCalled();
    } finally {
      await server.stop();
    }
  });

  it("honours a configured maxBodyBytes and still accepts signed bodies under it", async () => {
    const onEvent = vi.fn(async () => {});
    const server = new WebhookServer({
      path: "/webhook",
      verifyToken: "V",
      appSecret: "SECRET",
      onEvent,
      maxBodyBytes: 64,
    });
    await server.start(0);
    try {
      const port = portOf(server);
      const small = JSON.stringify({ object: "x", entry: [] });
      const ok = await fetch(`http://127.0.0.1:${port}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": sign("SECRET", small),
        },
        body: small,
      });
      expect(ok.status).toBe(200);

      const big = JSON.stringify({ object: "x".repeat(200), entry: [] });
      const tooBig = await fetch(`http://127.0.0.1:${port}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": sign("SECRET", big),
        },
        body: big,
      });
      expect(tooBig.status).toBe(413);
      await new Promise((r) => setTimeout(r, 10));
      expect(onEvent).toHaveBeenCalledOnce();
    } finally {
      await server.stop();
    }
  });
});
