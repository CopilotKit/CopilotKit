import { afterEach, describe, expect, it, vi } from "vitest";
import { AbstractAgent } from "@ag-ui/client";
import { EventType } from "@ag-ui/core";
import type { BaseEvent, RunAgentInput } from "@ag-ui/core";
import { from } from "rxjs";
import { conversationKeyOf, slackConversation } from "../interaction.js";
import { DM_SCOPE } from "../types.js";
import {
  BOT_USER_ID,
  settle,
  startSlackHarness,
  stopSlackHarnesses,
} from "./slack-harness.js";

afterEach(stopSlackHarnesses);

type Turn = { role: string; content: unknown };

/** An agent that answers "done" and records the messages of every run. */
function answeringAgent() {
  const runs: Turn[][] = [];
  class AnsweringAgent extends AbstractAgent {
    run(input: RunAgentInput) {
      runs.push(
        input.messages.map((m) => ({
          role: m.role,
          content: "content" in m ? m.content : undefined,
        })),
      );
      const { threadId, runId } = input;
      const messageId = `m-${runId}`;
      return from([
        { type: EventType.RUN_STARTED, threadId, runId },
        { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
        { type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: "done" },
        { type: EventType.TEXT_MESSAGE_END, messageId },
        { type: EventType.RUN_FINISHED, threadId, runId },
      ] as BaseEvent[]);
    }
  }
  return { runs, agent: () => new AnsweringAgent() };
}

const history = [
  { ts: "100.1", user: BOT_USER_ID, text: "Daily report thread" },
  { ts: "100.2", user: "U1", text: "thanks" },
];

describe("channel.trigger on Slack", () => {
  it("runs the agent on the thread history plus the triggered message", async () => {
    const { runs, agent } = answeringAgent();
    const h = await startSlackHarness({
      agent,
      history,
      setup: (channel) =>
        channel.onMessage(async ({ thread }) => {
          await thread.runAgent();
        }),
    });

    const result = await h.channel.trigger({
      ...slackConversation({ channel: "C1", threadTs: "100.1" }),
      text: "write today's report",
    });

    expect(result).toEqual({ status: "handled" });
    expect(h.threadReads).toEqual([{ channel: "C1", ts: "100.1" }]);
    expect(runs).toEqual([
      [
        { role: "assistant", content: "Daily report thread" },
        { role: "user", content: "thanks" },
        { role: "user", content: "write today's report" },
      ],
    ]);
    // The reply lands in the thread; the prompt itself is never posted.
    expect(h.posts.length).toBeGreaterThan(0);
    expect(h.posts.every((p) => p.threadTs === "100.1")).toBe(true);
  });

  it("does not lose the message when Slack has no history for the DM", async () => {
    const { runs, agent } = answeringAgent();
    const h = await startSlackHarness({
      agent,
      setup: (channel) =>
        channel.onMessage(async ({ thread, message }) => {
          await thread.runAgent({ prompt: message.text });
        }),
    });

    await h.channel.trigger({
      ...slackConversation({ channel: "D1" }),
      text: "remind me",
    });

    expect(runs).toEqual([[{ role: "user", content: "remind me" }]]);
  });

  it("waits for a live turn in the same thread under serial concurrency", async () => {
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = await startSlackHarness({
      store: { concurrency: "serial" },
      setup: (channel) =>
        channel.onMessage(async ({ message, thread }) => {
          log.push(`${message.actor.kind} ${thread.conversationKey}`);
          if (message.actor.kind === "human") await gate;
          log.push("end");
        }),
    });

    await h.mention({ channel: "C1", user: "U1", ts: "100.1" });
    const scheduled = h.channel.trigger({
      ...slackConversation({ channel: "C1", threadTs: "100.1" }),
      text: "scheduled",
    });
    await settle();
    expect(log).toEqual(["human C1::100.1"]);
    release();
    await scheduled;

    expect(log).toEqual(["human C1::100.1", "end", "system C1::100.1", "end"]);
  });

  it("resolves an actor to the same user as their live messages", async () => {
    const users: unknown[] = [];
    const h = await startSlackHarness({
      setup: (channel) =>
        channel.onMessage(({ message }) => {
          users.push(message.user?.id);
        }),
    });

    await h.mention({ channel: "C1", user: "U1", ts: "100.1" });
    await h.channel.trigger({
      ...slackConversation({ channel: "C1", threadTs: "100.1" }),
      text: "scheduled",
      actor: { id: "U1", kind: "human" },
    });

    expect(users).toEqual(["slack:T1:U1", "slack:T1:U1"]);
  });

  it("keeps native streaming on after a trigger that names no recipient", async () => {
    // Slack requires a recipient for a stream in a channel.
    const startStream = vi.fn(async (args: Record<string, unknown>) => {
      if (!args.recipient_user_id) throw new Error("missing_recipient_user_id");
      return { ok: true, ts: "200.1", channel: args.channel };
    });
    const { agent } = answeringAgent();
    const h = await startSlackHarness({
      agent,
      startStream,
      setup: (channel) =>
        channel.onMessage(async ({ thread }) => {
          await thread.runAgent();
        }),
    });
    const address = { channel: "C1", threadTs: "100.1" };

    await h.channel.trigger({ ...slackConversation(address), text: "one" });
    expect(startStream).not.toHaveBeenCalled();
    expect(h.posts).not.toHaveLength(0);

    await h.channel.trigger({
      ...slackConversation({ ...address, recipientUserId: "U1" }),
      text: "two",
    });
    await h.mention({ channel: "C1", user: "U2", ts: "300.1" });
    await vi.waitFor(() => expect(startStream).toHaveBeenCalledTimes(2));

    expect(startStream.mock.calls.map(([a]) => a.recipient_user_id)).toEqual([
      "U1",
      "U2",
    ]);
  });
});

describe("slackConversation", () => {
  it("uses the conversation keys of live messages", () => {
    expect(
      slackConversation({ channel: "C1", threadTs: "100.1" }).conversationKey,
    ).toBe(conversationKeyOf({ channelId: "C1", scope: "100.1" }));
    expect(slackConversation({ channel: "D1" }).conversationKey).toBe(
      conversationKeyOf({ channelId: "D1", scope: DM_SCOPE }),
    );
  });

  it("refuses a channel without a thread", () => {
    expect(() => slackConversation({ channel: "C1" })).toThrow(/threadTs/);
  });
});
