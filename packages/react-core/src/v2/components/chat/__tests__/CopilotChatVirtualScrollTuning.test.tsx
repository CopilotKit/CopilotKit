import React from "react";
import { act, cleanup } from "@testing-library/react";
import type { Message } from "@ag-ui/core";
import type { VirtualItem, Virtualizer } from "@tanstack/react-virtual";
import type * as ReactVirtual from "@tanstack/react-virtual";
import { renderWithCopilotKit } from "../../../__tests__/utils/test-helpers";
import {
  CopilotChatMessageView,
  messageGroup,
  messageRow,
} from "../CopilotChatMessageView";
import {
  ScrollPinnedContext,
  ScrollPinnedReaderContext,
} from "../scroll-pinned-context";
import type { ScrollPinnedReader } from "../scroll-pinned-context";
import { ScrollElementContext } from "../scroll-element-context";

/**
 * Covers the two things CopilotChatMessageView configures on its virtualizer
 * to keep it from fighting the pin-to-bottom behaviour:
 *
 *   - `shouldAdjustScrollPositionOnItemSizeChange`, which decides whether a
 *     row changing size is allowed to move the scroll position.
 *   - `estimateSize` / `measureElement`, the running mean that keeps the
 *     total size from lurching when an unmeasured row turns out to be a code
 *     block rather than a sentence.
 *
 * Both are exercised through the real virtualizer instance the component
 * builds, so the assertions fail if the wiring is dropped as well as if the
 * logic is wrong. jsdom reports every height as 0, so the sizes are fed in
 * directly rather than rendered.
 */

type CapturedVirtualizer = Virtualizer<HTMLElement, Element>;

const capture = vi.hoisted(() => ({
  current: null as CapturedVirtualizer | null,
}));

vi.mock("@tanstack/react-virtual", async (importOriginal) => {
  const actual = await importOriginal<typeof ReactVirtual>();
  return {
    ...actual,
    // The real hook still runs — this only keeps a reference to its result,
    // so hook order and virtualizer behaviour are untouched. One cast at the
    // mock boundary, because the wrapper cannot restate the hook's generics.
    useVirtualizer: ((options: Parameters<typeof actual.useVirtualizer>[0]) => {
      const instance = actual.useVirtualizer(options);
      capture.current = instance as unknown as CapturedVirtualizer;
      return instance;
    }) as unknown as typeof actual.useVirtualizer,
  };
});

function virtualizer(): CapturedVirtualizer {
  if (!capture.current) {
    throw new Error("CopilotChatMessageView did not build a virtualizer");
  }
  return capture.current;
}

/** A row starting at `start` px into the list. */
function itemAt(start: number): VirtualItem {
  return { index: 0, key: 0, start, end: start + 100, size: 100, lane: 0 };
}

/**
 * Just the fields the predicate reads off the virtualizer. `measuredKeys`:
 * rows measured before, so the change is a re-measurement.
 */
function scrolledTo(
  scrollOffset: number,
  scrollAdjustments = 0,
  measuredKeys: number[] = [],
): CapturedVirtualizer {
  return {
    scrollOffset,
    scrollAdjustments,
    itemSizeCache: new Map(measuredKeys.map((key) => [key, 100])),
  } as unknown as CapturedVirtualizer;
}

/** A measured row element: `data-index` plus a height. */
function measuredRow(index: number, height: number): Element {
  return {
    dataset: { index: String(index) },
    getBoundingClientRect: () => ({ height }) as DOMRect,
  } as unknown as Element;
}

/** A row element attached to the document, as the virtualizer sees it on screen. */
function attachedRow(index: number, height: number): Element {
  return {
    isConnected: true,
    dataset: { index: String(index) },
    getBoundingClientRect: () => ({ height }) as DOMRect,
  } as unknown as Element;
}

/** The fields measureElement reads off the virtualizer, for a list `height` px tall. */
function listOfHeight(height: number): CapturedVirtualizer {
  return {
    scrollElement: { clientHeight: height },
    options: { count: 2 },
    measurementsCache: [],
  } as unknown as CapturedVirtualizer;
}

/**
 * The y offset of an element's transform, or 0: `translateY(...)` (the held
 * offset) or `translate3d(0, y, 0)` (a row, placed by the virtualizer).
 */
