import type {
  AuthConfiguration,
  CloudAdapter,
  TurnContext,
  Request as AgentsRequest,
} from "@microsoft/agents-hosting";
import { createInboundGate } from "./inbound-auth.js";
import type { GateResult } from "./inbound-auth.js";
import { describeError } from "./describe-error.js";

export interface TeamsFetchHandlerConfig {
  adapter: CloudAdapter;
  /**
   * Resolved auth settings (see `resolveTeamsAuth`). When set, every request
   * must carry a valid JWT for the app and an allowed `serviceUrl`, through
   * the same gate as the express listener. `undefined` = anonymous (local
   * M365 Agents Playground only).
   */
  authConfig?: AuthConfiguration;
  /** Extra connector origins accepted as an activity's `serviceUrl`. */
  allowedServiceUrls?: readonly string[];
  /**
   * When set, an activity is processed only if its tenant id is present and
   * this resolves `true`. A refused or tenant-less activity is answered 200
   * and dropped; a throw is answered 500 so Teams retries.
   */
  tenantAllowed?: (tenantId: string) => Promise<boolean>;
  /** Invoked for every admitted activity, inside the adapter's turn. */
  onTurnContext: (context: TurnContext) => Promise<void>;
}

/** The app id a `CloudAdapter` acts as (`authConfig` is protected in its types). */
function adapterAppId(adapter: CloudAdapter): string | undefined {
  return (
    (adapter as unknown as { authConfig?: AuthConfiguration }).authConfig
      ?.clientId || undefined
  );
}

/**
 * The most request body bytes read: the express listener's `express.json()`
 * default (100 kB), so both ingresses refuse the same bodies with 413.
 */
export const MAX_TEAMS_BODY_BYTES = 100 * 1024;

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

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function refusal(result: Extract<GateResult, { ok: false }>): Response {
  return result.body === undefined
    ? new Response(null, { status: result.status })
    : json(result.status, result.body);
}

/**
 * The tenant an activity came from (`conversation.tenantId`, then
 * `channelData.tenant.id`), or `undefined` when it names none. An empty id
 * counts as absent.
 */
export function activityTenant(body: unknown): string | undefined {
  const activity = body as {
    conversation?: { tenantId?: unknown };
    channelData?: { tenant?: { id?: unknown } };
  };
  const tenant =
    activity.conversation?.tenantId ?? activity.channelData?.tenant?.id;
  return typeof tenant === "string" && tenant !== "" ? tenant : undefined;
}

/**
 * The response object `CloudAdapter.process` writes to, recording what it
 * sends so it can be returned as a fetch `Response`.
 */
function responseShim() {
  const headers = new Headers();
  let status = 200;
  let body: string | undefined;
  const shim = {
    headersSent: false,
    writableEnded: false,
    status(code: number) {
      status = code;
      return shim;
    },
    setHeader(name: string, value: string) {
      headers.set(name, value);
      return shim;
    },
    send(payload: unknown) {
      if (typeof payload === "string") {
        body = payload;
      } else {
        body = JSON.stringify(payload);
        if (!headers.has("content-type")) {
          headers.set("content-type", "application/json");
        }
      }
      shim.headersSent = true;
      return shim;
    },
    end() {
      shim.headersSent = true;
      shim.writableEnded = true;
      return shim;
    },
  };
  const toResponse = () => new Response(body ?? null, { status, headers });
  return { shim, toResponse };
}

/**
 * Serve the bot's `POST /api/messages` as a fetch `(Request) => Response`
 * handler, without express, on Node and Bun.
 *
 * With `authConfig` the request is authenticated and its activity admitted by
 * the same inbound gate as the express listener before the body is used;
 * then, when `tenantAllowed` is set, the activity's tenant must be present and
 * allowed. Only then does `CloudAdapter.process` run the turn.
 */
export function createTeamsFetchHandler(
  config: TeamsFetchHandlerConfig,
): (request: Request) => Promise<Response> {
  const appId = adapterAppId(config.adapter);
  if (!config.authConfig && appId) {
    throw new Error(
      `[bot-teams] the adapter acts as app "${appId}", but the fetch handler ` +
        "was given no authConfig: requests for an app must be authenticated.",
    );
  }
  const gate = config.authConfig
    ? createInboundGate({
        authConfig: config.authConfig,
        allowedServiceUrls: config.allowedServiceUrls ?? [],
      })
    : undefined;
  let warnedAnonymous = false;

  return async (request) => {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { allow: "POST" } });
    }
    // `Headers` yields lower-cased names.
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name] = value;
    });
    const req: AgentsRequest = { method: request.method, headers };

    if (gate) {
      const authenticated = await gate.authenticate(req);
      if (!authenticated.ok) return refusal(authenticated);
    } else if (!warnedAnonymous) {
      warnedAnonymous = true;
      console.warn(
        "[bot-teams] no clientId configured: the Teams fetch handler accepts " +
          "unauthenticated requests (local M365 Agents Playground mode).",
      );
    }

    let body: unknown;
    try {
      const raw = await readBodyCapped(request, MAX_TEAMS_BODY_BYTES);
      if (raw === undefined) {
        return json(413, { error: "request body too large" });
      }
      body = JSON.parse(raw);
    } catch {
      return json(400, { error: "invalid JSON body" });
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return json(400, { error: "invalid JSON body" });
    }
    const activity = body as Record<string, unknown>;

    if (gate) {
      const admitted = await gate.admitActivity(req, activity);
      if (!admitted.ok) return refusal(admitted);
    }

    if (config.tenantAllowed) {
      const tenant = activityTenant(activity);
      if (tenant === undefined) {
        console.warn("[bot-teams] dropped activity: no tenant id");
        return new Response(null, { status: 200 });
      }
      let allowed: boolean;
      try {
        allowed = await config.tenantAllowed(tenant);
      } catch (err) {
        console.error("[bot-teams] tenant check failed:", describeError(err));
        return new Response(null, { status: 500 });
      }
      if (!allowed) {
        console.warn("[bot-teams] dropped activity: tenant not allowed");
        return new Response(null, { status: 200 });
      }
    }

    req.body = activity;
    const { shim, toResponse } = responseShim();
    try {
      await config.adapter.process(
        req,
        shim as unknown as Parameters<CloudAdapter["process"]>[1],
        config.onTurnContext,
      );
    } catch (err) {
      console.error(
        "[bot-teams] POST /api/messages failed:",
        describeError(err),
      );
      if (!shim.headersSent) return new Response(null, { status: 500 });
    }
    return toResponse();
  };
}
