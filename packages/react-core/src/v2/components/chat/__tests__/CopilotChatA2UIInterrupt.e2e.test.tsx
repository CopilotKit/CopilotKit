import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, Interrupt, RunAgentInput } from "@ag-ui/client";
import { from } from "rxjs";
import type { Observable } from "rxjs";
import type { Theme } from "@copilotkit/a2ui-renderer";
import { createA2UIMessageRenderer } from "../../../a2ui/A2UIMessageRenderer";
import type { A2UIActionInterceptor } from "../../../a2ui/A2UIMessageRenderer";
import { useInterrupt } from "../../../hooks/use-interrupt";
import {
  CopilotChatConfigurationProvider,
  CopilotKitProvider,
} from "../../../providers";
import { CopilotChat } from "..";

const CATALOG = "https://a2ui.org/specification/v0_9/basic_catalog.json";

/** A card with one button per answer; each action's context is the answer. */
function pickerOperations(
  surfaceId: string,
  buttons: { label: string; name: string; context?: Record<string, unknown> }[],
) {
  return [
    { version: "v0.9", createSurface: { surfaceId, catalogId: CATALOG } },
    {
      version: "v0.9",
      updateComponents: {
        surfaceId,
        components: [
          {
            id: "root",
            component: "Column",
            children: buttons.map((_, index) => `button-${index}`),
          },
          ...buttons.flatMap(({ label, name, context }, index) => [
            {
              id: `button-${index}`,
              component: "Button",
              child: `label-${index}`,
              action: { event: { name, ...(context ? { context } : {}) } },
            },
            { id: `label-${index}`, component: "Text", text: label },
          ]),
        ],
      },
    },
  ];
}

const APPROVAL = pickerOperations("approval", [
  { label: "Approve", name: "approve", context: { approved: true } },
  { label: "Reject", name: "reject", context: { approved: false } },
]);

/** The interrupt `@ag-ui/mastra` builds when a tool calls `suspend(payload)`. */
function mastraSuspend(
  toolCallId: string,
  suspendPayload: Record<string, unknown>,
  args: Record<string, unknown> = {},
): Interrupt {
  return {
    id: `run-1::${toolCallId}`,
    reason: "mastra:tool_suspend",
    toolCallId,
    metadata: {
      mastra: { type: "mastra_suspend", toolName: "t", suspendPayload, args },
    },
  };
}

type Pause = { interrupts?: Interrupt[]; legacyValue?: unknown };

/** Pauses on its first run, finishes every later one, and records the inputs. */
class PausingAgent extends AbstractAgent {
  readonly inputs: RunAgentInput[] = [];

  constructor(
    private readonly pause: Pause,
    private readonly history = false,
  ) {
    super({ agentId: "default", threadId: "test-thread" });
  }

  private pausedRun(threadId: string, runId: string): BaseEvent[] {
    const { interrupts, legacyValue } = this.pause;
    return [
      { type: EventType.RUN_STARTED, threadId, runId },
      ...(legacyValue === undefined
        ? []
        : [
            {
              type: EventType.CUSTOM,
              name: "on_interrupt",
              value: legacyValue,
            },
          ]),
      {
        type: EventType.RUN_FINISHED,
        threadId,
        runId,
        ...(interrupts ? { outcome: { type: "interrupt", interrupts } } : {}),
      },
    ] as BaseEvent[];
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    this.inputs.push(input);
    const { threadId, runId } = input;
    if (this.inputs.length === 1 && !this.history) {
      return from(this.pausedRun(threadId, runId));
    }
    return from([
      { type: EventType.RUN_STARTED, threadId, runId },
      {
        type: EventType.TEXT_MESSAGE_CHUNK,
        messageId: "done",
        role: "assistant",
        delta: "Resumed",
      },
      { type: EventType.RUN_FINISHED, threadId, runId },
    ] as BaseEvent[]);
  }

  /** Replays the paused run, as a runtime does for a reloaded page. */
  connect(input: RunAgentInput): Observable<BaseEvent> {
    return from(
      this.history ? this.pausedRun(input.threadId, "stored-run") : [],
    );
  }
}

