import { createHmac } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { App, HTTPReceiver, SocketModeReceiver } from "@slack/bolt";
import { FetchReceiver, MAX_SLACK_BODY_BYTES } from "../fetch-receiver.js";
import { slack } from "../adapter.js";
import { createChannel } from "@copilotkit/channels-core";
import { AbstractAgent } from "@ag-ui/client";
import { EMPTY } from "rxjs";

/**
 * The fetch receiver turns a web-standard Request into a Bolt event: the raw
 * body is verified before anything is parsed, and the Response resolves as
 * soon as the listener acks, not when it finishes.
 */

const SECRET = "test-signing-secret";

function makeApp(options: { nowMs?: () => number } = {}) {
  const receiver = new FetchReceiver({ signingSecret: SECRET, ...options });
  const app = new App({
    receiver,
    authorize: async () => ({
      botToken: "xoxb-test",
      botUserId: "UBOT",
      botId: "BBOT",
    }),
  });
  return { app, receiver };
}

function signedRequest(
  raw: string,
  options: {
    contentType?: string;
    ts?: number;
    secret?: string;
    headers?: Record<string, string>;
  } = {},
): Request {
  const ts = options.ts ?? Math.floor(Date.now() / 1000);
  const hash = createHmac("sha256", options.secret ?? SECRET)
    .update(`v0:${ts}:${raw}`)
    .digest("hex");
  return new Request("https://example.test/slack/events", {
    method: "POST",
    body: raw,
    headers: {
      "content-type": options.contentType ?? "application/json",
      "x-slack-signature": `v0=${hash}`,
      "x-slack-request-timestamp": String(ts),
      ...options.headers,
    },
  });
}

function formRequest(fields: Record<string, string>): Request {
  return signedRequest(new URLSearchParams(fields).toString(), {
    contentType: "application/x-www-form-urlencoded",
  });
}

const messageEvent = JSON.stringify({
  type: "event_callback",
  team_id: "T1",
  api_app_id: "A1",
  event_id: "Ev1",
  event_time: 1,
  event: {
    type: "message",
    channel: "C1",
    channel_type: "channel",
    user: "U1",
    text: "hello",
    ts: "1.000001",
  },
});

