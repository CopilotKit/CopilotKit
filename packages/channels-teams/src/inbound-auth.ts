import { authorizeJWT } from "@microsoft/agents-hosting";
import type {
  AuthConfiguration,
  Request as AgentsRequest,
} from "@microsoft/agents-hosting";
import {
  isAllowedServiceUrl,
  resolveAllowedServiceUrls,
  sameOrigin,
} from "./service-url.js";
import { createEndorsementCheck } from "./endorsements.js";

/**
 * The outcome of one inbound gate. A refusal carries the HTTP status and body
 * to answer with; without a `body` the response is sent empty.
 */
export type GateResult =
  | { ok: true }
  | { ok: false; status: number; body?: unknown };

export interface InboundGate {
  /**
   * Verify the bearer token and its claims. On success `req.user` is set.
   */
  authenticate(req: AgentsRequest): Promise<GateResult>;
  /**
   * Check a parsed activity from an authenticated request: channel
   * endorsement, then an allowed `serviceUrl` matching the token's claim.
   */
  admitActivity(req: AgentsRequest, body: unknown): Promise<GateResult>;
}

/** The botframework.com tenant, as it appears in Microsoft-issued tokens. */
const BOT_FRAMEWORK_TENANT_IDS = [
  "d6d49420-f39b-4df7-a1dc-d59a935871db",
  "f8cdef31-a31e-4b4a-93e4-5f571e91255a",
];

/**
 * Token issuers accepted for the bot's own app id (lowercased; issuer hosts
 * and tenant ids are case-insensitive): the `issuers` the SDK resolved for
 * that connection (Bot Framework, plus the configured
 * tenant's Azure AD v1 and v2 issuers; overridable through the SDK's
 * `Connections__<id>__Settings__Issuers`). `authorizeJWT` checks the
 * signature, audience and expiry but not the issuer, and Azure AD signing keys
 * are shared by every tenant, so without this any tenant could mint an
 * accepted token for a multi-tenant app.
 *
 * Without a `tenantId` the SDK names the tenant `botframework.com`, but real
 * tokens carry that tenant's id, so both ids are accepted in its place.
 */
function acceptedIssuers(authConfig: AuthConfiguration): Set<string> {
  const connection = [...(authConfig.connections?.values() ?? [])].find(
    (c) => c.clientId === authConfig.clientId,
  );
  const accepted = new Set<string>();
  for (const configured of connection?.issuers ?? authConfig.issuers ?? []) {
    const iss = configured.toLowerCase();
    accepted.add(iss);
    if (iss.includes("/botframework.com/")) {
      for (const id of BOT_FRAMEWORK_TENANT_IDS) {
        accepted.add(iss.replace("/botframework.com/", `/${id}/`));
      }
    }
  }
  return accepted;
}

/**
 * A Bot Connector token (issued by Bot Framework rather than Azure AD). The
 * Bot Connector auth spec requires these to carry a `serviceurl` claim that
 * matches the activity's `serviceUrl`.
 */
function isBotConnectorIssuer(iss: string): boolean {
  return iss.toLowerCase().startsWith("https://api.botframework.");
}

/**
 * The inbound checks for `POST /api/messages` when an app id is configured,
 * free of any HTTP framework so every ingress runs the same path.
 *
 * `CloudAdapter.process` does NOT authenticate the request: it trusts
 * `req.user`. `authenticate` runs the SDK's `authorizeJWT` (401 unless the
 * request carries a validly signed, unexpired token for the app), then
 * requires the bot's own app id as audience, an issuer configured for the app
 * and, on a Bot Connector token, a `serviceurl` claim (401). `admitActivity`
 * checks that a Bot Connector signing key is endorsed for the claimed channel,
 * then that the activity's `serviceUrl` is an allowed Microsoft connector host
 * and, when the token has a `serviceurl` claim, the same origin as that claim
 * (403 otherwise). The bot later sends its app token to that `serviceUrl`, so
 * an unchecked one would leak the token.
 */
