import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AbstractAgent } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import type { Observable } from "rxjs";
import { Subject } from "rxjs";
import { CopilotKitProvider } from "../../../providers/CopilotKitProvider";
import { CopilotChatConfigurationProvider } from "../../../providers/CopilotChatConfigurationProvider";
import { CopilotPopup } from "../CopilotPopup";
import { CopilotPopupView } from "../CopilotPopupView";
import { clampPopupOffset } from "../use-popup-drag";
import type CopilotChatInput from "../CopilotChatInput";
import type { CopilotChatInputProps } from "../CopilotChatInput";

class MockAgent extends AbstractAgent {
  private subject = new Subject<BaseEvent>();
  clone(): MockAgent {
    const cloned = new MockAgent();
    cloned.agentId = this.agentId;
    (cloned as unknown as { subject: Subject<BaseEvent> }).subject =
      this.subject;
    return cloned;
  }
  async detachActiveRun(): Promise<void> {}
  run(_input: RunAgentInput): Observable<BaseEvent> {
    return this.subject.asObservable();
  }
}

const TestWrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <CopilotKitProvider>
    <CopilotChatConfigurationProvider threadId="test-thread">
      {children}
    </CopilotChatConfigurationProvider>
  </CopilotKitProvider>
);

const CustomNoDragHeader: React.FC = () => (
  <header data-testid="custom-header">
    <span data-testid="drag-zone">Title</span>
    <span data-testid="no-drag-zone" data-no-drag>
      Badge
    </span>
  </header>
);

const sampleMessages = [
  { id: "1", role: "user" as const, content: "Hello" },
  { id: "2", role: "assistant" as const, content: "Hi there!" },
];

function mockWrapperRect(
  wrapper: HTMLElement,
  baseRect: { left: number; top: number; width: number; height: number },
) {
  vi.spyOn(wrapper, "getBoundingClientRect").mockImplementation(() => {
    const transform = wrapper.style.transform;
    const match = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px/.exec(transform);
    const offsetX = match ? Number(match[1]) : 0;
    const offsetY = match ? Number(match[2]) : 0;
    const left = baseRect.left + offsetX;
    const top = baseRect.top + offsetY;
    return {
      left,
      top,
      width: baseRect.width,
      height: baseRect.height,
      right: left + baseRect.width,
      bottom: top + baseRect.height,
      x: left,
      y: top,
      toJSON: () => ({}),
    };
  });
}

function dispatchPointer(
  target: Element | Node | Document | Window,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  init: {
    clientX?: number;
    clientY?: number;
    button?: number;
    pointerId?: number;
  } = {},
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: init.button ?? 0,
  });
  Object.defineProperty(event, "pointerId", {
    configurable: true,
    value: init.pointerId ?? 1,
  });
  fireEvent(target, event);
}

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: height,
  });
}

describe("clampPopupOffset", () => {
  const baseRect = { left: 836, top: 144, width: 420, height: 560 };
  const viewport = { width: 1280, height: 800 };

  it("allows movement within viewport bounds", () => {
    expect(clampPopupOffset({ x: -200, y: -50 }, baseRect, viewport)).toEqual({
      x: -200,
      y: -50,
    });
  });

  it("clamps to left, right, top, and bottom edges", () => {
    expect(clampPopupOffset({ x: -2000, y: -500 }, baseRect, viewport)).toEqual(
      {
        x: -836,
        y: -144,
      },
    );
    expect(clampPopupOffset({ x: 500, y: 500 }, baseRect, viewport)).toEqual({
      x: 24,
      y: 96,
    });
  });

  it("keeps the top header reachable when popup height exceeds viewport height", () => {
    const tallRect = { left: 400, top: 0, width: 420, height: 900 };
    expect(clampPopupOffset({ x: 0, y: -100 }, tallRect, viewport)).toEqual({
      x: 0,
      y: 0,
    });
    expect(clampPopupOffset({ x: 0, y: 100 }, tallRect, viewport)).toEqual({
      x: 0,
      y: 0,
    });
  });

  it("handles popup wider than viewport safely", () => {
    const wideRect = { left: 0, top: 50, width: 1400, height: 500 };
    expect(clampPopupOffset({ x: -50, y: 0 }, wideRect, viewport)).toEqual({
      x: -50,
      y: 0,
    });
    expect(clampPopupOffset({ x: -500, y: 0 }, wideRect, viewport)).toEqual({
      x: -120,
      y: 0,
    });
    expect(clampPopupOffset({ x: 100, y: 0 }, wideRect, viewport)).toEqual({
      x: 0,
      y: 0,
    });
  });

  it("returns offset unchanged when viewport has zero dimensions", () => {
    expect(
      clampPopupOffset({ x: -40, y: 20 }, baseRect, { width: 0, height: 0 }),
    ).toEqual({ x: -40, y: 20 });
  });
});