describe("FetchReceiver", () => {
  it("url_verification answers the challenge", async () => {
    const { receiver } = makeApp();
    const res = await receiver.handle(
      signedRequest(
        JSON.stringify({ type: "url_verification", challenge: "abc123" }),
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ challenge: "abc123" });
  });

  it("a bad signature is 401 and never reaches listeners", async () => {
    const { app, receiver } = makeApp();
    const onEvent = vi.fn();
    const onMessage = vi.fn();
    app.event("message", onEvent);
    app.message(onMessage);

    const res = await receiver.handle(
      signedRequest(messageEvent, { secret: "wrong-secret" }),
    );

    expect(res.status).toBe(401);
    expect(await res.text()).toBe("");
    expect(onEvent).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("a timestamp older than 5 minutes is 401", async () => {
    const { app, receiver } = makeApp();
    const onEvent = vi.fn();
    app.event("message", onEvent);

    const res = await receiver.handle(
      signedRequest(messageEvent, {
        ts: Math.floor(Date.now() / 1000) - 6 * 60,
      }),
    );

    expect(res.status).toBe(401);
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("a form-encoded block_actions payload verifies over the raw body and dispatches", async () => {
    const { app, receiver } = makeApp();
    const onAction = vi.fn(async ({ ack }: { ack: () => Promise<void> }) => {
      await ack();
    });
    app.action(/.*/, onAction);

    const payload = {
      type: "block_actions",
      team: { id: "T1" },
      user: { id: "U1" },
      api_app_id: "A1",
      token: "legacy",
      trigger_id: "trig",
      channel: { id: "C1" },
      container: { type: "message", channel_id: "C1", message_ts: "1.1" },
      actions: [
        {
          type: "button",
          action_id: "approve",
          block_id: "b1",
          value: "yes & no = maybe",
          action_ts: "1.2",
        },
      ],
    };
    const res = await receiver.handle(
      formRequest({ payload: JSON.stringify(payload) }),
    );

    expect(res.status).toBe(200);
    expect(onAction).toHaveBeenCalledTimes(1);
    const args = onAction.mock.calls[0]![0] as unknown as {
      action: { action_id: string; value: string };
    };
    expect(args.action.action_id).toBe("approve");
    expect(args.action.value).toBe("yes & no = maybe");
  });

  it("a slash command is acked before its handler finishes", async () => {
    const { app, receiver } = makeApp();
    let release!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finished = false;
    app.command("/deploy", async ({ ack }) => {
      await ack();
      await deferred;
      finished = true;
    });

    const res = await receiver.handle(
      formRequest({
        command: "/deploy",
        text: "prod",
        team_id: "T1",
        channel_id: "C1",
        user_id: "U1",
        api_app_id: "A1",
        trigger_id: "trig",
        response_url: "https://hooks.slack.test/commands/1",
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(finished).toBe(false);
    release();
    await vi.waitFor(() => expect(finished).toBe(true));
  });

  it("a modal view_submission ack with errors returns response_action json", async () => {
    const { app, receiver } = makeApp();
    const reply = { response_action: "errors", errors: { f: "bad" } } as const;
    app.view("my_modal", async ({ ack }) => {
      await ack(reply);
    });

    const payload = {
      type: "view_submission",
      team: { id: "T1" },
      user: { id: "U1" },
      api_app_id: "A1",
      token: "legacy",
      trigger_id: "trig",
      view: {
        id: "V1",
        type: "modal",
        callback_id: "my_modal",
        team_id: "T1",
        app_id: "A1",
        bot_id: "BBOT",
        state: { values: {} },
        hash: "h",
        private_metadata: "",
        blocks: [],
      },
    };
    const res = await receiver.handle(
      formRequest({ payload: JSON.stringify(payload) }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual(reply);
  });
});

describe("handler mode", () => {
  class NoopAgent extends AbstractAgent {
    run() {
      return EMPTY;
    }
  }

  it("a retried event with an already-seen event_id produces no second turn", async () => {
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      botToken: "xoxb-test",
      assistant: false,
    });
    const client = {
      auth: {
        test: vi
          .fn()
          .mockResolvedValue({ user_id: "UBOT", team_id: "T1", ok: true }),
      },
      chat: {
        postMessage: vi.fn().mockResolvedValue({ ok: true, ts: "2.0001" }),
        update: vi.fn().mockResolvedValue({ ok: true }),
      },
      users: { info: vi.fn().mockResolvedValue({ user: { id: "U1" } }) },
      conversations: {
        replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
        history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      },
    };
    vi.spyOn(adapter.app.client.auth, "test").mockImplementation(
      client.auth.test as never,
    );
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { store: { client: unknown } }).store.client =
      client;

    const onMessage = vi.fn();
    const channel = createChannel({
      identifyUser: "platform",
      adapters: [adapter],
      agent: () => new NoopAgent(),
    });
    channel.onMessage(onMessage);
    await channel.ɵruntime.start();
    try {
      const dm = JSON.stringify({
        type: "event_callback",
        team_id: "T1",
        api_app_id: "A1",
        event_id: "Ev1",
        event_time: 1,
        event: {
          type: "message",
          channel: "D1",
          channel_type: "im",
          user: "U1",
          text: "hello",
          ts: "1.000001",
        },
      });
      const first = await adapter.handler!(signedRequest(dm));
      const second = await adapter.handler!(
        signedRequest(dm, { headers: { "x-slack-retry-num": "1" } }),
      );
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
      expect(onMessage).toHaveBeenCalledTimes(1);
    } finally {
      await channel.ɵruntime.stop();
    }
  });

  it("the handler is absent outside handler mode", () => {
    expect(
      slack({ botToken: "xoxb", appToken: "xapp" }).handler,
    ).toBeUndefined();
  });
});

/** A DM event whose ts varies with the event id. */
function dmEvent(eventId: string): string {
  return JSON.stringify({
    type: "event_callback",
    team_id: "T1",
    api_app_id: "A1",
    event_id: eventId,
    event_time: 1,
    event: {
      type: "message",
      channel: "D1",
      channel_type: "im",
      user: "U1",
      text: "hello",
      ts: `1.00000${eventId.length}`,
    },
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

describe("handler mode outside start()..stop()", () => {
  class NoopAgent extends AbstractAgent {
    run() {
      return EMPTY;
    }
  }

  it("handler answers 503 before start() and after stop(), so Slack retries", async () => {
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      botToken: "xoxb-test",
      assistant: false,
    });
    const client = {
      auth: {
        test: vi
          .fn()
          .mockResolvedValue({ user_id: "UBOT", team_id: "T1", ok: true }),
      },
      chat: {
        postMessage: vi.fn().mockResolvedValue({ ok: true, ts: "2.0001" }),
        update: vi.fn().mockResolvedValue({ ok: true }),
      },
      users: { info: vi.fn().mockResolvedValue({ user: { id: "U1" } }) },
      conversations: {
        replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
        history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      },
    };
    vi.spyOn(adapter.app.client.auth, "test").mockImplementation(
      client.auth.test as never,
    );
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { store: { client: unknown } }).store.client =
      client;

    const onMessage = vi.fn();
    const channel = createChannel({
      identifyUser: "platform",
      adapters: [adapter],
      agent: () => new NoopAgent(),
    });
    channel.onMessage(onMessage);

    const before = await adapter.handler!(signedRequest(dmEvent("EvA")));
    expect(before.status).toBe(503);

    await channel.ɵruntime.start();
    let stopped = false;
    try {
      const during = await adapter.handler!(signedRequest(dmEvent("EvBB")));
      expect(during.status).toBe(200);
      await flush();
      expect(onMessage).toHaveBeenCalledTimes(1);
      await channel.ɵruntime.stop();
      stopped = true;
    } finally {
      if (!stopped) await channel.ɵruntime.stop();
    }

    const after = await adapter.handler!(signedRequest(dmEvent("EvCCC")));
    expect(after.status).toBe(503);
    await flush();
    expect(onMessage).toHaveBeenCalledTimes(1);
  });
});

const receiverOf = (adapter: { app: unknown }) =>
  (adapter.app as { receiver: unknown }).receiver;

describe("ingress and socketMode", () => {
  it('ingress: "server" builds an HTTPReceiver from signingSecret and botToken alone', () => {
    const adapter = slack({
      ingress: "server",
      signingSecret: SECRET,
      botToken: "xoxb-test",
      assistant: false,
    });
    expect(receiverOf(adapter)).toBeInstanceOf(HTTPReceiver);
    expect(adapter.handler).toBeUndefined();
  });

  it('ingress: "server" works with authorize and no appToken', () => {
    const adapter = slack({
      ingress: "server",
      signingSecret: SECRET,
      authorize: async () => null,
      assistant: false,
    });
    expect(receiverOf(adapter)).toBeInstanceOf(HTTPReceiver);
  });

  it("socketMode: false still selects the own-port server", () => {
    const adapter = slack({
      socketMode: false,
      signingSecret: SECRET,
      botToken: "xoxb-test",
      assistant: false,
    });
    expect(receiverOf(adapter)).toBeInstanceOf(HTTPReceiver);
  });

  it("the default is Socket Mode", () => {
    const adapter = slack({
      botToken: "xoxb-test",
      appToken: "xapp-test",
      assistant: false,
    });
    expect(receiverOf(adapter)).toBeInstanceOf(SocketModeReceiver);
  });

  it('ingress: "server" without signingSecret throws a clear error', () => {
    expect(() =>
      slack({ ingress: "server", botToken: "xoxb-test", assistant: false }),
    ).toThrow('signingSecret is required for ingress: "server"');
  });

  it.each([
    { ingress: "socket", socketMode: false },
    { ingress: "server", socketMode: true },
    { ingress: "handler", socketMode: true },
  ] as const)(
    "ingress: $ingress with socketMode: $socketMode throws",
    ({ ingress, socketMode }) => {
      expect(() =>
        slack({
          ingress,
          socketMode,
          signingSecret: SECRET,
          botToken: "xoxb-test",
          appToken: "xapp-test",
          assistant: false,
        }),
      ).toThrow(`contradicts ingress: "${ingress}"`);
    },
  );

  it.each([
    { ingress: "socket", socketMode: true },
    { ingress: "server", socketMode: false },
    { ingress: "handler", socketMode: false },
  ] as const)(
    "ingress: $ingress with socketMode: $socketMode is accepted",
    ({ ingress, socketMode }) => {
      expect(() =>
        slack({
          ingress,
          socketMode,
          signingSecret: SECRET,
          botToken: "xoxb-test",
          appToken: "xapp-test",
          assistant: false,
        }),
      ).not.toThrow();
    },
  );
});

describe("waitUntil", () => {
  it("receives the listener work, which settles only after the listener finished", async () => {
    const waitUntil = vi.fn<(work: Promise<unknown>) => void>();
    const receiver = new FetchReceiver({ signingSecret: SECRET, waitUntil });
    const app = new App({
      receiver,
      authorize: async () => ({
        botToken: "xoxb-test",
        botUserId: "UBOT",
        botId: "BBOT",
      }),
    });
    let release!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finished = false;
    app.command("/deploy", async ({ ack }) => {
      await ack();
      await deferred;
      finished = true;
    });

    const res = await receiver.handle(
      formRequest({
        command: "/deploy",
        text: "prod",
        team_id: "T1",
        channel_id: "C1",
        user_id: "U1",
        api_app_id: "A1",
        trigger_id: "trig",
        response_url: "https://hooks.slack.test/commands/1",
      }),
    );
    expect(res.status).toBe(200);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    const work = waitUntil.mock.calls[0]![0];
    let settled = false;
    void work.then(() => {
      settled = true;
    });
    await flush();
    expect(finished).toBe(false);
    expect(settled).toBe(false);
    release();
    await work;
    expect(finished).toBe(true);
  });

  it("is not called for requests answered without dispatch", async () => {
    const waitUntil = vi.fn();
    const receiver = new FetchReceiver({ signingSecret: SECRET, waitUntil });
    const app = new App({
      receiver,
      authorize: async () => ({ botToken: "xoxb-test" }),
    });
    const onEvent = vi.fn();
    app.event("message", onEvent);
    await receiver.handle(
      signedRequest(
        JSON.stringify({ type: "url_verification", challenge: "c" }),
      ),
    );
    await receiver.handle(signedRequest(messageEvent, { secret: "wrong" }));
    expect(onEvent).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("the adapter passes waitUntil to the handler-mode receiver", () => {
    const waitUntil = vi.fn();
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      botToken: "xoxb-test",
      assistant: false,
      waitUntil,
    });
    const receiver = receiverOf(adapter) as unknown as {
      options: { waitUntil?: unknown };
    };
    expect(receiver.options.waitUntil).toBe(waitUntil);
  });

  it("receives a feedback callback, settling once it finished", async () => {
    const waitUntil = vi.fn<(work: Promise<unknown>) => void>();
    let release!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      botToken: "xoxb-test",
      assistant: false,
      waitUntil,
      feedback: { onFeedback: () => deferred },
    });
    const handled = (
      adapter as unknown as { handleFeedbackClick(raw: unknown): boolean }
    ).handleFeedbackClick({
      actions: [{ action_id: "ck-fb", value: "positive" }],
      channel: { id: "C1" },
      message: { ts: "1.1" },
    });
    expect(handled).toBe(true);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    let settled = false;
    void waitUntil.mock.calls[0]![0].then(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false);
    release();
    await vi.waitFor(() => expect(settled).toBe(true));
  });

  it("waitUntil outside handler mode throws", () => {
    expect(() =>
      slack({
        ingress: "server",
        signingSecret: SECRET,
        botToken: "xoxb-test",
        assistant: false,
        waitUntil: () => {},
      }),
    ).toThrow('waitUntil requires ingress: "handler"');
  });
});

/** A body streamed in chunks with no content-length, counting pulls. */
function streamedRequest(chunk: Uint8Array, chunks: number) {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled >= chunks) {
          controller.close();
          return;
        }
        pulled++;
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request("https://example.test/slack/events", {
    method: "POST",
    body,
    headers: { "content-type": "application/json" },
    duplex: "half",
  } as RequestInit);
  return { request, pulled: () => pulled };
}

describe("body size cap", () => {
  it("a declared content-length over the cap is 413 before reading", async () => {
    const { app, receiver } = makeApp();
    const onEvent = vi.fn();
    app.event("message", onEvent);
    const { request, pulled } = streamedRequest(new Uint8Array(1024), 4);
    request.headers.set("content-length", String(MAX_SLACK_BODY_BYTES + 1));

    const res = await receiver.handle(request);

    expect(res.status).toBe(413);
    expect(pulled()).toBe(0);
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("a streamed body past the cap is 413 and the rest is not read", async () => {
    const { app, receiver } = makeApp();
    const onEvent = vi.fn();
    app.event("message", onEvent);
    const chunk = new Uint8Array(64 * 1024);
    const { request, pulled } = streamedRequest(chunk, 64);

    const res = await receiver.handle(request);

    expect(res.status).toBe(413);
    expect(pulled()).toBeLessThanOrEqual(
      MAX_SLACK_BODY_BYTES / chunk.byteLength + 2,
    );
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("a signed body under the cap still dispatches", async () => {
    const { app, receiver } = makeApp();
    const onEvent = vi.fn(async () => {});
    app.event("message", onEvent);
    const padded = JSON.stringify({
      ...JSON.parse(messageEvent),
      pad: "x".repeat(MAX_SLACK_BODY_BYTES - messageEvent.length - 64),
    });
    expect(Buffer.byteLength(padded)).toBeLessThanOrEqual(MAX_SLACK_BODY_BYTES);

    const res = await receiver.handle(signedRequest(padded));

    expect(res.status).toBe(200);
    expect(onEvent).toHaveBeenCalledTimes(1);
  });
});
