import { describe, it, test, expect } from "vitest";
import { FakeAdapter } from "./testing/fake-adapter.js";
import { NotInstalledError, NotReachableError } from "./platform-adapter.js";
import type { ConversationAddress } from "./platform-adapter.js";

describe("FakeAdapter", () => {
  it("records posts and drives ingress", async () => {
    const a = new FakeAdapter();
    let got: string | undefined;
    await a.start({
      onTurn: (t) => {
        got = t.userText;
      },
      onInteraction: () => {},
      onWelcome: () => {},
      onCommand: () => {},
      onThreadStarted: () => {},
      onReaction: () => {},
      onModalSubmit: async () => {},
      onModalClose: () => {},
    });
    a.emitTurn({ userText: "hi" });
    expect(got).toBe("hi");
    await a.post({}, [{ type: "text", props: { value: "x" } }]);
    expect(a.posted.length).toBe(1);
  });

  it("delivers interactions to the sink", async () => {
    const a = new FakeAdapter();
    let id: string | undefined;
    await a.start({
      onTurn: () => {},
      onInteraction: (e) => {
        id = e.id;
      },
      onWelcome: () => {},
      onCommand: () => {},
      onThreadStarted: () => {},
      onReaction: () => {},
      onModalSubmit: async () => {},
      onModalClose: () => {},
    });
    a.emitInteraction({ id: "ck:abc" });
    expect(id).toBe("ck:abc");
  });
});

describe("conversation address and errors", () => {
  test("ConversationAddress round-trips through JSON", () => {
    const addresses: ConversationAddress[] = [
      {
        platform: "slack",
        teamId: "T1",
        enterpriseId: "E1",
        channel: "C1",
        threadTs: "1.2",
      },
      {
        platform: "teams",
        tenantId: "tenant",
        serviceUrl: "https://smba.example/",
        conversationId: "19:abc",
        conversationType: "channel",
        replyToId: "r1",
      },
    ];
    for (const a of addresses) {
      expect(JSON.parse(JSON.stringify(a))).toEqual(a);
    }
  });

  test("error classes carry platform", () => {
    const ni = new NotInstalledError("slack");
    expect(ni.platform).toBe("slack");
    expect(ni).toBeInstanceOf(Error);
    expect(ni).toBeInstanceOf(NotInstalledError);
    const nr = new NotReachableError("teams");
    expect(nr.platform).toBe("teams");
    expect(nr).toBeInstanceOf(Error);
    expect(nr).toBeInstanceOf(NotReachableError);
  });
});
