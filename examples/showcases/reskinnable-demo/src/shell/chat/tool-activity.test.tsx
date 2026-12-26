import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ToolCallStatus } from "@copilotkit/react-core/v2";
import type * as ReactCoreV2 from "@copilotkit/react-core/v2";
import { SkinProvider } from "@/shell/skin-provider";
import type { Skin } from "@/shell/skin-contract";
import {
  _resetToolActivityRegistryForTests,
  TOOL_CALL_RENDERERS,
  useToolCallsAllAgedOut,
} from "./tool-activity";
import type { ToolActivityMessage } from "./tool-activity";

const { messagesRef } = vi.hoisted(() => ({
  messagesRef: { current: [] as ToolActivityMessage[] },
}));

vi.mock("@copilotkit/react-core/v2", async (importOriginal) => {
  const actual = await importOriginal<typeof ReactCoreV2>();
  return {
    ...actual,
    useAgent: () => ({
      agent: { messages: messagesRef.current },
    }),
  };
});

const TEST_SKIN = {
  id: "banking",
  identity: { brand: "Test", tagline: "Test" },
  toolLabels: {
    tool_a: "Running tool A",
    tool_b: "Running tool B",
    tool_c: "Running tool C",
    tool_d: "Running tool D",
  },
} as unknown as Skin;

const ToolChipRenderer = TOOL_CALL_RENDERERS[0].render;

function ChipRow({ id, name }: { id: string; name: string }) {
  return (
    <ToolChipRenderer
      toolCallId={id}
      name={name}
      status={ToolCallStatus.Complete}
      args={{}}
      result="ok"
    />
  );
}

function AgedOutProbe({
  toolCalls,
}: {
  toolCalls: ReadonlyArray<{ id?: string; function?: { name?: string } }>;
}) {
  const agedOut = useToolCallsAllAgedOut(toolCalls);
  return <div data-testid="aged-out">{String(agedOut)}</div>;
}

function wrap(ui: React.ReactNode) {
  return <SkinProvider skin={TEST_SKIN}>{ui}</SkinProvider>;
}

