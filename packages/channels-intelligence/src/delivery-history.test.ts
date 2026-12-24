import { AbstractAgent } from "@ag-ui/client";
import type { Message, RunAgentInput } from "@ag-ui/client";
import { EMPTY } from "rxjs";
import { expect, test, vi } from "vitest";
import { DeliveryAdapter } from "./delivery-adapter.js";
import type { ClaimedChannelDelivery } from "./delivery-transport.js";
import type { PreparedChannelDelivery } from "./delivery-transport.js";

const delivery: PreparedChannelDelivery = {
  protocol: "channel_delivery_v1",
  deliveryId: "dlv_history_01",
  deliveryExpiresAt: "2099-07-29T17:00:00.000Z",
  channelId: "channel_history_01",
  channelName: "support",
  canonicalThreadId: "thread_history",
  appUserId: "slack:T1:U1",
  adapter: "slack",
  turn: {
    eventId: "evt_history",
    receivedAt: "2026-07-29T17:00:00.000Z",
    input: {
      kind: "text",
      text: "hi",
      messageRef: { id: "pref_v1_message_history_123" },
      operation: {
        kind: "created",
        logicalMessageId: "pid_v1_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ",
        revisionId: "pid_v1_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq",
        mentioned: false,
      },
    },
    actor: { externalUserId: "U1", kind: "human" },
  },
};

test("managed history keeps multimodal and activity content structured", async () => {
  const imageContent = [
    { type: "text", text: "What is this?" },
    {
      type: "image",
      source: {
        type: "data",
        value: "iVBORw0KGgo=",
        mimeType: "image/png",
      },
    },
  ];
  const activityContent = {
    assetId: "fileref_chart",
    filename: "chart.png",
    mimeType: "image/png",
    byteSize: 8,
    altText: "Chart",
  };
  const history = [
    { id: "user-image", role: "user", content: imageContent },
    {
      id: "asset-activity",
      role: "activity",
      activityType: "copilotkit.managed-asset",
      content: activityContent,
    },
  ] as Message[];
  const loadHistory = vi.fn(async () => history);
  const adapter = new DeliveryAdapter({
    channelName: "support",
    transport: {} as never,
    runCanonical: async () => ({ iterations: 0, interrupted: false }),
    loadHistory,
  });

  const specializedTarget = {
    claimedDelivery: {} as ClaimedChannelDelivery,
    delivery: {
      ...delivery,
      turn: {
        ...delivery.turn,
        input: { kind: "welcome" as const },
      },
    },
  };

  await expect(adapter.getMessages(specializedTarget)).resolves.toEqual([
    expect.objectContaining({
      text: "What is this?",
      content: imageContent,
    }),
    expect.objectContaining({
      text: "",
      activityType: "copilotkit.managed-asset",
      content: activityContent,
    }),
  ]);
  expect(loadHistory).toHaveBeenCalledWith({
    threadId: "thread_history",
    appUserId: "slack:T1:U1",
    deliveryId: "dlv_history_01",
  });
});

class NoopAgent extends AbstractAgent {
  run(_input: RunAgentInput): ReturnType<AbstractAgent["run"]> {
    return EMPTY;
  }
}

test("canonical run input stores managed asset references instead of hydrated bytes", async () => {
  const withFile: PreparedChannelDelivery = {
    ...delivery,
    turn: {
      ...delivery.turn,
      input: {
        kind: "text",
        text: "What is this?",
        messageRef: { id: "pref_v1_message_historyFile_123" },
        operation: {
          kind: "created",
          logicalMessageId:
            "pid_v1_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ",
          revisionId: "pid_v1_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq",
          mentioned: false,
        },
        files: [
          {
            handle: "fileref_inbound",
            filename: "photo.png",
            mimeType: "image/png",
            byteSize: 8,
          },
        ],
      },
    },
  };
  let persisted: Message[] = [];
  const adapter = new DeliveryAdapter({
    channelName: "support",
    transport: {} as never,
    loadHistory: async () => [],
    runCanonical: async (args) => {
      persisted = args.persistedInputMessages;
      return { iterations: 0, interrupted: false };
    },
  });
  const agent = new NoopAgent({
    initialMessages: [
      {
        id: "user-inbound",
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          {
            type: "image",
            source: {
              type: "data",
              value: "iVBORw0KGgo=",
              mimeType: "image/png",
            },
          },
        ],
      },
    ],
  });

  await adapter.runAgentLifecycle({
    replyTarget: {
      claimedDelivery: {} as ClaimedChannelDelivery,
      delivery: withFile,
    },
    agent,
    renderer: {} as never,
    tools: [],
    context: [],
    execute: vi.fn(),
  });

  expect(JSON.stringify(persisted)).not.toContain("iVBOR");
  expect(persisted[0]?.content).toEqual([
    { type: "text", text: "What is this?" },
    {
      type: "image",
      source: {
        type: "url",
        value: "cpki-asset://fileref_inbound",
        mimeType: "image/png",
      },
      metadata: {
        managedAsset: {
          id: "fileref_inbound",
          filename: "photo.png",
          mimeType: "image/png",
          byteSize: 8,
        },
      },
    },
  ]);
});

