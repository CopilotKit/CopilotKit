import { describe, it, expect, vi } from "vitest";
import type { Message } from "@ag-ui/core";
import { createChannel } from "./create-channel.js";
import type { CreateChannelOptions } from "./create-channel.js";
import { MemoryStore } from "./state/memory-store.js";
import { FakeAdapter } from "./testing/fake-adapter.js";
import { FakeAgent } from "./testing/fake-agent.js";

const target = { conversationKey: "c1", replyTarget: { room: "r1" } };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** An adapter that rebuilds history from the platform, as Slack does. */
function seedingAdapter(history: Message[] = []): FakeAdapter {
  const fake = new FakeAdapter();
  Object.defineProperty(fake, "conversationStore", {
    value: {
      seedsInboundTurn: true,
      async getOrCreate(
        key: string,
        _target: unknown,
        makeAgent: (threadId: string) => FakeAgent,
      ) {
        const agent = makeAgent(key);
        agent.messages = [...history];
        return { agent };
      },
    },
  });
  return fake;
}

/** An agent factory that records the messages each run starts with. */
function recordingAgent() {
  const runs: Array<Array<Pick<Message, "role" | "content">>> = [];
  class RecordingAgent extends FakeAgent {
    override runAgent(...args: Parameters<FakeAgent["runAgent"]>) {
      runs.push(
        this.messages.map(
          ({ role, content }) =>
            ({ role, content }) as Pick<Message, "role" | "content">,
        ),
      );
      return super.runAgent(...args);
    }

    override clone(): RecordingAgent {
      return new RecordingAgent();
    }
  }
  return { runs, agent: () => new RecordingAgent() };
}

function start(
  fake: FakeAdapter | FakeAdapter[],
  opts: Partial<CreateChannelOptions> = {},
) {
  return createChannel({
    identifyUser: "platform",
    adapters: Array.isArray(fake) ? fake : [fake],
    agent: () => new FakeAgent(),
    ...opts,
  });
}

describe("channel.trigger — agent input", () => {
  const history: Message[] = [
    { id: "1", role: "user", content: "hello" },
    { id: "2", role: "assistant", content: "hi" },
  ];

  it.each([
    ["no prompt", undefined],
    ["the message text as prompt", "write the summary"],
  ])(
    "adds the text after platform history when the handler passes %s",
    async (_name, prompt) => {
      const { runs, agent } = recordingAgent();
      const channel = start(seedingAdapter(history), { agent });
      channel.onMessage(({ thread }) =>
        thread
          .runAgent(prompt === undefined ? undefined : { prompt })
          .then(() => {}),
      );
      await channel.ɵruntime.start();

      const result = await channel.trigger({
        ...target,
        text: "write the summary",
      });

      expect(result).toEqual({ status: "handled" });
      expect(runs).toEqual([
        [
          { role: "user", content: "hello" },
          { role: "assistant", content: "hi" },
          { role: "user", content: "write the summary" },
        ],
      ]);
    },
  );

  it("sends the text together with extra content parts", async () => {
    const { runs, agent } = recordingAgent();
    const channel = start(seedingAdapter(), { agent });
    channel.onMessage(({ thread }) => thread.runAgent().then(() => {}));
    await channel.ɵruntime.start();
    const image = {
      type: "image" as const,
      source: { type: "data" as const, value: "AA==", mimeType: "image/png" },
    };

    await channel.trigger({ ...target, text: "look", contentParts: [image] });

    expect(runs[0]).toEqual([
      { role: "user", content: [{ type: "text", text: "look" }, image] },
    ]);
  });

  it("still leaves a live turn to the platform history", async () => {
    const { runs, agent } = recordingAgent();
    const fake = seedingAdapter(history);
    const channel = start(fake, { agent });
    channel.onMessage(({ thread }) => thread.runAgent().then(() => {}));
    await channel.ɵruntime.start();

    await fake
      .getSink()
      .onTurn({ ...target, userText: "hello", platform: "fake" });

    expect(runs[0]).toHaveLength(2);
  });
});

