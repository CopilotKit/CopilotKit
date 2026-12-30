import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebClient } from "@slack/web-api";
import type { ChannelNode } from "@copilotkit/channels-ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SlackAdapter } from "../adapter.js";
import type { SlackAdapterOptions } from "../adapter.js";

/** One Web API request as it left the real `WebClient`. */
interface SlackCall {
  method: string;
  body: URLSearchParams;
}

let server: Server;
let calls: SlackCall[];
/** API methods the fake Slack refuses. */
let failing: Set<string>;

beforeEach(async () => {
  calls = [];
  failing = new Set();
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const method = (req.url ?? "").replace("/api/", "");
      calls.push({ method, body: new URLSearchParams(raw) });
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          failing.has(method)
            ? { ok: false, error: "method_not_supported" }
            : { ok: true, ts: "200.5", channel: "C1" },
        ),
      );
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
});

/** The real adapter and the real `WebClient`, pointed at the local server. */
function makeAdapter(opts: Partial<SlackAdapterOptions> = {}): SlackAdapter {
  const adapter = new SlackAdapter({
    botToken: "xoxb-test",
    appToken: "xapp-test",
    assistant: false,
    ...opts,
  });
  const { port } = server.address() as AddressInfo;
  adapter.client = new WebClient("xoxb-test", {
    slackApiUrl: `http://127.0.0.1:${port}/api/`,
    retryConfig: { retries: 0 },
  });
  return adapter;
}

const section = (text: string): ChannelNode => ({
  type: "section",
  props: { children: [{ type: "text", props: { value: text } }] },
});

const thread = { channel: "C1", threadTs: "100.0", recipientUserId: "U1" };

/** Yield each part only after the previous one reached the wire. */
async function* sentSeparately(...parts: string[]) {
  for (const part of parts) {
    const before = calls.length;
    yield part;
    if (part !== parts.at(-1)) {
      await vi.waitFor(() => expect(calls.length).toBeGreaterThan(before), {
        timeout: 3000,
      });
    }
  }
}

/** Everything the native stream sent, as Slack concatenates it. */
const streamed = () =>
  calls.map((call) => call.body.get("markdown_text") ?? "").join("");