describe("CopilotPopupView draggable behavior", () => {
  const originalInnerWidth = window.innerWidth;
  const originalInnerHeight = window.innerHeight;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    setViewport(1280, 800);
  });

  afterEach(() => {
    setViewport(originalInnerWidth, originalInnerHeight);
    window.matchMedia = originalMatchMedia;
    vi.restoreAllMocks();
  });

  it("is not draggable by default and renders no drag handle wrapper", () => {
    const { container } = render(
      <TestWrapper>
        <CopilotPopupView messages={sampleMessages} defaultOpen={true} />
      </TestWrapper>,
    );

    const popup = screen.getByTestId("copilot-popup");
    const wrapper = popup.parentElement as HTMLElement;
    expect(popup.getAttribute("data-draggable")).toBeNull();
    expect(
      container.querySelector("[data-copilot-popup-drag-handle]"),
    ).toBeNull();

    const header = screen.getByTestId("copilot-modal-header");
    dispatchPointer(header, "pointerdown", {
      clientX: 900,
      clientY: 160,
      button: 0,
    });
    dispatchPointer(window, "pointermove", { clientX: 700, clientY: 100 });
    dispatchPointer(window, "pointerup");

    expect(wrapper.style.transform).toBe("");
  });

  it("moves the popup when dragged by the header and clamps to viewport", () => {
    const { container } = render(
      <TestWrapper>
        <CopilotPopupView
          messages={sampleMessages}
          defaultOpen={true}
          draggable={true}
        />
      </TestWrapper>,
    );

    const popup = screen.getByTestId("copilot-popup");
    const wrapper = popup.parentElement as HTMLElement;
    const handle = container.querySelector(
      "[data-copilot-popup-drag-handle]",
    ) as HTMLElement;

    expect(popup.getAttribute("data-draggable")).toBe("true");
    expect(handle).toBeTruthy();
    expect(handle.className).toContain("cpk:md:cursor-grab");

    mockWrapperRect(wrapper, { left: 836, top: 144, width: 420, height: 560 });

    dispatchPointer(handle, "pointerdown", {
      clientX: 900,
      clientY: 160,
      button: 0,
      pointerId: 1,
    });
    expect(popup.getAttribute("data-dragging")).toBe("true");
    expect(handle.className).toContain("cpk:md:cursor-grabbing");

    dispatchPointer(window, "pointermove", {
      clientX: 700,
      clientY: 110,
      pointerId: 1,
    });
    expect(wrapper.style.transform).toBe("translate3d(-200px, -50px, 0)");

    // Drag past the top-left viewport edge — should clamp to left=0, top=0
    dispatchPointer(window, "pointermove", {
      clientX: -500,
      clientY: -500,
      pointerId: 1,
    });
    expect(wrapper.style.transform).toBe("translate3d(-836px, -144px, 0)");

    dispatchPointer(window, "pointerup", { pointerId: 1 });
    expect(popup.getAttribute("data-dragging")).toBeNull();
    expect(handle.className).toContain("cpk:md:cursor-grab");

    // Subsequent drag continues from the clamped offset
    dispatchPointer(handle, "pointerdown", {
      clientX: 100,
      clientY: 20,
      button: 0,
      pointerId: 2,
    });
    dispatchPointer(window, "pointermove", {
      clientX: 200,
      clientY: 70,
      pointerId: 2,
    });
    dispatchPointer(window, "pointerup", { pointerId: 2 });
    expect(wrapper.style.transform).toBe("translate3d(-736px, -94px, 0)");
  });

  it("does not start dragging from interactive controls inside the header", () => {
    render(
      <CopilotKitProvider>
        <CopilotPopupView
          messages={sampleMessages}
          defaultOpen={true}
          draggable={true}
        />
      </CopilotKitProvider>,
    );

    const popup = screen.getByTestId("copilot-popup");
    const wrapper = popup.parentElement as HTMLElement;
    mockWrapperRect(wrapper, { left: 836, top: 144, width: 420, height: 560 });

    const closeButton = screen.getByTestId("copilot-close-button");
    dispatchPointer(closeButton, "pointerdown", {
      clientX: 1200,
      clientY: 160,
      button: 0,
    });
    expect(popup.getAttribute("data-dragging")).toBeNull();

    dispatchPointer(window, "pointermove", { clientX: 900, clientY: 100 });
    dispatchPointer(window, "pointerup");
    expect(wrapper.style.transform).toBe("");

    // Clicking close button still closes the popup
    fireEvent.click(closeButton);
    expect(popup.className).toContain("cpk:pointer-events-none");
  });

  it("ignores non-primary mouse buttons and respects data-no-drag", () => {
    render(
      <TestWrapper>
        <CopilotPopupView
          messages={sampleMessages}
          defaultOpen={true}
          draggable={true}
          header={CustomNoDragHeader as any}
        />
      </TestWrapper>,
    );

    const popup = screen.getByTestId("copilot-popup");
    const wrapper = popup.parentElement as HTMLElement;
    mockWrapperRect(wrapper, { left: 836, top: 144, width: 420, height: 560 });

    // Right click should not drag
    dispatchPointer(screen.getByTestId("drag-zone"), "pointerdown", {
      clientX: 900,
      clientY: 160,
      button: 2,
    });
    dispatchPointer(window, "pointermove", { clientX: 700, clientY: 100 });
    dispatchPointer(window, "pointerup");
    expect(wrapper.style.transform).toBe("");

    // data-no-drag child should not drag
    dispatchPointer(screen.getByTestId("no-drag-zone"), "pointerdown", {
      clientX: 900,
      clientY: 160,
      button: 0,
    });
    dispatchPointer(window, "pointermove", { clientX: 700, clientY: 100 });
    dispatchPointer(window, "pointerup");
    expect(wrapper.style.transform).toBe("");

    // Normal area inside custom header should drag
    dispatchPointer(screen.getByTestId("drag-zone"), "pointerdown", {
      clientX: 900,
      clientY: 160,
      button: 0,
    });
    dispatchPointer(window, "pointermove", { clientX: 780, clientY: 130 });
    dispatchPointer(window, "pointerup");
    expect(wrapper.style.transform).toBe("translate3d(-120px, -30px, 0)");
  });

  it("clears dragging state on pointercancel", () => {
    const { container } = render(
      <TestWrapper>
        <CopilotPopupView
          messages={sampleMessages}
          defaultOpen={true}
          draggable={true}
        />
      </TestWrapper>,
    );

    const popup = screen.getByTestId("copilot-popup");
    const wrapper = popup.parentElement as HTMLElement;
    const handle = container.querySelector(
      "[data-copilot-popup-drag-handle]",
    ) as HTMLElement;
    mockWrapperRect(wrapper, { left: 836, top: 144, width: 420, height: 560 });

    dispatchPointer(handle, "pointerdown", {
      clientX: 900,
      clientY: 160,
      button: 0,
      pointerId: 3,
    });
    expect(popup.getAttribute("data-dragging")).toBe("true");

    dispatchPointer(window, "pointercancel", { pointerId: 3 });
    expect(popup.getAttribute("data-dragging")).toBeNull();
  });

  it("preserves dragged position across close and reopen, and resets when draggable is turned off", () => {
    const { rerender, container } = render(
      <CopilotKitProvider>
        <CopilotPopupView
          messages={sampleMessages}
          defaultOpen={true}
          draggable={true}
        />
      </CopilotKitProvider>,
    );

    const popup = screen.getByTestId("copilot-popup");
    const wrapper = popup.parentElement as HTMLElement;
    const handle = container.querySelector(
      "[data-copilot-popup-drag-handle]",
    ) as HTMLElement;
    mockWrapperRect(wrapper, { left: 836, top: 144, width: 420, height: 560 });

    dispatchPointer(handle, "pointerdown", {
      clientX: 900,
      clientY: 160,
      button: 0,
    });
    dispatchPointer(window, "pointermove", { clientX: 750, clientY: 120 });
    dispatchPointer(window, "pointerup");
    expect(wrapper.style.transform).toBe("translate3d(-150px, -40px, 0)");

    // Close and reopen via toggle button
    const toggleButton = screen.getByTestId("copilot-chat-toggle");
    fireEvent.click(toggleButton);
    fireEvent.click(toggleButton);

    const reopenedWrapper = screen.getByTestId("copilot-popup")
      .parentElement as HTMLElement;
    expect(reopenedWrapper.style.transform).toBe(
      "translate3d(-150px, -40px, 0)",
    );

    // Turning draggable off resets transform
    rerender(
      <CopilotKitProvider>
        <CopilotPopupView
          messages={sampleMessages}
          defaultOpen={true}
          draggable={false}
        />
      </CopilotKitProvider>,
    );
    expect(reopenedWrapper.style.transform).toBe("");
  });

  it("re-clamps position when the window resizes smaller", () => {
    const { container } = render(
      <TestWrapper>
        <CopilotPopupView
          messages={sampleMessages}
          defaultOpen={true}
          draggable={true}
        />
      </TestWrapper>,
    );

    const popup = screen.getByTestId("copilot-popup");
    const wrapper = popup.parentElement as HTMLElement;
    const handle = container.querySelector(
      "[data-copilot-popup-drag-handle]",
    ) as HTMLElement;

    let baseLeft = 836;
    const baseTop = 144;
    vi.spyOn(wrapper, "getBoundingClientRect").mockImplementation(() => {
      const match = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px/.exec(
        wrapper.style.transform,
      );
      const ox = match ? Number(match[1]) : 0;
      const oy = match ? Number(match[2]) : 0;
      const left = baseLeft + ox;
      const top = baseTop + oy;
      return {
        left,
        top,
        width: 420,
        height: 560,
        right: left + 420,
        bottom: top + 560,
        x: left,
        y: top,
        toJSON: () => ({}),
      };
    });

    // Drag to left edge of 1280px viewport (offset = -836)
    dispatchPointer(handle, "pointerdown", {
      clientX: 900,
      clientY: 160,
      button: 0,
    });
    dispatchPointer(window, "pointermove", { clientX: 0, clientY: 160 });
    dispatchPointer(window, "pointerup");
    expect(wrapper.style.transform).toBe("translate3d(-836px, 0px, 0)");

    // Shrink viewport to 900px wide: anchored baseLeft moves to 900 - 24 - 420 = 456
    baseLeft = 456;
    setViewport(900, 800);
    fireEvent(window, new Event("resize"));

    // Offset should re-clamp so left=0 -> offset = -456
    expect(wrapper.style.transform).toBe("translate3d(-456px, 0px, 0)");
  });

  it("disables dragging on mobile viewports", () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    const { container } = render(
      <TestWrapper>
        <CopilotPopupView
          messages={sampleMessages}
          defaultOpen={true}
          draggable={true}
        />
      </TestWrapper>,
    );

    const popup = screen.getByTestId("copilot-popup");
    const wrapper = popup.parentElement as HTMLElement;
    const handle = container.querySelector(
      "[data-copilot-popup-drag-handle]",
    ) as HTMLElement;
    mockWrapperRect(wrapper, { left: 0, top: 0, width: 390, height: 844 });

    expect(popup.getAttribute("data-draggable")).toBeNull();

    dispatchPointer(handle, "pointerdown", {
      clientX: 100,
      clientY: 20,
      button: 0,
    });
    dispatchPointer(window, "pointermove", { clientX: 200, clientY: 120 });
    dispatchPointer(window, "pointerup");

    expect(wrapper.style.transform).toBe("");
  });

  it("stays open when dragging with clickOutsideToClose enabled", () => {
    const { container } = render(
      <TestWrapper>
        <CopilotPopupView
          messages={sampleMessages}
          defaultOpen={true}
          clickOutsideToClose={true}
          draggable={true}
        />
      </TestWrapper>,
    );

    const popup = screen.getByTestId("copilot-popup");
    const wrapper = popup.parentElement as HTMLElement;
    const handle = container.querySelector(
      "[data-copilot-popup-drag-handle]",
    ) as HTMLElement;
    mockWrapperRect(wrapper, { left: 836, top: 144, width: 420, height: 560 });

    dispatchPointer(handle, "pointerdown", {
      clientX: 900,
      clientY: 160,
      button: 0,
    });
    dispatchPointer(window, "pointermove", { clientX: 700, clientY: 100 });
    dispatchPointer(window, "pointerup");

    expect(popup.className).toContain("cpk:pointer-events-auto");
    expect(wrapper.style.transform).toBe("translate3d(-200px, -60px, 0)");
  });
});