describe("channel.trigger — ordering with live turns", () => {
  it.each(["trigger first", "live first"])(
    "runs one turn at a time under serial concurrency (%s)",
    async (order) => {
      const fake = new FakeAdapter();
      const channel = start(fake, { store: { concurrency: "serial" } });
      const gate = deferred();
      const log: string[] = [];
      channel.onMessage(async ({ message }) => {
        log.push(`start ${message.text}`);
        if (log.length === 1) await gate.promise;
        log.push(`end ${message.text}`);
      });
      await channel.ɵruntime.start();
      const live = () =>
        fake
          .getSink()
          .onTurn({ ...target, userText: "live", platform: "fake" });
      const triggered = () => channel.trigger({ ...target, text: "trigger" });

      const [first, second] =
        order === "live first" ? [live, triggered] : [triggered, live];
      const a = first();
      const b = second();
      await new Promise((r) => setTimeout(r, 5));
      expect(log).toHaveLength(1);
      gate.resolve();
      await Promise.all([a, b]);

      const names =
        order === "live first" ? ["live", "trigger"] : ["trigger", "live"];
      expect(log).toEqual(names.flatMap((n) => [`start ${n}`, `end ${n}`]));
    },
  );

  it("reports a turn dropped by drop concurrency and lets its key run later", async () => {
    const fake = new FakeAdapter();
    const channel = start(fake, { store: { concurrency: "drop" } });
    const gate = deferred();
    const seen: string[] = [];
    channel.onMessage(async ({ message }) => {
      seen.push(message.text);
      if (message.text === "live") await gate.promise;
    });
    await channel.ɵruntime.start();
    const live = fake
      .getSink()
      .onTurn({ ...target, userText: "live", platform: "fake" });
    await new Promise((r) => setTimeout(r, 0));

    const job = { ...target, text: "job", idempotencyKey: "job-1" };
    expect(await channel.trigger(job)).toEqual({ status: "dropped" });
    gate.resolve();
    await live;

    expect(await channel.trigger(job)).toEqual({ status: "handled" });
    expect(seen).toEqual(["live", "job"]);
  });
});

describe("channel.trigger — idempotency", () => {
  it("runs once per key and conversation, and always without a key", async () => {
    const channel = start(new FakeAdapter());
    const handler = vi.fn();
    channel.onMessage(handler);
    await channel.ɵruntime.start();
    const job = { ...target, text: "job", idempotencyKey: "k" };

    expect(await channel.trigger(job)).toEqual({ status: "handled" });
    expect(await channel.trigger(job)).toEqual({ status: "duplicate" });
    expect(await channel.trigger({ ...job, conversationKey: "c2" })).toEqual({
      status: "handled",
    });
    await channel.trigger({ ...target, text: "job" });
    await channel.trigger({ ...target, text: "job" });

    expect(handler).toHaveBeenCalledTimes(4);
  });

  it("shares keys between processes that share a store", async () => {
    const store = { adapter: new MemoryStore() };
    const handler = vi.fn();
    const results = [];
    for (let i = 0; i < 2; i++) {
      const channel = start(new FakeAdapter(), { store });
      channel.onMessage(handler);
      await channel.ɵruntime.start();
      results.push(
        await channel.trigger({ ...target, text: "job", idempotencyKey: "k" }),
      );
    }

    expect(results.map((r) => r.status)).toEqual(["handled", "duplicate"]);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("rejects with the handler's error and gives the key back", async () => {
    const channel = start(new FakeAdapter());
    const handler = vi.fn().mockRejectedValueOnce(new Error("agent down"));
    channel.onMessage(handler);
    await channel.ɵruntime.start();
    const job = { ...target, text: "job", idempotencyKey: "k" };

    await expect(channel.trigger(job)).rejects.toThrow("agent down");
    expect(await channel.trigger(job)).toEqual({ status: "handled" });
  });
});

describe("channel.trigger — handlers and identity", () => {
  it("prefers onMention and posts to the given reply target", async () => {
    const fake = new FakeAdapter();
    const post = vi.spyOn(fake, "post");
    const channel = start(fake);
    const onMessage = vi.fn();
    channel.onMessage(onMessage);
    channel.onMention(async ({ thread, message }) => {
      expect(message.actor).toEqual({ id: "", kind: "system" });
      expect(message.user).toBeNull();
      await thread.post("done");
    });
    await channel.ɵruntime.start();

    await channel.trigger({ ...target, text: "go" });

    expect(onMessage).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith(target.replyTarget, expect.anything());
  });

  it("gives identifyUser the actor and marks the event as programmatic", async () => {
    const identifyUser = vi.fn(() => ({ id: "app-1", name: "Ada" }));
    const channel = start(new FakeAdapter(), { identifyUser });
    const users: unknown[] = [];
    channel.onMessage(({ message }) => {
      users.push(message.user);
    });
    await channel.ɵruntime.start();

    await channel.trigger({
      ...target,
      text: "go",
      actor: { id: "U1", kind: "human" },
      idempotencyKey: "k",
    });

    expect(identifyUser).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "fake",
        trigger: "programmatic",
        actor: { id: "U1", kind: "human" },
        conversation: { id: "c1" },
        event: { id: "k" },
      }),
    );
    expect(users).toEqual([{ id: "app-1", name: "Ada" }]);
  });

  it("does not guess a platform user when the tenant is unknown", async () => {
    const channel = start(new FakeAdapter());
    const users: unknown[] = [];
    channel.onMessage(({ message }) => {
      users.push(message.user?.id);
    });
    await channel.ɵruntime.start();
    const actor = { id: "U1", kind: "human" as const };

    await expect(
      channel.trigger({ ...target, text: "go", actor }),
    ).rejects.toThrow(/tenant/);
    await channel.trigger({
      ...target,
      text: "go",
      actor,
      tenant: { id: "T1" },
    });

    expect(users).toEqual(["fake:T1:U1"]);
  });
});