test("canonical run input aligns managed asset refs with hydrated media parts", async () => {
  const withMixedFiles: PreparedChannelDelivery = {
    ...delivery,
    turn: {
      ...delivery.turn,
      input: {
        kind: "text",
        text: "Check these",
        messageRef: { id: "pref_v1_message_historyMixed_123" },
        operation: {
          kind: "created",
          logicalMessageId:
            "pid_v1_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ",
          revisionId: "pid_v1_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq",
          mentioned: false,
        },
        files: [
          {
            handle: "fileref_notes",
            filename: "notes.txt",
            mimeType: "text/plain",
            byteSize: 5,
          },
          {
            handle: "fileref_photo",
            filename: "photo.png",
            mimeType: "image/png",
            byteSize: 8,
          },
        ],
      },
    },
  };
  let persisted: Message[] = [];
  const adapter = new DeliveryAdapter({
    channelName: "support",
    transport: {} as never,
    loadHistory: async () => [],
    runCanonical: async (args) => {
      persisted = args.persistedInputMessages;
      return { iterations: 0, interrupted: false };
    },
  });
  const agent = new NoopAgent({
    initialMessages: [
      {
        id: "user-mixed",
        role: "user",
        content: [
          { type: "text", text: "Check these" },
          { type: "text", text: "hello" },
          {
            type: "image",
            source: {
              type: "data",
              value: "iVBORw0KGgo=",
              mimeType: "image/png",
            },
          },
        ],
      },
    ],
  });

  await adapter.runAgentLifecycle({
    replyTarget: {
      claimedDelivery: {} as ClaimedChannelDelivery,
      delivery: withMixedFiles,
    },
    agent,
    renderer: {} as never,
    tools: [],
    context: [],
    execute: vi.fn(),
  });

  expect(persisted[0]?.content).toEqual([
    { type: "text", text: "Check these" },
    { type: "text", text: "hello" },
    {
      type: "image",
      source: {
        type: "url",
        value: "cpki-asset://fileref_photo",
        mimeType: "image/png",
      },
      metadata: {
        managedAsset: {
          id: "fileref_photo",
          filename: "photo.png",
          mimeType: "image/png",
          byteSize: 8,
        },
      },
    },
  ]);
  expect(JSON.stringify(persisted)).not.toContain("cpki-asset://fileref_notes");
});

