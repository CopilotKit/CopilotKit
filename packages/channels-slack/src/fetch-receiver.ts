import { verifySlackRequest } from "@slack/bolt";
import type { App, Logger, Receiver, ReceiverEvent } from "@slack/bolt";

export interface FetchReceiverOptions {
  signingSecret: string;
  logger?: Logger;
  /** Clock override for signature timestamp checks (tests). */
  nowMs?: () => number;
  /**
   * Receives the listener work that keeps running after the Response (it
   * settles once the listeners finish), so a serverless or edge host can keep
   * the request alive, e.g. Vercel's `waitUntil` or a Workers
   * `ctx.waitUntil`. Without it the work runs unattended.
   */
  waitUntil?: (work: Promise<unknown>) => void;
}

type StringIndexed = Record<string, unknown>;

/**
 * The most request body bytes read before the signature is checked. Slack's
 * event and interaction payloads are far smaller; anything larger is refused
 * with 413 without being buffered.
 */
export const MAX_SLACK_BODY_BYTES = 1024 * 1024;

/**
 * A Bolt Receiver for web-standard Request/Response hosts (Node, Bun, edge).
 *
 * The raw body is verified before it is parsed, and the Response resolves as
 * soon as a listener acks (Slack needs an answer within 3 s) — listener work
 * keeps running after the reply is sent. Hosts that stop a request once its
 * Response is sent (serverless, edge) must pass `waitUntil`.
 */
export class FetchReceiver implements Receiver {
  private app: App | undefined;

  constructor(private readonly options: FetchReceiverOptions) {}

  init(app: App): void {
    this.app = app;
  }

  async start(): Promise<void> {}

  async stop(): Promise<void> {}

  async handle(request: Request): Promise<Response> {
    const app = this.app;
    if (!app) {
      throw new Error("FetchReceiver.handle called before App.init");
    }
    const logger = this.options.logger ?? app.logger;

    if (request.method !== "POST") {
      return new Response(null, { status: 405 });
    }
    const raw = await readBodyCapped(request, MAX_SLACK_BODY_BYTES);
    if (raw === undefined) {
      return new Response(null, { status: 413 });
    }

    try {
      verifySlackRequest({
        signingSecret: this.options.signingSecret,
        body: raw,
        headers: {
          "x-slack-signature": request.headers.get("x-slack-signature") ?? "",
          "x-slack-request-timestamp": Number(
            request.headers.get("x-slack-request-timestamp"),
          ),
        },
        nowMilliseconds: this.options.nowMs?.(),
      });
    } catch (error) {
      logger.debug(`Slack request rejected: ${errorMessage(error)}`);
      return new Response(null, { status: 401 });
    }

    const body = decodeBody(raw, request.headers.get("content-type"));
    if (!body) {
      return new Response(null, { status: 400 });
    }

    if (body.ssl_check === "1") {
      return new Response(null, { status: 200 });
    }
    if (body.type === "url_verification") {
      return Response.json({ challenge: body.challenge });
    }

    let settled = false;
    let resolveResponse!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });
    const reply = (res: Response): boolean => {
      if (settled) return false;
      settled = true;
      resolveResponse(res);
      return true;
    };

    const retryNum = Number.parseInt(
      request.headers.get("x-slack-retry-num") ?? "",
      10,
    );
    const event: ReceiverEvent = {
      body,
      ack: async (ackBody?: unknown) => {
        if (!reply(ackResponse(ackBody))) {
          logger.debug("Slack request acknowledged more than once; ignored");
        }
      },
      retryNum: Number.isNaN(retryNum) ? undefined : retryNum,
      retryReason: request.headers.get("x-slack-retry-reason") ?? undefined,
    };

    const work = app.processEvent(event).then(
      () => {
        reply(new Response(null, { status: 200 }));
      },
      (error: unknown) => {
        const beforeAck = reply(new Response(null, { status: 500 }));
        logger.error(
          `Slack event processing failed${beforeAck ? "" : " after ack"}: ${errorMessage(error)}`,
        );
      },
    );
    this.options.waitUntil?.(work);

    return response;
  }
}

/**
 * The body as UTF-8 text, or `undefined` once it is declared or read past
 * `limit` bytes; the rest of the stream is then cancelled, not buffered.
 */
async function readBodyCapped(
  request: Request,
  limit: number,
): Promise<string | undefined> {
  const declared = Number(request.headers.get("content-length"));
  if (declared > limit) return undefined;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function decodeBody(
  raw: string,
  contentType: string | null,
): StringIndexed | undefined {
  try {
    let parsed: unknown;
    if (contentType?.startsWith("application/x-www-form-urlencoded")) {
      const params = new URLSearchParams(raw);
      const payload = params.get("payload");
      parsed =
        payload !== null ? JSON.parse(payload) : Object.fromEntries(params);
    } else {
      parsed = JSON.parse(raw);
    }
    return typeof parsed === "object" && parsed !== null
      ? (parsed as StringIndexed)
      : undefined;
  } catch {
    return undefined;
  }
}

function ackResponse(ackBody: unknown): Response {
  if (ackBody === undefined || ackBody === "") {
    return new Response(null, { status: 200 });
  }
  if (typeof ackBody === "string") {
    return new Response(ackBody, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return Response.json(ackBody);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
