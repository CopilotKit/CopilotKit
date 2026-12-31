import { describe, it, expect, vi } from "vitest";

interface CapturedConfig {
  threadStarted: (args: Record<string, unknown>) => Promise<void>;
  userMessage: (args: Record<string, unknown>) => Promise<void>;
}
let capturedConfig: CapturedConfig | undefined;

vi.mock("@slack/bolt", () => ({
  // oxlint-disable-next-line typescript-eslint/no-extraneous-class -- stands in for Bolt's Assistant constructor to capture its config.
  Assistant: class {
    constructor(config: CapturedConfig) {
      capturedConfig = config;
    }
  },
}));

import { attachAssistant } from "../assistant.js";
import type { IngressSink } from "@copilotkit/channels-core";

function setup(multiWorkspace?: boolean) {
  capturedConfig = undefined;
  const onTurn = vi.fn(async () => {});
  const onThreadStarted = vi.fn(async () => {});
  const sink: IngressSink = {
    onTurn,
    onInteraction: vi.fn(),
    onWelcome: vi.fn(),
    onCommand: vi.fn(),
    onThreadStarted,
    onReaction: vi.fn(),
    onModalSubmit: vi.fn(async () => {}),
    onModalClose: vi.fn(),
  };
  const identityContext = vi.fn((input: { conversationKey: string }) => ({
    tenant: { id: "T" },
    installation: { id: "A" },
    conversation: { id: input.conversationKey, kind: "assistant_thread" },
    trigger: "x",
    event: {},
    raw: {},
  }));
  attachAssistant({
    app: { assistant: vi.fn() } as never,
    sink,
    opts: { title: false },
    identityContext: identityContext as never,
    ...(multiWorkspace === undefined ? {} : { multiWorkspace }),
  });
  return { onTurn, onThreadStarted };
}

const threadStartedArgs = (teamId?: string) => ({
  event: {
    assistant_thread: { user_id: "U1", channel_id: "D1", thread_ts: "100.0" },
  },
  context: teamId
    ? { teamId, enterpriseId: "E1", isEnterpriseInstall: false }
    : {},
  body: {},
  say: vi.fn(),
  setSuggestedPrompts: vi.fn(),
});

// The pane message reached the app under the bot's own authorization.
const BOT_AUTHS = [{ is_bot: true, user_id: "UB" }];

const userMessageArgs = (teamId: string) => ({
  message: {
    channel: "D1",
    thread_ts: "100.0",
    ts: "101.0",
    text: "hi",
    user: "U1",
    channel_type: "im",
  },
  // Bolt's resolved installation, as real Bolt populates it.
  context: {
    teamId,
    enterpriseId: "E9",
    isEnterpriseInstall: false,
    botUserId: "UB",
  },
  body: { team_id: teamId, enterprise_id: "E9", authorizations: BOT_AUTHS },
  setTitle: vi.fn(),
});

describe("attachAssistant — multi-workspace", () => {
  it("multi-workspace: a pane thread's conversation key carries its team", async () => {
    const { onThreadStarted } = setup(true);
    await capturedConfig!.threadStarted(threadStartedArgs("T2"));
    expect(onThreadStarted).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKey: "T2:D1::100.0",
        replyTarget: {
          channel: "D1",
          threadTs: "100.0",
          recipientUserId: "U1",
          teamId: "T2",
          enterpriseId: "E1",
        },
      }),
    );
  });

  it("multi-workspace: the same pane channel id in two teams yields two keys", async () => {
    const { onTurn } = setup(true);
    await capturedConfig!.userMessage(userMessageArgs("T1"));
    await capturedConfig!.userMessage(userMessageArgs("T2"));
    const keys = onTurn.mock.calls.map(
      (c) => (c as unknown as [{ conversationKey: string }])[0].conversationKey,
    );
    expect(keys).toEqual(["T1:D1::100.0", "T2:D1::100.0"]);
    expect(
      (onTurn.mock.calls[1] as unknown as [{ replyTarget: unknown }])[0]
        .replyTarget,
    ).toEqual({
      channel: "D1",
      threadTs: "100.0",
      recipientUserId: "U1",
      teamId: "T2",
      enterpriseId: "E9",
    });
  });

  it("without multiWorkspace the pane key is today's", async () => {
    const { onTurn, onThreadStarted } = setup();
    await capturedConfig!.threadStarted(threadStartedArgs("T2"));
    await capturedConfig!.userMessage(userMessageArgs("T2"));
    expect(onThreadStarted).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKey: "D1::100.0",
        replyTarget: {
          channel: "D1",
          threadTs: "100.0",
          recipientUserId: "U1",
        },
      }),
    );
    expect(onTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKey: "D1::100.0",
        replyTarget: {
          channel: "D1",
          threadTs: "100.0",
          recipientUserId: "U1",
        },
      }),
    );
  });
});

