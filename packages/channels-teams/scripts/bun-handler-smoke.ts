/**
 * Smoke check for the README's "Hosting the adapter in your app" example: it
 * builds the adapter and the Channel with the README's options, sends one
 * signed message activity through `adapter.handler`, and expects 200 and the
 * agent's reply posted to the Bot Connector. Run with
 * `bun packages/channels-teams/scripts/bun-handler-smoke.ts`.
 *
 * Nothing leaves the machine: one local server serves the Azure AD signing
 * keys (via the SDK's `authorityEndpoint`) and stands in for the Bot
 * Connector (the activity's `serviceUrl`), the token is signed with a local
 * RSA key, and MSAL token acquisition is stubbed.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync, sign as rsaSign } from "node:crypto";
import { MsalTokenProvider } from "@microsoft/agents-hosting";
import { AbstractAgent, EventType } from "@ag-ui/client";
import { createChannel } from "@copilotkit/channels-core";
import { of } from "rxjs";
import { teams } from "../src/adapter.js";

const APP_ID = "00000000-aaaa-bbbb-cccc-000000000123";
const TENANT = "tenant-1";
const KID = "local-test-key";
const CUSTOMER_TENANT = "customer-tenant-1";
const REPLY = "smoke reply from the agent";

// No telemetry request from the Channel.
process.env.COPILOTKIT_TELEMETRY_DISABLED = "true";

// Stands in for the README's `HttpAgent`: one assistant text message.
class StubAgent extends AbstractAgent {
  run(input: { threadId: string; runId: string }) {
    const { threadId, runId } = input;
    return of(
      { type: EventType.RUN_STARTED, threadId, runId },
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "m1",
        role: "assistant",
      },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: REPLY },
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" },
      { type: EventType.RUN_FINISHED, threadId, runId },
    ) as never;
  }
}

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});

const b64url = (input: string | Buffer) =>
  Buffer.from(input).toString("base64url");

function signToken(): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: KID }));
  const payload = b64url(
    JSON.stringify({
      aud: APP_ID,
      iss: `https://sts.windows.net/${TENANT}/`,
      iat: now,
      exp: now + 300,
    }),
  );
  const signature = rsaSign(
    "sha256",
    Buffer.from(`${header}.${payload}`),
    privateKey,
  );
  return `${header}.${payload}.${b64url(signature)}`;
}

// Bodies the bot sent to the Bot Connector.
const connectorPosts: string[] = [];

const idp = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.method === "POST" || req.method === "PUT") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      connectorPosts.push(body);
      res.end(JSON.stringify({ id: `activity-${connectorPosts.length}` }));
    });
    return;
  }
  res.end(
    JSON.stringify({
      keys: [
        {
          ...publicKey.export({ format: "jwk" }),
          kid: KID,
          use: "sig",
          alg: "RS256",
        },
      ],
    }),
  );
});
await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
const idpUrl = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
const SERVICE_URL = `${idpUrl}/`;

// Make the SDK re-read env and point its key lookup at the local JWKS.
process.env.TEST_MODE = "true";
process.env.authorityEndpoint = idpUrl;
MsalTokenProvider.prototype.getAccessToken = async () => "FAKE-BOT-APP-TOKEN";

// The README example. `allowedServiceUrls` is added so the local connector
// counts as a Bot Connector.
const agent = new StubAgent();
const allowedTenants = new Set([CUSTOMER_TENANT]);

const teamsAdapter = teams({
  ingress: "handler",
  clientId: APP_ID,
  clientSecret: "local-secret",
  tenantId: TENANT,
  tenantAllowed: async (tenantId) => allowedTenants.has(tenantId),
  history: { maxMessages: 100, ttlMs: 7 * 24 * 60 * 60 * 1000 },
  allowedServiceUrls: [SERVICE_URL],
});

const bot = createChannel({
  name: "support-bot",
  identifyUser: "platform",
  adapters: [teamsAdapter],
  managed: false,
  agent,
});

const errors: unknown[] = [];
bot.onMessage(async ({ thread }) => {
  try {
    await thread.runAgent();
  } catch (err) {
    errors.push(err);
    throw err;
  }
});

const replied = () => connectorPosts.some((b) => b.includes(REPLY));

let status = 0;
try {
  // CopilotRuntime starts a `managed: false` Channel's direct adapters with
  // exactly this call (ChannelManager.startDirectAdapters).
  await bot.ɵruntime.start();
  const response = await teamsAdapter.handler!(
    new Request("http://localhost/api/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${signToken()}`,
      },
      body: JSON.stringify({
        type: "message",
        id: "m-1",
        text: "hi",
        channelId: "msteams",
        serviceUrl: SERVICE_URL,
        conversation: {
          id: "conv-1",
          conversationType: "personal",
          tenantId: CUSTOMER_TENANT,
        },
        from: { id: "user-1", role: "user", name: "User" },
        recipient: { id: `28:${APP_ID}`, name: "bot" },
      }),
    }),
  );
  status = response.status;
  // The handler answers before the turn runs; wait for the reply.
  for (let i = 0; i < 150 && !replied() && errors.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
} finally {
  await bot.ɵruntime.stop().catch(() => {});
  idp.close();
}

if (status === 200 && replied()) {
  console.log("teams handler smoke: ok (message answered)");
  process.exit(0);
}
const code = (errors[0] as { code?: unknown } | undefined)?.code;
console.error(
  `teams handler smoke: failed (status ${status}, reply posted: ${replied()}` +
    (code ? `, error code ${String(code)}` : "") +
    `, connector posts: ${connectorPosts.length})`,
);
process.exit(1);