describe("channel-wide mentions in Slack replies", () => {
  it("neutralizes them in a posted card and keeps user mentions", async () => {
    await makeAdapter().post(thread, [
      section("Hi <!channel> <!here|here> <!subteam^S1> [x](!everyone) <@U1>"),
    ]);

    const { method, body } = calls[0]!;
    expect(method).toBe("chat.postMessage");
    expect(JSON.parse(body.get("blocks")!)[0].text.text).toBe(
      "Hi ‹!channel> ‹!here|here> ‹!subteam^S1> ‹!everyone|x> <@U1>",
    );
    expect(body.get("text")).not.toMatch(/<!/);
  });

  it("neutralizes plain @channel, @here and @everyone in every card text", async () => {
    const text = (value: string): ChannelNode => ({
      type: "text",
      props: { value },
    });
    await makeAdapter().post(thread, [
      section("@channel, (@Here) *@everyone* <@U1>"),
      {
        type: "fields",
        props: {
          children: [
            {
              type: "field",
              props: { label: "To @here", children: [text("@channel")] },
            },
          ],
        },
      },
      { type: "context", props: { children: [text("cc @everyone.")] } },
    ]);

    const blocks = JSON.parse(calls[0]!.body.get("blocks")!);
    expect(blocks[0].text.text).toBe("＠channel, (＠Here) _＠everyone_ <@U1>");
    expect(blocks[1].fields[0].text).toBe("*To ＠here*\n＠channel");
    expect(blocks[2].elements[0].text).toBe("cc ＠everyone.");
  });

  it("neutralizes them in an updated and in an ephemeral card", async () => {
    const adapter = makeAdapter();
    const card = [section("Hi @channel")];
    await adapter.update({ id: "200.5", channel: "C1" }, card);
    await adapter.postEphemeral(thread, "U1", card, { fallbackToDM: false });

    expect(
      calls.map(({ body }) => JSON.parse(body.get("blocks")!)[0].text.text),
    ).toEqual(["Hi ＠channel", "Hi ＠channel"]);
  });

  it.each([
    "bob@here.com @channels-team @channel-team @hereby",
    "https://example.com/@channel/1 <https://example.com/@here|link>",
    "`@channel` and ```\n@here\n```",
  ])("keeps card text that is no channel-wide mention: %s", async (text) => {
    await makeAdapter().post(thread, [section(text)]);

    expect(JSON.parse(calls[0]!.body.get("blocks")!)[0].text.text).toBe(text);
  });

  it.each([
    "Run `echo @channel` now",
    "```\nping @everyone\n```",
    "`npm i @here/maps-api`",
  ])("sends code with a channel word verbatim: %s", async (text) => {
    await makeAdapter().post(thread, [section(text), section("`npm i x`")]);

    const blocks = JSON.parse(calls[0]!.body.get("blocks")!);
    expect(blocks[0].text).toEqual({ type: "mrkdwn", text, verbatim: true });
    expect(blocks[1].text).toEqual({ type: "mrkdwn", text: "`npm i x`" });
  });

  it("keeps bare URLs clickable next to verbatim code", async () => {
    const url = "https://example.com/a_(b)?x=1";
    await makeAdapter().post(thread, [
      section(
        `@here: \`@here https://in.code\` (see ${url}), **${url}** <${url}|x> [y](https://b.c).`,
      ),
    ]);

    expect(JSON.parse(calls[0]!.body.get("blocks")!)[0].text).toEqual({
      type: "mrkdwn",
      text: `＠here: \`@here https://in.code\` (see <${url}>), *<${url}>* <${url}|x> <https://b.c|y>.`,
      verbatim: true,
    });
  });

  it("leaves bare URLs alone when links would exceed Slack's text limit", async () => {
    const text = "`@here` https://example.com/".padEnd(3000, "a");
    await makeAdapter().post(thread, [section(text)]);

    expect(JSON.parse(calls[0]!.body.get("blocks")!)[0].text).toEqual({
      type: "mrkdwn",
      text,
      verbatim: true,
    });
  });

  it("keeps plain @channel with allowChannelMentions", async () => {
    await makeAdapter({ allowChannelMentions: true }).post(thread, [
      section("Hi @channel"),
    ]);

    expect(JSON.parse(calls[0]!.body.get("blocks")!)[0].text.text).toBe(
      "Hi @channel",
    );
  });

  it("neutralizes them in an updated accent card", async () => {
    await makeAdapter().update({ id: "200.5", channel: "C1" }, [
      {
        type: "message",
        props: { accent: "#27AE60", children: [section("Hi <!channel>")] },
      },
    ]);

    const { method, body } = calls[0]!;
    expect(method).toBe("chat.update");
    expect(JSON.parse(body.get("attachments")!)[0].blocks[0].text.text).toBe(
      "Hi ‹!channel>",
    );
  });

  it("neutralizes them in an ephemeral message", async () => {
    await makeAdapter().postEphemeral(
      thread,
      "U1",
      [section("Hi <!channel> <@U1>")],
      { fallbackToDM: false },
    );

    const { method, body } = calls[0]!;
    expect(method).toBe("chat.postEphemeral");
    expect(JSON.parse(body.get("blocks")!)[0].text.text).toBe(
      "Hi ‹!channel> <@U1>",
    );
    expect(body.get("text")).not.toMatch(/<!/);
  });

  it("neutralizes them in a legacy mrkdwn message", async () => {
    await makeAdapter().stream(
      { channel: "D1" },
      sentSeparately("Hi <!channel> <@U1>"),
    );

    expect(calls.at(-1)!.method).toBe("chat.update");
    expect(calls.at(-1)!.body.get("text")).toBe("Hi ‹!channel> <@U1>");
  });

  it.each([
    [["Hi <!chan", "nel> <@U1>"], "Hi ‹!channel> <@U1>"],
    [["Hi <", "!subteam^S1> <@U1>"], "Hi ‹!subteam^S1> <@U1>"],
  ])(
    "neutralizes one split across two stream chunks: %j",
    async (parts, out) => {
      await makeAdapter().stream(thread, sentSeparately(...parts));

      expect(calls[0]!.method).toBe("chat.startStream");
      expect(streamed()).toBe(out);
    },
  );

  it("neutralizes them in an agent run's streamed reply", async () => {
    const renderer = makeAdapter().createRunRenderer(thread);
    const { onTextMessageContentEvent } = renderer.subscriber;
    for await (const delta of sentSeparately("Hi <!he", "re> <@U1>")) {
      await onTextMessageContentEvent!({
        event: { messageId: "m1", delta },
      } as Parameters<NonNullable<typeof onTextMessageContentEvent>>[0]);
    }
    await renderer.finish!();

    expect(streamed()).toBe("Hi ‹!here> <@U1>");
  });

  it("hands held-back text to the legacy fallback", async () => {
    failing.add("chat.startStream");
    await makeAdapter().stream(thread, sentSeparately("Hi <!chan"));

    expect(calls.at(-1)!.body.get("text")).toBe("Hi <!chan");
  });

  it("streams text that is not a channel-wide mention unchanged", async () => {
    const text = "`<!DOCTYPE html>` <!-- x --> <!date^1^{date}|d> a < b <!chan";
    // Split right after a held-back "<", and end on an unfinished token.
    await makeAdapter().stream(
      thread,
      sentSeparately(text.slice(0, 2), text.slice(2)),
    );

    expect(streamed()).toBe(text);
  });

  it("sends them unchanged with allowChannelMentions", async () => {
    const adapter = makeAdapter({ allowChannelMentions: true });
    await adapter.post(thread, [section("Hi <!channel>")]);
    expect(JSON.parse(calls[0]!.body.get("blocks")!)[0].text.text).toBe(
      "Hi <!channel>",
    );

    calls = [];
    await adapter.stream(thread, sentSeparately("Hi <!chan", "nel>"));
    expect(streamed()).toBe("Hi <!channel>");
  });
});