describe("attachAssistant — pane identity per workspace", () => {
  function setupWithIdentity(multiWorkspace?: boolean) {
    capturedConfig = undefined;
    const sink: IngressSink = {
      onTurn: vi.fn(async () => {}),
      onInteraction: vi.fn(),
      onWelcome: vi.fn(),
      onCommand: vi.fn(),
      onThreadStarted: vi.fn(async () => {}),
      onReaction: vi.fn(),
      onModalSubmit: vi.fn(async () => {}),
      onModalClose: vi.fn(),
    };
    const identityContext = vi.fn((input: { conversationKey: string }) => ({
      tenant: { id: "T" },
      installation: { id: "A" },
      conversation: { id: input.conversationKey, kind: "assistant_thread" },
      trigger: "x",
      event: {},
      raw: {},
    }));
    attachAssistant({
      app: { assistant: vi.fn() } as never,
      sink,
      opts: { title: false },
      identityContext: identityContext as never,
      ...(multiWorkspace === undefined ? {} : { multiWorkspace }),
    });
    return { identityContext };
  }

  it("multi-workspace: a pane thread_started in T2 passes its workspace to identityContext", async () => {
    const { identityContext } = setupWithIdentity(true);
    const args = threadStartedArgs("T2");
    await capturedConfig!.threadStarted({
      ...args,
      context: { ...args.context, botUserId: "UB2" },
      body: { api_app_id: "A2" },
    });
    expect(identityContext).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: {
          teamId: "T2",
          enterpriseId: "E1",
          appId: "A2",
          botUserId: "UB2",
        },
      }),
    );
  });

  it("multi-workspace: a pane message in T2 passes its workspace to identityContext", async () => {
    const { identityContext } = setupWithIdentity(true);
    await capturedConfig!.userMessage(userMessageArgs("T2"));
    expect(identityContext).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: expect.objectContaining({
          teamId: "T2",
          enterpriseId: "E9",
        }),
      }),
    );
  });

  it("without multiWorkspace the pane passes no workspace to identityContext", async () => {
    const { identityContext } = setupWithIdentity();
    await capturedConfig!.threadStarted(threadStartedArgs("T2"));
    await capturedConfig!.userMessage(userMessageArgs("T2"));
    expect(identityContext).toHaveBeenCalledTimes(2);
    for (const call of identityContext.mock.calls) {
      expect(call[0]).not.toHaveProperty("workspace");
    }
  });
});

describe("attachAssistant — org-wide Enterprise Grid installs", () => {
  it("a pane event with context.isEnterpriseInstall carries the flag on its reply target", async () => {
    const { onThreadStarted, onTurn } = setup(true);
    await capturedConfig!.threadStarted({
      ...threadStartedArgs("T2"),
      context: { teamId: "T2", enterpriseId: "E1", isEnterpriseInstall: true },
    });
    await capturedConfig!.userMessage({
      ...userMessageArgs("T2"),
      context: {
        teamId: "T2",
        enterpriseId: "E1",
        isEnterpriseInstall: true,
        botUserId: "UB",
      },
      // Form-encoded bodies carry the flag as a string.
      body: {
        team_id: "T2",
        enterprise_id: "E1",
        is_enterprise_install: "true",
        authorizations: BOT_AUTHS,
      },
    });
    const expected = {
      channel: "D1",
      threadTs: "100.0",
      recipientUserId: "U1",
      teamId: "T2",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    };
    expect(onThreadStarted).toHaveBeenCalledWith(
      expect.objectContaining({ replyTarget: expected }),
    );
    expect(onTurn).toHaveBeenCalledWith(
      expect.objectContaining({ replyTarget: expected }),
    );
  });

  it("a workspace install leaves the flag off", async () => {
    const { onTurn } = setup(true);
    await capturedConfig!.userMessage({
      ...userMessageArgs("T2"),
      context: { isEnterpriseInstall: false, botUserId: "UB" },
      body: {
        team_id: "T2",
        is_enterprise_install: "false",
        authorizations: BOT_AUTHS,
      },
    });
    const target = (
      onTurn.mock.calls[0] as unknown as [{ replyTarget: object }]
    )[0].replyTarget;
    expect(target).not.toHaveProperty("isEnterpriseInstall");
  });
});

describe("attachAssistant — workspace precedence", () => {
  it("Bolt's resolved installation wins over the payload's team and flag", async () => {
    const { onTurn } = setup(true);
    await capturedConfig!.userMessage({
      ...userMessageArgs("TB"),
      context: {
        teamId: "TA",
        enterpriseId: "EA",
        isEnterpriseInstall: false,
        botUserId: "UB",
      },
      body: {
        team_id: "TB",
        enterprise_id: "EB",
        is_enterprise_install: true,
        authorizations: BOT_AUTHS,
      },
    });
    const turn = (
      onTurn.mock.calls[0] as unknown as [
        { conversationKey: string; replyTarget: object },
      ]
    )[0];
    expect(turn.conversationKey).toBe("TA:D1::100.0");
    expect(turn.replyTarget).toEqual({
      channel: "D1",
      threadTs: "100.0",
      recipientUserId: "U1",
      teamId: "TA",
      enterpriseId: "EA",
    });
  });
});