test("canonical run input uses the hydrated part's own ref, not the first media file", async () => {
  const withFailedFirstFile: PreparedChannelDelivery = {
    ...delivery,
    turn: {
      ...delivery.turn,
      input: {
        kind: "text",
        text: "Check these",
        messageRef: { id: "pref_v1_message_historyFailed_123" },
        operation: {
          kind: "created",
          logicalMessageId:
            "pid_v1_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ",
          revisionId: "pid_v1_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq",
          mentioned: false,
        },
        files: [
          {
            handle: "fileref_first",
            filename: "first.png",
            mimeType: "image/png",
            byteSize: 8,
          },
          {
            handle: "fileref_second",
            filename: "second.png",
            mimeType: "image/png",
            byteSize: 8,
          },
        ],
      },
    },
  };
  let persisted: Message[] = [];
  const adapter = new DeliveryAdapter({
    channelName: "support",
    transport: {} as never,
    loadHistory: async () => [],
    runCanonical: async (args) => {
      persisted = args.persistedInputMessages;
      return { iterations: 0, interrupted: false };
    },
  });
  const agent = new NoopAgent({
    initialMessages: [
      {
        id: "user-failed-first",
        role: "user",
        content: [
          { type: "text", text: "Check these" },
          {
            type: "image",
            source: {
              type: "data",
              value: "iVBORw0KGgo=",
              mimeType: "image/png",
            },
          },
        ],
      },
    ],
  });
  const dataPartRefs = new Map([
    [
      "iVBORw0KGgo=",
      [
        {
          handle: "fileref_second",
          filename: "second.png",
          mimeType: "image/png",
          byteSize: 8,
        },
      ],
    ],
  ]);

  await adapter.runAgentLifecycle({
    replyTarget: {
      claimedDelivery: { dataPartRefs } as unknown as ClaimedChannelDelivery,
      delivery: withFailedFirstFile,
    },
    agent,
    renderer: {} as never,
    tools: [],
    context: [],
    execute: vi.fn(),
  });

  expect(persisted[0]?.content).toEqual([
    { type: "text", text: "Check these" },
    {
      type: "image",
      source: {
        type: "url",
        value: "cpki-asset://fileref_second",
        mimeType: "image/png",
      },
      metadata: {
        managedAsset: {
          id: "fileref_second",
          filename: "second.png",
          mimeType: "image/png",
          byteSize: 8,
        },
      },
    },
  ]);
});

test("canonical run input preserves distinct refs when two media attachments share identical bytes", async () => {
  const withDuplicateBytes: PreparedChannelDelivery = {
    ...delivery,
    turn: {
      ...delivery.turn,
      input: {
        kind: "text",
        text: "Two identical PNGs",
        messageRef: { id: "pref_v1_message_historyDup_123" },
        operation: {
          kind: "created",
          logicalMessageId:
            "pid_v1_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ",
          revisionId: "pid_v1_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq",
          mentioned: false,
        },
        files: [
          {
            handle: "fileref_a",
            filename: "a.png",
            mimeType: "image/png",
            byteSize: 8,
          },
          {
            handle: "fileref_b",
            filename: "b.png",
            mimeType: "image/png",
            byteSize: 8,
          },
        ],
      },
    },
  };
  let persisted: Message[] = [];
  const adapter = new DeliveryAdapter({
    channelName: "support",
    transport: {} as never,
    loadHistory: async () => [],
    runCanonical: async (args) => {
      persisted = args.persistedInputMessages;
      return { iterations: 0, interrupted: false };
    },
  });
  const agent = new NoopAgent({
    initialMessages: [
      {
        id: "user-dup-bytes",
        role: "user",
        content: [
          { type: "text", text: "Two identical PNGs" },
          {
            type: "image",
            source: {
              type: "data",
              value: "iVBORw0KGgo=",
              mimeType: "image/png",
            },
          },
          {
            type: "image",
            source: {
              type: "data",
              value: "iVBORw0KGgo=",
              mimeType: "image/png",
            },
          },
        ],
      },
    ],
  });
  const dataPartRefs = new Map([
    [
      "iVBORw0KGgo=",
      [
        {
          handle: "fileref_a",
          filename: "a.png",
          mimeType: "image/png",
          byteSize: 8,
        },
        {
          handle: "fileref_b",
          filename: "b.png",
          mimeType: "image/png",
          byteSize: 8,
        },
      ],
    ],
  ]);

  await adapter.runAgentLifecycle({
    replyTarget: {
      claimedDelivery: { dataPartRefs } as unknown as ClaimedChannelDelivery,
      delivery: withDuplicateBytes,
    },
    agent,
    renderer: {} as never,
    tools: [],
    context: [],
    execute: vi.fn(),
  });

  expect(persisted[0]?.content).toEqual([
    { type: "text", text: "Two identical PNGs" },
    {
      type: "image",
      source: {
        type: "url",
        value: "cpki-asset://fileref_a",
        mimeType: "image/png",
      },
      metadata: {
        managedAsset: {
          id: "fileref_a",
          filename: "a.png",
          mimeType: "image/png",
          byteSize: 8,
        },
      },
    },
    {
      type: "image",
      source: {
        type: "url",
        value: "cpki-asset://fileref_b",
        mimeType: "image/png",
      },
      metadata: {
        managedAsset: {
          id: "fileref_b",
          filename: "b.png",
          mimeType: "image/png",
          byteSize: 8,
        },
      },
    },
  ]);
});
