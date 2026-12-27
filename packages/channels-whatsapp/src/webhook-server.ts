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
   * Largest POST body accepted, in bytes (default 5 MiB, 5 * 1024 * 1024).
   * Must be a positive safe integer no larger than MAX_BODY_BYTES_CEILING
   * (64 MiB). A declared Content-Length above this, or one that is not a safe
   * integer, gets 413 without buffering the body. A body without a declared
   * length (chunked) is buffered; once more than this many bytes arrive, the
   * buffer is dropped and the request gets 413. All in-flight requests
   * together may buffer at most BUFFER_BUDGET_FACTOR times this; a request
   * whose next chunk would go over that gets 503.
   */
  maxBodyBytes?: number;
  /**
   * @internal Test hook: shorter request and headers timeouts, in ms. Both
   * must be positive safe integers, with headersMs <= requestMs. Defaults
   * are REQUEST_TIMEOUT_MS and HEADERS_TIMEOUT_MS.
   */
  timeouts?: { requestMs: number; headersMs: number };
}

/**
 * Default cap on an inbound webhook body. Meta documents WhatsApp webhook
 * payloads of up to about 3 MB, so 5 MiB leaves headroom.
 */
export const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;

/**
 * Largest allowed maxBodyBytes. A much larger body can make the UTF-8 decode
 * throw (V8 strings stop at about 512 MiB), and the buffer budget below is a
 * multiple of maxBodyBytes.
 */
export const MAX_BODY_BYTES_CEILING = 64 * 1024 * 1024;

/**
 * All in-flight POSTs together may buffer at most this many times
 * maxBodyBytes. Bodies are buffered before the signature check, so without a
 * server-wide cap many slow unsigned POSTs could each hold up to
 * maxBodyBytes at once.
 */
export const BUFFER_BUDGET_FACTOR = 8;

/** Time a client gets to send the whole request (headers and body). */
export const REQUEST_TIMEOUT_MS = 30_000;

/** Time a client gets to send the request headers. */
export const HEADERS_TIMEOUT_MS = 15_000;

/**
 * How often Node checks open requests against the timeouts above. A timeout
 * fires up to this long after it expires (Node's default is 30 s).
 */
export const CONNECTIONS_CHECK_INTERVAL_MS = 1_000;

/**
 * Rejection logs (413s, 503s for a full buffer budget, and failed request
 * streams, for example a body cut off by the request timeout) run before any
 * signature check, so any client can trigger them. Each kind logs at most one
 * rejection line per this interval. Lines suppressed in an interval are
 * counted, and the count is logged (`suppressedSinceLastLog`) with the next
 * line, when the interval ends, or on stop(), whichever comes first. A count
 * logged on stop() can be a second line in the same interval. The timer that
 * ends the interval does not keep the process alive, so if the process exits
 * without stop(), the count is lost.
 */
export const REJECTION_LOG_INTERVAL_MS = 10_000;

/**
 * After a 413 or 503, how long the server keeps discarding request bytes
 * before it closes the connection. Closing while bytes are unread makes the
 * kernel send a TCP reset, which can reach the client before it reads the
 * rejection.
 */
const REJECT_LINGER_MS = 2_000;

type RejectDetail =
  | {
      reason: "declared-length";
      limit: number;
      /** The header as sent when it is not a safe integer. */
      declaredBytes: number | string;
    }
  | { reason: "received-bytes"; limit: number; receivedBytes: number }
  | { reason: "server-buffer-full"; limit: number; bufferedBytes: number };

/**
 * console.warn for at most one rejection per REJECTION_LOG_INTERVAL_MS, timed
 * on the monotonic clock so a wall-clock step cannot stretch an interval. A
 * suppressed count is logged with the next line, by a timer at the end of
 * the interval, or by flush(). flush() logs the count at once, even inside an
 * interval. The timer is unref'd: if the process exits without flush(), the
 * count is lost.
 */
class RateLimitedWarn {
  private lastAt = Number.NEGATIVE_INFINITY;
  private suppressed = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly message: string) {}

  warn(detail: object): void {
    const now = performance.now();
    if (now - this.lastAt < REJECTION_LOG_INTERVAL_MS) {
      this.suppressed++;
      if (!this.flushTimer) {
        this.flushTimer = setTimeout(
          () => this.flush(),
          this.lastAt + REJECTION_LOG_INTERVAL_MS - now,
        );
        this.flushTimer.unref();
      }
      return;
    }
    this.log(now, detail);
  }

  /** Logs the suppressed count now, if there is one. */
  flush(): void {
    if (this.suppressed > 0) this.log(performance.now(), {});
    else this.clearTimer();
  }

  private log(now: number, detail: object): void {
    this.clearTimer();
    this.lastAt = now;
    const suppressed = this.suppressed;
    this.suppressed = 0;
    console.warn(
      this.message,
      suppressed > 0
        ? { ...detail, suppressedSinceLastLog: suppressed }
        : detail,
    );
  }

  private clearTimer(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
  }
}

function positiveSafeInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(
      `[whatsapp] ${name} must be a positive safe integer, got ${String(value)}`,
    );
  }
  return value;
}

function resolveMaxBodyBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_BODY_BYTES;
  positiveSafeInteger("maxBodyBytes", value);
  if (value > MAX_BODY_BYTES_CEILING) {
    throw new RangeError(
      `[whatsapp] maxBodyBytes must be at most ${MAX_BODY_BYTES_CEILING / (1024 * 1024)} MiB (${MAX_BODY_BYTES_CEILING}), got ${value}`,
    );
  }
  return value;
}

function resolveTimeouts(value: WebhookServerArgs["timeouts"]): {
  requestMs: number;
  headersMs: number;
} {
  if (value === undefined) {
    return { requestMs: REQUEST_TIMEOUT_MS, headersMs: HEADERS_TIMEOUT_MS };
  }
  const requestMs = positiveSafeInteger("timeouts.requestMs", value.requestMs);
  const headersMs = positiveSafeInteger("timeouts.headersMs", value.headersMs);
  if (headersMs > requestMs) {
    throw new RangeError(
      `[whatsapp] timeouts.headersMs (${headersMs}) must not exceed timeouts.requestMs (${requestMs})`,
    );
  }
  return { requestMs, headersMs };
}

function requireCredential(name: string, value: unknown): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(
      `[whatsapp] ${name} is required and must not be empty or blank`,
    );
  }
}

/**
 * Owns the inbound webhook HTTP server: GET verify, signed POST intake, and a
 * GET / health check.
 */
export class WebhookServer {
  private readonly args: WebhookServerArgs;
  private readonly maxBodyBytes: number;
  private readonly bufferBudget: number;
  /** Bytes buffered right now across all in-flight POSTs. */
  private buffered = 0;
  private readonly timeouts: { requestMs: number; headersMs: number };
  private server: Server | undefined;
  private readonly tooLargeLog = new RateLimitedWarn(
    "[whatsapp] webhook body over limit, answered 413:",
  );
  private readonly bufferFullLog = new RateLimitedWarn(
    "[whatsapp] webhook buffer budget full, answered 503:",
  );
  private readonly streamErrorLog = new RateLimitedWarn(
    "[whatsapp] webhook request stream failed:",
  );

  constructor(args: WebhookServerArgs) {
    // An HMAC keyed with "" is one anyone can compute, and an empty verify
    // token matches an empty hub.verify_token. A missing env var must stop
    // the server, not open it.
    requireCredential("appSecret", args.appSecret);
    requireCredential("verifyToken", args.verifyToken);
    this.args = args;
    this.maxBodyBytes = resolveMaxBodyBytes(args.maxBodyBytes);
    this.bufferBudget = BUFFER_BUDGET_FACTOR * this.maxBodyBytes;
    this.timeouts = resolveTimeouts(args.timeouts);
  }

  address(): AddressInfo | null {
    const a = this.server?.address();
    return a && typeof a === "object" ? (a as AddressInfo) : null;
  }

  async start(port: number): Promise<void> {
    this.server = createServer(
      {
        requestTimeout: this.timeouts.requestMs,
        headersTimeout: this.timeouts.headersMs,
        connectionsCheckingInterval: CONNECTIONS_CHECK_INTERVAL_MS,
      },
      (req, res) => this.handle(req, res, false),
    );
    // Without this listener Node answers "100 Continue" before the handler can
    // check Content-Length against the limit.
    this.server.on("checkContinue", (req, res) => this.handle(req, res, true));
    // No "clientError" listener: Node's default answers a timeout (408) or a
    // parse error (400/431/413) only when no response has started on the
    // socket, then destroys the socket.
    await new Promise<void>((resolve) => this.server!.listen(port, resolve));
  }

  async stop(): Promise<void> {
    try {
      if (!this.server) return;
      await new Promise<void>((resolve, reject) =>
        this.server!.close((err) => (err ? reject(err) : resolve())),
      );
      this.server = undefined;
    } finally {
      this.tooLargeLog.flush();
      this.bufferFullLog.flush();
      this.streamErrorLog.flush();
    }
  }

