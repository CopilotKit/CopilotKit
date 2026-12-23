import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

/**
 * Phoenix 1.8 sends `authToken` as a WebSocket subprotocol with this prefix
 * (`AUTH_TOKEN_PREFIX` in phoenix/assets/js/phoenix/constants.js).
 */
const PHOENIX_AUTH_TOKEN_PREFIX = "base64url.bearer.phx.";

const PROBE_TIMEOUT_MS = 5_000;

/**
 * The subprotocols Phoenix's `Socket` offers for `authToken`, built the way
 * `transportConnect` in phoenix/assets/js/phoenix/socket.js builds them.
 */
function phoenixAuthProtocols(authToken: string | undefined): string[] {
  if (!authToken) {
    return [];
  }
  return [
    "phoenix",
    `${PHOENIX_AUTH_TOKEN_PREFIX}${btoa(authToken).replace(/=/g, "")}`,
  ];
}

/**
 * Repeats a failed WebSocket opening handshake and returns the HTTP status the
 * server answered with: 101 when it accepted the upgrade, or the refusal's
 * status (403 for a rejected key). Returns `undefined` when there was no HTTP
 * answer at all: a network error, a refused connection or a timeout.
 *
 * Node's built-in WebSocket reports a refused handshake as a bare error event
 * with no status, so a runner cannot otherwise tell a rejected key from a
 * network failure.
 */
export function probeHandshakeStatus(
  url: string,
  authToken: string | undefined,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<number | undefined> {
  return new Promise((resolve) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      resolve(undefined);
      return;
    }
    const secure = target.protocol === "wss:" || target.protocol === "https:";
    target.protocol = secure ? "https:" : "http:";
    const protocols = phoenixAuthProtocols(authToken);

    let settled = false;
    const settle = (status: number | undefined) => {
      if (settled) return;
      settled = true;
      resolve(status);
    };

    const req = (secure ? httpsRequest : httpRequest)(target, {
      method: "GET",
      timeout: timeoutMs,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        ...(protocols.length > 0
          ? { "Sec-WebSocket-Protocol": protocols.join(", ") }
          : {}),
      },
    });
    req.on("upgrade", (response, socket) => {
      socket.destroy();
      settle(response.statusCode ?? 101);
    });
    req.on("response", (response) => {
      response.resume();
      settle(response.statusCode);
    });
    req.on("timeout", () => {
      req.destroy();
      settle(undefined);
    });
    req.on("error", () => settle(undefined));
    req.end();
  });
}

/** A status that says the server checked the credentials and rejected them. */
export function isAuthRefusalStatus(status: number | undefined): boolean {
  return status === 401 || status === 403;
}
