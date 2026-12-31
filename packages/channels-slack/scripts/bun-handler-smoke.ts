// Smoke check for the README's "Hosting the adapter in your app" example.
// It builds the adapter and the Channel with the README's options, delivers a
// signed `app_mention` through `adapter.handler`, and expects the agent's
// reply to be posted. Only the Slack Web API HTTP request is stubbed, so
// nothing leaves the machine.
// Usage: bun packages/channels-slack/scripts/bun-handler-smoke.ts
import { createHmac } from "node:crypto";
import { AbstractAgent, EventType } from "@ag-ui/client";
import { createChannel } from "@copilotkit/channels-core";
import { WebClient } from "@slack/web-api";
import { of } from "rxjs";
import { slack } from "../src/index.js";

// No telemetry request from the Channel.
process.env.COPILOTKIT_TELEMETRY_DISABLED = "true";

const SECRET = "smoke-secret";
const REPLY = "smoke reply from the agent";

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

// Stub the Slack Web API transport (the HTTP request of every WebClient).
const sent: { method: string; body: Record<string, unknown> }[] = [];
(
  WebClient.prototype as unknown as {
    makeRequest: (url: unknown, body: unknown) => Promise<unknown>;
  }
).makeRequest = async (url, body) => {
  const method = String(url).replace(/^.*\/api\//, "");
  const b = (body ?? {}) as Record<string, unknown>;
  sent.push({ method, body: b });
  let data: Record<string, unknown> = {
    ok: true,
    ts: "9.0001",
    channel: b.channel,
  };
  if (method === "auth.test") {
    data = { ok: true, user_id: "UBOT", bot_id: "BBOT", team_id: "T1" };
  } else if (method.startsWith("conversations.")) {
    data = { ok: true, messages: [] };
  } else if (method === "users.info") {
    data = { ok: true, user: { id: "U1", name: "user" } };
  }
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    request: { path: `/api/${method}` },
    data,
  };
};

// The README example, with an in-memory installation table for `db`.
const agent = new StubAgent();

const slackAdapter = slack({
  ingress: "handler",
  signingSecret: SECRET,
  authorize: async ({ teamId }) =>
    teamId === "T1"
      ? { botToken: "xoxb-smoke", botUserId: "UBOT", botId: "BBOT" }
      : null,
});

const bot = createChannel({
  name: "support-bot",
  identifyUser: "platform",
  adapters: [slackAdapter],
  managed: false,
  agent,
});

const errors: unknown[] = [];
bot.onMention(async ({ thread }) => {
  try {
    await thread.runAgent();
  } catch (err) {
    errors.push(err);
    throw err;
  }
});

// CopilotRuntime starts a `managed: false` Channel's direct adapters with
// exactly this call (ChannelManager.startDirectAdapters).
await bot.ɵruntime.start();

const raw = JSON.stringify({
  type: "event_callback",
  team_id: "T1",
  api_app_id: "A1",
  event_id: "EvSmoke1",
  event_time: 1,
  authorizations: [{ is_bot: true, user_id: "UBOT", team_id: "T1" }],
  event: {
    type: "app_mention",
    channel: "C1",
    user: "U1",
    text: "<@UBOT> hello",
    ts: "5.000001",
  },
});
const ts = Math.floor(Date.now() / 1000);
const signature = createHmac("sha256", SECRET)
  .update(`v0:${ts}:${raw}`)
  .digest("hex");

const response = await slackAdapter.handler!(
  new Request("https://example.test/slack/events", {
    method: "POST",
    body: raw,
    headers: {
      "content-type": "application/json",
      "x-slack-signature": `v0=${signature}`,
      "x-slack-request-timestamp": String(ts),
    },
  }),
);

// The handler answers before the turn runs; wait for the reply.
const replied = () => sent.some((s) => JSON.stringify(s.body).includes(REPLY));
for (let i = 0; i < 100 && !replied() && errors.length === 0; i++) {
  await new Promise((r) => setTimeout(r, 20));
}

await bot.ɵruntime.stop().catch(() => {});

if (response.status === 200 && replied()) {
  console.log("slack handler smoke: ok (mention answered)");
  process.exit(0);
}
const code = (errors[0] as { code?: unknown } | undefined)?.code;
console.error(
  `slack handler smoke: failed (status ${response.status}, reply posted: ${replied()}` +
    (code ? `, error code ${String(code)}` : "") +
    `, calls: ${sent.map((s) => s.method).join(",") || "none"})`,
);
process.exit(1);