describe("CopilotPopup draggable prop forwarding and mount stability", () => {
  it("forwards draggable through CopilotPopup without remounting the chat subtree", async () => {
    let mountCount = 0;
    function MountCountingInput(_props: CopilotChatInputProps) {
      React.useEffect(() => {
        mountCount++;
      }, []);
      return <div data-testid="draggable-mount-probe" />;
    }

    function Harness({ draggable }: { draggable: boolean }) {
      const agent = React.useMemo(() => new MockAgent(), []);
      return (
        <CopilotKitProvider agents__unsafe_dev_only={{ default: agent }}>
          <CopilotPopup
            defaultOpen
            draggable={draggable}
            input={MountCountingInput as unknown as typeof CopilotChatInput}
          />
        </CopilotKitProvider>
      );
    }

    const { rerender } = render(<Harness draggable={false} />);
    expect(await screen.findByTestId("draggable-mount-probe")).toBeTruthy();
    expect(mountCount).toBe(1);
    expect(
      screen.getByTestId("copilot-popup").getAttribute("data-draggable"),
    ).toBeNull();

    rerender(<Harness draggable={true} />);
    expect(
      screen.getByTestId("copilot-popup").getAttribute("data-draggable"),
    ).toBe("true");
    expect(mountCount).toBe(1);
  });
});