function renderChat(
  agent: AbstractAgent,
  {
    onAction,
    a2ui = true,
    children,
  }: {
    onAction?: A2UIActionInterceptor;
    a2ui?: boolean;
    children?: React.ReactNode;
  } = {},
) {
  const renderers = a2ui
    ? [createA2UIMessageRenderer({ theme: {} as Theme, onAction })]
    : [];
  return render(
    <CopilotKitProvider
      agents__unsafe_dev_only={{ default: agent }}
      renderActivityMessages={renderers}
    >
      <CopilotChatConfigurationProvider
        agentId="default"
        threadId="test-thread"
      >
        {children}
        <CopilotChat welcomeScreen={false} />
      </CopilotChatConfigurationProvider>
    </CopilotKitProvider>,
  );
}

async function send(text = "Book it") {
  const input = await screen.findByRole("textbox");
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
}

describe("A2UI cards on interrupts", () => {
  it("shows the card of a suspended Mastra tool and resumes that tool", async () => {
    const agent = new PausingAgent({
      interrupts: [mastraSuspend("call-1", { a2ui_operations: APPROVAL })],
    });
    renderChat(agent);
    await send();

    fireEvent.click(await screen.findByText("Approve"));

    await screen.findByText("Resumed");
    expect(agent.inputs).toHaveLength(2);
    expect(agent.inputs[1]?.threadId).toBe("test-thread");
    expect(agent.inputs[1]?.resume).toEqual([
      {
        interruptId: "run-1::call-1",
        status: "resolved",
        payload: { action: "approve", approved: true },
      },
    ]);
    // The answer travels as a resume, not as a new A2UI action turn.
    expect(agent.inputs[1]?.forwardedProps?.a2uiAction).toBeUndefined();
    await waitFor(() => expect(screen.queryByText("Approve")).toBeNull());
  });

  it("resumes once when the button is clicked twice", async () => {
    const agent = new PausingAgent({
      interrupts: [mastraSuspend("call-1", { a2ui_operations: APPROVAL })],
    });
    renderChat(agent);
    await send();

    const approve = await screen.findByText("Approve");
    fireEvent.click(approve);
    fireEvent.click(approve);

    await screen.findByText("Resumed");
    expect(agent.inputs).toHaveLength(2);
  });

  it("restores an actionable card when the page reloads", async () => {
    const agent = new PausingAgent(
      { interrupts: [mastraSuspend("call-1", { a2ui_operations: APPROVAL })] },
      true,
    );
    renderChat(agent);

    fireEvent.click(await screen.findByText("Reject"));

    await screen.findByText("Resumed");
    expect(agent.inputs).toHaveLength(1);
    expect(agent.inputs[0]?.resume).toEqual([
      {
        interruptId: "run-1::call-1",
        status: "resolved",
        payload: { action: "reject", approved: false },
      },
    ]);
  });

  it.each([
    ["omits", ["approved"], { approved: true }],
    ["keeps", ["approved", "action"], { action: "approve", approved: true }],
  ])(
    "%s the action name when a closed schema lists %j",
    async (_, fields, payload) => {
      const agent = new PausingAgent({
        interrupts: [
          {
            ...mastraSuspend("call-1", { a2ui_operations: APPROVAL }),
            responseSchema: {
              type: "object",
              properties: Object.fromEntries(fields.map((f) => [f, {}])),
              additionalProperties: false,
            },
          },
        ],
      });
      renderChat(agent);
      await send();

      fireEvent.click(await screen.findByText("Approve"));

      await screen.findByText("Resumed");
      expect(agent.inputs[1]?.resume?.[0]?.payload).toEqual(payload);
    },
  );

  it("reads operations from the metadata of any interrupt", async () => {
    const agent = new PausingAgent({
      interrupts: [
        {
          id: "generic",
          reason: "approval",
          metadata: { a2ui_operations: APPROVAL },
        },
      ],
    });
    renderChat(agent);
    await send();

    fireEvent.click(await screen.findByText("Approve"));

    await screen.findByText("Resumed");
    expect(agent.inputs[1]?.resume?.[0]?.interruptId).toBe("generic");
  });

  it.each([
    ["an object", { a2ui_operations: APPROVAL }],
    [
      "a Mastra JSON string",
      JSON.stringify({
        type: "mastra_suspend",
        suspendPayload: { a2ui_operations: APPROVAL },
      }),
    ],
  ])("supports a legacy on_interrupt value sent as %s", async (_, value) => {
    const agent = new PausingAgent({ legacyValue: value });
    renderChat(agent);
    await send();

    fireEvent.click(await screen.findByText("Approve"));

    await screen.findByText("Resumed");
    expect(agent.inputs[1]?.forwardedProps?.command).toEqual({
      resume: { action: "approve", approved: true },
      interruptEvent: value,
    });
  });

  it("answers each card's own interrupt and resumes after the last one", async () => {
    const agent = new PausingAgent({
      interrupts: [
        mastraSuspend("call-1", {
          a2ui_operations: pickerOperations("seat", [
            { label: "Aisle", name: "pick", context: { seat: "aisle" } },
          ]),
        }),
        mastraSuspend("call-2", {
          a2ui_operations: pickerOperations("meal", [
            { label: "Vegan", name: "pick", context: { meal: "vegan" } },
          ]),
        }),
      ],
    });
    renderChat(agent);
    await send();

    // Answer the second card first: neither card may answer for the other.
    fireEvent.click(await screen.findByText("Vegan"));
    await waitFor(() => expect(agent.isRunning).toBe(false));
    expect(agent.inputs).toHaveLength(1);
    fireEvent.click(screen.getByText("Aisle"));

    await screen.findByText("Resumed");
    expect(agent.inputs[1]?.resume).toEqual([
      {
        interruptId: "run-1::call-1",
        status: "resolved",
        payload: { action: "pick", seat: "aisle" },
      },
      {
        interruptId: "run-1::call-2",
        status: "resolved",
        payload: { action: "pick", meal: "vegan" },
      },
    ]);
  });

  it("lets onAction change the answer or keep the tool paused", async () => {
    const onAction = vi.fn<A2UIActionInterceptor>((action) =>
      action.name === "reject"
        ? null
        : { ...action, context: { ...action.context, by: "host" } },
    );
    const agent = new PausingAgent({
      interrupts: [mastraSuspend("call-1", { a2ui_operations: APPROVAL })],
    });
    renderChat(agent, { onAction });
    await send();

    fireEvent.click(await screen.findByText("Reject"));
    await waitFor(() => expect(onAction).toHaveBeenCalledOnce());
    expect(agent.inputs).toHaveLength(1);

    fireEvent.click(screen.getByText("Approve"));
    await screen.findByText("Resumed");
    expect(agent.inputs[1]?.resume?.[0]?.payload).toEqual({
      action: "approve",
      approved: true,
      by: "host",
    });
  });

  it("gives way to the application's own useInterrupt", async () => {
    function AppInterrupt() {
      useInterrupt({ render: () => <div>App picker</div> });
      return null;
    }
    const agent = new PausingAgent({
      interrupts: [mastraSuspend("call-1", { a2ui_operations: APPROVAL })],
    });
    renderChat(agent, { children: <AppInterrupt /> });
    await send();

    await screen.findByText("App picker");
    expect(screen.queryByText("Approve")).toBeNull();
  });

  it("shows the card when the application's useInterrupt declines it", async () => {
    function AppInterrupt() {
      useInterrupt({
        enabled: () => false,
        render: () => <div>App picker</div>,
      });
      return null;
    }
    const agent = new PausingAgent({
      interrupts: [mastraSuspend("call-1", { a2ui_operations: APPROVAL })],
    });
    renderChat(agent, { children: <AppInterrupt /> });
    await send();

    await screen.findByText("Approve");
    expect(screen.queryByText("App picker")).toBeNull();
  });

  it.each([
    [
      "operations appear only in the tool arguments",
      mastraSuspend("call-1", {}, { a2ui_operations: APPROVAL }),
      true,
    ],
    [
      "A2UI is not enabled",
      mastraSuspend("call-1", { a2ui_operations: APPROVAL }),
      false,
    ],
  ])("shows no card when %s", async (_, interrupt, a2ui) => {
    const agent = new PausingAgent({ interrupts: [interrupt] });
    renderChat(agent, { a2ui });
    await send();

    await waitFor(() => expect(agent.pendingInterrupts).toHaveLength(1));
    await waitFor(() => expect(agent.isRunning).toBe(false));
    expect(screen.queryByText("Approve")).toBeNull();
  });
});