describe("channel.trigger — choosing an adapter", () => {
  it("requires a choice only when several adapters match", async () => {
    const a = new FakeAdapter({ platform: "a" });
    const b1 = new FakeAdapter({ platform: "b" });
    const b2 = new FakeAdapter({ platform: "b" });
    const channel = start([a, b1, b2]);
    channel.onMessage(({ thread }) => thread.post("hi").then(() => {}));
    await channel.ɵruntime.start();
    const go = { ...target, text: "go" };

    await expect(channel.trigger(go)).rejects.toThrow(/several adapters/);
    await expect(channel.trigger({ ...go, platform: "b" })).rejects.toThrow(
      /several adapters/,
    );
    await channel.trigger({ ...go, platform: "a" });
    await channel.trigger({ ...go, adapter: b2 });

    expect([a, b1, b2].map((x) => x.posted.length)).toEqual([1, 0, 1]);
  });

  it("refuses managed, failed and stopped adapters", async () => {
    class ManagedFakeAdapter extends FakeAdapter {
      readonly __intelligenceChannel = true;
    }
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const channel = start([
      new ManagedFakeAdapter({ platform: "managed" }),
      new FakeAdapter({ platform: "broken", failStart: true }),
      new FakeAdapter({ platform: "ok" }),
    ]);
    channel.onMessage(() => {});
    const go = { ...target, text: "go" };

    await expect(channel.trigger(go)).rejects.toThrow(/start the channel/);
    await channel.ɵruntime.start();
    for (const platform of ["managed", "broken"]) {
      await expect(channel.trigger({ ...go, platform })).rejects.toThrow(
        /no running direct adapter/,
      );
    }
    expect(await channel.trigger(go)).toEqual({ status: "handled" });

    await channel.ɵruntime.stop();
    await expect(channel.trigger(go)).rejects.toThrow(/start the channel/);
    await channel.ɵruntime.start();
    expect(await channel.trigger(go)).toEqual({ status: "handled" });
    quiet.mockRestore();
  });

  it("rejects a turn that nothing could act on", async () => {
    const channel = start(new FakeAdapter());
    await channel.ɵruntime.start();

    await expect(channel.trigger({ ...target, text: "go" })).rejects.toThrow(
      /onMention or onMessage/,
    );
    await expect(channel.trigger({ ...target, text: "" })).rejects.toThrow(
      /`text`/,
    );
    await expect(
      channel.trigger({ ...target, conversationKey: "", text: "go" }),
    ).rejects.toThrow(/`conversationKey`/);
  });
});