  private handle(
    req: IncomingMessage,
    res: ServerResponse,
    expectsContinue: boolean,
  ): void {
    // llhttp accepts targets that WHATWG URL rejects (for example
    // "//x:99999"). An uncaught throw here would crash the process.
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      res.statusCode = 400;
      res.end();
      return;
    }
    const isWebhookPost =
      req.method === "POST" && url.pathname === this.args.path;
    // Only the webhook POST holds back the 100 until its length is checked;
    // every other request that gets this far (a target that does not parse
    // got a 400 above, with no 100) gets it at once, as Node does by default.
    if (expectsContinue && !isWebhookPost) res.writeContinue();
    // Health check — gives the Railway public domain a 200 to hit. The webhook
    // itself lives at `this.args.path`; everything else 404s. Guard with
    // `path !== "/"` so that if an operator configures the webhook AT the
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
    if (isWebhookPost) return this.handlePost(req, res, expectsContinue);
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
    // Read now: once the socket is destroyed, remoteAddress is undefined.
    const remoteAddress = req.socket.remoteAddress;
    let rejected = false;
    // Listen so a stream failure on an accepted POST is logged: the client
    // aborts mid-body, or the request timeout cuts the body off. Node
    // destroys the socket on that timeout without logging, so this line is
    // the only record of it. After a 413 or 503 the connection is torn down
    // on purpose (by the client, or by this server when the request ends or
    // REJECT_LINGER_MS passes), so those errors are not logged.
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (rejected) return;
      this.streamErrorLog.warn({
        remoteAddress,
        error: err.message,
        code: err.code,
      });
    });
    const header = req.headers["content-length"];
    const declared = header === undefined ? undefined : Number(header);
    // A declared length that is not a safe integer cannot be checked against
    // the limit, so it counts as over the limit. (Node's parser already
    // rejects most such values with a 400.)
    if (
      declared !== undefined &&
      (!Number.isSafeInteger(declared) || declared > limit)
    ) {
      rejected = true;
      this.reject(req, res, 413, this.tooLargeLog, remoteAddress, {
        reason: "declared-length",
        limit,
        // Number() rounds an unsafe integer, so log the header as sent.
        declaredBytes: Number.isSafeInteger(declared)
          ? declared
          : String(header),
      });
      return;
    }
    if (expectsContinue) res.writeContinue();
    const chunks: Buffer[] = [];
    let received = 0;
    // This request's share of this.buffered. Released when the body is
    // consumed, rejected, or the request closes for any reason.
    let held = 0;
    const release = () => {
      this.buffered -= held;
      held = 0;
    };
    req.on("close", release);
    req.on("data", (c: Buffer) => {
      if (rejected) return;
      received += c.length;
      if (received > limit) {
        rejected = true;
        chunks.length = 0;
        release();
        this.reject(req, res, 413, this.tooLargeLog, remoteAddress, {
          reason: "received-bytes",
          limit,
          receivedBytes: received,
        });
        return;
      }
      if (this.buffered + c.length > this.bufferBudget) {
        rejected = true;
        const bufferedBytes = this.buffered;
        chunks.length = 0;
        release();
        this.reject(req, res, 503, this.bufferFullLog, remoteAddress, {
          reason: "server-buffer-full",
          limit: this.bufferBudget,
          bufferedBytes,
        });
        return;
      }
      this.buffered += c.length;
      held += c.length;
      chunks.push(c);
    });
    req.on("end", () => {
      if (rejected) return;
      const rawBuf = Buffer.concat(chunks);
      chunks.length = 0;
      // Everything below runs synchronously, so no other request can
      // buffer before rawBuf is dropped. The parsed body passed to onEvent
      // is not counted against the budget.
      release();
      const sig = req.headers["x-hub-signature-256"];
      // Verify the raw bytes first; decode only a signed body.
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
        body = JSON.parse(rawBuf.toString("utf8")) as WebhookBody;
      } catch {
        return;
      }
      void this.args.onEvent(body).catch((err) => {
        console.error("[whatsapp] onEvent failed:", err);
      });
    });
  }

  /**
   * Answer `status` (413 or 503) with `Connection: close` and drain the rest
   * of the body. This does not stop buffering: the caller must first set its
   * `rejected` flag, which makes its "data" listener drop chunks, and drop
   * the chunks it already holds.
   *
   * The status line and headers go out at once, which completes the response
   * for the client (Content-Length: 0). The connection stays open while the
   * server reads and discards what the client still sends, so the close does
   * not turn into a TCP reset that destroys the unread response. When the
   * request ends or REJECT_LINGER_MS passes, whichever comes first, the
   * server ends the response and destroys the socket.
   */
  private reject(
    req: IncomingMessage,
    res: ServerResponse,
    status: 413 | 503,
    log: RateLimitedWarn,
    remoteAddress: string | undefined,
    detail: RejectDetail,
  ): void {
    const socket = req.socket;
    log.warn({
      ...detail,
      remoteAddress,
      hasSignature: req.headers["x-hub-signature-256"] !== undefined,
    });
    res.writeHead(status, { connection: "close", "content-length": "0" });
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
    // Flowing mode. Any handlePost "data" listener ignores chunks once
    // rejected, so the bytes are dropped.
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
