import { createServer } from "node:http";
import type { Server, IncomingMessage, ServerResponse } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { WebhookBody } from "./types.js";

export interface WebhookServerArgs {
  path: string;
  verifyToken: string;
  appSecret: string;
  /** Called (async, after the 200 ack) with the parsed webhook body. */
  onEvent: (body: WebhookBody) => Promise<void>;
  /**
   * Largest POST body accepted, in bytes (default 5 MiB). Must be a positive
   * integer. A larger declared Content-Length gets 413 before any body byte is
   * read; a chunked body is buffered up to this many bytes, then gets 413.
   */
  maxBodyBytes?: number;
}

/**
 * Default cap on an inbound webhook body. Meta documents WhatsApp webhook
 * payloads of up to about 3 MB, so 5 MiB leaves headroom.
 */
export const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;

/** Time a client gets to send the whole request (headers and body). */
export const REQUEST_TIMEOUT_MS = 30_000;

/** Time a client gets to send the request headers. */
export const HEADERS_TIMEOUT_MS = 15_000;

/**
 * After a 413, how long the server keeps discarding request bytes before it
 * closes the connection. Closing while bytes are unread makes the kernel send
 * a TCP reset, which can reach the client before it reads the 413.
 */
const REJECT_LINGER_MS = 2_000;

function resolveMaxBodyBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(
      `[whatsapp] maxBodyBytes must be a positive integer number of bytes, got ${String(value)}`,
    );
  }
  return value;
}

/** Owns the inbound webhook HTTP server: GET verify + signed POST intake. */
export class WebhookServer {
  private readonly args: WebhookServerArgs;
  private readonly maxBodyBytes: number;
  private server: Server | undefined;

  constructor(args: WebhookServerArgs) {
    this.args = args;
    this.maxBodyBytes = resolveMaxBodyBytes(args.maxBodyBytes);
  }

  address(): AddressInfo | null {
    const a = this.server?.address();
    return a && typeof a === "object" ? (a as AddressInfo) : null;
  }

  async start(port: number): Promise<void> {
    this.server = createServer(
      {
        requestTimeout: REQUEST_TIMEOUT_MS,
        headersTimeout: HEADERS_TIMEOUT_MS,
      },
      (req, res) => this.handle(req, res, false),
    );
    // Without this listener Node answers "100 Continue" before the handler can
    // check Content-Length against the limit.
    this.server.on("checkContinue", (req, res) => this.handle(req, res, true));
    await new Promise<void>((resolve) => this.server!.listen(port, resolve));
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) =>
      this.server!.close((err) => (err ? reject(err) : resolve())),
    );
    this.server = undefined;
  }

  private handle(
    req: IncomingMessage,
    res: ServerResponse,
    expectsContinue: boolean,
  ): void {
    const url = new URL(req.url ?? "/", "http://localhost");
    // Health check — gives the Railway public domain a 200 to hit. The webhook
    // itself lives at `this.args.path`; everything else 404s as before. Guard
    // with `path !== "/"` so that if an operator configures the webhook AT the
    // root, the Meta verify handshake (GET /?hub...) is not shadowed by health.
    if (
      req.method === "GET" &&
      url.pathname === "/" &&
      this.args.path !== "/"
    ) {
      res.statusCode = 200;
      res.setHeader("content-type", "text/plain");
      res.end("ok");
      return;
    }
    if (url.pathname !== this.args.path) {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (req.method === "GET") return this.handleVerify(url, res);
    if (req.method === "POST")
      return this.handlePost(req, res, expectsContinue);
    res.statusCode = 405;
    res.end();
  }

  private handleVerify(url: URL, res: ServerResponse): void {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge") ?? "";
    if (mode === "subscribe" && token === this.args.verifyToken) {
      res.statusCode = 200;
      res.end(challenge);
    } else {
      res.statusCode = 403;
      res.end();
    }
  }

  private handlePost(
    req: IncomingMessage,
    res: ServerResponse,
    expectsContinue: boolean,
  ): void {
    const limit = this.maxBodyBytes;
    let rejected = false;
    // Always listen: an unhandled "error" on `req` (for example, the client
    // aborts mid-body) would crash the process. After a 413 the client is
    // expected to drop the connection, so only errors on accepted POSTs log.
    req.on("error", (err) => {
      if (rejected) return;
      console.warn("[whatsapp] webhook request stream failed:", err);
    });
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      rejected = true;
      this.rejectTooLarge(req, res, { limit, declaredBytes: declared });
      return;
    }
    if (expectsContinue) res.writeContinue();
    const chunks: Buffer[] = [];
    let received = 0;
    req.on("data", (c: Buffer) => {
      if (rejected) return;
      received += c.length;
      if (received > limit) {
        rejected = true;
        chunks.length = 0;
        this.rejectTooLarge(req, res, { limit, receivedBytes: received });
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (rejected) return;
      const rawBuf = Buffer.concat(chunks);
      const raw = rawBuf.toString("utf8");
      const sig = req.headers["x-hub-signature-256"];
      if (
        !this.verifySignature(rawBuf, typeof sig === "string" ? sig : undefined)
      ) {
        res.statusCode = 401;
        res.end();
        return;
      }
      // Ack immediately; Meta retries non-200 and can disable a flapping webhook.
      res.statusCode = 200;
      res.end();
      let body: WebhookBody;
      try {
        body = JSON.parse(raw) as WebhookBody;
      } catch {
        return;
      }
      void this.args.onEvent(body).catch((err) => {
        console.error("[whatsapp] onEvent failed:", err);
      });
    });
  }

  /**
   * Answer 413 with `Connection: close`, then close the connection without
   * buffering any more of the body.
   *
   * The status line and headers go out at once, which completes the response
   * for the client (Content-Length: 0). The connection stays open while the
   * server reads and discards what the client still sends, so the close does
   * not turn into a TCP reset that destroys the unread 413. It closes when the
   * request ends or after REJECT_LINGER_MS, whichever comes first.
   */
  private rejectTooLarge(
    req: IncomingMessage,
    res: ServerResponse,
    detail: Record<string, number>,
  ): void {
    console.warn("[whatsapp] webhook body over limit, answered 413:", detail);
    const socket = req.socket;
    res.writeHead(413, { connection: "close", "content-length": "0" });
    res.flushHeaders();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      res.end(() => socket.destroy());
    };
    const timer = setTimeout(close, REJECT_LINGER_MS);
    timer.unref();
    req.once("end", close);
    socket.once("close", () => clearTimeout(timer));
    // Flowing mode with no buffering listener: the bytes are dropped.
    req.resume();
  }

  private verifySignature(raw: Buffer, signature: string | undefined): boolean {
    if (!signature || !signature.startsWith("sha256=")) return false;
    const expected =
      "sha256=" +
      createHmac("sha256", this.args.appSecret).update(raw).digest("hex");
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