describe("tool-activity rolling window", () => {
  beforeEach(() => {
    _resetToolActivityRegistryForTests();
    messagesRef.current = [];
  });

  afterEach(() => {
    cleanup();
  });

  it("keeps B and C as recent when A unmounts and remounts (virtualization)", () => {
    messagesRef.current = [
      {
        role: "assistant",
        toolCalls: [
          { id: "call-a", function: { name: "tool_a" } },
          { id: "call-b", function: { name: "tool_b" } },
          { id: "call-c", function: { name: "tool_c" } },
        ],
      },
    ];

    const { rerender } = render(
      wrap(
        <>
          <ChipRow id="call-a" name="tool_a" />
          <ChipRow id="call-b" name="tool_b" />
          <ChipRow id="call-c" name="tool_c" />
        </>,
      ),
    );

    expect(screen.queryByText("Running tool A")).toBeNull();
    expect(screen.getByText("Running tool B")).toBeTruthy();
    expect(screen.getByText("Running tool C")).toBeTruthy();

    // Simulate virtualization unmounting off-screen row A.
    rerender(
      wrap(
        <>
          <ChipRow id="call-b" name="tool_b" />
          <ChipRow id="call-c" name="tool_c" />
        </>,
      ),
    );

    expect(screen.queryByText("Running tool A")).toBeNull();
    expect(screen.getByText("Running tool B")).toBeTruthy();
    expect(screen.getByText("Running tool C")).toBeTruthy();

    // Simulate scrolling back up so row A remounts.
    rerender(
      wrap(
        <>
          <ChipRow id="call-a" name="tool_a" />
          <ChipRow id="call-b" name="tool_b" />
          <ChipRow id="call-c" name="tool_c" />
        </>,
      ),
    );

    expect(screen.queryByText("Running tool A")).toBeNull();
    expect(screen.getByText("Running tool B")).toBeTruthy();
    expect(screen.getByText("Running tool C")).toBeTruthy();
  });

  it("uses durable message order when an older row mounts after newer rows", () => {
    messagesRef.current = [
      {
        role: "assistant",
        toolCalls: [{ id: "call-a", function: { name: "tool_a" } }],
      },
      {
        role: "assistant",
        toolCalls: [{ id: "call-b", function: { name: "tool_b" } }],
      },
      {
        role: "assistant",
        toolCalls: [{ id: "call-c", function: { name: "tool_c" } }],
      },
    ];

    // Initially only the bottom window (B, C) is mounted.
    const { rerender } = render(
      wrap(
        <>
          <ChipRow id="call-b" name="tool_b" />
          <ChipRow id="call-c" name="tool_c" />
        </>,
      ),
    );

    expect(screen.getByText("Running tool B")).toBeTruthy();
    expect(screen.getByText("Running tool C")).toBeTruthy();

    // Scrolling up mounts A for the first time — it must NOT evict B or C.
    rerender(
      wrap(
        <>
          <ChipRow id="call-a" name="tool_a" />
          <ChipRow id="call-b" name="tool_b" />
          <ChipRow id="call-c" name="tool_c" />
        </>,
      ),
    );

    expect(screen.queryByText("Running tool A")).toBeNull();
    expect(screen.getByText("Running tool B")).toBeTruthy();
    expect(screen.getByText("Running tool C")).toBeTruthy();
  });

  it("prunes previous thread ids when switching threads", () => {
    messagesRef.current = [
      {
        role: "assistant",
        toolCalls: [
          { id: "call-a", function: { name: "tool_a" } },
          { id: "call-b", function: { name: "tool_b" } },
        ],
      },
    ];

    const { rerender } = render(
      wrap(
        <>
          <ChipRow id="call-a" name="tool_a" />
          <ChipRow id="call-b" name="tool_b" />
        </>,
      ),
    );

    expect(screen.getByText("Running tool A")).toBeTruthy();
    expect(screen.getByText("Running tool B")).toBeTruthy();

    // Switch to a new thread containing only call-d.
    messagesRef.current = [
      {
        role: "assistant",
        toolCalls: [{ id: "call-d", function: { name: "tool_d" } }],
      },
    ];

    rerender(
      wrap(
        <>
          <ChipRow id="call-d" name="tool_d" />
        </>,
      ),
    );

    expect(screen.getByText("Running tool D")).toBeTruthy();
  });

  it("ignores internal protocol tools in the rolling window", () => {
    messagesRef.current = [
      {
        role: "assistant",
        toolCalls: [
          { id: "call-a", function: { name: "tool_a" } },
          { id: "call-internal", function: { name: "agui_state_delta" } },
          { id: "call-b", function: { name: "tool_b" } },
        ],
      },
    ];

    render(
      wrap(
        <>
          <ChipRow id="call-a" name="tool_a" />
          <ChipRow id="call-internal" name="agui_state_delta" />
          <ChipRow id="call-b" name="tool_b" />
        </>,
      ),
    );

    expect(screen.getByText("Running tool A")).toBeTruthy();
    expect(screen.getByText("Running tool B")).toBeTruthy();
  });

  it("reports useToolCallsAllAgedOut accurately across virtualization", () => {
    messagesRef.current = [
      {
        role: "assistant",
        toolCalls: [
          { id: "call-a", function: { name: "tool_a" } },
          { id: "call-b", function: { name: "tool_b" } },
          { id: "call-c", function: { name: "tool_c" } },
        ],
      },
    ];

    const { rerender } = render(
      wrap(
        <>
          <ChipRow id="call-a" name="tool_a" />
          <ChipRow id="call-b" name="tool_b" />
          <ChipRow id="call-c" name="tool_c" />
          <AgedOutProbe
            toolCalls={[{ id: "call-a", function: { name: "tool_a" } }]}
          />
        </>,
      ),
    );

    expect(screen.getByTestId("aged-out").textContent).toBe("true");

    // Unmounting A should not make A "not aged out".
    rerender(
      wrap(
        <>
          <ChipRow id="call-b" name="tool_b" />
          <ChipRow id="call-c" name="tool_c" />
          <AgedOutProbe
            toolCalls={[{ id: "call-a", function: { name: "tool_a" } }]}
          />
        </>,
      ),
    );

    expect(screen.getByTestId("aged-out").textContent).toBe("true");
  });
});