export function createInboundGate(opts: {
  authConfig: AuthConfiguration;
  allowedServiceUrls: readonly string[];
}): InboundGate {
  const verifyJwt = authorizeJWT(opts.authConfig);
  const appId = opts.authConfig.clientId;
  const issuers = acceptedIssuers(opts.authConfig);
  const allowed = resolveAllowedServiceUrls(opts.allowedServiceUrls);
  const checkEndorsement = createEndorsementCheck();

  /**
   * Run `authorizeJWT`, which answers a missing or invalid token itself and
   * only calls `next` once `req.user` is set, against a response shim that
   * records the refusal.
   */
  async function verifyToken(req: AgentsRequest): Promise<GateResult> {
    let passed = false;
    let refusal: { status: number; body?: unknown } = { status: 401 };
    const res = {
      headersSent: false,
      status(status: number) {
        refusal = { status };
        return res;
      },
      send(body: unknown) {
        refusal = { ...refusal, body };
        res.headersSent = true;
        return res;
      },
      end() {
        res.headersSent = true;
        return res;
      },
    };
    try {
      await verifyJwt(
        req,
        res as unknown as Parameters<typeof verifyJwt>[1],
        () => {
          passed = true;
        },
      );
    } catch (err) {
      console.error("[bot-teams] token validation failed:", err);
      if (!res.headersSent) return { ok: false, status: 401 };
    }
    return passed ? { ok: true } : { ok: false, ...refusal };
  }

  return {
    async authenticate(req) {
      const verified = await verifyToken(req);
      if (!verified.ok) return verified;
      // Accept only tokens for the bot's own app id (`authorizeJWT` also
      // accepts any other configured connection's app id), from the issuers
      // configured for it, and require the `serviceurl` claim on Bot
      // Connector tokens.
      const user = req.user;
      if (user?.aud !== appId) {
        console.warn("[bot-teams] rejected token: audience is not this bot");
        return {
          ok: false,
          status: 401,
          body: { error: "token audience not accepted" },
        };
      }
      const iss: unknown = user?.iss;
      if (typeof iss !== "string" || !issuers.has(iss.toLowerCase())) {
        console.warn("[bot-teams] rejected token: issuer not accepted");
        return {
          ok: false,
          status: 401,
          body: { error: "token issuer not accepted" },
        };
      }
      if (isBotConnectorIssuer(iss) && typeof user?.serviceurl !== "string") {
        console.warn("[bot-teams] rejected token: no serviceurl claim");
        return {
          ok: false,
          status: 401,
          body: { error: "token has no serviceurl claim" },
        };
      }
      return { ok: true };
    },

    async admitActivity(req, body) {
      const activity = body as
        | { channelId?: unknown; serviceUrl?: unknown }
        | undefined;
      // Check that a Bot Connector signing key is endorsed for the claimed
      // channel.
      try {
        const result = await checkEndorsement(
          String(req.user?.iss),
          req.headers.authorization,
          activity?.channelId,
        );
        if (!result.ok) {
          console.warn(`[bot-teams] rejected activity: ${result.reason}`);
          return {
            ok: false,
            status: result.status,
            body: { error: result.reason },
          };
        }
      } catch (err) {
        console.error("[bot-teams] could not check endorsements:", err);
        return { ok: false, status: 503 };
      }
      // Only reply to a connector we trust, and to the one the token was
      // issued for. This runs before any app token is minted or sent.
      const serviceUrl = activity?.serviceUrl;
      const claim: unknown = req.user?.serviceurl;
      if (!isAllowedServiceUrl(serviceUrl, allowed)) {
        console.warn(
          "[bot-teams] rejected activity: serviceUrl is not an allowed connector host",
        );
        return {
          ok: false,
          status: 403,
          body: { error: "serviceUrl not allowed" },
        };
      }
      if (
        typeof claim === "string" &&
        !sameOrigin(claim, serviceUrl as string)
      ) {
        console.warn(
          "[bot-teams] rejected activity: serviceUrl does not match the token's serviceurl claim",
        );
        return {
          ok: false,
          status: 403,
          body: { error: "serviceUrl does not match token" },
        };
      }
      return { ok: true };
    },
  };
}