const translateY = (element: HTMLElement | null | undefined) =>
  Number(
    /translate(?:Y\(|3d\([^,]+,\s*)(-?[\d.]+)px/.exec(
      element?.style.transform ?? "",
    )?.[1] ?? 0,
  );

/** Rows showing a placeholder instead of their content. */
const placeholders = () =>
  document.querySelectorAll("[data-copilotkit-placeholder]");

function message(id: string): Message {
  return { id, role: "user", content: id } as Message;
}

let setMessages: ((messages: Message[]) => void) | null = null;

type GroupMessages = React.ComponentProps<
  typeof CopilotChatMessageView
>["groupMessages"];

function Harness({
  isPinnedToBottom,
  initialMessages = [],
  groupMessages,
  reader = null,
}: {
  isPinnedToBottom: boolean;
  initialMessages?: Message[];
  groupMessages?: GroupMessages;
  /** What the pin-to-bottom scroll view would provide. */
  reader?: ScrollPinnedReader | null;
}) {
  const [messages, updateMessages] = React.useState(initialMessages);
  setMessages = updateMessages;
  return (
    <ScrollPinnedReaderContext.Provider value={reader}>
      <ScrollPinnedContext.Provider value={isPinnedToBottom}>
        <CopilotChatMessageView
          messages={messages}
          groupMessages={groupMessages}
        />
      </ScrollPinnedContext.Provider>
    </ScrollPinnedReaderContext.Provider>
  );
}

function renderMessageView(options: {
  isPinnedToBottom: boolean;
  initialMessages?: Message[];
  groupMessages?: GroupMessages;
  reader?: ScrollPinnedReader | null;
}) {
  renderWithCopilotKit({ children: <Harness {...options} /> });
}

afterEach(() => {
  cleanup();
  capture.current = null;
  setMessages = null;
});

describe("CopilotChatMessageView virtual-scroll tuning", () => {
  describe("shouldAdjustScrollPositionOnItemSizeChange", () => {
    it("is wired to the virtualizer", () => {
      renderMessageView({ isPinnedToBottom: false });
      expect(
        virtualizer().shouldAdjustScrollPositionOnItemSizeChange,
      ).toBeTypeOf("function");
    });

    it("never moves the scroll position while the pin owns it", () => {
      renderMessageView({ isPinnedToBottom: true });
      const shouldAdjust =
        virtualizer().shouldAdjustScrollPositionOnItemSizeChange!;

      // Above the viewport — the one case compensation exists for — and still
      // declined, because the pin is about to set the scroll position anyway.
      expect(shouldAdjust(itemAt(100), 40, scrolledTo(800))).toBe(false);
      expect(shouldAdjust(itemAt(1200), 40, scrolledTo(800))).toBe(false);
    });

    it("compensates only for rows above the scroll offset when unpinned", () => {
      renderMessageView({ isPinnedToBottom: false });
      const shouldAdjust =
        virtualizer().shouldAdjustScrollPositionOnItemSizeChange!;

      // A row above the viewport growing would push what the reader is
      // looking at down the screen, so the offset moves to cancel it out.
      expect(shouldAdjust(itemAt(100), 40, scrolledTo(800))).toBe(true);
      // A row below the viewport — an overscanned row settling, say — changes
      // nothing the reader can see. Moving the scroll position for it is the
      // unwanted motion this whole thing is meant to remove.
      expect(shouldAdjust(itemAt(1200), 40, scrolledTo(800))).toBe(false);
      // Corrections already applied count towards where the viewport is.
      expect(shouldAdjust(itemAt(900), 40, scrolledTo(800, 150))).toBe(true);
    });

    it("compensates a re-measured row only when it lies entirely above the viewport", () => {
      renderMessageView({ isPinnedToBottom: false });
      const shouldAdjust =
        virtualizer().shouldAdjustScrollPositionOnItemSizeChange!;

      // A row from 750 to 850 crosses the top of a viewport at 800. Measured
      // for the first time, its whole estimate was above the fold: correct.
      expect(shouldAdjust(itemAt(750), 40, scrolledTo(800))).toBe(true);
      // Measured again (tool calls arriving in an open group), it grows below
      // the top of the viewport and moves nothing the reader sees.
      expect(shouldAdjust(itemAt(750), 40, scrolledTo(800, 0, [0]))).toBe(
        false,
      );
      // Entirely above, a re-measurement still moves what is in view.
      expect(shouldAdjust(itemAt(600), 40, scrolledTo(800, 0, [0]))).toBe(true);
    });
  });

  describe("container width changes", () => {
    it.each([false, true])(
      "keeps offscreen heights and the reading row in place (rows measured first: %s)",
      async (rowsFirst) => {
        const callbacks = new Map<Element, Set<ResizeObserverCallback>>();
        const originalObserver = globalThis.ResizeObserver;
        globalThis.ResizeObserver = class {
          callback: ResizeObserverCallback;
          targets = new Set<Element>();
          constructor(callback: ResizeObserverCallback) {
            this.callback = callback;
          }
          observe(target: Element) {
            this.targets.add(target);
            const listeners = callbacks.get(target) ?? new Set();
            listeners.add(this.callback);
            callbacks.set(target, listeners);
          }
          unobserve(target: Element) {
            callbacks.get(target)?.delete(this.callback);
          }
          disconnect() {
            for (const target of this.targets) this.unobserve(target);
          }
        } as typeof ResizeObserver;
        let width = 600;
        const createContainer = () => {
          const element = document.createElement("div");
          Object.defineProperties(element, {
            clientWidth: { get: () => width },
            clientHeight: { value: 600 },
            scrollHeight: { get: () => virtualizer().getTotalSize() },
          });
          element.getBoundingClientRect = () =>
            ({ top: 0, width, height: 600 }) as DOMRect;
          element.scrollTo = vi.fn(({ top }: ScrollToOptions) => {
            element.scrollTop = top ?? 0;
            element.dispatchEvent(new Event("scroll"));
          }) as typeof element.scrollTo;
          return element;
        };
        const container = createContainer();
        /** Where a row is painted, relative to the top of the viewport. */
        const onScreen = (row: Element | null) =>
          translateY(row as HTMLElement) +
          translateY(row?.parentElement) -
          container.scrollTop;
        const painted = (index: number) =>
          onScreen(document.querySelector(`[data-index="${index}"]`));
        const messages: Message[] = Array.from({ length: 100 }, (_, index) => ({
          id: String(index),
          role: "user",
          content: "word ".repeat(200),
        }));
        let replaceContainer: (element: HTMLDivElement) => void;
        function ScrollContainerHarness() {
          const [element, setElement] = React.useState(container);
          replaceContainer = setElement;
          return (
            <ScrollElementContext.Provider value={element}>
              <Harness isPinnedToBottom={false} initialMessages={messages} />
            </ScrollElementContext.Provider>
          );
        }
        const rect = vi
          .spyOn(HTMLElement.prototype, "getBoundingClientRect")
          .mockImplementation(function (this: HTMLElement) {
            const isRow = this.hasAttribute("data-index");
            const height = isRow ? (width < 400 ? 600 : 300) : 0;
            const top = isRow ? onScreen(this) : 0;
            return { width, height, top, bottom: top + height } as DOMRect;
          });
        let nextFrame = 0;
        const frames = new Map<number, FrameRequestCallback>();
        const frame = vi
          .spyOn(window, "requestAnimationFrame")
          .mockImplementation((callback) => {
            frames.set(++nextFrame, callback);
            return nextFrame;
          });
        const cancelFrame = vi
          .spyOn(window, "cancelAnimationFrame")
          .mockImplementation((id) => {
            frames.delete(id);
          });
        try {
          renderWithCopilotKit({
            children: <ScrollContainerHarness />,
          });
          act(() => {
            // Row 0 is far above the reader and not mounted.
            virtualizer().resizeItem(0, 900);
            virtualizer().options.measureElement(
              measuredRow(0, 900),
              undefined,
              virtualizer(),
            );
          });
          act(() => {
            const row = virtualizer().measurementsCache[50];
            container.scrollTop = row.start + 25;
            container.dispatchEvent(new Event("scroll"));
          });
          // Let the rows newly brought into view settle before resizing.
          act(() => {
            container.scrollTop =
              virtualizer().measurementsCache[50].start + 25;
            container.dispatchEvent(new Event("scroll"));
          });
          // The row the reader is on: the first one fully in view.
          const mounted = [
            ...document.querySelectorAll<HTMLElement>("[data-index]"),
          ].map((row) => Number(row.dataset.index));
          const first = Math.min(
            ...mounted.filter((index) => painted(index) >= 0),
          );
          expect(first).toBeGreaterThan(0);
          const resize = (nextWidth: number) =>
            act(() => {
              width = nextWidth;
              if (rowsFirst) {
                for (const row of document.querySelectorAll("[data-index]")) {
                  virtualizer().measureElement(row);
                }
              }
              for (const callback of callbacks.get(container) ?? []) {
                callback(
                  [
                    {
                      target: container,
                      borderBoxSize: [{ inlineSize: width, blockSize: 600 }],
                    },
                  ] as unknown as ResizeObserverEntry[],
                  {} as ResizeObserver,
                );
              }
            });
          const flushFrame = () =>
            act(() => {
              const pending = [...frames.values()];
              frames.clear();
              pending.forEach((callback) => callback(0));
            });
          const reading = painted(first);

          resize(300);
          // In the observer's callback, before any frame: the mounted rows
          // are measured at the new width and the reader's row is where it
          // was.
          expect(virtualizer().measurementsCache[first].size).toBe(600);
          expect(painted(first)).toBe(reading);
          // A row that is not mounted keeps the size it was measured at.
          expect(virtualizer().measurementsCache[0].size).toBe(900);
          flushFrame();
          expect(painted(first)).toBe(reading);
          const total = virtualizer().getTotalSize();
          resize(300);
          expect(virtualizer().getTotalSize()).toBe(total);
          resize(600);
          expect(virtualizer().measurementsCache[first].size).toBe(300);
          expect(painted(first)).toBe(reading);
          expect(virtualizer().measurementsCache[0].size).toBe(900);
          flushFrame();
          // Replace the viewport after remeasurement, before the next frame
          // releases the old reading anchor.
          const replacement = createContainer();
          act(() => replaceContainer(replacement));
          expect(callbacks.get(container)?.size).toBe(0);
          expect(
            virtualizer().shouldAdjustScrollPositionOnItemSizeChange!(
              itemAt(100),
              40,
              scrolledTo(800),
            ),
          ).toBe(true);
        } finally {
          // TanStack's scroll-end debounce can notify after its listener is removed.
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 180));
          });
          cleanup();
          rect.mockRestore();
          frame.mockRestore();
          cancelFrame.mockRestore();
          globalThis.ResizeObserver = originalObserver;
        }
      },
    );
  });

  describe("rangeExtractor", () => {
    /** Rows of the given heights, laid out from the top of the list. */
    function rowsOf(heights: number[]): VirtualItem[] {
      let start = 0;
      return heights.map((size, index) => {
        const item = {
          index,
          key: index,
          start,
          end: start + size,
          size,
          lane: 0,
        };
        start += size;
        return item;
      });
    }

    function renderRange(
      heights: number[],
      visible: [number, number],
      isPinnedToBottom = false,
    ) {
      renderMessageView({ isPinnedToBottom });
      const instance = virtualizer();
      Object.assign(instance, {
        measurementsCache: rowsOf(heights),
        scrollRect: { width: 800, height: 600 },
      });
      const indexes = instance.options.rangeExtractor({
        startIndex: visible[0],
        endIndex: visible[1],
        overscan: 5,
        count: heights.length,
      });
      return { first: indexes[0], last: indexes.at(-1) };
    }

    it("keeps the five-row overscan when rows have content", () => {
      // 600 px of 100 px rows is six rows, so six beyond the viewport.
      const { first, last } = renderRange(Array(200).fill(100), [100, 109]);
      expect(first).toBe(94);
      expect(last).toBe(115);
    });

    it("reaches a viewport's height past rows that render nothing", () => {
      // Rows 50–99 are tool calls and results that render nothing. Five rows
      // of overscan would stop at row 95, 0 px above the viewport, and row 49
      // would first be measured in view.
      const heights = [
        ...Array(50).fill(100),
        ...Array(50).fill(0),
        ...Array(10).fill(100),
      ];
      const { first } = renderRange(heights, [100, 109]);
      expect(first).toBe(44);
    });

    it("stops after a bounded number of rows", () => {
      const { first } = renderRange(Array(1000).fill(0), [900, 909]);
      expect(first).toBe(500);
    });

    it("keeps the last screen of rows mounted while the view follows the bottom", () => {
      // Rows a run appends there are measured as they arrive rather than
      // counted at an estimate the pin would follow.
      const { last } = renderRange(Array(200).fill(100), [100, 109], true);
      expect(last).toBe(199);
      const unpinned = renderRange(Array(200).fill(100), [100, 109]);
      expect(unpinned.last).toBe(115);
    });
  });

  describe("row identity", () => {
    it("keys the virtualizer by row, so an inserted row does not shift the rest", () => {
      renderMessageView({
        isPinnedToBottom: false,
        initialMessages: [message("a"), message("b")],
      });
      expect(virtualizer().options.getItemKey(0)).toBe("copilotkit-message:a");

      act(() => {
        setMessages!([message("a"), message("inserted"), message("b")]);
      });

      // Keyed by index, row 2 would inherit whatever was measured for index
      // 2 before, and "b" would take the height cached for index 1.
      expect(virtualizer().options.getItemKey(1)).toBe(
        "copilotkit-message:inserted",
      );
      expect(virtualizer().options.getItemKey(2)).toBe("copilotkit-message:b");
    });

    it("keeps the same key function when a re-render rebuilds the same rows", () => {
      renderMessageView({
        isPinnedToBottom: false,
        initialMessages: [message("a"), message("b")],
      });
      const getItemKey = virtualizer().options.getItemKey;

      // A new key function makes the virtualizer re-estimate every unmeasured
      // row above the viewport, which moves a reader who scrolled up.
      act(() => {
        setMessages!([message("a"), message("b")]);
      });

      expect(virtualizer().options.getItemKey).toBe(getItemKey);
    });

    it("keeps a row's measured height with the row when rows shift", () => {
      renderMessageView({
        isPinnedToBottom: false,
        initialMessages: [message("a"), message("b")],
      });
      const measure = (index: number, height: number) =>
        virtualizer().options.measureElement(
          measuredRow(index, height),
          undefined,
          virtualizer(),
        );
      measure(0, 300);
      measure(1, 100);
      expect(virtualizer().options.estimateSize(2)).toBe(200);

      act(() => {
        setMessages!([message("a"), message("inserted"), message("b")]);
      });
      // "b" re-reports from its new index at the same height.
      measure(2, 100);

      // Still two rows at 300 and 100. Keyed by index, index 2 would count
      // as a third row: mean(300, 100, 100) = 167.
      expect(virtualizer().options.estimateSize(3)).toBe(200);
    });

    it("never gives a message the key of a group, whatever its id", () => {
      const Wrapper = ({ children }: { children: React.ReactNode }) => (
        <div>{children}</div>
      );
      const groupMessages: GroupMessages = (list) => [
        messageGroup({
          key: "tool-1",
          messages: list.filter((m) => m.id === "tool-1"),
          wrapper: Wrapper,
        }),
        ...list.filter((m) => m.id !== "tool-1").map(messageRow),
      ];
      renderMessageView({
        isPinnedToBottom: false,
        initialMessages: [
          message("tool-1"),
          message("copilotkit-group:tool-1"),
        ],
        groupMessages,
      });

      const { getItemKey } = virtualizer().options;
      expect(getItemKey(0)).not.toBe(getItemKey(1));
    });

    it("keeps rows after a group on their own keys as the group absorbs messages", () => {
      // Folds every message whose id starts with "tool-" into one row.
      const Wrapper = ({ children }: { children: React.ReactNode }) => (
        <div>{children}</div>
      );
      const groupMessages: GroupMessages = (list) => {
        const tools = list.filter((m) => m.id.startsWith("tool-"));
        const rest = list.filter((m) => !m.id.startsWith("tool-"));
        return [
          ...(tools.length > 0
            ? [
                messageGroup({
                  key: tools[0]!.id,
                  messages: tools,
                  wrapper: Wrapper,
                }),
              ]
            : []),
          ...rest.map(messageRow),
        ];
      };
      renderMessageView({
        isPinnedToBottom: false,
        initialMessages: [message("tool-1"), message("answer")],
        groupMessages,
      });
      const keyOfAnswer = () => {
        const { options } = virtualizer();
        for (let i = 0; i < 4; i++) {
          if (options.getItemKey(i) === "copilotkit-message:answer") return i;
        }
        return -1;
      };
      expect(keyOfAnswer()).toBe(1);

      // A second tool call streams in. It joins the group, so the row count
      // and the answer's index stay put, and the group keeps its key.
      act(() => {
        setMessages!([message("tool-1"), message("tool-2"), message("answer")]);
      });
      expect(virtualizer().options.getItemKey(0)).toBe(
        "copilotkit-group:tool-1",
      );
      expect(keyOfAnswer()).toBe(1);
    });

    it("forgets rows that leave the list", () => {
      renderMessageView({
        isPinnedToBottom: false,
        initialMessages: [message("a"), message("b"), message("c")],
      });
      const { options } = virtualizer();
      options.measureElement(measuredRow(0, 300), undefined, virtualizer());
      options.measureElement(measuredRow(1, 100), undefined, virtualizer());
      options.measureElement(measuredRow(2, 500), undefined, virtualizer());

      act(() => {
        setMessages!([message("a"), message("c")]);
      });

      expect(virtualizer().options.estimateSize(2)).toBe(400);
    });
  });

  describe("estimateSize", () => {
    it("falls back to a flat estimate before anything is measured", () => {
      renderMessageView({ isPinnedToBottom: false });
      expect(virtualizer().options.estimateSize(0)).toBe(100);
    });

    it("counts a row once however often it is re-measured", () => {
      renderMessageView({
        isPinnedToBottom: false,
        initialMessages: [message("a"), message("b"), message("c")],
      });
      const { options } = virtualizer();

      // Row 0 is streaming: the ResizeObserver reports it repeatedly as it
      // grows. Only its current height should count.
      options.measureElement(measuredRow(0, 40), undefined, virtualizer());
      options.measureElement(measuredRow(0, 220), undefined, virtualizer());
      options.measureElement(measuredRow(0, 400), undefined, virtualizer());
      options.measureElement(measuredRow(1, 200), undefined, virtualizer());

      // Mean of {400, 200}. Treating every report as its own sample would
      // give mean({40, 220, 400, 200}) = 215.
      expect(options.estimateSize(2)).toBe(300);
    });

    it("ignores rows that report no height while the list is hidden", () => {
      renderMessageView({
        isPinnedToBottom: false,
        initialMessages: [message("a"), message("b"), message("c")],
      });
      const { options } = virtualizer();

      options.measureElement(measuredRow(0, 300), undefined, virtualizer());
      options.measureElement(measuredRow(1, 0), undefined, virtualizer());

      expect(options.estimateSize(2)).toBe(300);
    });

    it("measures a row that renders nothing as 0 in a visible list", () => {
      renderMessageView({
        isPinnedToBottom: false,
        initialMessages: [message("a"), message("b"), message("c")],
      });
      const { options } = virtualizer();

      // An assistant turn holding only tool calls without a renderer, or its
      // tool result, renders nothing. It must not take the 100 px estimate:
      // thousands of them left long blank stretches in a tool-heavy thread.
      options.measureElement(attachedRow(0, 300), undefined, listOfHeight(600));
      expect(
        options.measureElement(attachedRow(1, 0), undefined, listOfHeight(600)),
      ).toBe(0);

      // And it counts toward the estimate for rows not yet measured.
      expect(options.estimateSize(2)).toBe(150);
    });

    it("keeps a row's last height while the list is hidden", () => {
      renderMessageView({
        isPinnedToBottom: false,
        initialMessages: [message("a"), message("b"), message("c")],
      });
      const { options } = virtualizer();

      options.measureElement(attachedRow(0, 300), undefined, listOfHeight(600));
      // In a display:none tab every row measures 0; that says nothing about
      // its size.
      expect(
        options.measureElement(attachedRow(0, 0), undefined, listOfHeight(0)),
      ).toBe(300);
      expect(
        options.measureElement(attachedRow(1, 0), undefined, listOfHeight(0)),
      ).toBe(100);
      expect(options.estimateSize(2)).toBe(300);
    });

    it("drops the measurements when the thread changes", () => {
      renderMessageView({
        isPinnedToBottom: false,
        initialMessages: [message("thread-a-first"), message("a-2")],
      });
      virtualizer().options.measureElement(
        measuredRow(0, 300),
        undefined,
        virtualizer(),
      );
      expect(virtualizer().options.estimateSize(1)).toBe(300);

      act(() => {
        setMessages!([message("thread-b-first"), message("b-2")]);
      });

      // A different thread's rows say nothing about this one's.
      expect(virtualizer().options.estimateSize(1)).toBe(100);
    });

    it("keeps the measurements while the same thread grows", () => {
      renderMessageView({
        isPinnedToBottom: false,
        initialMessages: [message("thread-a-first")],
      });
      virtualizer().options.measureElement(
        measuredRow(0, 300),
        undefined,
        virtualizer(),
      );

      act(() => {
        setMessages!([message("thread-a-first"), message("a-2")]);
      });

      expect(virtualizer().options.estimateSize(1)).toBe(300);
    });
  });

  describe("scrolling up into rows not measured yet", () => {
    /**
     * A 300-message list in a 600 px viewport, scrolled up to `readingRow` and read
     * 25 px into it. Rows mounted before the reader scrolls (the newest ones)
     * measure exactly their 100 px estimate.
     */
    async function withListReadAt(
      readingRow: number,
      run: (list: {
        container: HTMLDivElement;
        scrollTo: ReturnType<typeof vi.fn>;
        /** Where a row is drawn, relative to the top of the viewport. */
        onScreen: (index: number) => number;
        /** Report rows to the virtualizer as its ResizeObserver does. */
        measure: (rows: ReadonlyArray<readonly [number, number]>) => void;
        /** The reader scrolls by `by` px (negative: up). */
        userScroll: (by: number) => void;
        /** The viewport changes width, as its ResizeObserver reports it. */
        resize: (width: number) => void;
        idle: () => Promise<void>;
        /** Run one animation frame. */
        frame: () => void;
      }) => Promise<void> | void,
      options: {
        reader?: ScrollPinnedReader;
        /** A row's height at the viewport's width (100 px by default). */
        rowHeight?: (width: number) => number;
      } = {},
    ) {
      let width = 600;
      const container = document.createElement("div");
      Object.defineProperties(container, {
        clientWidth: { get: () => width },
        clientHeight: { value: 600 },
        // The virtualizer reads the viewport size from these.
        offsetWidth: { get: () => width },
        offsetHeight: { value: 600 },
        // What the browser scrolls through: the spacer the rows are drawn in.
        scrollHeight: {
          get: () => {
            const spacer =
              document.querySelector("[data-index]")?.parentElement
                ?.parentElement;
            return spacer?.style.height
              ? parseFloat(spacer.style.height)
              : virtualizer().getTotalSize();
          },
        },
      });
      const viewportObservers = new Set<ResizeObserverCallback>();
      const originalObserver = globalThis.ResizeObserver;
      globalThis.ResizeObserver = class {
        callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe(target: Element) {
          if (target === container) viewportObservers.add(this.callback);
        }
        unobserve(target: Element) {
          if (target === container) viewportObservers.delete(this.callback);
        }
        disconnect() {
          viewportObservers.delete(this.callback);
        }
      } as typeof ResizeObserver;
      container.getBoundingClientRect = () =>
        ({ top: 0, left: 0, width: 600, height: 600 }) as DOMRect;
      // A write lands within the scroll range, as the browser keeps it.
      const scrollTo = vi.fn(({ top }: ScrollToOptions) => {
        container.scrollTop = Math.min(
          Math.max(0, top ?? 0),
          container.scrollHeight - container.clientHeight,
        );
        container.dispatchEvent(new Event("scroll"));
      });
      container.scrollTo = scrollTo as unknown as typeof container.scrollTo;
      const rect = vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          const isRow = this.hasAttribute("data-index");
          const height = isRow ? (options.rowHeight?.(width) ?? 100) : 0;
          // Where it is painted: its own transform and the held offset's.
          const top = isRow
            ? translateY(this) +
              translateY(this.parentElement) -
              container.scrollTop
            : 0;
          return { width: 600, height, top, bottom: top + height } as DOMRect;
        });
      // Frames run only when a test asks: the scroll to the newest message on
      // mount would otherwise keep reconciling and take the list back down.
      const frames = new Map<number, FrameRequestCallback>();
      let nextFrame = 0;
      const requestFrame = vi
        .spyOn(window, "requestAnimationFrame")
        .mockImplementation((callback) => {
          frames.set(++nextFrame, callback);
          return nextFrame;
        });
      const cancelFrame = vi
        .spyOn(window, "cancelAnimationFrame")
        .mockImplementation((id) => {
          frames.delete(id);
        });
      const idle = () =>
        act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 400));
        });
      const onScreen = (index: number) => {
        const row = document.querySelector<HTMLElement>(
          `[data-index="${index}"]`,
        );
        if (!row) throw new Error(`row ${index} is not drawn`);
        return (
          translateY(row) + translateY(row.parentElement) - container.scrollTop
        );
      };
      try {
        renderWithCopilotKit({
          children: (
            <ScrollElementContext.Provider value={container}>
              <Harness
                isPinnedToBottom={false}
                reader={options.reader}
                initialMessages={Array.from({ length: 300 }, (_, index) =>
                  message(`m-${index}`),
                )}
              />
            </ScrollElementContext.Provider>
          ),
        });
        frames.clear();
        // The reader scrolls up to `readingRow`. Rows mounted during a scroll are
        // not measured on mount; they keep the height they were laid out
        // with until the ResizeObserver reports them.
        act(() => {
          container.scrollTop =
            virtualizer().measurementsCache[readingRow]!.start + 25;
          container.dispatchEvent(new Event("scroll"));
        });
        await run({
          container,
          scrollTo,
          onScreen,
          measure: (rows) =>
            act(() => {
              for (const [index, height] of rows) {
                const instance = virtualizer();
                const drawn = document.querySelector(`[data-index="${index}"]`)
                  ? onScreen(index)
                  : undefined;
                // A drawn row has been placed by the virtualizer (its
                // transform); its painted position is then what counts.
                const element = {
                  isConnected: true,
                  dataset: { index: String(index) },
                  style: { transform: drawn === undefined ? "" : "placed" },
                  getBoundingClientRect: () =>
                    ({
                      height,
                      top: drawn,
                      bottom: drawn === undefined ? undefined : drawn + height,
                    }) as DOMRect,
                } as unknown as Element;
                instance.resizeItem(
                  index,
                  instance.options.measureElement(element, undefined, instance),
                );
              }
            }),
          userScroll: (by) =>
            act(() => {
              container.scrollTop += by;
              container.dispatchEvent(new Event("scroll"));
            }),
          resize: (nextWidth) =>
            act(() => {
              width = nextWidth;
              for (const callback of viewportObservers) {
                callback(
                  [
                    {
                      target: container,
                      borderBoxSize: [{ inlineSize: width, blockSize: 600 }],
                    },
                  ] as unknown as ResizeObserverEntry[],
                  {} as ResizeObserver,
                );
              }
            }),
          idle,
          frame: () =>
            act(() => {
              const pending = [...frames.values()];
              frames.clear();
              pending.forEach((callback) => callback(performance.now()));
              // A write fires its scroll event before the next frame.
              container.dispatchEvent(new Event("scroll"));
            }),
        });
      } finally {
        // TanStack's scroll-end debounce can notify after its listener is removed.
        await idle();
        cleanup();
        rect.mockRestore();
        requestFrame.mockRestore();
        cancelFrame.mockRestore();
        globalThis.ResizeObserver = originalObserver;
      }
    }

    // Two rows that render nothing and a short one, reported top first. Each
    // measurement changes the estimate for rows not measured yet; rows
    // 191–199 were already laid out, and a new estimate for them would move
    // everything below, which no scroll correction covers.
    const rowsAboveTheReader = [
      [190, 0],
      [191, 0],
      [192, 36],
    ] as const;

    it("keeps the reading row still while the reader scrolls", async () => {
      await withListReadAt(200, ({ scrollTo, onScreen, measure }) => {
        expect(onScreen(200)).toBe(-25);
        expect(virtualizer().itemSizeCache.has(191)).toBe(false);
        scrollTo.mockClear();

        measure(rowsAboveTheReader);

        expect(onScreen(200)).toBe(-25);
        // Safari drops a scrollTop written during a trackpad scroll, or
        // applies it a frame late: nothing is written until it stops.
        expect(scrollTo).not.toHaveBeenCalled();
      });
    });

    it("holds a row drawn above the viewport that the virtualizer still places lower", async () => {
      await withListReadAt(200, ({ onScreen, measure }) => {
        // Within one batch the virtualizer's offset for row 199 lags behind
        // the list offset, which already moved by the 500 px held for rows
        // 194–198: row 199 would look inside the viewport. It is drawn above.
        expect(onScreen(199)).toBeLessThan(0);

        measure([
          [194, 0],
          [195, 0],
          [196, 0],
          [197, 0],
          [198, 0],
          [199, 0],
        ]);

        expect(onScreen(200)).toBe(-25);
      });
    });

    it("settles the held correction a few pixels per frame once scrolling stops", async () => {
      await withListReadAt(
        200,
        async ({ container, onScreen, measure, idle, frame }) => {
          const before = container.scrollTop;
          measure(rowsAboveTheReader);

          await idle();
          // Settling waits for a frame, after that frame's input.
          expect(container.scrollTop).toBe(before);

          let previous = container.scrollTop;
          for (let k = 0; k < 80; k++) {
            frame();
            expect(
              Math.abs(container.scrollTop - previous),
            ).toBeLessThanOrEqual(4);
            expect(onScreen(200)).toBe(-25);
            previous = container.scrollTop;
          }

          // 100 + 100 + 64 px less above the reader, now in scrollTop.
          expect(container.scrollTop).toBe(before - 264);
          const row =
            document.querySelector<HTMLElement>('[data-index="200"]')!;
          expect(translateY(row.parentElement)).toBe(0);
        },
      );
    });

    it("stops settling when the reader scrolls again", async () => {
      await withListReadAt(
        200,
        async ({ container, onScreen, measure, userScroll, idle, frame }) => {
          measure(rowsAboveTheReader);
          await idle();
          frame();
          frame();
          const settled = container.scrollTop;

          userScroll(-10);
          frame();
          frame();

          // Only the reader moved it; the rest of the correction stays held.
          expect(container.scrollTop).toBe(settled - 10);
          expect(onScreen(200)).toBe(-15);
        },
      );
    });

    it("corrects the scroll position at once when the reader is not scrolling", async () => {
      await withListReadAt(
        200,
        async ({ scrollTo, onScreen, measure, idle }) => {
          await idle();
          scrollTo.mockClear();

          measure(rowsAboveTheReader);

          expect(onScreen(200)).toBe(-25);
          expect(scrollTo).toHaveBeenCalled();
        },
      );
    });

    it("holds a correction that arrives while an earlier one is still settling", async () => {
      await withListReadAt(
        293,
        async ({ scrollTo, onScreen, measure, idle }) => {
          // 264 px less above the reader, held while scrolling.
          measure([
            [289, 0],
            [290, 0],
            [291, 36],
          ]);
          // Scrolling has stopped; the held correction has not settled yet.
          await idle();
          scrollTo.mockClear();

          // A row above grows by 200 px. Written now, as list offset minus the
          // held offset, the target lies past the end of the element's
          // current scroll range and the browser cuts the write short.
          measure([[292, 300]]);

          expect(onScreen(293)).toBe(-25);
          expect(scrollTo).not.toHaveBeenCalled();
        },
      );
    });

    it("stops the first row at the top of the viewport when the reader reaches it", async () => {
      await withListReadAt(
        200,
        ({ container, onScreen, measure, userScroll }) => {
          // 264 px less above the reader than estimated, held while scrolling.
          measure(rowsAboveTheReader);

          // Scrolled up to where 100 px of the list are left above the
          // viewport, but the held offset says 264 px less content: the first
          // row would be drawn 164 px down, below a blank band.
          userScroll(100 - container.scrollTop);
          expect(onScreen(0)).toBe(0);

          // Scrolling on toward the top keeps it there, as at a scroll boundary.
          userScroll(-60);
          expect(onScreen(0)).toBe(0);
          userScroll(-40);
          expect(container.scrollTop).toBe(0);
          expect(onScreen(0)).toBe(0);
        },
      );
    });

    it("does not leave the viewport blank after scrolling to the top in one go", async () => {
      await withListReadAt(
        200,
        ({ container, onScreen, measure, userScroll }) => {
          // Ten rows above the reader render nothing: 1,000 px held.
          measure(Array.from({ length: 10 }, (_, k) => [190 + k, 0] as const));

          userScroll(-container.scrollTop);

          expect(onScreen(0)).toBe(0);
        },
      );
    });

    it("never holds a correction past the top of the list", async () => {
      await withListReadAt(2, ({ onScreen, measure }) => {
        expect(onScreen(3)).toBe(75);

        // The rows above the reader render nothing, row 2 included, which
        // reaches 75 px into the viewport: there is not enough content left
        // above row 3 to keep it where it was.
        measure([
          [0, 0],
          [1, 0],
          [2, 0],
        ]);

        expect(onScreen(0)).toBe(0);
        expect(onScreen(3)).toBe(0);
      });
    });

    it("keeps the reading row when the width changes while a correction is held near the bottom", async () => {
      await withListReadAt(290, ({ onScreen, measure, resize, frame }) => {
        // Rows above the reader turn out 600 px taller, held while scrolling.
        // The list can now scroll 600 px further than the element it is drawn
        // in until the correction settles.
        measure([
          [287, 300],
          [288, 300],
          [289, 300],
        ]);
        expect(onScreen(290)).toBe(-25);

        resize(500);
        frame();

        expect(onScreen(290)).toBe(-25);
      });
    });

    describe("layout in the same frame", () => {
      it("places the rows and sizes the spacer in the callback that measured a row", async () => {
        await withListReadAt(200, async ({ idle, onScreen }) => {
          await idle();
          const instance = virtualizer();
          const spacer =
            document.querySelector<HTMLElement>('[data-index="200"]')!
              .parentElement!.parentElement!;
          const before = onScreen(205);

          // Outside act(): no React render runs between the measurement and
          // the reads below, as none runs before the browser paints.
          instance.resizeItem(203, 400);

          expect(onScreen(205)).toBe(before + 300);
          expect(parseFloat(spacer.style.height)).toBe(instance.getTotalSize());
        });
      });

      it("tells use-stick-to-bottom about the scroll positions it writes", async () => {
        const markOwnScroll = vi.fn();
        await withListReadAt(
          200,
          async ({ container, scrollTo, measure, idle }) => {
            await idle();
            markOwnScroll.mockClear();
            scrollTo.mockClear();

            measure(rowsAboveTheReader);

            expect(scrollTo).toHaveBeenCalled();
            expect(markOwnScroll).toHaveBeenLastCalledWith(container.scrollTop);
          },
          { reader: { isPinned: () => false, markOwnScroll } },
        );
      });
    });

    describe("a resize or a rewrap keeps the reader's place", () => {
      it("keeps the bottom through a width change while the view follows it", async () => {
        await withListReadAt(
          290,
          ({ container, resize, frame }) => {
            act(() => {
              container.scrollTop = container.scrollHeight - 1 - 600;
              container.dispatchEvent(new Event("scroll"));
            });
            const before = container.scrollHeight;

            // Narrower, every mounted row re-wraps to twice its height.
            resize(300);

            // Re-measured and at the bottom (where use-stick-to-bottom pins)
            // before any frame, and still after it.
            expect(container.scrollHeight).toBeGreaterThan(before);
            expect(container.scrollTop).toBe(container.scrollHeight - 1 - 600);
            frame();
            expect(container.scrollTop).toBe(container.scrollHeight - 1 - 600);
          },
          {
            reader: { isPinned: () => true, markOwnScroll: () => {} },
            rowHeight: (width) => (width < 400 ? 200 : 100),
          },
        );
      });

      it("keeps the row in view still when a row above it changes height", async () => {
        await withListReadAt(200, async ({ onScreen, measure, idle }) => {
          await idle();

          measure([[192, 36]]);

          expect(onScreen(200)).toBe(-25);
        });
      });

      it("lets the reader's own scroll win over a content anchor", async () => {
        await withListReadAt(200, async ({ container, measure, idle }) => {
          await idle();
          // A row above changes height: the view is anchored, and the
          // anchor stays until the next frame (frames run only on request).
          measure([[192, 36]]);
          const anchored = container.scrollTop;

          // Trackpad momentum moves the view, with no input event.
          act(() => {
            container.scrollTop = anchored - 50;
            container.dispatchEvent(new Event("scroll"));
          });
          // Another change in the same frame.
          act(() => virtualizer().resizeItem(250, 150));

          expect(container.scrollTop).toBe(anchored - 50);
        });
      });
    });

    describe("seeking with the scrollbar", () => {
      it("shows placeholders for rows mounted while the scrollbar is held, then their content once the view rests", async () => {
        await withListReadAt(200, async ({ container, userScroll, idle }) => {
          await idle();
          // A press on the scrollbar, right of the 600 px content box.
          act(() => {
            container.dispatchEvent(
              new MouseEvent("pointerdown", { button: 0, clientX: 610 }),
            );
          });

          userScroll(-5000);

          expect(placeholders().length).toBeGreaterThan(0);
          for (const row of placeholders())
            expect(row.childElementCount).toBe(0);

          act(() => {
            window.dispatchEvent(new MouseEvent("pointerup"));
          });
          await idle();

          expect(placeholders().length).toBe(0);
        });
      });

      it("renders rows scrolled to with the wheel or keys at once", async () => {
        await withListReadAt(200, async ({ userScroll, idle }) => {
          await idle();

          userScroll(-5000);

          expect(placeholders().length).toBe(0);
        });
      });

      it("measures a placeholder at the size its row is placed with", () => {
        renderMessageView({
          isPinnedToBottom: false,
          initialMessages: [message("a"), message("b")],
        });
        const instance = virtualizer();
        Object.assign(instance, {
          measurementsCache: [
            { index: 0, key: "a", start: 0, end: 240, size: 240 },
          ],
        });
        const placeholder = {
          isConnected: true,
          dataset: { index: "0" },
          hasAttribute: (name: string) =>
            name === "data-copilotkit-placeholder",
          getBoundingClientRect: () => ({ height: 36 }) as DOMRect,
        } as unknown as Element;

        expect(
          instance.options.measureElement(placeholder, undefined, instance),
        ).toBe(240);
      });
    });

    describe("the bottom while the view follows it", () => {
      it("is kept in the same callback when a row outside the live turn changes height", async () => {
        await withListReadAt(
          290,
          async ({ container, measure, idle }) => {
            act(() => {
              container.scrollTop = container.scrollHeight - 1 - 600;
              container.dispatchEvent(new Event("scroll"));
            });
            await idle();
            const before = container.scrollHeight;

            // A row in view, not new content (no run is going), measured
            // taller than its estimate.
            measure([[296, 300]]);

            expect(container.scrollHeight).toBe(before + 200);
            expect(container.scrollTop).toBe(container.scrollHeight - 1 - 600);
          },
          { reader: { isPinned: () => true, markOwnScroll: () => {} } },
        );
      });
    });
  });

  describe("one row tree", () => {
    it("keeps the mounted messages when a conversation crosses the virtualization threshold", () => {
      const container = document.createElement("div");
      Object.defineProperties(container, {
        clientWidth: { value: 600 },
        clientHeight: { value: 600 },
        offsetWidth: { value: 600 },
        offsetHeight: { value: 600 },
        scrollHeight: { value: 5100 },
      });
      container.getBoundingClientRect = () =>
        ({ top: 0, width: 600, height: 600 }) as DOMRect;
      const rect = vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          const height = this.hasAttribute("data-scroll-anchor") ? 100 : 0;
          return { width: 600, height, top: 0, bottom: height } as DOMRect;
        });
      const messages = (count: number) =>
        Array.from({ length: count }, (_, index) => message(`m-${index}`));
      const firstRowSelector = '[data-scroll-anchor="copilotkit-message:m-0"]';
      try {
        renderWithCopilotKit({
          children: (
            <ScrollElementContext.Provider value={container}>
              <Harness
                isPinnedToBottom={false}
                initialMessages={messages(50)}
              />
            </ScrollElementContext.Provider>
          ),
        });
        const plain = document.querySelector<HTMLElement>(firstRowSelector);
        expect(plain).not.toBeNull();
        expect(plain!.hasAttribute("data-index")).toBe(false);

        act(() => setMessages!(messages(51)));

        // The same element, now a virtual row: nothing remounted.
        const virtual = document.querySelector<HTMLElement>(firstRowSelector);
        expect(virtual).toBe(plain);
        expect(virtual!.hasAttribute("data-index")).toBe(true);
      } finally {
        rect.mockRestore();
      }
    });
  });

  describe("the pin as it is now", () => {
    it("is read from the scroll view, not from the last render", () => {
      let pinned = true;
      renderMessageView({
        isPinnedToBottom: true,
        reader: { isPinned: () => pinned, markOwnScroll: () => {} },
      });
      const shouldAdjust =
        virtualizer().shouldAdjustScrollPositionOnItemSizeChange!;
      expect(shouldAdjust(itemAt(100), 40, scrolledTo(800))).toBe(false);

      // A wheel-up released the pin synchronously; the list has not
      // re-rendered since, and a row measured now is already unpinned.
      pinned = false;
      expect(shouldAdjust(itemAt(100), 40, scrolledTo(800))).toBe(true);
    });
  });
});
