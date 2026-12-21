import { describe, it, expect, vi } from "vitest";
import { createHmac } from "node:crypto";
import { WebhookServer } from "./webhook-server.js";

const sign = (secret: string, body: string) =>
  "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

/**
 * Builds a server with the given credentials. If it is built, starts it and
 * sends one POST signed with an HMAC keyed by `appSecret` and one GET verify
 * with `verifyToken`, and reports what the server did with them.
 */
async function attempt(appSecret: string, verifyToken: string) {
  const onEvent = vi.fn(async () => {});
  let server: WebhookServer;
  try {
    server = new WebhookServer({
      path: "/webhook",
      verifyToken,
      appSecret,
      onEvent,
    });
  } catch (error) {
    return { refused: String(error), post: null, verify: null, delivered: 0 };
  }
  await server.start(0);
  try {
    const port = server.address()!.port;
    const body = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [],
    });
    const post = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": sign(appSecret, body),
      },
      body,
    });
    const verify = await fetch(
      `http://127.0.0.1:${port}/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(verifyToken)}&hub.challenge=1`,
    );
    await new Promise((r) => setTimeout(r, 10));
    return {
      refused: null,
      post: post.status,
      verify: verify.status,
      delivered: onEvent.mock.calls.length,
    };
  } finally {
    await server.stop();
  }
}

describe("WebhookServer credentials", () => {
  it.each([
    ["an empty appSecret", "", "VTOK", /appSecret/],
    ["a blank appSecret", "   ", "VTOK", /appSecret/],
    ["an empty verifyToken", "SECRET", "", /verifyToken/],
    ["a blank verifyToken", "SECRET", " \t", /verifyToken/],
  ])(
    "refuses to be built with %s",
    async (_name, appSecret, verifyToken, named) => {
      const result = await attempt(appSecret, verifyToken);
      expect(result).toEqual({
        refused: expect.stringMatching(named),
        post: null,
        verify: null,
        delivered: 0,
      });
    },
  );

  it("still serves with both credentials set", async () => {
    const result = await attempt("SECRET", "VTOK");
    expect(result).toEqual({
      refused: null,
      post: 200,
      verify: 200,
      delivered: 1,
    });
  });
});
