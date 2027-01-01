import { notificationTestId } from "./notification-fixture.js";
vi.mock("../lib/notification-loader.js", async () => {
  const { fetchNotificationFixture } =
    await import("./notification-fixture.js");
  return { loadNotificationFeed: fetchNotificationFixture };
});
import {
  CpkThreadInspector,
  configureWebInspectorElement,
  WebInspectorElement,
  ɵbuildCapabilityRows,
  ɵCpkThreadDetails,
} from "../index.js";
import type { ThreadDebuggerProvider } from "../index.js";
import {
  CopilotKitCore,
  CopilotKitCoreRuntimeConnectionStatus,
} from "@copilotkit/core";
import type { CopilotKitCoreSubscriber } from "@copilotkit/core";
import type { Memory } from "@copilotkit/core";
import type { AbstractAgent, AgentSubscriber } from "@ag-ui/client";
import type { InspectorOpenSource } from "../lib/telemetry.js";
import type { InspectorLearningSnapshotV1 } from "@copilotkit/shared";
import { describe, it, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "lit";

// --- Types for accessing LitElement-private reactive properties ---
// WebInspectorElement stores these as private Lit reactive properties.
// There's no public API to read them, so the cast is unavoidable in tests.

type InspectorInternals = {
  flattenedEvents: Array<{ type: string }>;
  agentMessages: Map<string, Array<{ contentText?: string }>>;
  agentStates: Map<string, unknown>;
  cachedTools: Array<{ name: string }>;
};

type InspectorThreadViewInternals = {
  isOpen: boolean;
  selectedMenu: "ag-ui-events" | "threads";
  selectedThreadId: string | null;
  _threads: Array<{
    id: string;
    name?: string | null;
    agentId: string;
    updatedAt?: string | null;
  }>;
  _threadsByAgent: Map<
    string,
    Array<{
      id: string;
      name?: string | null;
      agentId: string;
      updatedAt?: string | null;
    }>
  >;
};

type InspectorContextInternals = {
  contextStore: Record<string, { description?: string; value: unknown }>;
  copyContextValue: (value: unknown, id: string) => Promise<void>;
  persistState: () => void;
};

// --- Mock agent factory ---

type MockAgentExtras = Partial<{
  messages: unknown;
  state: unknown;
  toolHandlers: Record<string, unknown>;
  toolRenderers: Record<string, unknown>;
}>;

type MockAgentController = {
  // Each subscriber method has a different parameter shape — TypeScript
  // can't narrow a dynamic key lookup, so the internal cast is unavoidable.
  emit: (key: keyof AgentSubscriber, payload: unknown) => void;
  /** Simulate AbstractAgent.setState(): mutate the mock's state and notify subscribers. */
  simulateSetState: (newState: Record<string, unknown>) => void;
};

function createMockAgent(
  agentId: string,
  extras: MockAgentExtras = {},
): { agent: AbstractAgent; controller: MockAgentController } {
  const subscribers = new Set<AgentSubscriber>();

  const agentObj = {
    agentId,
    ...extras,
    subscribe(subscriber: AgentSubscriber) {
      subscribers.add(subscriber);
      return {
        unsubscribe: () => subscribers.delete(subscriber),
      };
    },
  };

  const emit = (key: keyof AgentSubscriber, payload: unknown) => {
    subscribers.forEach((subscriber) => {
      const handler = subscriber[key];
      if (handler) {
        (handler as (arg: unknown) => void)(payload);
      }
    });
  };

  const simulateSetState = (newState: Record<string, unknown>) => {
    agentObj.state = newState;
    emit("onStateChanged", {
      state: newState,
      messages: agentObj.messages ?? [],
      agent: agentObj,
    });
  };

  // AbstractAgent is an abstract class — our plain-object mock satisfies
  // the subset the inspector uses but can't extend the class.
  return {
    agent: agentObj as unknown as AbstractAgent,
    controller: { emit, simulateSetState },
  };
}

// --- Mock core factory ---

// --- Minimal no-op memory store stub ---
// The inspector calls core.getMemoryStore() lazily, on first Memories-tab
// activation (NOT on attach). All mock cores still expose this method so that
// tests which do activate the tab don't hit a TypeError. The stub below seeds
// the store with empty memories and available=true, which is the right default
// for tests that don't exercise the memory feature.

type MockMemoryStoreState = {
  memories: never[];
  isLoading: boolean;
  isMutating: boolean;
  error: null;
  context: null;
  sessionId: number;
  available: boolean;
  realtimeStatus: "connecting" | "connected" | "degraded" | "unavailable";
};

function createNoopMemoryStore() {
  const state: MockMemoryStoreState = {
    memories: [],
    isLoading: false,
    isMutating: false,
    error: null,
    context: null,
    sessionId: 0,
    available: true,
    realtimeStatus: "connecting",
  };
  return {
    getState: () => state,
    select: <T>(selector: (s: MockMemoryStoreState) => T) => ({
      subscribe: (cb: (v: T) => void) => {
        cb(selector(state));
        return { unsubscribe: () => undefined };
      },
    }),
  };
}

type MockCore = {
  agents: Record<string, AbstractAgent>;
  context: Record<string, unknown>;
  properties: Record<string, unknown>;
  runtimeConnectionStatus: CopilotKitCoreRuntimeConnectionStatus;
  subscribe: (subscriber: CopilotKitCoreSubscriber) => {
    unsubscribe: () => void;
  };
  getThreadStores: () => Record<string, never>;
  getThreadStore: (agentId: string) => undefined;
  getMemoryStore: () => ReturnType<typeof createNoopMemoryStore>;
};

function createMockCore(initialAgents: Record<string, AbstractAgent> = {}) {
  const subscribers = new Set<CopilotKitCoreSubscriber>();
  const core: MockCore = {
    agents: initialAgents,
    context: {},
    properties: {},
    runtimeConnectionStatus: CopilotKitCoreRuntimeConnectionStatus.Connected,
    subscribe(subscriber: CopilotKitCoreSubscriber) {
      subscribers.add(subscriber);
      return { unsubscribe: () => subscribers.delete(subscriber) };
    },
    getThreadStores() {
      return {};
    },
    getThreadStore(_agentId: string) {
      return undefined;
    },
    getMemoryStore() {
      return createNoopMemoryStore();
    },
  };

  return {
    core,
    emitAgentsChanged(nextAgents = core.agents) {
      core.agents = nextAgents;
      // CopilotKitCore is a full class — our mock only covers what the
      // inspector reads, so this cast is unavoidable.
      subscribers.forEach((subscriber) =>
        subscriber.onAgentsChanged?.({
          copilotkit: core as unknown as CopilotKitCore,
          agents: core.agents,
        }),
      );
    },
    emitContextChanged(nextContext: Record<string, unknown>) {
      core.context = nextContext;
      subscribers.forEach((subscriber) =>
        subscriber.onContextChanged?.({
          copilotkit: core as unknown as CopilotKitCore,
          context: core.context as unknown as Readonly<
            Record<string, { value: string; description: string }>
          >,
        }),
      );
    },
  };
}

// --- Test helpers ---

/** Create inspector, attach to DOM, wire up mock core. */
function createInspectorWithCore(core: MockCore) {
  const inspector = new WebInspectorElement();
  document.body.appendChild(inspector);
  // WebInspectorElement["core"] is a CopilotKitCore instance — our MockCore
  // only implements the subset exercised by these tests.
  inspector.core = core as unknown as WebInspectorElement["core"];
  return inspector;
}

/** Access private Lit reactive properties on the inspector. */
function getInternals(inspector: WebInspectorElement) {
  return inspector as unknown as InspectorInternals;
}

/** Access context-related private properties on the inspector. */
function getContextInternals(inspector: WebInspectorElement) {
  return inspector as unknown as InspectorContextInternals;
}

type TelemetryPost = { event: string; properties: Record<string, unknown> };

/** Decode the `oss.inspector.*` payloads a stubbed fetch received. */
function telemetryPostsFrom(fetchMock: {
  mock: { calls: unknown[][] };
}): TelemetryPost[] {
  return fetchMock.mock.calls
    .filter(
      (call) =>
        String(call[0]) === "https://telemetry.copilotkit.ai/ingest" &&
        (call[1] as RequestInit | undefined)?.method === "POST",
    )
    .map(
      (call) =>
        JSON.parse(
          ((call[1] as RequestInit | undefined)?.body as string) ?? "{}",
        ) as TelemetryPost,
    );
}

// --- Tests ---

describe("WebInspectorElement", () => {
  let mockClipboard: { writeText: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    document.body.innerHTML = "";

    const store: Record<string, string> = {};
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => {
        store[key] = value;
      },
      removeItem: (key: string) => {
        delete store[key];
      },
      clear: () => {
        for (const key of Object.keys(store)) delete store[key];
      },
      get length() {
        return Object.keys(store).length;
      },
      key: (index: number) => Object.keys(store)[index] ?? null,
    });

    mockClipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
    // navigator.clipboard is readonly in DOM types — assigning
    // the mock requires a cast in jsdom-style test environments.
    (navigator as unknown as { clipboard: typeof mockClipboard }).clipboard =
      mockClipboard;
  });

  afterEach(() => {
    vi.clearAllTimers();
  });

  it("binds a host core before the real custom element connects", () => {
    const { core } = createMockCore();
    const inspector = new WebInspectorElement();

    configureWebInspectorElement(inspector, core as unknown as CopilotKitCore);
    document.body.appendChild(inspector);

    expect(inspector.autoAttachCore).toBe(false);
    expect(inspector.core).toBe(core);
  });

  it("records agent events and syncs state/messages/tools", async () => {
    const { agent, controller } = createMockAgent("alpha", {
      messages: [{ id: "m1", role: "user", content: "hi there" }],
      state: { foo: "bar" },
      toolHandlers: {
        greet: { description: "hello", parameters: { type: "object" } },
      },
    });
    const { core, emitAgentsChanged } = createMockCore({ alpha: agent });
    const inspector = createInspectorWithCore(core);

    emitAgentsChanged();
    await inspector.updateComplete;

    controller.emit("onRunStartedEvent", { event: { id: "run-1" } });
    controller.emit("onMessagesSnapshotEvent", { event: { id: "msg-1" } });
    await inspector.updateComplete;

    const internals = getInternals(inspector);

    expect(
      internals.flattenedEvents.some((evt) => evt.type === "RUN_STARTED"),
    ).toBe(true);
    expect(
      internals.flattenedEvents.some((evt) => evt.type === "MESSAGES_SNAPSHOT"),
    ).toBe(true);
    expect(internals.agentMessages.get("alpha")?.[0]?.contentText).toContain(
      "hi there",
    );
    expect(internals.agentStates.get("alpha")).toBeDefined();
    expect(internals.cachedTools.some((tool) => tool.name === "greet")).toBe(
      true,
    );
  });

  it("renders Agent tab message text without template indent", async () => {
    const { agent } = createMockAgent("alpha", {
      messages: [{ id: "m1", role: "user", content: "test" }],
    });
    const { core, emitAgentsChanged } = createMockCore({ alpha: agent });
    const inspector = createInspectorWithCore(core);

    emitAgentsChanged();
    await inspector.updateComplete;

    const internals = inspector as unknown as {
      isOpen: boolean;
      selectedMenu: string;
      selectedContext: string;
    };
    internals.isOpen = true;
    internals.selectedMenu = "agents";
    internals.selectedContext = "alpha";
    inspector.requestUpdate();
    await inspector.updateComplete;

    const content = inspector.shadowRoot?.querySelector(
      ".cpk-agent-view .whitespace-pre-wrap",
    );
    expect(content?.textContent).toBe("test");
  });

  it("records step lifecycle events", async () => {
    const { agent, controller } = createMockAgent("alpha");
    const { core, emitAgentsChanged } = createMockCore({ alpha: agent });
    const inspector = createInspectorWithCore(core);

    emitAgentsChanged();
    await inspector.updateComplete;

    controller.emit("onStepStartedEvent", {
      event: { stepName: "test-step" },
    });
    controller.emit("onStepFinishedEvent", {
      event: { stepName: "test-step" },
    });
    await inspector.updateComplete;

    const internals = getInternals(inspector);

    expect(internals.flattenedEvents.map((event) => event.type)).toEqual([
      "STEP_FINISHED",
      "STEP_STARTED",
    ]);
  });

  it("opens the requested message's thread", async () => {
    const { agent } = createMockAgent("alpha");
    const { core, emitAgentsChanged } = createMockCore({ alpha: agent });
    const inspector = createInspectorWithCore(core);

    emitAgentsChanged();
    await inspector.updateComplete;

    inspector.openInspector("message_toolbar", {
      threadId: "thread-1",
      agentId: "alpha",
      messageId: "assistant-message-1",
    });
    await inspector.updateComplete;

    const focusInternals = inspector as unknown as {
      isOpen: boolean;
      selectedMenu: string;
      selectedContext: string;
      selectedThreadId: string | null;
      focusedThreadMessageId: string | null;
      threadFocusRequestId: number;
    };

    expect(focusInternals.isOpen).toBe(true);
    expect(focusInternals.selectedMenu).toBe("threads");
    expect(focusInternals.selectedContext).toBe("alpha");
    expect(focusInternals.selectedThreadId).toBe("thread-1");
    expect(focusInternals.focusedThreadMessageId).toBe("assistant-message-1");
    expect(focusInternals.threadFocusRequestId).toBe(1);
  });

  it("normalizes context, persists state, and copies context values", async () => {
    const { core, emitContextChanged } = createMockCore();
    const inspector = createInspectorWithCore(core);

    emitContextChanged({
      ctxA: { value: { nested: true } },
      ctxB: { description: "Described", value: 5 },
    });
    await inspector.updateComplete;

    const contextInternals = getContextInternals(inspector);
    const ctxA = contextInternals.contextStore.ctxA!;
    const ctxB = contextInternals.contextStore.ctxB!;
    expect(ctxA.value).toMatchObject({ nested: true });
    expect(ctxB.description).toBe("Described");

    await contextInternals.copyContextValue({ nested: true }, "ctxA");
    expect(mockClipboard.writeText).toHaveBeenCalledTimes(1);

    contextInternals.persistState();
    expect(localStorage.getItem("cpk:inspector:state")).toBeTruthy();
  });

  it("syncs agent state on direct setState (onStateChanged without pipeline events)", async () => {
    // Simulates a selfManagedAgent where agent.setState() is called directly
    // from UI code, bypassing the AG-UI event pipeline. Before the fix,
    // only pipeline event handlers (onStateSnapshotEvent, onStateDeltaEvent)
    // updated the inspector — onStateChanged was not subscribed to, so
    // direct setState() left the inspector stale.
    const { agent, controller } = createMockAgent("counter", {
      state: { counter: 0 },
    });
    const { core, emitAgentsChanged } = createMockCore({ counter: agent });
    const inspector = createInspectorWithCore(core);

    emitAgentsChanged();
    await inspector.updateComplete;

    const internals = getInternals(inspector);

    // Initial state should be captured on subscription
    expect(internals.agentStates.get("counter")).toEqual({ counter: 0 });

    // Simulate agent.setState({ counter: 1 })
    controller.simulateSetState({ counter: 1 });
    await inspector.updateComplete;
    expect(internals.agentStates.get("counter")).toEqual({ counter: 1 });

    // Simulate a second setState to verify repeated updates propagate
    controller.simulateSetState({ counter: 5 });
    await inspector.updateComplete;
    expect(internals.agentStates.get("counter")).toEqual({ counter: 5 });
  });

  describe("small viewports", () => {
    const setViewport = (width: number, height: number) => {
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
    };
    const initialViewport = {
      width: window.innerWidth,
      height: window.innerHeight,
    };
    afterEach(() => setViewport(initialViewport.width, initialViewport.height));

    const openWindow = async () => {
      const { core } = createMockCore();
      const inspector = new WebInspectorElement();
      inspector.core = core as unknown as CopilotKitCore;
      document.body.appendChild(inspector);
      await inspector.updateComplete;
      inspector.openInspector("floating_button");
      await inspector.updateComplete;
      return inspector.shadowRoot!.querySelector<HTMLElement>(
        ".inspector-window",
      )!;
    };

    it("zooms the window down so the desktop layout fits the screen", async () => {
      setViewport(768, 600);
      const inspectorWindow = await openWindow();

      // On screen: 736x568, the viewport minus its margins, at 0.8 zoom.
      expect(inspectorWindow.style.zoom).toBe("0.8");
      expect(inspectorWindow.style.width).toBe("920px");
      expect(inspectorWindow.style.height).toBe("710px");
    });

    it("keeps the full-size window when the screen can hold it", async () => {
      setViewport(1440, 900);
      const inspectorWindow = await openWindow();

      expect(inspectorWindow.style.zoom).toBe("");
      expect(inspectorWindow.style.width).toBe("960px");
      expect(inspectorWindow.style.height).toBe("740px");
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// CpkThreadDetails — per-panel TemplateResult cache invariants
// ─────────────────────────────────────────────────────────────────────────
//
// The timeline / state / raw-events panels each cache the rendered
// TemplateResult by reference of the underlying data so tab switches don't
// re-iterate over hundreds of items. These tests pin down the cache-key
// contract: when the data reassigns, the cache MUST drop, and when the
// thread changes, ALL three caches MUST reset. A future edit that mutates
// the data in place (instead of reassigning) or forgets to null one of the
// caches in `updated()` would silently render stale content under a new
// thread, which is undetectable by manual QA on a single thread.

type ThreadDetailsInternals = {
  threadId: string | null;
  runtimeUrl: string;
  resolveHeaders: () =>
    | Record<string, string>
    | Promise<Record<string, string>>;
  headersGeneration: number;
  threadInspectionAvailable: boolean;
  liveMessageVersion: number;
  provider: ThreadDebuggerProvider | null;
  _fetchedMetadata: Record<string, unknown> | null;
  _conversation: Array<Record<string, unknown>>;
  agentEventsInput: Array<Record<string, unknown>>;
  _fetchedState: Record<string, unknown> | null;
  _fetchedEvents: Array<Record<string, unknown>> | null;
  _timelineItemsCache: {
    events: Array<Record<string, unknown>>;
    items: Array<Record<string, unknown>>;
  } | null;
  _expandedTools: Set<string>;
  _expandedMessages: Set<string>;
  _expandedTimelineDetails: Set<string>;
  _stateNotAvailable: boolean;
  _eventsNotAvailable: boolean;
  _loadingMessages: boolean;
  _loadingState: boolean;
  _loadingEvents: boolean;
  activeTimelineItems: Array<Record<string, unknown>>;
  _panelTplCache: Map<string, { key: readonly unknown[]; tpl: unknown }>;
  fetchMessages: (threadId: string) => Promise<void>;
  fetchEvents: (threadId: string) => Promise<void>;
  fetchState: (threadId: string) => Promise<void>;
  renderTimeline: () => unknown;
  renderConversation: () => unknown;
  renderState: () => unknown;
  renderEvents: () => unknown;
  timelineItemsFromEvents: (
    events: Array<Record<string, unknown>>,
  ) => Array<Record<string, unknown>>;
  mapMessages: (
    messages: Array<{
      id: string;
      role: string;
      content?: string | null;
      toolCallId?: string | null;
      toolCalls?: Array<{
        id: string;
        name: string;
        args: string;
      }>;
    }>,
  ) => Array<Record<string, unknown>>;
};

function createThreadDetails(): {
  el: ɵCpkThreadDetails;
  internals: ThreadDetailsInternals;
} {
  const el = new ɵCpkThreadDetails();
  document.body.appendChild(el);
  // Same cast pattern as `getInternals` above — there's no public surface
  // for the cache slots, so the test reaches through a typed view.
  const internals = el as unknown as ThreadDetailsInternals;
  return { el, internals };
}

function createThreadInspector(): {
  el: CpkThreadInspector;
  internals: ThreadDetailsInternals;
} {
  const el = new CpkThreadInspector();
  document.body.appendChild(el);
  const internals = el as unknown as ThreadDetailsInternals;
  return { el, internals };
}

async function flushProviderWork(el: CpkThreadInspector): Promise<void> {
  await Promise.resolve();
  await el.updateComplete;
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
/**
 * Drive the threadId-change `updated()` block once so its reset path runs
 * before a cache test seeds the state it intends to inspect.
 */
async function settleThread(
  el: ɵCpkThreadDetails,
  internals: ThreadDetailsInternals,
  threadId: string,
): Promise<void> {
  internals.threadId = threadId;
  await el.updateComplete;
}
describe("ɵCpkThreadDetails caching", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("threadId change drops template and timeline item caches", async () => {
    const { el, internals } = createThreadDetails();
    await settleThread(el, internals, "t1");

    // Hand-build cache entries for all three panels so we don't have to
    // drive every render path through the DOM. The presence of any entry
    // is what the assertion below checks for; what they hold is irrelevant.
    internals._panelTplCache.set("timeline", { key: [], tpl: "c" });
    internals._panelTplCache.set("state", { key: [], tpl: "s" });
    internals._panelTplCache.set("raw-events", { key: [], tpl: "e" });
    internals.agentEventsInput = [
      {
        type: "RUN_STARTED",
        timestamp: "2026-06-25T10:00:00.000Z",
        payload: {},
      },
    ];
    internals.renderTimeline();
    expect(internals._timelineItemsCache).not.toBeNull();

    // Switch to thread t2 — the threadId branch in `updated()` should
    // empty the cache map.
    internals.threadId = "t2";
    await el.updateComplete;

    expect(internals._panelTplCache.size).toBe(0);
    expect(internals._timelineItemsCache).toBeNull();
  });

  it("does not fetch messages, events, or state when threadInspectionAvailable is omitted", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    try {
      const { el, internals } = createThreadDetails();

      internals.runtimeUrl = "http://localhost:4000";
      internals.resolveHeaders = () => ({ Authorization: "Bearer test-token" });
      internals.threadId = "t1";
      await el.updateComplete;

      expect(internals.threadInspectionAvailable).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();

      await internals.fetchEvents("t1");
      await internals.fetchState("t1");

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("joins thread inspection URLs without double slashes when runtimeUrl has a trailing slash", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/messages")) {
          return new Response(JSON.stringify({ messages: [] }), {
            status: 200,
          });
        }
        if (url.endsWith("/events")) {
          return new Response(JSON.stringify({ events: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ state: null }), { status: 200 });
      });
    try {
      const { el, internals } = createThreadDetails();
      internals.runtimeUrl = "http://localhost:4000/api/";
      internals.threadInspectionAvailable = true;
      internals.threadId = "thread one";
      await el.updateComplete;
      fetchSpy.mockClear();

      await internals.fetchMessages("thread one");
      await internals.fetchEvents("thread one");
      await internals.fetchState("thread one");

      const requestedUrls = fetchSpy.mock.calls.map((call) => String(call[0]));
      expect(requestedUrls).toContain(
        "http://localhost:4000/api/threads/thread%20one/messages",
      );
      expect(requestedUrls).toContain(
        "http://localhost:4000/api/threads/thread%20one/events",
      );
      expect(requestedUrls).toContain(
        "http://localhost:4000/api/threads/thread%20one/state",
      );
      expect(
        requestedUrls.every(
          (url) => !url.includes("/api//threads/") && !url.includes("one//"),
        ),
      ).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("conversation cache invalidates when _conversation is reassigned", async () => {
    const { el, internals } = createThreadDetails();
    await settleThread(el, internals, "t1");

    internals._conversation = [
      { id: "m1", type: "user", content: "hi", createdAt: "" },
    ];

    const tplA = internals.renderConversation();
    expect(internals._panelTplCache.get("timeline-fallback")?.tpl).toBe(tplA);

    // Cache hit: same array reference, same expand sets — same TemplateResult.
    expect(internals.renderConversation()).toBe(tplA);

    // New array reference (the streaming refetch path always reassigns
    // via `this._conversation = this.mapMessages(...)` rather than
    // mutating in place — that contract is what this test pins).
    internals._conversation = [
      { id: "m1", type: "user", content: "hi", createdAt: "" },
      { id: "m2", type: "assistant", content: "hello", createdAt: "" },
    ];

    const tplB = internals.renderConversation();
    expect(tplB).not.toBe(tplA);
    expect(internals._panelTplCache.get("timeline-fallback")?.tpl).toBe(tplB);
  });

  it("conversation cache invalidates when expand state changes", async () => {
    // Regression guard: an earlier version keyed the cache only on
    // `_conversation`, so toggling a tool-call expand or a "Show more"
    // on a long message returned the pre-toggle template. The cache key
    // now includes both expand sets.
    const { el, internals } = createThreadDetails();
    await settleThread(el, internals, "t1");

    internals._conversation = [
      {
        id: "tc1",
        type: "tool_call",
        toolName: "doThing",
        toolCallId: "tc1",
        arguments: { x: 1 },
        result: null,
        createdAt: "",
      },
    ];

    const collapsed = internals.renderConversation();
    expect(internals.renderConversation()).toBe(collapsed);

    // Simulating `toggleToolExpand("tc1")` — production code always
    // builds a fresh Set, so reference equality flips.
    internals._expandedTools = new Set(["tc1"]);

    const expanded = internals.renderConversation();
    expect(expanded).not.toBe(collapsed);

    // Same for the long-message "Show more" path.
    internals._expandedMessages = new Set(["m1"]);

    expect(internals.renderConversation()).not.toBe(expanded);
  });

  it("keeps timeline and message fallback template caches separate", async () => {
    const { el, internals } = createThreadDetails();
    await settleThread(el, internals, "t1");

    const events = [
      {
        type: "RUN_STARTED",
        timestamp: "2026-06-25T10:00:00.000Z",
        payload: {},
        sourceIndex: 1,
      },
    ];
    internals._fetchedEvents = events;
    const originalConversation = internals._conversation;

    const timelineTpl = internals.renderTimeline();
    expect(internals._panelTplCache.get("timeline")?.tpl).toBe(timelineTpl);

    internals._fetchedEvents = [];
    internals._conversation = [
      { id: "m1", type: "user", content: "fallback", createdAt: "" },
    ];

    const fallbackTpl = internals.renderTimeline();
    expect(fallbackTpl).not.toBe(timelineTpl);
    expect(internals._panelTplCache.get("timeline")?.tpl).toBe(timelineTpl);
    expect(internals._panelTplCache.get("timeline-fallback")?.tpl).toBe(
      fallbackTpl,
    );

    internals._conversation = originalConversation;
    internals._fetchedEvents = events;
    expect(internals.renderTimeline()).toBe(timelineTpl);
  });

  it("does not recompute timeline items when renderTimeline returns a cached template", async () => {
    const { el, internals } = createThreadDetails();
    await settleThread(el, internals, "t1");

    internals._fetchedEvents = [
      {
        type: "RUN_STARTED",
        timestamp: "2026-06-25T10:00:00.000Z",
        payload: {},
        sourceIndex: 1,
      },
    ];

    const normalizeSpy = vi.spyOn(internals, "timelineItemsFromEvents");

    const timelineTpl = internals.renderTimeline();

    expect(internals.renderTimeline()).toBe(timelineTpl);
    expect(normalizeSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps live fallback event references stable for timeline and raw event caches", async () => {
    const { el, internals } = createThreadDetails();
    await settleThread(el, internals, "t1");

    internals.agentEventsInput = [
      {
        type: "RUN_STARTED",
        timestamp: "2026-06-25T10:00:00.000Z",
        payload: {},
      },
    ];

    const normalizeSpy = vi.spyOn(internals, "timelineItemsFromEvents");

    const timelineTpl = internals.renderTimeline();
    const eventsTpl = internals.renderEvents();

    expect(internals.renderTimeline()).toBe(timelineTpl);
    expect(internals.renderEvents()).toBe(eventsTpl);
    expect(normalizeSpy).toHaveBeenCalledTimes(1);
  });

  it("state and events caches invalidate when their fetched data is reassigned", async () => {
    const { el, internals } = createThreadDetails();
    await settleThread(el, internals, "t1");

    internals._fetchedState = { foo: "bar" };
    internals._fetchedEvents = [
      {
        type: "RUN_STARTED",
        timestamp: "2026-06-25T10:00:00.000Z",
        payload: {},
        sourceIndex: 1,
      },
    ];

    const stateA = internals.renderState();
    const eventsA = internals.renderEvents();
    expect(internals.renderState()).toBe(stateA);
    expect(internals.renderEvents()).toBe(eventsA);

    // Reassign both — fresh references after a refetch.
    internals._fetchedState = { foo: "baz" };
    internals._fetchedEvents = [
      {
        type: "RUN_FINISHED",
        timestamp: "2026-06-25T10:00:01.000Z",
        payload: {},
        sourceIndex: 1,
      },
    ];

    expect(internals.renderState()).not.toBe(stateA);
    expect(internals.renderEvents()).not.toBe(eventsA);
  });

  it("maps empty tool arguments and results as empty objects", () => {
    const { internals } = createThreadDetails();

    const items = internals.mapMessages([
      {
        id: "assistant-1",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "call-empty",
            name: "lookupUser",
            args: "",
          },
          {
            id: "call-whitespace",
            name: "lookupOrder",
            args: "   ",
          },
        ],
      },
      {
        id: "tool-empty",
        role: "tool",
        toolCallId: "call-empty",
        content: "",
      },
      {
        id: "tool-whitespace",
        role: "tool",
        toolCallId: "call-whitespace",
        content: "   ",
      },
    ]);

    expect(items).toMatchObject([
      {
        type: "tool_call",
        toolCallId: "call-empty",
        arguments: {},
        result: {},
      },
      {
        type: "tool_call",
        toolCallId: "call-whitespace",
        arguments: {},
        result: {},
      },
    ]);
  });
});

describe("CpkThreadInspector provider contract", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("registers the stable custom element and renders a normalized provider-backed timeline", async () => {
    expect(customElements.get("cpk-thread-inspector")).toBe(CpkThreadInspector);

    const provider: ThreadDebuggerProvider = {
      getThreadMetadata: vi.fn().mockResolvedValue({
        id: "thread-1234567890",
        agentId: "agent-a",
        endUserId: "user-a",
        status: "active",
        createdAt: "2026-06-25T10:00:00.000Z",
        updatedAt: "2026-06-25T10:00:01.000Z",
      }),
      getMessages: vi.fn().mockResolvedValue([]),
      getEvents: vi.fn().mockResolvedValue([
        {
          type: "RUN_STARTED",
          timestamp: "2026-06-25T10:00:00.000Z",
          payload: { runId: "run-1" },
        },
        {
          type: "TEXT_MESSAGE_START",
          timestamp: "2026-06-25T10:00:00.100Z",
          payload: { messageId: "m1", role: "assistant" },
        },
        {
          type: "TEXT_MESSAGE_CONTENT",
          timestamp: "2026-06-25T10:00:00.200Z",
          payload: { messageId: "m1", delta: "hello from events" },
        },
        {
          type: "TOOL_CALL_START",
          timestamp: "2026-06-25T10:00:00.300Z",
          payload: { toolCallId: "tc1", toolCallName: "lookup_docs" },
        },
        {
          type: "TOOL_CALL_ARGS",
          timestamp: "2026-06-25T10:00:00.400Z",
          payload: { toolCallId: "tc1", delta: '{"broken":' },
        },
        {
          type: "TOOL_CALL_END",
          timestamp: "2026-06-25T10:00:00.500Z",
          payload: { toolCallId: "tc1" },
        },
      ]),
    };
    const { el, internals } = createThreadInspector();

    internals.provider = provider;
    internals.threadId = "thread-1234567890";
    await flushProviderWork(el);

    expect(provider.getThreadMetadata).toHaveBeenCalledWith(
      "thread-1234567890",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(provider.getEvents).toHaveBeenCalledWith(
      "thread-1234567890",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(provider.getMessages).toHaveBeenCalledTimes(1);
    expect(internals._fetchedMetadata?.agentId).toBe("agent-a");
    expect(internals._fetchedEvents).toHaveLength(6);

    const text = el.shadowRoot?.textContent ?? "";
    expect(text).toContain("Conversation");
    expect(text).toContain("AG-UI Events");
    expect(text).toContain("State");
    expect(text).toContain("Run started");
    expect(text).toContain("Assistant message");
    expect(text).toContain("hello from events");
    expect(text).toContain("lookup_docs");
    expect(text).toContain("Could not decode tool call arguments");
    expect(text).toContain("Source event #1");
    expect(text).toContain("Source event #6");
    expect(text).toContain("agent-a");
    expect(text).toContain("user-a");
    expect(text).not.toContain("Rename");
    expect(text).not.toContain("Archive");
    expect(text).not.toContain("Delete");
  });

  it("source-event references reveal raw events and state stays lazy-loaded", async () => {
    const provider: ThreadDebuggerProvider = {
      getMessages: vi.fn().mockResolvedValue([]),
      getEvents: vi.fn().mockResolvedValue([
        {
          type: "RUN_STARTED",
          timestamp: "2026-06-25T10:00:00.000Z",
          payload: { runId: "run-1" },
        },
      ]),
      getState: vi.fn().mockResolvedValue({ step: 1 }),
    };
    const { el, internals } = createThreadInspector();

    internals.provider = provider;
    internals.threadId = "thread-1";
    await flushProviderWork(el);

    expect(provider.getEvents).toHaveBeenCalledTimes(1);
    expect(provider.getState).not.toHaveBeenCalled();
    expect(internals._fetchedEvents?.[0]).toMatchObject({
      type: "RUN_STARTED",
      payload: { runId: "run-1" },
    });

    el.shadowRoot
      ?.querySelector<HTMLButtonElement>(".cpk-td__source-link")
      ?.click();
    await flushProviderWork(el);

    expect(
      el.shadowRoot?.querySelector<HTMLElement>(
        '.cpk-td__event[data-source-index="1"]',
      ),
    ).not.toBeNull();
    expect(provider.getEvents).toHaveBeenCalledTimes(1);

    el.shadowRoot
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[2]
      ?.click();
    await flushProviderWork(el);

    expect(provider.getState).toHaveBeenCalledWith(
      "thread-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(internals._fetchedState).toEqual({ step: 1 });
  });

  it("reloads when a provider arrives after threadId and when provider identity swaps for the same thread", async () => {
    const firstEvents =
      createDeferred<
        Awaited<ReturnType<NonNullable<ThreadDebuggerProvider["getEvents"]>>>
      >();
    const firstSignals: AbortSignal[] = [];
    const firstProvider: ThreadDebuggerProvider = {
      getEvents: vi.fn((_threadId, options) => {
        firstSignals.push(options.signal);
        return firstEvents.promise;
      }),
    };
    const secondProvider: ThreadDebuggerProvider = {
      getEvents: vi.fn().mockResolvedValue([
        {
          type: "RUN_FINISHED",
          timestamp: "2026-06-25T10:00:01.000Z",
          payload: { runId: "second-run" },
        },
      ]),
    };
    const { el, internals } = createThreadInspector();

    internals.threadId = "thread-1";
    await flushProviderWork(el);

    expect(firstProvider.getEvents).not.toHaveBeenCalled();

    internals.provider = firstProvider;
    await flushProviderWork(el);

    expect(firstProvider.getEvents).toHaveBeenCalledWith(
      "thread-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    internals.provider = secondProvider;
    await flushProviderWork(el);

    expect(firstSignals[0]?.aborted).toBe(true);
    await vi.waitFor(() => {
      expect(secondProvider.getEvents).toHaveBeenCalledWith(
        "thread-1",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(internals._fetchedEvents?.[0]?.type).toBe("RUN_FINISHED");
      expect(internals._fetchedEvents?.[0]?.payload).toEqual({
        runId: "second-run",
      });
    });

    firstEvents.resolve([
      {
        type: "RUN_STARTED",
        timestamp: "2026-06-25T10:00:00.000Z",
        payload: { runId: "stale-run" },
      },
    ]);
    await Promise.resolve();

    expect(internals._fetchedEvents?.[0]?.payload).toEqual({
      runId: "second-run",
    });
  });

  it("renders raw AG-UI events with top-level fields preserved when payload is present", async () => {
    const provider: ThreadDebuggerProvider = {
      getEvents: vi.fn().mockResolvedValue([
        {
          type: "TEXT_MESSAGE_CONTENT",
          timestamp: "2026-06-25T10:00:00.000Z",
          payload: { messageId: "m1", delta: "hello" },
          runId: "top-level-run",
          sequence: 42,
        },
      ]),
    };
    const { el, internals } = createThreadInspector();

    internals.provider = provider;
    internals.threadId = "thread-raw";
    await flushProviderWork(el);

    expect(internals._fetchedEvents?.[0]?.payload).toEqual({
      messageId: "m1",
      delta: "hello",
    });
    expect(internals._fetchedEvents?.[0]?.rawEvent).toMatchObject({
      runId: "top-level-run",
      sequence: 42,
      payload: { messageId: "m1", delta: "hello" },
    });

    el.shadowRoot
      ?.querySelector<HTMLButtonElement>(".cpk-td__source-link")
      ?.click();
    await flushProviderWork(el);

    const rawEvent = el.shadowRoot?.querySelector<HTMLElement>(
      '.cpk-td__event[data-source-index="1"]',
    );
    expect(rawEvent?.textContent ?? "").toContain("Show details");
    expect(rawEvent?.textContent ?? "").not.toContain("top-level-run");
    expect(rawEvent?.textContent ?? "").not.toContain("sequence");
    expect(rawEvent?.textContent ?? "").not.toContain("messageId");
    expect(rawEvent?.textContent ?? "").not.toContain("hello");

    rawEvent
      ?.querySelector<HTMLButtonElement>(".cpk-td__timeline-details-toggle")
      ?.click();
    await el.updateComplete;

    const text = el.shadowRoot?.textContent ?? "";
    expect(text).toContain("Hide details");
    expect(text).toContain("top-level-run");
    expect(text).toContain("sequence");
    expect(text).toContain("messageId");
    expect(text).toContain("hello");
  });

  it("ignores stale runtime 501 availability results after the selected thread changes", async () => {
    const t1Events = createDeferred<Response>();
    const t1State = createDeferred<Response>();
    const t2Events = createDeferred<Response>();
    const t2State = createDeferred<Response>();
    const fetchMock = vi.fn((url: string) => {
      if (url.endsWith("/threads/t1/events")) return t1Events.promise;
      if (url.endsWith("/threads/t1/state")) return t1State.promise;
      if (url.endsWith("/threads/t2/events")) return t2Events.promise;
      if (url.endsWith("/threads/t2/state")) return t2State.promise;
      if (
        url.endsWith("/threads/t1/messages") ||
        url.endsWith("/threads/t2/messages")
      ) {
        return Promise.resolve(
          new Response(JSON.stringify({ messages: [] }), { status: 200 }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { el, internals } = createThreadInspector();

    internals.runtimeUrl = "http://runtime";
    internals.threadInspectionAvailable = true;
    internals.threadId = "t1";
    await flushProviderWork(el);
    const t1StatePromise = internals.fetchState("t1");

    internals.threadId = "t2";
    await flushProviderWork(el);
    const t2StatePromise = internals.fetchState("t2");

    t1Events.resolve(new Response(null, { status: 501 }));
    t1State.resolve(new Response(null, { status: 501 }));
    t2Events.resolve(
      new Response(
        JSON.stringify({
          events: [
            {
              type: "RUN_STARTED",
              timestamp: "2026-06-25T10:00:00.000Z",
              payload: { runId: "fresh" },
            },
          ],
        }),
        { status: 200 },
      ),
    );
    t2State.resolve(
      new Response(JSON.stringify({ state: { current: "fresh" } }), {
        status: 200,
      }),
    );

    await Promise.all([t1StatePromise, t2StatePromise]);
    await vi.waitFor(() => {
      expect(internals._eventsNotAvailable).toBe(false);
      expect(internals._stateNotAvailable).toBe(false);
      expect(internals._fetchedEvents?.[0]?.payload).toEqual({
        runId: "fresh",
      });
      expect(internals._fetchedState).toEqual({ current: "fresh" });
    });
  });

  it("resolves headers at send time but only reloads thread inspection on a headersGeneration change", async () => {
    let token = "first";
    const fetchMock = vi.fn(
      (_url: string, init?: { headers?: Record<string, string> }) =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              events: [
                {
                  type: "RUN_STARTED",
                  timestamp: "2026-06-25T10:00:00.000Z",
                  payload: {
                    auth: init?.headers?.Authorization,
                  },
                },
              ],
            }),
            { status: 200 },
          ),
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { el, internals } = createThreadInspector();

    // Count only thread-inspection requests. This stub replaces the global
    // fetch, so a fire-and-forget telemetry POST from an earlier case can land
    // here too; the assertion is about refetches, not total network calls.
    const threadFetches = () =>
      fetchMock.mock.calls.filter((call) =>
        String(call[0]).startsWith("http://runtime"),
      );
    const eventFetches = () =>
      threadFetches().filter((call) => String(call[0]).endsWith("/events"));

    internals.runtimeUrl = "http://runtime";
    internals.threadInspectionAvailable = true;
    internals.resolveHeaders = () => ({ Authorization: `Bearer ${token}` });
    internals.threadId = "thread-1";
    await flushProviderWork(el);

    await vi.waitFor(() => {
      expect(eventFetches()).toHaveLength(1);
      expect(internals._fetchedEvents?.[0]?.payload).toEqual({
        auth: "Bearer first",
      });
    });

    // Discriminating assertion first: a token rotation through the SAME
    // builder identity, with no `headersGeneration` bump, must not reload
    // (re-fetch) the already-loaded thread.
    token = "second";
    internals.resolveHeaders = () => ({ Authorization: `Bearer ${token}` });
    await flushProviderWork(el);
    expect(eventFetches()).toHaveLength(1);

    // A `headersGeneration` bump (mirroring a real `core.setHeaders` source
    // change) does reload, exactly once, and the reload's request resolves
    // headers at send time (the current, rotated token).
    internals.headersGeneration = 1;
    await flushProviderWork(el);

    await vi.waitFor(() => {
      expect(eventFetches()).toHaveLength(2);
      expect(internals._fetchedEvents?.[0]?.payload).toEqual({
        auth: "Bearer second",
      });
    });
    expect(headersOf(eventFetches().at(-1)!)).toMatchObject({
      Authorization: "Bearer second",
    });

    // Settles: no extra reload trails behind.
    await flushProviderWork(el);
    expect(eventFetches()).toHaveLength(2);
  });

  it("loads runtime messages when event history is empty so timeline fallback and counts work", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url.endsWith("/threads/thread-1/events")) {
        return Promise.resolve(
          new Response(JSON.stringify({ events: [] }), { status: 200 }),
        );
      }
      if (url.endsWith("/threads/thread-1/messages")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              messages: [
                { id: "u1", role: "user", content: "historical hello" },
                { id: "a1", role: "assistant", content: "historical reply" },
              ],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected URL ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { el, internals } = createThreadInspector();

    internals.runtimeUrl = "http://runtime";
    internals.threadInspectionAvailable = true;
    internals.threadId = "thread-1";
    await flushProviderWork(el);

    await vi.waitFor(() => {
      expect(internals._fetchedEvents).toEqual([]);
      expect(internals._conversation).toHaveLength(2);
      expect(el.shadowRoot?.textContent ?? "").toContain("historical hello");
      expect(el.shadowRoot?.textContent ?? "").toContain("historical reply");
    });

    el.shadowRoot
      ?.querySelector<HTMLButtonElement>(".cpk-td__panel-toggle")
      ?.click();
    await flushProviderWork(el);

    expect(el.shadowRoot?.textContent ?? "").toContain("Conversation");
    expect(el.shadowRoot?.textContent ?? "").toContain("2");
  });

  it("renders unsupported raw events as timeline rows instead of leaving the first tab empty", async () => {
    const provider: ThreadDebuggerProvider = {
      getEvents: vi.fn().mockResolvedValue([
        {
          type: "THREAD_STATE_WRITTEN",
          timestamp: "2026-06-25T10:00:00.000Z",
          payload: { checkpointId: "state-1", status: "ok" },
        },
      ]),
    };
    const { el, internals } = createThreadInspector();

    internals.provider = provider;
    internals.threadId = "thread-raw-event-only";
    await flushProviderWork(el);

    expect(internals.activeTimelineItems).toHaveLength(1);
    expect(el.shadowRoot?.textContent ?? "").toContain("Thread state written");
    expect(el.shadowRoot?.textContent ?? "").toContain("Show details");
    expect(el.shadowRoot?.textContent ?? "").not.toContain("checkpointId");
    expect(el.shadowRoot?.textContent ?? "").toContain("Source event #1");
    expect(el.shadowRoot?.textContent ?? "").not.toContain(
      "No timeline events captured",
    );
    el.shadowRoot
      ?.querySelector<HTMLButtonElement>(".cpk-td__timeline-details-toggle")
      ?.click();
    await el.updateComplete;

    expect(el.shadowRoot?.textContent ?? "").toContain("checkpointId");
  });

  it("collapses structured timeline event details by default", async () => {
    const provider: ThreadDebuggerProvider = {
      getEvents: vi.fn().mockResolvedValue([
        {
          type: "RUN_STARTED",
          timestamp: "2026-06-25T10:00:00.000Z",
          payload: {
            input: {
              tools: [
                {
                  name: "generateSandboxedUi",
                  description: "very chonky run-started payload",
                },
              ],
            },
          },
        },
      ]),
    };
    const { el, internals } = createThreadInspector();

    internals.provider = provider;
    internals.threadId = "thread-chonky-run-started";
    await flushProviderWork(el);

    expect(el.shadowRoot?.textContent ?? "").toContain("Run started");
    expect(el.shadowRoot?.textContent ?? "").toContain("Show details");
    expect(el.shadowRoot?.textContent ?? "").not.toContain(
      "very chonky run-started payload",
    );
    el.shadowRoot
      ?.querySelector<HTMLButtonElement>(".cpk-td__timeline-details-toggle")
      ?.click();
    await el.updateComplete;

    expect(el.shadowRoot?.textContent ?? "").toContain("Hide details");
    expect(el.shadowRoot?.textContent ?? "").toContain(
      "very chonky run-started payload",
    );
  });

  it("shows expanded timeline details when an event also has a summary body", async () => {
    const provider: ThreadDebuggerProvider = {
      getEvents: vi.fn().mockResolvedValue([
        {
          type: "RUN_ERROR",
          timestamp: "2026-06-25T10:00:00.000Z",
          payload: {
            message: "Tool failed",
            errorCode: "ERR_TOOL_TIMEOUT",
          },
        },
      ]),
    };
    const { el, internals } = createThreadInspector();

    internals.provider = provider;
    internals.threadId = "thread-error-details";
    await flushProviderWork(el);

    expect(el.shadowRoot?.textContent ?? "").toContain("Tool failed");
    expect(el.shadowRoot?.textContent ?? "").toContain("Show details");
    expect(el.shadowRoot?.textContent ?? "").not.toContain("ERR_TOOL_TIMEOUT");
    el.shadowRoot
      ?.querySelector<HTMLButtonElement>(".cpk-td__timeline-details-toggle")
      ?.click();
    await el.updateComplete;

    expect(el.shadowRoot?.textContent ?? "").toContain("Hide details");
    expect(el.shadowRoot?.textContent ?? "").toContain("ERR_TOOL_TIMEOUT");
  });

  it("keeps the first-visible timeline intentional while provider message fallback is loading", async () => {
    const messages =
      createDeferred<
        Awaited<ReturnType<NonNullable<ThreadDebuggerProvider["getMessages"]>>>
      >();
    const provider: ThreadDebuggerProvider = {
      getEvents: vi.fn().mockResolvedValue([]),
      getMessages: vi.fn().mockReturnValue(messages.promise),
    };
    const { el, internals } = createThreadInspector();

    internals.provider = provider;
    internals.threadId = "thread-messages-only";
    await flushProviderWork(el);

    expect(provider.getMessages).toHaveBeenCalledWith(
      "thread-messages-only",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(internals._loadingMessages).toBe(true);
    expect(el.shadowRoot?.textContent ?? "").toContain("Loading messages");
    expect(el.shadowRoot?.textContent ?? "").not.toContain(
      "No timeline events captured",
    );

    messages.resolve([
      { id: "u1", role: "user", content: "provider hello" },
      { id: "a1", role: "assistant", content: "provider reply" },
    ]);

    await vi.waitFor(() => {
      const text = el.shadowRoot?.textContent ?? "";
      expect(text).toContain("provider hello");
      expect(text).toContain("provider reply");
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Panel-open + What's new telemetry (OSS-566 / OSS-568 / OSS-864)
// ─────────────────────────────────────────────────────────────────────────
//
// `oss.inspector.opened` exists because opens were previously only inferable
// from in-panel activity (a floor) or from the announcement's own click event
// (which misses the floating-button path). `whats_new_viewed` carries a
// `surface` so a second one can be added later without reshaping the event,
// and it fires only when What's new renders WITH CONTENT — so the metric
// cannot inflate itself by counting people who opened the Inspector for an
// unrelated reason, or who arrived before the feed resolved.

const ANNOUNCEMENT_URL = "https://cdn.copilotkit.ai/notifications/v1.json";

type OpenTelemetryInternals = {
  isOpen: boolean;
  fetchAnnouncement: () => Promise<void>;
  openInspector: (source: InspectorOpenSource) => void;
};

/**
 * Open the panel, then navigate to What's new the way a reader does.
 *
 * Spelled out rather than relying on the landing tab: the launcher restores
 * whatever tab was last used, so a helper that only opened the panel would
 * pass by coincidence whenever that happened to be What's new.
 */
async function openWhatsNew(inspector: WebInspectorElement): Promise<void> {
  inspector.shadowRoot
    ?.querySelector<HTMLElement>('button[aria-label^="Web Inspector"]')
    ?.click();
  await inspector.updateComplete;
  inspector.shadowRoot
    ?.querySelector<HTMLElement>('button[data-inspector-menu-key="whats-new"]')
    ?.click();
  await inspector.updateComplete;
  inspector.shadowRoot
    ?.querySelector<HTMLButtonElement>(".cpk-notification-row")
    ?.click();
  await inspector.updateComplete;
}

describe("WebInspectorElement open + What's new telemetry", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let body = "Channels are here — [read more](https://x.test)";
  const timestamp = "2026-07-01T09:00:00.000Z";

  beforeEach(() => {
    document.body.innerHTML = "";
    window.sessionStorage.clear();
    body = "Channels are here — [read more](https://x.test)";
    fetchMock = vi.fn((input: unknown) => {
      const href = String(input);
      if (href === ANNOUNCEMENT_URL) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              timestamp,
              previewText: "Channels are here",
              announcement: body,
            }),
            { status: 200 },
          ),
        );
      }
      if (href.includes("/threads")) {
        return Promise.resolve(
          new Response(JSON.stringify({ threads: [], joinCode: null }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Mount an inspector attached to a connected core with telemetry on. */
  function mount(telemetryDisabled = false, connected = true) {
    const { agent } = createMockAgent("alpha");
    const harness = createHeaderMockCore(
      { alpha: agent },
      {},
      {},
      telemetryDisabled,
    );
    if (!connected) {
      harness.core.runtimeConnectionStatus =
        CopilotKitCoreRuntimeConnectionStatus.Disconnected;
    }
    const inspector = new WebInspectorElement();
    inspector.notificationContext = {
      development: true,
      framework: "react",
      sdkVersion: "1.70.2",
    };
    document.body.appendChild(inspector);
    inspector.core = harness.core as unknown as WebInspectorElement["core"];
    return {
      inspector,
      harness,
      internals: inspector as unknown as OpenTelemetryInternals,
    };
  }

  const posts = () => telemetryPostsFrom(fetchMock);
  const eventsNamed = (name: string) =>
    posts().filter((post) => post.event === name);
  const launcherIsPulsing = (inspector: WebInspectorElement) =>
    inspector.shadowRoot
      ?.querySelector('button[aria-label^="Web Inspector"]')
      ?.getAttribute("data-cpk-signal-pulsing") === "true";
  const announcementLink = (inspector: WebInspectorElement) => {
    const link = inspector.shadowRoot?.querySelector<HTMLAnchorElement>(
      ".announcement-content a",
    );
    if (!link) throw new Error("Expected announcement link");
    return link;
  };
  const showHud = async (inspector: WebInspectorElement) => {
    await inspector.updateComplete;
    inspector.shadowRoot
      ?.querySelector(".console-button-wrapper")
      ?.dispatchEvent(new PointerEvent("pointerenter", { bubbles: true }));
    await inspector.updateComplete;
  };

  it("records rendered HUD parts once per presentation and identifies the notification", async () => {
    const { inspector, internals } = mount();
    await internals.fetchAnnouncement();
    await showHud(inspector);

    expect(eventsNamed("oss.inspector.hud_viewed")).toHaveLength(1);
    expect(
      eventsNamed("oss.inspector.hud_notification_viewed")[0]?.properties,
    ).toMatchObject({
      banner_id: notificationTestId(timestamp),
      notification_id: notificationTestId(timestamp),
      trigger: "user",
    });
    expect(
      eventsNamed("oss.inspector.hud_feature_toggle_viewed").map(
        (event) => event.properties.feature,
      ),
    ).toEqual(["learning"]);
    expect(eventsNamed("oss.inspector.hud_hide_viewed")).toHaveLength(1);
    expect(
      [
        "hud_viewed",
        "hud_notification_viewed",
        "hud_feature_toggle_viewed",
        "hud_hide_viewed",
      ].map(
        (name) => eventsNamed(`oss.inspector.${name}`)[0]?.properties.trigger,
      ),
    ).toEqual(["user", "user", "user", "user"]);
    inspector.requestUpdate();
    await inspector.updateComplete;
    expect(eventsNamed("oss.inspector.hud_viewed")).toHaveLength(1);

    inspector.shadowRoot
      ?.querySelector<HTMLElement>(".console-button-wrapper")
      ?.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true }));
    // Close through the same Escape path a keyboard user has.
    inspector.shadowRoot
      ?.querySelector<HTMLElement>(".console-button-wrapper")
      ?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    await inspector.updateComplete;
    await showHud(inspector);
    expect(eventsNamed("oss.inspector.hud_viewed")).toHaveLength(2);
  });

  it("labels the automatic page-load preview as an intro, including clicks made during it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { inspector } = mount();
      await inspector.updateComplete;
      expect(eventsNamed("oss.inspector.hud_viewed")).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(500);
      await inspector.updateComplete;
      expect(
        eventsNamed("oss.inspector.hud_viewed").map(
          (event) => event.properties.trigger,
        ),
      ).toEqual(["intro"]);
      expect(
        eventsNamed("oss.inspector.hud_hide_viewed")[0]?.properties,
      ).toMatchObject({ trigger: "intro" });

      // Taking over the preview keeps the presentation it started as.
      await showHud(inspector);
      inspector.shadowRoot
        ?.querySelector<HTMLButtonElement>('[data-cpk-hud-toggle="learning"]')
        ?.click();
      expect(
        eventsNamed("oss.inspector.hud_feature_toggle_clicked")[0]?.properties,
      ).toMatchObject({ feature: "learning", trigger: "intro" });
      expect(eventsNamed("oss.inspector.hud_viewed")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("labels a hover after the intro has ended as a user presentation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { inspector } = mount();
      await inspector.updateComplete;
      await vi.advanceTimersByTimeAsync(500 + 3400);
      await inspector.updateComplete;
      expect(
        inspector.shadowRoot?.querySelector("[data-cpk-launcher-hud]"),
      ).toBeNull();

      await showHud(inspector);
      expect(
        eventsNamed("oss.inspector.hud_viewed").map(
          (event) => event.properties.trigger,
        ),
      ).toEqual(["intro", "user"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records notification dismissals and feature toggle navigation", async () => {
    const { inspector, internals } = mount();
    await internals.fetchAnnouncement();
    await showHud(inspector);
    inspector.shadowRoot
      ?.querySelector<HTMLButtonElement>("[data-cpk-hud-news-dismiss]")
      ?.click();
    await inspector.updateComplete;
    expect(
      eventsNamed("oss.inspector.hud_notification_clicked")[0]?.properties,
    ).toMatchObject({
      banner_id: notificationTestId(timestamp),
      notification_id: notificationTestId(timestamp),
      action: "dismiss",
      trigger: "user",
    });

    inspector.shadowRoot
      ?.querySelector<HTMLButtonElement>('[data-cpk-hud-toggle="learning"]')
      ?.click();
    expect(
      eventsNamed("oss.inspector.hud_feature_toggle_clicked")[0]?.properties,
    ).toMatchObject({ feature: "learning", trigger: "user" });
    expect(eventsNamed("oss.inspector.hud_feature_clicked")).toHaveLength(0);
  });

  it("records notification opens", async () => {
    const { inspector, internals } = mount();
    await internals.fetchAnnouncement();
    await showHud(inspector);
    inspector.shadowRoot
      ?.querySelector<HTMLButtonElement>("[data-cpk-hud-news]")
      ?.click();
    expect(
      eventsNamed("oss.inspector.hud_notification_clicked")[0]?.properties,
    ).toMatchObject({
      banner_id: notificationTestId(timestamp),
      notification_id: notificationTestId(timestamp),
      action: "open",
      trigger: "user",
    });
  });

  it("records feature row actions", async () => {
    const { inspector } = mount();
    await showHud(inspector);
    inspector.shadowRoot
      ?.querySelector<HTMLButtonElement>('[data-cpk-hud-learn-more="learning"]')
      ?.click();
    expect(
      eventsNamed("oss.inspector.hud_feature_clicked").at(-1)?.properties,
    ).toMatchObject({
      feature: "learning",
      control: "learn_more",
      trigger: "user",
    });
  });

  it("records the hide action", async () => {
    const { inspector } = mount();
    await showHud(inspector);
    inspector.shadowRoot
      ?.querySelector<HTMLButtonElement>('[data-cpk-dismiss-inspector="day"]')
      ?.click();
    expect(
      eventsNamed("oss.inspector.hud_hide_clicked").map(
        (event) => event.properties.trigger,
      ),
    ).toEqual(["user"]);
  });

  it("holds HUD telemetry until the handshake and drops it on runtime opt-out", async () => {
    const { inspector, internals, harness } = mount(false, false);
    await internals.fetchAnnouncement();
    await showHud(inspector);
    expect(eventsNamed("oss.inspector.hud_viewed")).toHaveLength(0);
    harness.completeHandshake({ telemetryDisabled: true });
    await inspector.updateComplete;
    expect(eventsNamed("oss.inspector.hud_viewed")).toHaveLength(0);
  });

  it("flushes a pending HUD impression after an allowed handshake", async () => {
    const { inspector, internals, harness } = mount(false, false);
    await internals.fetchAnnouncement();
    await showHud(inspector);
    expect(eventsNamed("oss.inspector.hud_viewed")).toHaveLength(0);
    harness.completeHandshake({ telemetryDisabled: false });
    await inspector.updateComplete;
    expect(eventsNamed("oss.inspector.hud_viewed")).toHaveLength(1);
    expect(
      eventsNamed("oss.inspector.hud_notification_viewed")[0]?.properties,
    ).toMatchObject({
      banner_id: notificationTestId(timestamp),
      notification_id: notificationTestId(timestamp),
    });
  });

  it("records one launcher signal presentation when the pulse is rendered", async () => {
    const { inspector, internals } = mount();

    await internals.fetchAnnouncement();
    await inspector.updateComplete;

    expect(launcherIsPulsing(inspector)).toBe(true);
    const viewed = eventsNamed("oss.inspector.whats_new_signal_viewed");
    expect(viewed).toHaveLength(1);
    expect(viewed[0]!.properties).toMatchObject({
      banner_id: notificationTestId(timestamp),
      surface: "launcher",
      presentation: "animated",
      package_name: "@copilotkit/web-inspector",
    });

    inspector.requestUpdate();
    await inspector.updateComplete;
    expect(eventsNamed("oss.inspector.whats_new_signal_viewed")).toHaveLength(
      1,
    );
  });

  it("waits to present and record the launcher signal until the tab is visible", async () => {
    const originalVisibility = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    let visibility: DocumentVisibilityState = "hidden";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });

    try {
      const { inspector, internals } = mount();
      await internals.fetchAnnouncement();
      await inspector.updateComplete;

      expect(launcherIsPulsing(inspector)).toBe(false);
      expect(eventsNamed("oss.inspector.whats_new_signal_viewed")).toHaveLength(
        0,
      );

      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      await inspector.updateComplete;

      expect(launcherIsPulsing(inspector)).toBe(true);
      expect(eventsNamed("oss.inspector.whats_new_signal_viewed")).toHaveLength(
        1,
      );
    } finally {
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility);
      } else {
        Reflect.deleteProperty(document, "visibilityState");
      }
    }
  });

  it("labels a reduced-motion launcher presentation without requiring animation", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
      })),
    );
    const { inspector, internals } = mount();

    await internals.fetchAnnouncement();
    await inspector.updateComplete;

    expect(
      eventsNamed("oss.inspector.whats_new_signal_viewed")[0]!.properties,
    ).toMatchObject({ presentation: "reduced_motion" });
  });

  it("holds the launcher presentation until the runtime allows telemetry", async () => {
    const { inspector, harness, internals } = mount(false, false);

    await internals.fetchAnnouncement();
    await inspector.updateComplete;
    expect(eventsNamed("oss.inspector.whats_new_signal_viewed")).toHaveLength(
      0,
    );

    harness.completeHandshake({ telemetryDisabled: false });
    await inspector.updateComplete;
    expect(eventsNamed("oss.inspector.whats_new_signal_viewed")).toHaveLength(
      1,
    );
  });

  it("records one What's new impression, enriched like every other event", async () => {
    const { inspector, internals } = mount();

    await internals.fetchAnnouncement();
    await inspector.updateComplete;

    // Nothing yet: the announcement has loaded but nobody has seen it.
    expect(eventsNamed("oss.inspector.whats_new_viewed")).toHaveLength(0);

    await openWhatsNew(inspector);

    const viewed = eventsNamed("oss.inspector.whats_new_viewed");
    expect(viewed).toHaveLength(1);
    expect(viewed[0]!.properties).toMatchObject({
      banner_id: notificationTestId(timestamp),
      surface: "whats_new",
      package_name: "@copilotkit/web-inspector",
    });
  });

  it("records announcement link activations, not ordinary content clicks", async () => {
    const { inspector, internals } = mount();

    await internals.fetchAnnouncement();
    await inspector.updateComplete;
    await openWhatsNew(inspector);

    const content = inspector.shadowRoot?.querySelector<HTMLElement>(
      ".announcement-content",
    );
    if (!content) throw new Error("Expected announcement content");

    content.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(eventsNamed("oss.inspector.whats_new_clicked")).toHaveLength(0);

    const link = content.querySelector<HTMLAnchorElement>("a");
    if (!link) throw new Error("Expected announcement link");
    link.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(eventsNamed("oss.inspector.whats_new_clicked")).toHaveLength(1);
  });

  it("does not expose notification telemetry before a disabling handshake", async () => {
    body = "Channels are here — [read more](https://www.copilotkit.ai/news)";
    const { inspector, harness, internals } = mount(false, false);

    await internals.fetchAnnouncement();
    await inspector.updateComplete;
    await openWhatsNew(inspector);

    const link = announcementLink(inspector);
    expect(new URL(link.href).searchParams.has("posthog_distinct_id")).toBe(
      false,
    );

    link.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(eventsNamed("oss.inspector.whats_new_clicked")).toHaveLength(0);

    harness.completeHandshake({ telemetryDisabled: true });
    await inspector.updateComplete;
    expect(eventsNamed("oss.inspector.whats_new_signal_viewed")).toHaveLength(
      0,
    );
    expect(eventsNamed("oss.inspector.whats_new_viewed")).toHaveLength(0);
    expect(eventsNamed("oss.inspector.whats_new_clicked")).toHaveLength(0);
  });

  it("adds notification attribution after the runtime allows telemetry", async () => {
    body = "Channels are here — [read more](https://www.copilotkit.ai/news)";
    const { inspector, harness, internals } = mount(false, false);

    await internals.fetchAnnouncement();
    await inspector.updateComplete;
    harness.completeHandshake({ telemetryDisabled: false });
    await inspector.updateComplete;
    await openWhatsNew(inspector);

    const link = announcementLink(inspector);
    expect(new URL(link.href).searchParams.has("posthog_distinct_id")).toBe(
      false,
    );

    link.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(new URL(link.href).searchParams.get("posthog_distinct_id")).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    expect(eventsNamed("oss.inspector.whats_new_clicked")).toHaveLength(1);
  });

  // The metric must mean "the announcement was actually shown". A What's new
  // render without content — a loading state, or a body that renders to
  // nothing — is not an impression, so the metric cannot inflate itself.
  it("records no impression for a What's new render without content", async () => {
    body = "   ";
    const { inspector, internals } = mount();

    await internals.fetchAnnouncement();
    await inspector.updateComplete;
    // No dot to click: nothing armed, because nothing renders.
    inspector.shadowRoot
      ?.querySelector<HTMLElement>('button[aria-label^="Web Inspector"]')
      ?.click();
    await inspector.updateComplete;

    expect(eventsNamed("oss.inspector.whats_new_viewed")).toHaveLength(0);
  });

  it("does not re-record an impression already seen this mount", async () => {
    const { inspector, internals } = mount();

    await internals.fetchAnnouncement();
    await openWhatsNew(inspector);
    // Re-rendering the same view, repeatedly, is still one impression.
    inspector.requestUpdate();
    await inspector.updateComplete;
    inspector.requestUpdate();
    await inspector.updateComplete;

    expect(eventsNamed("oss.inspector.whats_new_viewed")).toHaveLength(1);
  });

  it("attributes every launcher open to the launcher, unread or not", async () => {
    // The launcher never routes through the signal, so it has one source. The
    // question "did a pending announcement coincide with this open?" is
    // answered by has_unseen_announcement, not by a second source value.
    const { inspector, internals } = mount();

    await internals.fetchAnnouncement();
    await inspector.updateComplete;

    inspector.shadowRoot
      ?.querySelector<HTMLElement>('button[aria-label^="Web Inspector"]')
      ?.click();
    await inspector.updateComplete;

    const opened = eventsNamed("oss.inspector.opened");
    expect(opened).toHaveLength(1);
    expect(opened[0]!.properties).toMatchObject({
      open_source: "floating_button",
      has_unseen_announcement: true,
      package_name: "@copilotkit/web-inspector",
    });
  });

  it("attributes a launcher open to the launcher when nothing is unread", async () => {
    const { inspector } = mount();
    await inspector.updateComplete;

    inspector.shadowRoot
      ?.querySelector<HTMLElement>('button[aria-label^="Web Inspector"]')
      ?.click();
    await inspector.updateComplete;

    expect(eventsNamed("oss.inspector.opened")[0]!.properties).toMatchObject({
      open_source: "floating_button",
      has_unseen_announcement: false,
    });
  });

  it("attributes an open from an assistant message toolbar", async () => {
    const { inspector, internals } = mount();
    await inspector.updateComplete;

    inspector.openInspector("message_toolbar");
    await inspector.updateComplete;

    expect(eventsNamed("oss.inspector.opened")[0]!.properties).toMatchObject({
      open_source: "message_toolbar",
    });
    expect(internals.isOpen).toBe(true);
  });

  it("counts one open per open, and nothing for an already-open panel", async () => {
    const { inspector, internals } = mount();
    await inspector.updateComplete;

    internals.openInspector("floating_button");
    internals.openInspector("floating_button");
    await inspector.updateComplete;

    expect(eventsNamed("oss.inspector.opened")).toHaveLength(1);
  });

  it("does not count a restored-open panel as an open", async () => {
    const { inspector, internals } = mount();
    // Restoring persisted state assigns isOpen directly rather than calling
    // openInspector — otherwise every reload / dev-server hot reload would
    // register as a fresh open.
    internals.isOpen = true;
    inspector.requestUpdate();
    await inspector.updateComplete;

    expect(eventsNamed("oss.inspector.opened")).toHaveLength(0);
  });

  // An open while disconnected is still a real open, so it is reported — but the
  // /info-derived dimensions are omitted rather than guessed. Recording the
  // `sse` default would permanently misattribute an Intelligence runtime.
  it("omits license and runtime mode for an open before the handshake", async () => {
    const { inspector, internals } = mount(false, false);

    internals.openInspector("floating_button");
    await inspector.updateComplete;

    const opened = eventsNamed("oss.inspector.opened");
    expect(opened).toHaveLength(1);
    expect(opened[0]!.properties).toMatchObject({
      open_source: "floating_button",
      // Config-derived, so accurate immediately.
      runtime_url_type: "localhost",
    });
    expect(opened[0]!.properties).not.toHaveProperty("runtime_mode");
    expect(opened[0]!.properties).not.toHaveProperty("license_status");
  });

  it("records license and runtime mode for an open against a connected Intelligence runtime", async () => {
    const { inspector, harness, internals } = mount(false, false);
    harness.completeHandshake({
      telemetryDisabled: false,
      runtimeMode: "intelligence",
      licenseStatus: "valid",
    });
    await inspector.updateComplete;

    internals.openInspector("floating_button");
    await inspector.updateComplete;

    expect(eventsNamed("oss.inspector.opened")[0]!.properties).toMatchObject({
      open_source: "floating_button",
      runtime_mode: "intelligence",
      license_status: "valid",
    });
  });

  // The impression deferral predates the surface split and must survive it: the
  // runtime's opt-out only arrives with /info.
  it("holds an impression until the handshake, then drops it when telemetry is disabled", async () => {
    const { inspector, harness, internals } = mount(false, false);

    await internals.fetchAnnouncement();
    await openWhatsNew(inspector);
    expect(eventsNamed("oss.inspector.whats_new_viewed")).toHaveLength(0);

    harness.completeHandshake({ telemetryDisabled: true });
    await inspector.updateComplete;

    expect(eventsNamed("oss.inspector.whats_new_viewed")).toHaveLength(0);
  });

  it("releases a held impression once the runtime allows telemetry", async () => {
    const { inspector, harness, internals } = mount(false, false);

    await internals.fetchAnnouncement();
    await openWhatsNew(inspector);
    expect(eventsNamed("oss.inspector.whats_new_viewed")).toHaveLength(0);

    harness.completeHandshake({ telemetryDisabled: false });
    await inspector.updateComplete;

    const viewed = eventsNamed("oss.inspector.whats_new_viewed");
    expect(viewed).toHaveLength(1);
    expect(viewed[0]!.properties).toMatchObject({
      surface: "whats_new",
    });
  });

  it("emits nothing when the runtime has telemetry disabled", async () => {
    const { inspector, internals } = mount(true);

    await internals.fetchAnnouncement();
    await openWhatsNew(inspector);

    expect(posts()).toEqual([]);
  });
});

// --- Owned thread store header forwarding (issue #5581) ---
//
// When useThreads() isn't mounted, the inspector creates its own thread store
// per agent (ensureOwnedThreadStore). That store's /threads requests must carry
// the headers configured on <CopilotKit> (e.g. X-CSRF / auth), otherwise the
// requests 403 in environments that enforce CSRF/auth checks.

type RuntimeEntitlementDiagnostics = NonNullable<
  CopilotKitCore["runtimeEntitlements"]
>;

type HeaderMockCore = {
  intelligence: { wsUrl: string };
  agents: Record<string, AbstractAgent>;
  context: Record<string, unknown>;
  properties: Record<string, unknown>;
  telemetryDisabled: boolean;
  // Mirrors CopilotKitCore's pre-handshake state (`agent-registry.ts:77`):
  // `runtimeMode` already reads its `sse` default and `licenseStatus` is absent,
  // both of which only become real once /info answers. Without this, telemetry
  // assertions about pre-handshake segmentation pass for the wrong reason.
  runtimeMode: string;
  licenseStatus?: string;
  runtimeEntitlements?: RuntimeEntitlementDiagnostics;
  runtimeConnectionStatus: CopilotKitCoreRuntimeConnectionStatus;
  runtimeUrl: string;
  headers: Record<string, string>;
  resolveHeaders: () => Record<string, string>;
  ɵheadersGeneration: number;
  ɵruntimeFetch: typeof fetch;
  threadEndpoints: {
    list: boolean;
    inspect: boolean;
    mutations: boolean;
    realtimeMetadata: boolean;
  };
  subscribe: (subscriber: CopilotKitCoreSubscriber) => {
    unsubscribe: () => void;
  };
  getThreadStores: () => Record<string, never>;
  getThreadStore: (agentId: string) => undefined;
  registerThreadStore: (agentId: string, store: unknown) => void;
  unregisterThreadStore: (agentId: string) => void;
  getMemoryStore: () => ReturnType<typeof createNoopMemoryStore>;
};

function createHeaderMockCore(
  agents: Record<string, AbstractAgent>,
  headers: Record<string, string>,
  endpointOverrides: Partial<HeaderMockCore["threadEndpoints"]> = {},
  telemetryDisabled = true,
  diagnostics: Pick<
    HeaderMockCore,
    "runtimeEntitlements" | "licenseStatus"
  > = {},
) {
  const subscribers = new Set<CopilotKitCoreSubscriber>();
  // Delegates to the live `globalThis.fetch` so every existing assertion on the
  // fetch stub keeps working, while a regression back to the global leaves this
  // spy uncalled. Mirrors the real `ɵruntimeFetch`'s contract (#1937): it
  // overlays the CURRENT core headers onto the request at send time, so a
  // caller routing through it must not also bake in a headers snapshot.
  const runtimeFetch = vi.fn<typeof fetch>((input, init) =>
    globalThis.fetch(input, {
      ...init,
      headers: {
        ...(init?.headers as Record<string, string> | undefined),
        ...core.headers,
      },
    }),
  );
  const core: HeaderMockCore = {
    intelligence: { wsUrl: "" },
    agents,
    context: {},
    properties: {},
    telemetryDisabled,
    runtimeMode: "sse",
    runtimeConnectionStatus: CopilotKitCoreRuntimeConnectionStatus.Connected,
    runtimeUrl: "http://localhost/api",
    headers,
    resolveHeaders: () => core.headers,
    ɵheadersGeneration: 0,
    ɵruntimeFetch: runtimeFetch,
    threadEndpoints: {
      list: true,
      inspect: true,
      mutations: true,
      realtimeMetadata: true,
      ...endpointOverrides,
    },
    subscribe(subscriber: CopilotKitCoreSubscriber) {
      subscribers.add(subscriber);
      return { unsubscribe: () => subscribers.delete(subscriber) };
    },
    getThreadStores() {
      return {};
    },
    getThreadStore() {
      return undefined;
    },
    registerThreadStore() {},
    unregisterThreadStore() {},
    getMemoryStore() {
      return createNoopMemoryStore();
    },
  };

  const asCore = () => core as unknown as CopilotKitCore;
  return {
    core,
    runtimeFetch,
    emitAgentsChanged() {
      subscribers.forEach((s) =>
        s.onAgentsChanged?.({ copilotkit: asCore(), agents: core.agents }),
      );
    },
    emitHeadersChanged(nextHeaders: Record<string, string>) {
      core.headers = nextHeaders;
      core.ɵheadersGeneration += 1;
      subscribers.forEach((s) =>
        s.onHeadersChanged?.({ copilotkit: asCore(), headers: nextHeaders }),
      );
    },
    /**
     * Simulates the /info handshake landing: applies what the runtime reported,
     * then transitions to `connected`. Lets a test observe what is sent after
     * the handshake versus before it — the segmentation fields do not exist
     * until this point.
     */
    completeHandshake(
      reported: {
        telemetryDisabled?: boolean;
        licenseStatus?: string;
        runtimeMode?: string;
      } = {},
    ) {
      Object.assign(core, reported);
      core.runtimeConnectionStatus =
        CopilotKitCoreRuntimeConnectionStatus.Connected;
      subscribers.forEach((s) =>
        s.onRuntimeConnectionStatusChanged?.({
          copilotkit: asCore(),
          status: core.runtimeConnectionStatus,
        }),
      );
    },
  };
}

const headersOf = (call: unknown[]) =>
  (call[1] as { headers?: Record<string, string> } | undefined)?.headers ?? {};

/** Return the rendered text inside the nested Threads list component. */
const threadListText = (inspector: WebInspectorElement) =>
  inspector.shadowRoot?.querySelector("cpk-thread-list")?.shadowRoot
    ?.textContent ?? "";

/** Create an isolated Runtime-diagnostics browser fixture. */
function setupRuntimeDiagnostics() {
  document.body.innerHTML = "";
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);

  const threadListCalls = () =>
    fetchMock.mock.calls.filter((call) =>
      String(call[0]).includes("/threads?"),
    );

  /** Mount the Threads view with one capability and entitlement state. */
  async function mountThreadsWithCapability(
    threadListAvailable: boolean,
    diagnostics: Pick<HeaderMockCore, "runtimeEntitlements" | "licenseStatus">,
  ): Promise<WebInspectorElement> {
    fetchMock.mockImplementation((input) => {
      const url = String(input);
      if (url.endsWith("/info")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              version: "1.0.0",
              agents: {
                alpha: {
                  name: "alpha",
                  className: "HttpAgent",
                  description: "Alpha",
                },
              },
              audioFileTranscriptionEnabled: false,
              mode: "intelligence",
              threadEndpoints: {
                list: threadListAvailable,
                inspect: true,
                mutations: true,
                realtimeMetadata: true,
              },
              telemetryDisabled: true,
              ...diagnostics,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      if (url.includes("/threads?")) {
        return Promise.resolve(
          new Response(JSON.stringify({ threads: [] }), { status: 200 }),
        );
      }
      if (url.includes("announcement.json")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              timestamp: "2026-07-11T00:00:00.000Z",
              previewText: "",
              announcement: "Inspector",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected URL ${url}`));
    });
    const core = new CopilotKitCore({
      runtimeUrl: "http://localhost/api",
      runtimeTransport: "rest",
    });
    await vi.waitFor(() => {
      expect(core.runtimeConnectionStatus).toBe(
        CopilotKitCoreRuntimeConnectionStatus.Connected,
      );
    });

    localStorage.removeItem("cpk:inspector:state");
    const inspector = new WebInspectorElement();
    inspector.notificationContext = {
      development: true,
      framework: "react",
      sdkVersion: "1.70.2",
    };
    document.body.appendChild(inspector);
    inspector.core = core;
    await inspector.updateComplete;

    const openInspector =
      inspector.shadowRoot?.querySelector<HTMLButtonElement>(
        'button[aria-label="Web Inspector"]',
      );
    expect(openInspector).not.toBeNull();
    openInspector?.click();
    await inspector.updateComplete;

    const threadsButton = Array.from(
      inspector.shadowRoot?.querySelectorAll<HTMLButtonElement>("button") ?? [],
    ).find((button) => button.textContent?.trim() === "Rich Threads");
    expect(threadsButton).toBeDefined();
    threadsButton?.click();
    await inspector.updateComplete;

    return inspector;
  }

  return {
    fetchMock,
    mountThreadsWithCapability,
    threadListCalls,
    teardown: () => {
      document.body.innerHTML = "";
      vi.unstubAllGlobals();
    },
  };
}

test.each([
  {
    diagnostic: "ready entitlement",
    legacyStatus: "expired",
    runtimeEntitlements: {
      status: "ready",
      entitlement: {
        active: true,
        source: "managedOrgSubscription",
        features: { msteams: true },
        limits: { "threads.retention_hours": 120 },
        planCode: "pro",
        entitlementSource: "clerk_subscription",
      },
    },
    lockedHeading:
      "Production-grade chat threads without the complexity. Self hostable.",
  },
  {
    diagnostic: "expired self-hosted entitlement",
    legacyStatus: "valid",
    runtimeEntitlements: {
      status: "degraded",
      error: {
        code: "RUNTIME_ENTITLEMENTS_SELF_HOSTED_EXPIRED",
        message: "Self-hosted license has expired.",
        retryable: false,
        requestId: "req-expired",
        traceId: "trace-expired",
      },
    },
    lockedHeading:
      "Production-grade chat threads without the complexity. Self hostable.",
  },
  {
    diagnostic: "misconfigured self-hosted entitlement",
    legacyStatus: "valid",
    runtimeEntitlements: {
      status: "misconfigured",
      error: {
        code: "RUNTIME_ENTITLEMENTS_SELF_HOSTED_MISCONFIGURED",
        message: "Self-hosted license configuration is missing or invalid.",
        retryable: false,
      },
    },
    lockedHeading:
      "Production-grade chat threads without the complexity. Self hostable.",
  },
  {
    diagnostic: "unavailable managed entitlement",
    legacyStatus: "valid",
    runtimeEntitlements: {
      status: "unavailable",
      error: {
        code: "RUNTIME_ENTITLEMENTS_MANAGED_UNAVAILABLE",
        message: "Managed entitlement resolution is temporarily unavailable.",
        retryable: true,
      },
    },
    lockedHeading:
      "Production-grade chat threads without the complexity. Self hostable.",
  },
  {
    diagnostic: "SDK fail-soft entitlement lookup",
    legacyStatus: "valid",
    runtimeEntitlements: {
      status: "unavailable",
      error: {
        code: "runtime_entitlements_unavailable",
        message: "Runtime entitlement lookup failed",
        retryable: true,
      },
    },
    lockedHeading:
      "Production-grade chat threads without the complexity. Self hostable.",
  },
] as const)(
  "keeps the unified locked splash for $diagnostic",
  async ({ legacyStatus, runtimeEntitlements, lockedHeading }) => {
    const fixture = setupRuntimeDiagnostics();

    try {
      const inspector = await fixture.mountThreadsWithCapability(false, {
        runtimeEntitlements,
        licenseStatus: legacyStatus,
      });

      const diagnostics = inspector.shadowRoot?.querySelectorAll(
        "[data-runtime-entitlement-status]",
      );
      expect(diagnostics).toHaveLength(0);
      expect(
        inspector.shadowRoot?.querySelector(
          '[data-inspector-feature-video="threads"]',
        ),
      ).not.toBeNull();
      expect(inspector.shadowRoot?.textContent ?? "").toContain(lockedHeading);
      expect(
        fixture.fetchMock.mock.calls.some((call) =>
          String(call[0]).includes("/threads"),
        ),
      ).toBe(false);
    } finally {
      fixture.teardown();
    }
  },
);

test("keeps the unified locked splash for an expired legacy license", async () => {
  const fixture = setupRuntimeDiagnostics();

  try {
    const inspector = await fixture.mountThreadsWithCapability(false, {
      licenseStatus: "expired",
    });

    const diagnostics = inspector.shadowRoot?.querySelectorAll(
      "[data-runtime-entitlement-status]",
    );
    expect(diagnostics).toHaveLength(0);
    expect(inspector.shadowRoot?.textContent ?? "").toContain(
      "Production-grade chat threads without the complexity. Self hostable.",
    );
  } finally {
    fixture.teardown();
  }
});

test.each([
  {
    diagnostic: "structured misconfiguration",
    diagnostics: {
      runtimeEntitlements: {
        status: "misconfigured",
        error: {
          code: "RUNTIME_ENTITLEMENTS_SELF_HOSTED_MISCONFIGURED",
          message: "Self-hosted license configuration is missing or invalid.",
          retryable: false,
        },
      },
      licenseStatus: "valid",
    },
  },
  {
    diagnostic: "legacy expired license",
    diagnostics: { licenseStatus: "expired" },
  },
] as const)(
  "shows setup for $diagnostic without Intelligence while still requesting local Threads",
  async ({ diagnostics }) => {
    const fixture = setupRuntimeDiagnostics();

    try {
      const inspector = await fixture.mountThreadsWithCapability(
        true,
        diagnostics,
      );

      const threadsButton = Array.from(
        inspector.shadowRoot?.querySelectorAll<HTMLButtonElement>("button") ??
          [],
      ).find((button) => button.textContent?.trim() === "Rich Threads");
      expect(threadsButton).toBeDefined();
      await vi.waitFor(() => {
        expect(
          inspector.shadowRoot?.querySelector(
            '[data-inspector-locked-feature="threads"]',
          ),
        ).not.toBeNull();
      });
      expect(inspector.shadowRoot?.textContent ?? "").toContain(
        "Production-grade chat threads without the complexity. Self hostable.",
      );
      expect(inspector.shadowRoot?.textContent ?? "").not.toContain(
        "Enable Intelligence to inspect Threads.",
      );
      expect(fixture.threadListCalls().length).toBeGreaterThan(0);
    } finally {
      fixture.teardown();
    }
  },
);

test.each([
  {
    diagnostic: "structured ready entitlement",
    diagnostics: {
      runtimeEntitlements: {
        status: "ready",
        entitlement: {
          active: true,
          source: "managedOrgSubscription",
          features: { msteams: true },
          limits: { "threads.retention_hours": 120 },
        },
      },
      licenseStatus: "expired",
    },
    lockedHeading:
      "Production-grade chat threads without the complexity. Self hostable.",
  },
  {
    diagnostic: "legacy valid license",
    diagnostics: { licenseStatus: "valid" },
    lockedHeading:
      "Production-grade chat threads without the complexity. Self hostable.",
  },
] as const)(
  "keeps Threads unavailable for $diagnostic when the Runtime omits list capability",
  async ({ diagnostics, lockedHeading }) => {
    const fixture = setupRuntimeDiagnostics();

    try {
      const inspector = await fixture.mountThreadsWithCapability(
        false,
        diagnostics,
      );

      const threadsButton = Array.from(
        inspector.shadowRoot?.querySelectorAll<HTMLButtonElement>("button") ??
          [],
      ).find((button) => button.textContent?.trim() === "Rich Threads");
      expect(threadsButton).toBeDefined();
      expect(inspector.shadowRoot?.textContent ?? "").toContain(lockedHeading);
      expect(threadListText(inspector)).not.toContain(
        "Threads are persistent, inspectable conversations",
      );
      expect(fixture.threadListCalls()).toHaveLength(0);
    } finally {
      fixture.teardown();
    }
  },
);

describe("WebInspectorElement owned thread store headers (#5581)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  const threadListCalls = () =>
    fetchMock.mock.calls.filter((call) =>
      String(call[0]).includes("/threads?"),
    );
  const telemetryPosts = () =>
    fetchMock.mock.calls
      .filter(
        (call) =>
          String(call[0]) === "https://telemetry.copilotkit.ai/ingest" &&
          (call[1] as RequestInit | undefined)?.method === "POST",
      )
      .map((call) => {
        const body =
          ((call[1] as RequestInit | undefined)?.body as string) ?? "{}";
        return JSON.parse(body) as {
          event: string;
          properties: Record<string, unknown>;
        };
      });
  const expectNoUtmParams = (url: URL) => {
    expect(url.searchParams.has("utm_source")).toBe(false);
    expect(url.searchParams.has("utm_medium")).toBe(false);
    expect(url.searchParams.has("utm_campaign")).toBe(false);
  };

  beforeEach(() => {
    document.body.innerHTML = "";
    window.localStorage.setItem(
      "cpk:inspector:state",
      JSON.stringify({
        isOpen: true,
        selectedMenu: "threads",
        hasOpenedInspector: true,
      }),
    );
    fetchMock = vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ threads: [] }),
      }),
    );
    // The owned store captures globalThis.fetch when it's created, so stub
    // before the inspector attaches to the core.
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("forwards core headers on the owned store's /threads request", async () => {
    const { agent } = createMockAgent("alpha");
    const harness = createHeaderMockCore(
      { alpha: agent },
      { "X-CSRF": "1", Authorization: "Bearer abc" },
    );

    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = harness.core as unknown as WebInspectorElement["core"];
    harness.emitAgentsChanged();

    await vi.waitFor(() => {
      expect(threadListCalls().length).toBeGreaterThan(0);
    });

    expect(headersOf(threadListCalls()[0]!)).toMatchObject({
      "X-CSRF": "1",
      Authorization: "Bearer abc",
    });
  });

  it("routes the owned store's /threads request through the core's instrumented fetch", async () => {
    const { agent } = createMockAgent("alpha");
    const harness = createHeaderMockCore({ alpha: agent }, {});

    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = harness.core as unknown as WebInspectorElement["core"];
    harness.emitAgentsChanged();

    await vi.waitFor(() => {
      expect(threadListCalls().length).toBeGreaterThan(0);
    });

    expect(
      harness.runtimeFetch.mock.calls.filter((call) =>
        String(call[0]).includes("/threads?"),
      ).length,
    ).toBe(threadListCalls().length);
  });

  // The Inspector ships independently of the core it attaches to, so a newer
  // Inspector can meet an older pinned core with no `ɵruntimeFetch`. Losing
  // detection through the Threads view is acceptable; handing the thread store
  // `undefined` and breaking the view outright is not.
  it("falls back to the global fetch when the core has no instrumented fetch", async () => {
    const { agent } = createMockAgent("alpha");
    const harness = createHeaderMockCore({ alpha: agent }, {});
    delete (harness.core as { ɵruntimeFetch?: unknown }).ɵruntimeFetch;

    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = harness.core as unknown as WebInspectorElement["core"];
    harness.emitAgentsChanged();

    await vi.waitFor(() => {
      expect(threadListCalls().length).toBeGreaterThan(0);
    });
    expect(harness.runtimeFetch).not.toHaveBeenCalled();
  });

  it("re-applies headers on the owned store when core headers change", async () => {
    const { agent } = createMockAgent("alpha");
    const harness = createHeaderMockCore({ alpha: agent }, { "X-CSRF": "1" });

    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = harness.core as unknown as WebInspectorElement["core"];
    harness.emitAgentsChanged();

    await vi.waitFor(() => {
      expect(threadListCalls().length).toBeGreaterThan(0);
    });
    const callsBefore = threadListCalls().length;

    harness.emitHeadersChanged({ "X-CSRF": "2" });

    await vi.waitFor(() => {
      expect(threadListCalls().length).toBeGreaterThan(callsBefore);
    });

    expect(headersOf(threadListCalls().at(-1)!)).toMatchObject({
      "X-CSRF": "2",
    });
  });

  it("rerenders selected thread details so core header changes refetch events with new headers", async () => {
    fetchMock.mockImplementation(
      (url: string, init?: { headers?: Record<string, string> }) => {
        if (url.endsWith("/threads/thread-1/events")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                events: [
                  {
                    type: "RUN_STARTED",
                    timestamp: "2026-06-25T10:00:00.000Z",
                    payload: { csrf: init?.headers?.["X-CSRF"] },
                  },
                ],
              }),
              { status: 200 },
            ),
          );
        }
        if (url.includes("/threads?")) {
          return Promise.resolve(
            new Response(JSON.stringify({ threads: [] }), { status: 200 }),
          );
        }
        if (url.includes("/threads/") && url.endsWith("/messages")) {
          return Promise.resolve(
            new Response(JSON.stringify({ messages: [] }), { status: 200 }),
          );
        }
        return Promise.reject(new Error(`Unexpected URL ${url}`));
      },
    );
    const harness = createHeaderMockCore({}, { "X-CSRF": "1" });
    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = harness.core as unknown as WebInspectorElement["core"];

    const internals = inspector as unknown as InspectorThreadViewInternals;
    internals.isOpen = true;
    internals.selectedMenu = "threads";
    internals.selectedThreadId = "thread-1";
    internals._threads = [
      {
        id: "thread-1",
        name: "Thread 1",
        agentId: "alpha",
        updatedAt: "2026-06-25T10:00:00.000Z",
      },
    ];
    inspector.requestUpdate();
    await inspector.updateComplete;

    await vi.waitFor(() => {
      expect(
        fetchMock.mock.calls.filter((call) =>
          String(call[0]).endsWith("/threads/thread-1/events"),
        ),
      ).toHaveLength(1);
    });

    harness.emitHeadersChanged({ "X-CSRF": "2" });

    let eventCalls: unknown[][] = [];
    await vi.waitFor(() => {
      eventCalls = fetchMock.mock.calls.filter((call) =>
        String(call[0]).endsWith("/threads/thread-1/events"),
      );
      expect(eventCalls).toHaveLength(2);
    });
    expect(headersOf(eventCalls.at(-1)!)).toMatchObject({
      "X-CSRF": "2",
    });
  });

  it("shows the guided Threads setup preview when thread listing is unavailable without fetching threads", async () => {
    const { agent } = createMockAgent("alpha");
    const harness = createHeaderMockCore(
      { alpha: agent },
      { "X-CSRF": "1" },
      { list: false },
      true,
    );

    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = harness.core as unknown as WebInspectorElement["core"];
    harness.emitAgentsChanged();

    const internals = inspector as unknown as {
      isOpen: boolean;
      selectedMenu: "home" | "threads";
      handleMenuSelect: (key: "threads") => void;
    };
    internals.isOpen = true;
    internals.selectedMenu = "threads";
    internals.handleMenuSelect("threads");
    inspector.requestUpdate();
    await inspector.updateComplete;

    const text = inspector.shadowRoot?.textContent ?? "";
    expect(text).toContain(
      "Production-grade chat threads without the complexity. Self hostable.",
    );
    expect(text).not.toContain("Threads are unavailable.");
    expect(text).toContain("Talk to an Engineer");
    expect(text).not.toContain("Sign up for Intelligence");
    const ctaLabels = Array.from(
      inspector.shadowRoot?.querySelectorAll<HTMLAnchorElement>("a") ?? [],
    ).map((anchor) => anchor.textContent?.trim());
    expect(
      ctaLabels.filter((label) => label === "Talk to an Engineer"),
    ).toEqual(["Talk to an Engineer", "Talk to an Engineer"]);
    const engineer = inspector.shadowRoot?.querySelector<HTMLAnchorElement>(
      '[data-inspector-locked-feature-talk="threads"]',
    );
    expect(engineer?.closest("#cpk-main-scroll")).not.toBeNull();
    expect(inspector.shadowRoot?.querySelector("cpk-thread-list")).toBeNull();
    expect(text).toContain("Rich Threads");
    expect(text).not.toContain("No threads yet");
    expect(
      fetchMock.mock.calls.some((call) => String(call[0]).includes("/threads")),
    ).toBe(false);
  });

  it("keeps Threads-only engineer attribution when metadata action is absent", async () => {
    const { agent } = createMockAgent("alpha");
    const harness = createHeaderMockCore(
      { alpha: agent },
      {},
      { list: false },
      false,
    );

    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = harness.core as unknown as WebInspectorElement["core"];
    harness.emitAgentsChanged();

    const internals = inspector as unknown as {
      isOpen: boolean;
      selectedMenu: "home" | "threads";
      handleMenuSelect: (key: "threads") => void;
    };
    internals.isOpen = true;
    internals.selectedMenu = "threads";
    internals.handleMenuSelect("threads");
    inspector.requestUpdate();
    await inspector.updateComplete;

    const signup = inspector.shadowRoot?.querySelector<HTMLAnchorElement>(
      'a[href^="https://dashboard.operations.copilotkit.ai/sign-in"]',
    );
    const engineer = inspector.shadowRoot?.querySelector<HTMLAnchorElement>(
      'a[href^="https://www.copilotkit.ai/talk-to-an-engineer"]',
    );

    expect(signup).toBeNull();
    expect(engineer).not.toBeNull();

    const distinctId = new URL(engineer!.href).searchParams.get(
      "posthog_distinct_id",
    );
    expect(distinctId).toMatch(/^[0-9a-f-]{36}$/);

    const engineerUrl = new URL(engineer!.href);
    expect(engineerUrl.origin).toBe("https://www.copilotkit.ai");
    expect(engineerUrl.pathname).toBe("/talk-to-an-engineer");
    expect(engineerUrl.searchParams.get("ref")).toBe("cpk-inspector-threads");
    expectNoUtmParams(engineerUrl);
    expect(engineerUrl.searchParams.get("posthog_distinct_id")).toBe(
      distinctId,
    );
  });

  it("tracks Threads tab clicks through the rendered inspector menu", async () => {
    const { agent } = createMockAgent("alpha");
    const harness = createHeaderMockCore(
      { alpha: agent },
      {},
      { list: false },
      false,
    );

    localStorage.setItem(
      "cpk:inspector:state",
      JSON.stringify({
        selectedMenu: "ag-ui-events",
        hasOpenedInspector: true,
      }),
    );
    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = harness.core as unknown as WebInspectorElement["core"];
    harness.emitAgentsChanged();

    const internals = inspector as unknown as { isOpen: boolean };
    internals.isOpen = true;
    inspector.requestUpdate();
    await inspector.updateComplete;

    const threadsButton = Array.from(
      inspector.shadowRoot?.querySelectorAll<HTMLButtonElement>("button") ?? [],
    ).find((button) => button.textContent?.trim() === "Rich Threads");
    expect(threadsButton, "Threads menu button should render").toBeDefined();

    threadsButton!.click();
    await inspector.updateComplete;
    await Promise.resolve();

    const threadsTabClick = telemetryPosts().find(
      (post) => post.event === "oss.inspector.threads_tab_clicked",
    );
    expect(threadsTabClick).toBeDefined();
    expect(threadsTabClick!.properties).toMatchObject({
      intelligence_status: "intelligence_not_enabled",
      thread_service_status: "unavailable",
      telemetry_disabled: false,
    });
    expect(threadsTabClick!.properties.distinct_id).toMatch(/^[0-9a-f-]{36}$/);
    if (threadsTabClick!.properties.posthog_distinct_id !== undefined) {
      expect(threadsTabClick!.properties.posthog_distinct_id).toBe(
        threadsTabClick!.properties.distinct_id,
      );
    }
  });

  it("renders example threads and the deselected overview when enabled thread history is empty", async () => {
    const { agent } = createMockAgent("alpha");
    const harness = createHeaderMockCore({ alpha: agent }, {}, {}, true);

    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = harness.core as unknown as WebInspectorElement["core"];
    harness.emitAgentsChanged();

    const internals = inspector as unknown as {
      isOpen: boolean;
      selectedMenu: "home" | "threads";
      handleMenuSelect: (key: "threads") => void;
    };
    internals.isOpen = true;
    internals.selectedMenu = "threads";
    internals.handleMenuSelect("threads");
    inspector.requestUpdate();
    await inspector.updateComplete;

    await vi.waitFor(() => {
      const text = threadListText(inspector);
      expect(text).toContain("Realtime thread sync");
      expect(text).toContain("Manage saved conversations");
      expect(text).toContain("Inspect durable run history");
    });

    const text = inspector.shadowRoot?.textContent ?? "";
    expect(text).toContain("Threads are persistent, inspectable conversations");
    expect(text).toContain(
      "Take a tour with the example threads in the sidebar.",
    );
    const threadsDocs = inspector.shadowRoot?.querySelector<HTMLAnchorElement>(
      'a[href^="https://docs.copilotkit.ai/threads"]',
    );
    expect(threadsDocs?.textContent?.trim()).toBe("Learn how Threads work");
    const threadsDocsUrl = new URL(threadsDocs!.href);
    expect(threadsDocsUrl.origin).toBe("https://docs.copilotkit.ai");
    expect(threadsDocsUrl.pathname).toBe("/threads");
    expect(threadsDocsUrl.searchParams.get("ref")).toBe(
      "cpk-inspector-threads",
    );
    expectNoUtmParams(threadsDocsUrl);
    const intelligence = inspector.shadowRoot?.querySelector<HTMLAnchorElement>(
      '#cpk-main-scroll a[href^="https://intelligence.copilotkit.ai/?ref="]',
    );
    expect(intelligence?.textContent?.trim()).toBe("Sign up for Intelligence");
    const intelligenceUrl = new URL(intelligence!.href);
    expect(intelligenceUrl.origin).toBe("https://intelligence.copilotkit.ai");
    expect(intelligenceUrl.pathname).toBe("/");
    expect(intelligenceUrl.searchParams.get("ref")).toBe(
      "cpk-inspector-threads",
    );
    expectNoUtmParams(intelligenceUrl);
    expect(threadListText(inspector)).toContain("Example");
    expect(text).not.toContain("No threads yet");
    expect(
      inspector.shadowRoot?.querySelector("cpk-thread-details"),
    ).toBeNull();
    expect(
      (inspector as unknown as InspectorThreadViewInternals).selectedThreadId,
    ).toBeNull();

    const engineer = inspector.shadowRoot?.querySelector<HTMLAnchorElement>(
      'a[href^="https://www.copilotkit.ai/talk-to-an-engineer"]',
    );
    const engineerUrl = new URL(engineer!.href);
    expect(engineerUrl.origin).toBe("https://www.copilotkit.ai");
    expect(engineerUrl.pathname).toBe("/talk-to-an-engineer");
    expect(engineerUrl.searchParams.get("ref")).toBe("cpk-inspector-threads");
    expectNoUtmParams(engineerUrl);
    expect(engineer?.closest("#cpk-main-scroll")).toBeNull();
  });

  it("does not render example threads once real threads are present", async () => {
    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = createHeaderMockCore({}, {}, {}, true)
      .core as unknown as WebInspectorElement["core"];

    const internals = inspector as unknown as InspectorThreadViewInternals;
    internals.isOpen = true;
    internals.selectedMenu = "threads";
    internals._threads = [
      {
        id: "real-thread",
        name: "Real customer thread",
        agentId: "alpha",
        updatedAt: "2026-06-25T10:00:00.000Z",
      },
    ];
    internals._threadsByAgent = new Map([["alpha", internals._threads]]);
    inspector.requestUpdate();
    await inspector.updateComplete;

    const text = threadListText(inspector);
    expect(text).toContain("Real customer thread");
    expect(text).not.toContain("Realtime thread sync");
    expect(text).not.toContain("Example");
  });

  it("selects an example thread, shows the tour, and toggles back to the overview on second click", async () => {
    const { agent } = createMockAgent("alpha");
    const harness = createHeaderMockCore({ alpha: agent }, {}, {}, true);

    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = harness.core as unknown as WebInspectorElement["core"];
    harness.emitAgentsChanged();

    const internals = inspector as unknown as {
      isOpen: boolean;
      selectedMenu: "home" | "threads";
      handleMenuSelect: (key: "threads") => void;
      selectedThreadId: string | null;
    };
    internals.isOpen = true;
    internals.selectedMenu = "threads";
    internals.handleMenuSelect("threads");
    inspector.requestUpdate();
    await inspector.updateComplete;

    await vi.waitFor(() => {
      expect(threadListText(inspector)).toContain("Realtime thread sync");
    });

    const threadList = inspector.shadowRoot?.querySelector("cpk-thread-list");
    const firstRow =
      threadList?.shadowRoot?.querySelector<HTMLElement>(".cpk-tl__item");
    expect(firstRow).toBeDefined();

    firstRow!.click();
    await inspector.updateComplete;
    await vi.waitFor(() => {
      expect(internals.selectedThreadId).toBe("example-realtime-sync");
      expect(
        inspector.shadowRoot?.querySelector("cpk-thread-details"),
      ).not.toBe(null);
      expect(inspector.shadowRoot?.textContent ?? "").toContain(
        "Read the run as a story",
      );
    });

    firstRow!.click();
    await inspector.updateComplete;

    await vi.waitFor(() => {
      expect(internals.selectedThreadId).toBeNull();
      expect(
        inspector.shadowRoot?.querySelector("cpk-thread-details"),
      ).toBeNull();
      expect(inspector.shadowRoot?.textContent ?? "").toContain(
        "Threads are persistent, inspectable conversations",
      );
    });
  });

  it("persists example tour dismissal so it does not auto-open again", async () => {
    const stored = new Map<string, string>([
      [
        "cpk:inspector:state",
        JSON.stringify({
          isOpen: true,
          selectedMenu: "threads",
          hasOpenedInspector: true,
        }),
      ],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
      clear: () => stored.clear(),
      get length() {
        return stored.size;
      },
      key: (index: number) => Array.from(stored.keys())[index] ?? null,
    });

    const { agent } = createMockAgent("alpha");
    const harness = createHeaderMockCore({ alpha: agent }, {}, {}, false);

    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = harness.core as unknown as WebInspectorElement["core"];
    harness.emitAgentsChanged();

    const internals = inspector as unknown as {
      isOpen: boolean;
      selectedMenu: "home" | "threads";
      handleMenuSelect: (key: "threads") => void;
    };
    internals.isOpen = true;
    internals.selectedMenu = "threads";
    internals.handleMenuSelect("threads");
    inspector.requestUpdate();
    await inspector.updateComplete;

    await vi.waitFor(() => {
      expect(threadListText(inspector)).toContain("Realtime thread sync");
    });

    const firstRow = inspector.shadowRoot
      ?.querySelector("cpk-thread-list")
      ?.shadowRoot?.querySelector<HTMLElement>(".cpk-tl__item");
    firstRow!.click();
    await inspector.updateComplete;

    await vi.waitFor(() => {
      expect(inspector.shadowRoot?.textContent ?? "").toContain(
        "Read the run as a story",
      );
    });

    const skip = Array.from(
      inspector.shadowRoot?.querySelectorAll<HTMLButtonElement>("button") ?? [],
    ).find((button) => button.textContent?.trim() === "Skip");
    expect(skip).toBeDefined();
    skip!.click();
    await inspector.updateComplete;

    expect(stored.get("cpk:inspector:threads-example-tour:v1")).toContain(
      '"dismissed":true',
    );

    const secondInspector = new WebInspectorElement();
    document.body.appendChild(secondInspector);
    secondInspector.core =
      harness.core as unknown as WebInspectorElement["core"];
    harness.emitAgentsChanged();
    const secondInternals = secondInspector as unknown as {
      isOpen: boolean;
      handleMenuSelect: (key: "threads") => void;
    };
    secondInternals.isOpen = true;
    secondInternals.handleMenuSelect("threads");
    await secondInspector.updateComplete;

    await vi.waitFor(() => {
      expect(threadListText(secondInspector)).toContain("Realtime thread sync");
    });

    const secondRow = secondInspector.shadowRoot
      ?.querySelector("cpk-thread-list")
      ?.shadowRoot?.querySelector<HTMLElement>(".cpk-tl__item");
    secondRow!.click();
    await secondInspector.updateComplete;

    await vi.waitFor(() => {
      expect(
        secondInspector.shadowRoot?.querySelector("cpk-thread-details"),
      ).not.toBeNull();
    });
    expect(secondInspector.shadowRoot?.textContent ?? "").not.toContain(
      "Read the run as a story",
    );
    expect(secondInspector.shadowRoot?.textContent ?? "").toContain(
      "Show tour",
    );

    const showTour = Array.from(
      secondInspector.shadowRoot?.querySelectorAll<HTMLButtonElement>(
        "button",
      ) ?? [],
    ).find((button) => button.textContent?.trim() === "Show tour");
    expect(showTour).toBeDefined();
    showTour!.click();
    await secondInspector.updateComplete;

    await vi.waitFor(() => {
      expect(secondInspector.shadowRoot?.textContent ?? "").toContain(
        "Read the run as a story",
      );
    });
  });

  it("tracks example thread selection and tour dismissal telemetry", async () => {
    const { agent } = createMockAgent("alpha");
    const harness = createHeaderMockCore({ alpha: agent }, {}, {}, false);

    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = harness.core as unknown as WebInspectorElement["core"];
    harness.emitAgentsChanged();

    const internals = inspector as unknown as {
      isOpen: boolean;
      selectedMenu: "home" | "threads";
      handleMenuSelect: (key: "threads") => void;
    };
    internals.isOpen = true;
    internals.selectedMenu = "threads";
    internals.handleMenuSelect("threads");
    inspector.requestUpdate();
    await inspector.updateComplete;

    await vi.waitFor(() => {
      expect(threadListText(inspector)).toContain("Realtime thread sync");
    });

    const firstRow = inspector.shadowRoot
      ?.querySelector("cpk-thread-list")
      ?.shadowRoot?.querySelector<HTMLElement>(".cpk-tl__item");
    firstRow!.click();
    await inspector.updateComplete;

    await vi.waitFor(() => {
      expect(inspector.shadowRoot?.textContent ?? "").toContain(
        "Read the run as a story",
      );
    });

    const skip = Array.from(
      inspector.shadowRoot?.querySelectorAll<HTMLButtonElement>("button") ?? [],
    ).find((button) => button.textContent?.trim() === "Skip");
    skip!.click();
    await inspector.updateComplete;

    const posts = telemetryPosts();
    expect(
      posts.some(
        (post) => post.event === "oss.inspector.threads_example_selected",
      ),
    ).toBe(true);
    expect(
      posts.some(
        (post) => post.event === "oss.inspector.threads_example_tour_started",
      ),
    ).toBe(true);
    const stepViewed = posts.find(
      (post) => post.event === "oss.inspector.threads_example_tour_step_viewed",
    );
    expect(stepViewed?.properties).toMatchObject({
      example_kind: "realtime_sync",
      tour_step: 1,
    });
    const dismissed = posts.find(
      (post) => post.event === "oss.inspector.threads_example_tour_dismissed",
    );
    expect(dismissed?.properties).toMatchObject({
      example_kind: "realtime_sync",
      dismiss_method: "skip",
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Wave 6 — Memories tab + cpk-memory-list coverage
// ─────────────────────────────────────────────────────────────────────────
//
// 6.1  Helpers: makeCoreWithMemory / makeCoreNoIntelligence / mountMemories
// 6.2  Subscription: inspector._memories is seeded from store
// 6.3  Tab presence: "Learning" primary navigation appears in the rendered menu
// 6.4  View states: locked teaser vs. enabled empty vs. enabled with cards
// 6.5  cpk-memory-list: cards, kind filter, search filter, empty state
// 6.6  Passive guard: inspector reads from core.getMemoryStore(), never creates its own

// ── 6.1  Helpers ──────────────────────────────────────────────────────────

type MemoryStoreState = {
  memories: Memory[];
  isLoading: boolean;
  isMutating: boolean;
  error: Error | null;
  context: null;
  sessionId: number;
  available: boolean;
  realtimeStatus: "connecting" | "connected" | "degraded" | "unavailable";
};

/**
 * Returns a minimal mock memory store seeded with the given memories and
 * availability flag. The `select(selector)` method returns an Observable-like
 * that calls the subscriber once synchronously with the derived value, then
 * never again — sufficient for the inspector's subscription wiring.
 */
function makeMockMemoryStore(
  memories: Memory[],
  available: boolean,
  realtimeStatus: MemoryStoreState["realtimeStatus"] = "connected",
): { store: ReturnType<typeof buildStore>; state: MemoryStoreState } {
  const state: MemoryStoreState = {
    memories,
    isLoading: false,
    isMutating: false,
    error: null,
    context: null,
    sessionId: 0,
    available,
    realtimeStatus,
  };

  function buildStore() {
    return {
      getState: () => state,
      select: <T>(selector: (s: MemoryStoreState) => T) => ({
        subscribe: (cb: (v: T) => void) => {
          cb(selector(state));
          return { unsubscribe: () => undefined };
        },
      }),
    };
  }

  const store = buildStore();
  return { store, state };
}

type MemoryMockCore = {
  agents: Record<string, AbstractAgent>;
  context: Record<string, unknown>;
  properties: Record<string, unknown>;
  telemetryDisabled: boolean;
  runtimeConnectionStatus: CopilotKitCoreRuntimeConnectionStatus;
  intelligence: { wsUrl: string } | undefined;
  licenseStatus?: "valid" | "none" | "expired" | "unknown";
  resolveHeaders?: () => Record<string, string>;
  subscribe: (subscriber: CopilotKitCoreSubscriber) => {
    unsubscribe: () => void;
  };
  getThreadStores: () => Record<string, never>;
  getThreadStore: (agentId: string) => undefined;
  getMemoryStore: () => ReturnType<typeof makeMockMemoryStore>["store"];
};

/**
 * Returns a mock core with an intelligence property set (so the memories view
 * is not locked by the intelligence guard) and a memory store seeded with the
 * supplied memories. Pass `available: false` to simulate memories being
 * unavailable (which also locks the view).
 */
function makeCoreWithMemory(
  memories: Memory[],
  opts: {
    available?: boolean;
    telemetryDisabled?: boolean;
    realtimeStatus?: MemoryStoreState["realtimeStatus"];
    licenseStatus?: "valid" | "none" | "expired" | "unknown";
  } = {},
): MemoryMockCore {
  const available = opts.available ?? true;
  const { store } = makeMockMemoryStore(
    memories,
    available,
    opts.realtimeStatus ?? "connected",
  );

  return {
    agents: {},
    context: {},
    properties: {},
    telemetryDisabled: opts.telemetryDisabled ?? false,
    runtimeConnectionStatus: CopilotKitCoreRuntimeConnectionStatus.Connected,
    // Intelligence present → locked teaser is NOT shown (unless available=false).
    intelligence: { wsUrl: "wss://localhost" },
    licenseStatus: opts.licenseStatus,
    subscribe: (_subscriber: CopilotKitCoreSubscriber) => ({
      unsubscribe: () => undefined,
    }),
    getThreadStores: () => ({}),
    getThreadStore: (_agentId: string) => undefined,
    getMemoryStore: () => store,
  };
}

/**
 * Returns a mock core that has NO intelligence property. Used to assert the
 * locked teaser regardless of memory availability.
 */
function makeCoreNoIntelligence(): MemoryMockCore {
  const { store } = makeMockMemoryStore([], true);

  return {
    agents: {},
    context: {},
    properties: {},
    telemetryDisabled: false,
    runtimeConnectionStatus: CopilotKitCoreRuntimeConnectionStatus.Connected,
    intelligence: undefined,
    subscribe: (_subscriber: CopilotKitCoreSubscriber) => ({
      unsubscribe: () => undefined,
    }),
    getThreadStores: () => ({}),
    getThreadStore: (_agentId: string) => undefined,
    getMemoryStore: () => store,
  };
}

/**
 * Mounts a `<cpk-web-inspector>` with the given core, opens it, and switches
 * to the memories tab. Returns the element ready for assertion.
 */
async function mountMemories(
  core: MemoryMockCore,
): Promise<WebInspectorElement> {
  const el = new WebInspectorElement();
  document.body.appendChild(el);
  // CopilotKitCore is a full class — our mock covers what the inspector reads.
  el.core = core as unknown as WebInspectorElement["core"];

  // Open the inspector window so the tab content is rendered.
  const internals = el as unknown as {
    isOpen: boolean;
    handleMenuSelect: (key: string) => void;
  };
  internals.isOpen = true;
  internals.handleMenuSelect("memories");
  (el as unknown as { selectedMenu: string }).selectedMenu = "memories";
  el.requestUpdate();
  await el.updateComplete;

  await el.updateComplete;
  return el;
}

// ── 6.2  Subscription ─────────────────────────────────────────────────────

describe("WebInspectorElement memories — subscription", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
      get length() {
        return 0;
      },
      key: () => null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("seeds _memories from core.getMemoryStore() on Memories-tab activation", async () => {
    const oneMemory: Memory = {
      id: "m1",
      kind: "topical",
      scope: "user",
      content: "Likes dogs",
      sourceThreadIds: [],
      invalidatedAt: null,
    };

    const core = makeCoreWithMemory([oneMemory]);
    const el = await mountMemories(core);

    const ids = (el as unknown as { _memories: Memory[] })._memories.map(
      (m) => m.id,
    );

    expect(ids).toEqual(["m1"]);
  });
});

// ── 6.3  Tab presence ─────────────────────────────────────────────────────

describe("WebInspectorElement memories — tab presence", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
      get length() {
        return 0;
      },
      key: () => null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders Learning primary navigation in the inspector menu", async () => {
    const core = makeCoreWithMemory([]);
    const el = await mountMemories(core);

    const buttons = Array.from(
      el.shadowRoot?.querySelectorAll<HTMLButtonElement>("button") ?? [],
    );
    const learningButton = buttons.find((btn) =>
      btn.textContent?.trim().includes("Learning"),
    );

    expect(
      learningButton,
      "Learning workbench navigation should render",
    ).toBeDefined();
  });
});

// ── 6.4  View states ──────────────────────────────────────────────────────

describe("WebInspectorElement memories — view states", () => {
  async function learningSurface(el: WebInspectorElement) {
    await el.updateComplete;
    const view = el.shadowRoot?.querySelector<HTMLElement>("cpk-learning-view");
    expect(view, "Learning surface should render").not.toBeNull();
    await (view as HTMLElement & { updateComplete: Promise<void> })
      .updateComplete;
    return view!;
  }

  function learningPreview(el: WebInspectorElement) {
    const preview = el.shadowRoot?.querySelector<HTMLElement>(
      '[data-inspector-locked-feature="memory"]',
    );
    expect(preview, "Learning preview should render").not.toBeNull();
    return preview!;
  }

  beforeEach(() => {
    document.body.innerHTML = "";
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
      get length() {
        return 0;
      },
      key: () => null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const landingSnapshot: InspectorLearningSnapshotV1 = {
    schemaVersion: 1,
    projectKey: "project-safe-key",
    snapshotVersion: "snapshot-landing",
    webAppOrigin: "https://intelligence.customer.example",
    configuration: { state: "not_configured" },
    pendingThreadCount: 0,
    run: { hasActiveRun: false, hasEverSucceeded: false, latest: null },
    pendingCandidateCount: 0,
    skillsPage: {
      page: 1,
      pageSize: 3,
      total: 0,
      totalPages: 0,
      items: [],
    },
    insightsPage: {
      page: 1,
      pageSize: 4,
      total: 0,
      totalPages: 0,
      items: [],
    },
    links: {
      learning: "https://intelligence.customer.example/learning",
      candidates: null,
      runs: null,
    },
  };

  const resultsSnapshot = (
    overrides: Partial<InspectorLearningSnapshotV1> = {},
  ): InspectorLearningSnapshotV1 => ({
    ...landingSnapshot,
    snapshotVersion: "snapshot-results",
    configuration: {
      state: "configured",
      container: { id: "container-1", name: "Checkout Assistant" },
    },
    run: { hasActiveRun: false, hasEverSucceeded: true, latest: null },
    skillsPage: {
      page: 1,
      pageSize: 3,
      total: 0,
      totalPages: 0,
      items: [],
    },
    insightsPage: {
      page: 1,
      pageSize: 4,
      total: 1,
      totalPages: 1,
      items: [
        {
          id: "insight-1",
          statement: "Confirm the order before giving refund guidance.",
          impact: "Customers get an accurate next step.",
          totalThreadCount: 1,
          evidenceTruncated: false,
          evidence: [
            {
              status: "available",
              threadId: "thread-1",
              threadName: "Refund request #1798",
              messageIds: ["message-1"],
              updatedAt: "2026-09-03T19:00:00.000Z",
            },
          ],
        },
      ],
    },
    links: {
      learning: "https://intelligence.customer.example/learning",
      candidates: null,
      runs: null,
    },
    ...overrides,
  });

  const learningCore = (
    fetch: ReturnType<typeof vi.fn>,
    agents: Record<string, AbstractAgent> = {},
  ) =>
    Object.assign(makeCoreWithMemory([]), {
      agents,
      runtimeUrl: "https://runtime.customer.example/api/copilotkit",
      runtimeTransport: "rest" as const,
      inspectorLearning: true,
      ɵruntimeFetch: fetch,
      resolveHeaders: () => ({}),
    });

  // #1937: the Learning request used to ALSO pass a separately
  // resolved `headers:` snapshot alongside `fetch: core.ɵruntimeFetch`,
  // which already resolves and overlays current headers at send time. That
  // called the header builder twice per request and could let a header the
  // builder stopped returning ride along on the (never-overlaid-again)
  // static snapshot. `ɵruntimeFetch` is the ONLY thing that should resolve
  // headers for this request.
  it("resolves headers once per Learning request through ɵruntimeFetch, and drops a header the builder stopped returning", async () => {
    const state = { includeStaleKey: true };
    const resolveHeadersSpy = vi.fn(() => ({
      Authorization: "Bearer constant",
      ...(state.includeStaleKey ? { "X-Old-Key": "stale" } : {}),
    }));
    const requests: Array<Record<string, string>> = [];
    // Mirrors the real `ɵruntimeFetch` contract: resolve the current headers
    // once, overlay them onto the request, then send it.
    const runtimeFetch = vi.fn(
      async (
        _input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> => {
        const resolved = await resolveHeadersSpy();
        const headers = {
          ...(init?.headers as Record<string, string> | undefined),
          ...resolved,
        };
        requests.push(headers);
        return new Response(JSON.stringify(resultsSnapshot()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    const core = Object.assign(learningCore(runtimeFetch), {
      resolveHeaders: resolveHeadersSpy,
    });

    const el = await mountMemories(core);
    const view = await learningSurface(el);
    await vi.waitFor(() => {
      expect(
        view.shadowRoot?.querySelector("[data-learning-state='results']"),
      ).not.toBeNull();
    });

    // Discriminating assertion first: exactly one resolve for this one
    // Learning request. A separately `await`-ed `headers:` snapshot on top
    // of `ɵruntimeFetch`'s own resolve would call the builder twice.
    expect(resolveHeadersSpy).toHaveBeenCalledTimes(1);
    expect(requests[0]?.["X-Old-Key"]).toBe("stale");
    expect(requests[0]?.Authorization).toBe("Bearer constant");

    state.includeStaleKey = false;
    await (
      el as unknown as { refreshLearningSnapshot: () => Promise<void> }
    ).refreshLearningSnapshot();

    await vi.waitFor(() => {
      expect(resolveHeadersSpy).toHaveBeenCalledTimes(2);
    });
    expect(requests.at(-1)?.["X-Old-Key"]).toBeUndefined();
    expect(requests.at(-1)?.Authorization).toBe("Bearer constant");
  });

  it("advances the Learning preview copy action into setup progress before capability is available", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const core = Object.assign(makeCoreNoIntelligence(), {
      runtimeUrl: "https://runtime.customer.example/api/copilotkit",
      runtimeTransport: "rest" as const,
    });
    const el = await mountMemories(core);
    const internals = el as unknown as {
      learningSupported: boolean;
      learningSnapshot: InspectorLearningSnapshotV1 | null;
      learningSetupMarker: {
        runtimeUrl: string;
        agentId: string | null;
      } | null;
      selectedMenu: string;
    };
    const landing = learningPreview(el);
    expect(landing?.textContent).toContain(
      "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
    );
    // The Learning pane asks for Learning. It used to borrow the Threads
    // target, so this button copied a Threads prompt and announced itself as
    // one, on the Learning landing page
    // (OSS-1151).
    const copy = landing?.querySelector<HTMLButtonElement>(
      '[data-inspector-feature-setup-prompt="memory"]',
    );
    expect(copy).not.toBeNull();
    copy?.click();

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledOnce();
      expect(internals.learningSetupMarker).toMatchObject({
        runtimeUrl: "https://runtime.customer.example/api/copilotkit",
        agentId: null,
      });
    });
    // What the developer actually pastes. `add-learning` refuses cleanly
    // through `feature/stop` when a prerequisite is missing, which is why the
    // route beats this pane guessing at one.
    expect(String(writeText.mock.calls[0]?.[0])).toContain(
      "?intent=add-learning",
    );
    expect(copy?.getAttribute("aria-label")).toContain("Learning");
    expect(internals.selectedMenu).toBe("memories");
    await el.updateComplete;
    const view = el.shadowRoot?.querySelector<HTMLElement>("cpk-learning-view");
    await (view as HTMLElement & { updateComplete: Promise<void> })
      .updateComplete;
    expect(
      view?.shadowRoot?.querySelector('[data-learning-state="setup"]'),
    ).not.toBeNull();
    expect(view?.shadowRoot?.textContent).toContain(
      "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
    );
    expect(view?.shadowRoot?.textContent).toContain("Copy the setup prompt");
    expect(view?.shadowRoot?.textContent).toContain("Run the setup prompt");
    expect(view?.shadowRoot?.textContent).not.toContain("will continue");
    expect(
      view?.shadowRoot?.querySelector(".step")?.classList.contains("complete"),
    ).toBe(true);

    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    view?.shadowRoot?.querySelector<HTMLButtonElement>(".copy-again")?.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => {
      const updatedView =
        el.shadowRoot?.querySelector<HTMLElement>("cpk-learning-view");
      expect(
        updatedView?.shadowRoot?.querySelector<HTMLButtonElement>(".copy-again")
          ?.textContent,
      ).toContain("Copied!");
    });
    const resetCallIndex = timeoutSpy.mock.calls.findIndex(
      ([, delay]) => delay === 2_000,
    );
    const resetCall = timeoutSpy.mock.calls[resetCallIndex];
    expect(resetCall).toBeDefined();
    (resetCall?.[0] as () => void)();
    clearTimeout(timeoutSpy.mock.results[resetCallIndex]?.value);
    await vi.waitFor(() => {
      const updatedView =
        el.shadowRoot?.querySelector<HTMLElement>("cpk-learning-view");
      expect(
        updatedView?.shadowRoot?.querySelector<HTMLButtonElement>(".copy-again")
          ?.textContent,
      ).toContain("Copy prompt again");
    });
    timeoutSpy.mockRestore();

    view?.shadowRoot
      ?.querySelector<HTMLButtonElement>(".pane-actions button")
      ?.click();
    await el.updateComplete;
    expect(internals.learningSetupMarker).toBeNull();
    expect(learningPreview(el)?.textContent).toContain(
      "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
    );
  });

  it("keeps all-agents Learning unscoped when several agents are present", () => {
    const alpha = createMockAgent("alpha").agent;
    const beta = createMockAgent("beta").agent;
    const core = makeCoreWithMemory([]);
    core.agents = { alpha, beta };
    const el = createInspectorWithCore(core as unknown as MockCore);
    const internals = el as unknown as {
      selectedContext: string;
      getLearningAgentId: () => string | null;
    };

    internals.selectedContext = "all-agents";
    expect(internals.getLearningAgentId()).toBeNull();
    internals.selectedContext = "beta";
    expect(internals.getLearningAgentId()).toBe("beta");
  });

  it("keeps Skills and Insights pagination independent through the integrated pane", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const skillsPage = Number(url.searchParams.get("skillsPage") ?? "1");
      const insightsPage = Number(url.searchParams.get("insightsPage") ?? "1");
      return new Response(
        JSON.stringify(
          resultsSnapshot({
            snapshotVersion: `snapshot-${skillsPage}-${insightsPage}`,
            skillsPage: {
              page: skillsPage,
              pageSize: 3,
              total: 4,
              totalPages: 2,
              items: Array.from(
                { length: skillsPage === 1 ? 3 : 1 },
                (_, index) => ({
                  id: `skill-${skillsPage}-${index}`,
                  name: `skill-page-${skillsPage}-${index}`,
                  description: "Use this Skill for support requests.",
                  revision: 1,
                  skillMd: "# Skill",
                  sourceInsight: null,
                }),
              ),
            },
            insightsPage: {
              ...resultsSnapshot().insightsPage,
              page: insightsPage,
              total: 5,
              totalPages: 2,
              items: Array.from(
                { length: insightsPage === 1 ? 4 : 1 },
                (_, index) => ({
                  ...resultsSnapshot().insightsPage.items[0]!,
                  id: `insight-${insightsPage}-${index}`,
                }),
              ),
            },
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const el = await mountMemories(learningCore(fetch));
    const view = await learningSurface(el);
    await vi.waitFor(() => {
      expect(
        view.shadowRoot?.querySelector("[data-learning-state='results']"),
      ).not.toBeNull();
    });

    view.shadowRoot
      ?.querySelector<HTMLButtonElement>(
        "nav[aria-label='insights pages'] button:last-child",
      )
      ?.click();
    await vi.waitFor(() => {
      expect(
        fetch.mock.calls.some(([input]) =>
          String(input).includes("skillsPage=1&insightsPage=2"),
        ),
      ).toBe(true);
      expect(
        (
          view as HTMLElement & {
            snapshot: InspectorLearningSnapshotV1 | null;
          }
        ).snapshot?.insightsPage.page,
      ).toBe(2);
    });

    view.shadowRoot
      ?.querySelector<HTMLButtonElement>(
        "nav[aria-label='skills pages'] button:last-child",
      )
      ?.click();
    await vi.waitFor(() => {
      expect(
        fetch.mock.calls.some(([input]) =>
          String(input).includes("skillsPage=2&insightsPage=2"),
        ),
      ).toBe(true);
    });
    el.remove();
  });

  it("clears the prior scope and refetches when the Inspector agent changes", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const agentId = url.searchParams.get("agentId");
      return new Response(
        JSON.stringify(
          resultsSnapshot({
            projectKey: agentId ? `project-${agentId}` : "project-all",
            snapshotVersion: agentId ? `snapshot-${agentId}` : "snapshot-all",
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const alpha = createMockAgent("alpha").agent;
    const beta = createMockAgent("beta").agent;
    const el = await mountMemories(learningCore(fetch, { alpha, beta }));
    const internals = el as unknown as {
      contextOptions: Array<{ key: string; label: string }>;
      handleContextOptionSelect: (key: string) => void;
      learningSnapshot: InspectorLearningSnapshotV1 | null;
    };
    await vi.waitFor(() => {
      expect(internals.learningSnapshot?.projectKey).toBe("project-all");
    });

    internals.handleContextOptionSelect("beta");
    expect(internals.learningSnapshot).toBeNull();
    await vi.waitFor(() => {
      expect(internals.learningSnapshot?.projectKey).toBe("project-beta");
    });
    expect(
      fetch.mock.calls.some(([input]) =>
        String(input).includes("agentId=beta"),
      ),
    ).toBe(true);
    el.remove();
  });

  it("routes accessible evidence through the integrated Threads navigator", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify(resultsSnapshot()), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const el = await mountMemories(learningCore(fetch));
    const view = await learningSurface(el);
    await vi.waitFor(() => {
      expect(view.shadowRoot?.querySelector(".insight-row")).not.toBeNull();
    });
    const focusThread = vi.fn();
    (el as unknown as { focusThread: typeof focusThread }).focusThread =
      focusThread;

    view.shadowRoot?.querySelector<HTMLButtonElement>(".insight-row")?.click();
    await (view as HTMLElement & { updateComplete: Promise<void> })
      .updateComplete;
    view.shadowRoot
      ?.querySelector<HTMLButtonElement>(".evidence-link")
      ?.click();
    expect(focusThread).toHaveBeenCalledWith({
      threadId: "thread-1",
      messageId: "message-1",
    });
    el.remove();
  });

  it("renders a retryable data error when a pending action link is missing", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify(
            resultsSnapshot({
              pendingThreadCount: 2,
              links: {
                learning: "https://intelligence.customer.example/learning",
                candidates: null,
                runs: null,
              },
            }),
          ),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    );
    const el = await mountMemories(learningCore(fetch));
    const view = await learningSurface(el);

    await vi.waitFor(() => {
      expect(
        view.shadowRoot?.querySelector('[data-learning-state="error"]'),
      ).not.toBeNull();
    });
    expect(view.shadowRoot?.textContent).toContain(
      "Learning status unavailable",
    );
    expect(
      Array.from(
        view.shadowRoot?.querySelectorAll<HTMLButtonElement>("button") ?? [],
      ).some((button) => button.textContent?.trim() === "Retry"),
    ).toBe(true);
    expect(view.shadowRoot?.querySelector("a")).toBeNull();
    el.remove();
  });

  it("shows the plan status without Retry or polling when the Runtime answers 404", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 404 }));
    const el = await mountMemories(learningCore(fetch));
    const view = await learningSurface(el);

    await vi.waitFor(() => {
      expect(
        view.shadowRoot?.querySelector('[data-learning-state="error"]'),
      ).not.toBeNull();
      expect(view.shadowRoot?.textContent).toContain(
        "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
      );
    });
    expect(view.shadowRoot?.textContent).toContain(
      "Skills you already published keep reaching your agent.",
    );
    expect(view.shadowRoot?.textContent).not.toContain(
      "Learning status unavailable",
    );
    expect(
      Array.from(
        view.shadowRoot?.querySelectorAll<HTMLButtonElement>("button") ?? [],
      ).some((button) => button.textContent?.trim() === "Retry"),
    ).toBe(false);
    // A 404 is permanent for this Runtime, so the setup poll does not run.
    expect(
      (el as unknown as { learningPollTimer: unknown }).learningPollTimer,
    ).toBeNull();
    el.remove();
  });

  it("renders the Learning preview when the capability is absent", async () => {
    const core = makeCoreNoIntelligence();
    const el = await mountMemories(core);

    const preview = learningPreview(el);
    const text = preview.textContent ?? "";
    expect(text).toContain("Learning");
    expect(text).toContain(
      "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
    );
    expect(preview.querySelector("iframe")).not.toBeNull();
    const memoryList = el.shadowRoot?.querySelector("cpk-memory-list");
    expect(
      memoryList,
      "cpk-memory-list should NOT render when locked",
    ).toBeNull();
  });

  it("renders the Learning preview when a legacy Memory license is unavailable", async () => {
    const core = makeCoreWithMemory([], { licenseStatus: "none" });
    const el = await mountMemories(core);

    expect(learningPreview(el).textContent).toContain(
      "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
    );
    expect(el.shadowRoot?.querySelector("cpk-memory-list")).toBeNull();
  });

  it("offers the setup prompt from the Learning preview when capability is absent", async () => {
    const core = makeCoreNoIntelligence();
    const el = await mountMemories(core);
    const preview = learningPreview(el);

    expect(
      preview.querySelector('[data-inspector-feature-setup-prompt="memory"]'),
    ).not.toBeNull();
    expect(preview.textContent).toContain("Copy setup prompt");
  });

  it("renders the locked teaser when memories are unavailable", async () => {
    const core = makeCoreWithMemory([], { available: false });
    const el = await mountMemories(core);

    const text = el.shadowRoot?.textContent ?? "";
    expect(text).toContain("Learning");
    const memoryList = el.shadowRoot?.querySelector("cpk-memory-list");
    expect(
      memoryList,
      "cpk-memory-list should NOT render when unavailable",
    ).toBeNull();
  });

  it("does not render the legacy Memory list when Memory is available", async () => {
    const core = makeCoreWithMemory([], { available: true });
    const el = await mountMemories(core);

    expect(learningPreview(el).textContent).toContain(
      "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
    );
    expect(el.shadowRoot?.querySelector("cpk-memory-list")).toBeNull();
  });

  it("ignores a legacy Memory mutation error on the Learning surface", async () => {
    // INSP-2: a failed remove/update sets the store error while a valid list is
    // already on screen. That must NOT blank the list with the full-screen
    // "Failed to load learning data" state — the error is surfaced inline instead.
    const oneMemory: Memory = {
      id: "m1",
      kind: "topical",
      scope: "user",
      content: "Likes dogs",
      sourceThreadIds: [],
      invalidatedAt: null,
    };

    const core = makeCoreWithMemory([oneMemory]);
    const el = await mountMemories(core);

    // Simulate a mutation failure landing after the list is rendered.
    (el as unknown as { _memoriesError: Error | null })._memoriesError =
      new Error("could not delete memory");
    el.requestUpdate();
    await el.updateComplete;

    const text = learningPreview(el).textContent ?? "";
    expect(text).toContain(
      "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
    );
    expect(text).not.toContain("could not delete memory");
    expect(el.shadowRoot?.querySelector("cpk-memory-list")).toBeNull();
  });

  it("ignores a legacy Memory load error on the Learning surface", async () => {
    // INSP-2 counterpart: a snapshot-load failure (empty list) still shows the
    // full-screen "Failed to load learning data" state.
    const core = makeCoreWithMemory([]);
    const el = await mountMemories(core);

    (el as unknown as { _memoriesError: Error | null })._memoriesError =
      new Error("network down");
    el.requestUpdate();
    await el.updateComplete;

    const text = learningPreview(el).textContent ?? "";
    expect(text).toContain(
      "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
    );
    expect(text).not.toContain("network down");
    const memoryList = el.shadowRoot?.querySelector("cpk-memory-list");
    expect(memoryList).toBeNull();
  });

  it("shows the 'live' indicator only when realtime is connected", async () => {
    const core = makeCoreWithMemory([], {
      available: true,
      realtimeStatus: "connected",
    });
    const el = await mountMemories(core);

    const text = el.shadowRoot?.textContent ?? "";
    expect(text).toContain("live");
    expect(text).not.toContain("offline");
    expect(text).not.toContain("reconnecting");
  });

  // The user channel is live, but the project channel is reconnecting. That
  // is neither "live" nor "offline". The indicator belongs to the legacy
  // Memory view, so render it on its own.
  it("shows a distinct 'degraded' indicator when only the project channel is down", async () => {
    const core = makeCoreWithMemory([], {
      available: true,
      realtimeStatus: "degraded",
    });
    const el = await mountMemories(core);
    const host = document.createElement("div");
    render(el["renderMemoryRealtimeIndicator"](), host);

    expect(host.textContent).not.toContain("offline");
    expect(host.textContent).toContain("degraded");
    const indicator = host.querySelector('[data-realtime-status="degraded"]');
    expect(indicator).not.toBeNull();
    expect(indicator!.getAttribute("title")).toContain("out of date");
  });

  it("does not expose legacy Memory reconnect state", async () => {
    const core = makeCoreWithMemory([], {
      available: true,
      realtimeStatus: "connecting",
    });
    const el = await mountMemories(core);

    const text = learningPreview(el).textContent ?? "";
    expect(text).toContain(
      "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
    );
    expect(text).not.toContain("reconnecting");
  });

  it("does not expose legacy Memory offline state", async () => {
    const core = makeCoreWithMemory([], {
      available: true,
      realtimeStatus: "unavailable",
    });
    const el = await mountMemories(core);

    const text = learningPreview(el).textContent ?? "";
    expect(text).toContain(
      "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
    );
    expect(text).not.toContain("offline");
  });

  it("does not project a legacy Memory record as a Learning result", async () => {
    const oneMemory: Memory = {
      id: "m1",
      kind: "topical",
      scope: "user",
      content: "Prefers dark mode",
      sourceThreadIds: [],
      invalidatedAt: null,
    };

    const core = makeCoreWithMemory([oneMemory]);
    const el = await mountMemories(core);

    expect(learningPreview(el).textContent).not.toContain("Prefers dark mode");
    expect(el.shadowRoot?.querySelector("cpk-memory-list")).toBeNull();
  });
});

// ── 6.5  cpk-memory-list ──────────────────────────────────────────────────

describe("cpk-memory-list", () => {
  const threeMemories: Memory[] = [
    {
      id: "t1",
      kind: "topical",
      scope: "user",
      content: "Likes cats",
      sourceThreadIds: [],
      invalidatedAt: null,
    },
    {
      id: "e1",
      kind: "episodic",
      scope: "user",
      content: "First login was on a Monday",
      sourceThreadIds: [],
      invalidatedAt: null,
    },
    {
      id: "o1",
      kind: "operational",
      scope: "user",
      content: "Deploys on Thursdays",
      sourceThreadIds: [],
      invalidatedAt: null,
    },
  ];

  /** Create and mount a standalone cpk-memory-list element. */
  async function mountList(memories: Memory[]): Promise<Element> {
    const el = document.createElement("cpk-memory-list");
    document.body.appendChild(el);
    // Assign memories via property (same as Lit's .memories=${...} binding).
    (el as unknown as { memories: Memory[] }).memories = memories;
    // Trigger update if the element is a Lit element.
    if ("updateComplete" in el) {
      await (el as unknown as { updateComplete: Promise<void> }).updateComplete;
    }
    return el;
  }

  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("renders one card per memory in order", async () => {
    const el = await mountList(threeMemories);
    const cards = el.shadowRoot?.querySelectorAll(".cpk-ml__card");
    expect(cards?.length).toBe(3);
    const renderedMemoryText = Array.from(cards ?? []).map((card) =>
      card.querySelector(".cpk-ml__content")?.textContent?.trim(),
    );
    expect(renderedMemoryText).toEqual([
      "Likes cats",
      "First login was on a Monday",
      "Deploys on Thursdays",
    ]);
  });

  it("narrows cards when an operational kind filter is clicked", async () => {
    const el = await mountList(threeMemories);

    const operationalSeg = el.shadowRoot?.querySelector<HTMLElement>(
      '[data-kind="operational"]',
    );
    expect(
      operationalSeg,
      "operational filter segment should exist",
    ).not.toBeNull();

    operationalSeg!.click();
    await (el as unknown as { updateComplete: Promise<void> }).updateComplete;

    const cards = el.shadowRoot?.querySelectorAll(".cpk-ml__card");
    expect(cards?.length).toBe(1);
    expect(
      cards?.[0]?.querySelector(".cpk-ml__content")?.textContent?.trim(),
    ).toBe("Deploys on Thursdays");
  });

  it("filters cards by search text (case-insensitive)", async () => {
    const el = await mountList(threeMemories);

    const searchInput = el.shadowRoot?.querySelector<HTMLInputElement>(
      ".cpk-ml__search-input",
    );
    expect(searchInput, "search input should exist").not.toBeNull();

    searchInput!.value = "deploy";
    searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    await (el as unknown as { updateComplete: Promise<void> }).updateComplete;

    const cards = el.shadowRoot?.querySelectorAll(".cpk-ml__card");
    expect(cards?.length).toBe(1);
    expect(
      cards?.[0]?.querySelector(".cpk-ml__content")?.textContent?.trim(),
    ).toBe("Deploys on Thursdays");
  });

  it("shows the empty state when memories is empty", async () => {
    const el = await mountList([]);
    const empty = el.shadowRoot?.querySelector(".cpk-ml__empty");
    expect(empty, "empty state should render").not.toBeNull();
    expect(el.shadowRoot?.textContent ?? "").toContain(
      "No learning records yet",
    );
    const cards = el.shadowRoot?.querySelectorAll(".cpk-ml__card");
    expect(cards?.length ?? 0).toBe(0);
  });
});

// ── 6.6  Passive guard ────────────────────────────────────────────────────

describe("WebInspectorElement memories — passive store guard", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
      get length() {
        return 0;
      },
      key: () => null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls core.getMemoryStore() on tab activation and reads from the returned store", async () => {
    const core = makeCoreWithMemory([]);
    const spy = vi.spyOn(core, "getMemoryStore");

    await mountMemories(core);

    expect(spy).toHaveBeenCalled();

    // The store instance that spy captured is the exact same object that
    // core.getMemoryStore() returns — inspector reads from it, never wraps it.
    const returnedStore = spy.mock.results[0]?.value;
    expect(returnedStore).toBeDefined();
    // Verify the inspector consumed the store by checking its getState was accessible
    // (if the inspector had created its own store instead, this reference would differ).
    expect(typeof returnedStore.getState).toBe("function");
    expect(typeof returnedStore.select).toBe("function");
  });

  it("does NOT call core.getMemoryStore() merely by attaching the inspector", async () => {
    // INSP-1: getMemoryStore() lazily creates + starts the store and opens
    // realtime, so attaching the inspector must touch nothing. The store is
    // only created when the user activates the Memories tab.
    const core = makeCoreWithMemory([]);
    const spy = vi.spyOn(core, "getMemoryStore");

    const el = new WebInspectorElement();
    document.body.appendChild(el);
    el.core = core as unknown as WebInspectorElement["core"];
    (el as unknown as { isOpen: boolean }).isOpen = true;
    await el.updateComplete;

    expect(spy).not.toHaveBeenCalled();

    // Learning reads the Intelligence projection and must not create the
    // legacy browser Memory store as a side effect.
    (
      el as unknown as { handleMenuSelect: (k: string) => void }
    ).handleMenuSelect("memories");
    await el.updateComplete;

    expect(spy).not.toHaveBeenCalled();
  });

  it("does not double-subscribe when the Memories tab is re-activated", async () => {
    const core = makeCoreWithMemory([]);
    const spy = vi.spyOn(core, "getMemoryStore");

    const el = await mountMemories(core);
    expect(spy).toHaveBeenCalledTimes(1);

    // Re-activate the Memories tab — the guard must prevent a second
    // getMemoryStore() call (which would create a second store/realtime).
    (
      el as unknown as { handleMenuSelect: (k: string) => void }
    ).handleMenuSelect("memories");
    await el.updateComplete;

    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("re-subscribes after detach when the Memories tab is activated again", async () => {
    const core = makeCoreWithMemory([]);
    const spy = vi.spyOn(core, "getMemoryStore");

    const el = await mountMemories(core);
    expect(spy).toHaveBeenCalledTimes(1);

    // Detach (core = null) must reset the lazy-subscription guard.
    el.core = null;
    await el.updateComplete;

    // Re-attach + re-activate the tab → a fresh subscription is created.
    el.core = core as unknown as WebInspectorElement["core"];
    (el as unknown as { isOpen: boolean }).isOpen = true;
    (
      el as unknown as { handleMenuSelect: (k: string) => void }
    ).handleMenuSelect("memories");
    await el.updateComplete;

    expect(spy).toHaveBeenCalledTimes(2);
  });
});

// ── 6.6.1  Active-on-boot subscription ─────────────────────────────────────
//
// The memory subscription is normally created on a Memories-tab CLICK
// (handleMenuSelect → ensureMemorySubscription). But when the inspector boots
// with the Memories tab ALREADY active — e.g. a persisted
// `selectedMenu: "memories"` restored by hydrateStateFromStorageEarly — no
// click ever fires, so historically no subscription was created: the realtime
// indicator stayed stuck on the default "connecting" (rendered "reconnecting")
// and the list was empty until the user toggled tabs. The fix subscribes when
// the Memories tab is the active tab on boot, gated on the active tab so it
// still does not subscribe in apps not viewing memory (INSP-1).

describe("WebInspectorElement memories — active-on-boot subscription", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    // Persist `selectedMenu: "memories"` so hydrateStateFromStorageEarly (run in
    // connectedCallback, before any user interaction) restores the Memories tab
    // as the active tab — reproducing the stuck-indicator boot scenario.
    const store: Record<string, string> = {
      "cpk:inspector:state": JSON.stringify({
        selectedMenu: "memories",
        hasOpenedInspector: true,
      }),
    };
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => {
        store[key] = value;
      },
      removeItem: (key: string) => {
        delete store[key];
      },
      clear: () => {
        for (const key of Object.keys(store)) delete store[key];
      },
      get length() {
        return Object.keys(store).length;
      },
      key: (index: number) => Object.keys(store)[index] ?? null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("subscribes to the memory store on boot when the Memories tab is already active (no click)", async () => {
    // The store reports a live realtime status. If the inspector subscribes on
    // boot, _memoriesRealtimeStatus reflects "connected"; if it does NOT (the
    // bug), it stays on the default "connecting".
    const core = makeCoreWithMemory([], { realtimeStatus: "connected" });
    const spy = vi.spyOn(core, "getMemoryStore");

    const el = new WebInspectorElement();
    document.body.appendChild(el);
    // connectedCallback has already restored selectedMenu = "memories".
    // Assigning core (the realistic boot path) must trigger the subscription
    // without any handleMenuSelect click.
    el.core = core as unknown as WebInspectorElement["core"];
    (el as unknown as { isOpen: boolean }).isOpen = true;
    await el.updateComplete;

    expect(
      (el as unknown as { selectedMenu: string }).selectedMenu,
      "persisted Memories tab should be the active tab on boot",
    ).toBe("memories");

    // The store was created + subscribed WITHOUT a tab click.
    expect(
      spy,
      "core.getMemoryStore() must be called on boot when Memories is active",
    ).toHaveBeenCalled();

    // The live status from the store is reflected — not the stuck default.
    expect(
      (el as unknown as { _memoriesRealtimeStatus: string })
        ._memoriesRealtimeStatus,
      "realtime status must reflect the store, not the default 'connecting'",
    ).toBe("connected");
  });

  it("does not double-subscribe when boot subscription is followed by a Memories-tab click", async () => {
    // The boot subscription must be idempotent: a later explicit click must not
    // create a second store/realtime connection.
    const core = makeCoreWithMemory([], { realtimeStatus: "connected" });
    const spy = vi.spyOn(core, "getMemoryStore");

    const el = new WebInspectorElement();
    document.body.appendChild(el);
    el.core = core as unknown as WebInspectorElement["core"];
    (el as unknown as { isOpen: boolean }).isOpen = true;
    await el.updateComplete;

    expect(spy).toHaveBeenCalledTimes(1);

    (
      el as unknown as { handleMenuSelect: (k: string) => void }
    ).handleMenuSelect("memories");
    await el.updateComplete;

    expect(spy).toHaveBeenCalledTimes(1);
  });
});

// ── 6.7  Older-core compat: missing getMemoryStore ────────────────────────
//
// An inspector attached to an older @copilotkit/core that predates
// getMemoryStore must not throw. The guard added in attachToCore must fall
// through to the else branch, set _memoriesAvailable = false, and leave the
// memories tab in the locked-teaser state — exactly like a core that defines
// the method but returns available=false.

describe("WebInspectorElement memories — older-core compat (no getMemoryStore)", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
      get length() {
        return 0;
      },
      key: () => null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not throw when core lacks getMemoryStore, and renders the locked teaser", async () => {
    // Build a minimal core that does NOT define getMemoryStore — simulating an
    // older @copilotkit/core package. We deliberately omit the method rather
    // than setting it to undefined so the typeof guard fires correctly.
    const olderCore = {
      agents: {},
      context: {},
      properties: {},
      runtimeConnectionStatus: CopilotKitCoreRuntimeConnectionStatus.Connected,
      // intelligence present so the only lock-cause is the missing store method
      intelligence: { wsUrl: "wss://localhost" },
      subscribe: (_subscriber: CopilotKitCoreSubscriber) => ({
        unsubscribe: () => undefined,
      }),
      getThreadStores: () => ({}),
      getThreadStore: (_agentId: string) => undefined,
      // getMemoryStore intentionally absent
    };

    const el = new WebInspectorElement();
    document.body.appendChild(el);

    // Assigning core must not throw even though getMemoryStore is missing.
    expect(() => {
      el.core = olderCore as unknown as WebInspectorElement["core"];
    }).not.toThrow();

    // Open and switch to the memories tab so the view state is rendered.
    const internals = el as unknown as {
      isOpen: boolean;
      handleMenuSelect: (key: string) => void;
    };
    internals.isOpen = true;
    internals.handleMenuSelect("memories");
    await el.updateComplete;

    // The locked teaser must render — cpk-memory-list must NOT appear.
    const text = el.shadowRoot?.textContent ?? "";
    expect(text).toContain("Learning");
    const memoryList = el.shadowRoot?.querySelector("cpk-memory-list");
    expect(
      memoryList,
      "cpk-memory-list must not render when getMemoryStore is absent",
    ).toBeNull();
  });

  it("uses the negotiated Learning capability instead of getMemoryStore presence", async () => {
    // An older @copilotkit/core (no getMemoryStore) still receives the same
    // Learning setup preview as every other unavailable Runtime.
    const olderCore = {
      agents: {},
      context: {},
      properties: {},
      runtimeConnectionStatus: CopilotKitCoreRuntimeConnectionStatus.Connected,
      intelligence: { wsUrl: "wss://localhost" },
      subscribe: (_subscriber: CopilotKitCoreSubscriber) => ({
        unsubscribe: () => undefined,
      }),
      getThreadStores: () => ({}),
      getThreadStore: (_agentId: string) => undefined,
      // getMemoryStore intentionally absent
    };

    const el = new WebInspectorElement();
    document.body.appendChild(el);
    el.core = olderCore as unknown as WebInspectorElement["core"];
    const internals = el as unknown as {
      isOpen: boolean;
      handleMenuSelect: (key: string) => void;
    };
    internals.isOpen = true;
    internals.handleMenuSelect("memories");
    await el.updateComplete;

    const preview = el.shadowRoot?.querySelector<HTMLElement>(
      '[data-inspector-locked-feature="memory"]',
    );
    expect(preview?.textContent).toContain(
      "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
    );
    expect(preview?.textContent).not.toContain("@copilotkit SDK");
  });

  it("ignores legacy Memory availability when Learning was not negotiated", async () => {
    // A current SDK whose legacy store reports unavailable still shows the
    // common Learning setup preview, not legacy Memory copy.
    const core = makeCoreWithMemory([], { available: false });
    const el = await mountMemories(core);

    const preview = el.shadowRoot?.querySelector<HTMLElement>(
      '[data-inspector-locked-feature="memory"]',
    );
    expect(preview?.textContent).toContain(
      "Automatic Learning is not offered on current CopilotKit Intelligence plans.",
    );
    expect(preview?.textContent).not.toContain("@copilotkit SDK");
  });
});

// ── 6.8  Memories tab telemetry gating (A7) + detach reset (A8) ────────────
//
// The memories tab is the only telemetry call site that must honor the host
// `core.telemetryDisabled` opt-out and must not re-fire on every click. These
// tests mirror the Threads tab-click telemetry test. They also cover that
// detachFromCore resets the memory view state so a later attach to an older
// core never leaks stale memory counts into telemetry.

describe("WebInspectorElement memories — tab telemetry + detach reset", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  const telemetryPosts = () =>
    fetchMock.mock.calls
      .filter(
        (call) =>
          String(call[0]) === "https://telemetry.copilotkit.ai/ingest" &&
          (call[1] as RequestInit | undefined)?.method === "POST",
      )
      .map((call) => {
        const body =
          ((call[1] as RequestInit | undefined)?.body as string) ?? "{}";
        return JSON.parse(body) as {
          event: string;
          properties: Record<string, unknown>;
        };
      });

  const memoriesTabClicks = () =>
    telemetryPosts().filter(
      (post) => post.event === "oss.inspector.memories_tab_clicked",
    );

  beforeEach(() => {
    document.body.innerHTML = "";
    // localStorage not opted out → track() proceeds to the fetch sink.
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
      get length() {
        return 0;
      },
      key: () => null,
    });
    fetchMock = vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts memories_tab_clicked when the Memories tab is selected", async () => {
    const oneMemory: Memory = {
      id: "m1",
      kind: "topical",
      scope: "user",
      content: "Likes dogs",
      sourceThreadIds: [],
      invalidatedAt: null,
    };

    const core = makeCoreWithMemory([oneMemory]);
    await mountMemories(core);
    await Promise.resolve();

    const clicks = memoriesTabClicks();
    expect(clicks).toHaveLength(1);
    expect(clicks[0]!.properties).toMatchObject({
      memory_count: 0,
      available: true,
    });
  });

  it("does NOT post memories_tab_clicked when core.telemetryDisabled is true", async () => {
    const core = makeCoreWithMemory([], { telemetryDisabled: true });
    await mountMemories(core);
    await Promise.resolve();

    expect(memoriesTabClicks()).toHaveLength(0);
  });

  it("does not double-fire when the already-active Memories tab is re-selected", async () => {
    const core = makeCoreWithMemory([]);
    const el = await mountMemories(core);
    await Promise.resolve();

    // Re-select the already-active Memories tab.
    const internals = el as unknown as {
      handleMenuSelect: (key: string) => void;
    };
    internals.handleMenuSelect("memories");
    await el.updateComplete;
    await Promise.resolve();

    expect(memoriesTabClicks()).toHaveLength(1);
  });

  it("resets memory view state on detachFromCore (memories empty, count 0)", async () => {
    const oneMemory: Memory = {
      id: "m1",
      kind: "topical",
      scope: "user",
      content: "Likes dogs",
      sourceThreadIds: [],
      invalidatedAt: null,
    };

    const core = makeCoreWithMemory([oneMemory]);
    const el = await mountMemories(core);
    await Promise.resolve();

    // Sanity: the seeded memory is present before detach.
    expect(
      (el as unknown as { _memories: Memory[] })._memories.map((m) => m.id),
    ).toEqual(["m1"]);

    // Reassigning core triggers detachFromCore(); null means no re-attach.
    el.core = null;
    await el.updateComplete;

    const state = el as unknown as {
      _memories: Memory[];
      _memoriesLoading: boolean;
      _memoriesError: Error | null;
      _memoriesAvailable: boolean;
    };
    expect(state._memories).toEqual([]);
    expect(state._memories).toHaveLength(0);
    expect(state._memoriesLoading).toBe(false);
    expect(state._memoriesError).toBeNull();
    expect(state._memoriesAvailable).toBe(true);
  });
});

describe("ɵbuildCapabilityRows", () => {
  it("maps core.tools to rows, reflects isToolEnabled, and sorts by agentId then name", () => {
    const enabled = new Set(["b-tool"]);
    const core = {
      tools: [
        { name: "z-tool", agentId: "agent-2", description: "zed" },
        { name: "a-tool", agentId: "agent-1" },
        { name: "b-tool" },
      ],
      isToolEnabled: (name: string) => enabled.has(name),
    };
    const rows = ɵbuildCapabilityRows(core);
    expect(rows.map((r) => r.name)).toEqual(["b-tool", "a-tool", "z-tool"]);
    expect(rows[0]).toMatchObject({
      key: ":b-tool",
      name: "b-tool",
      agentId: undefined,
      enabled: true,
    });
    expect(rows.find((r) => r.name === "a-tool")).toMatchObject({
      key: "agent-1:a-tool",
      enabled: false,
    });
    expect(rows.find((r) => r.name === "z-tool")).toMatchObject({
      description: "zed",
      enabled: false,
    });
  });

  it("passes isToolEnabled the tool's agentId (per-agent enablement)", () => {
    const calls: Array<[string, string | undefined]> = [];
    const core = {
      tools: [{ name: "t", agentId: "agent-x" }],
      isToolEnabled: (name: string, agentId?: string) => {
        calls.push([name, agentId]);
        return true;
      },
    };
    ɵbuildCapabilityRows(core);
    expect(calls).toEqual([["t", "agent-x"]]);
  });

  it("returns an empty array when there are no tools", () => {
    expect(
      ɵbuildCapabilityRows({ tools: [], isToolEnabled: () => false }),
    ).toEqual([]);
    expect(ɵbuildCapabilityRows({ isToolEnabled: () => false })).toEqual([]);
  });
});

describe("WebInspectorElement Capabilities tab", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    const store: Record<string, string> = {
      "cpk:inspector:state": JSON.stringify({
        isOpen: true,
        selectedMenu: "capabilities",
        hasOpenedInspector: true,
      }),
    };
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => {
        store[k] = v;
      },
      removeItem: (k: string) => {
        delete store[k];
      },
      clear: () => {
        for (const k of Object.keys(store)) delete store[k];
      },
      get length() {
        return Object.keys(store).length;
      },
      key: (i: number) => Object.keys(store)[i] ?? null,
    });
  });

  function createCapabilitiesCore() {
    const toolEnabled: Record<string, boolean> = { greet: true, hide: true };
    const catalogEnabled: Record<string, boolean> = { Chart: true };
    const setToolEnabled = vi.fn(
      (name: string, enabled: boolean, _agentId?: string) => {
        toolEnabled[name] = enabled;
      },
    );
    const setCatalogComponentEnabled = vi.fn(
      (name: string, enabled: boolean) => {
        catalogEnabled[name] = enabled;
      },
    );
    const core = {
      agents: {},
      context: {},
      properties: {},
      runtimeConnectionStatus: CopilotKitCoreRuntimeConnectionStatus.Connected,
      subscribe: () => ({ unsubscribe: () => undefined }),
      getThreadStores: () => ({}),
      getThreadStore: () => undefined,
      getMemoryStore: () => ({
        getState: () => ({ available: true }),
        select: () => ({
          subscribe: (cb: (v: unknown) => void) => {
            cb(undefined);
            return { unsubscribe: () => undefined };
          },
        }),
      }),
      tools: [{ name: "greet", description: "Say hi" }, { name: "hide" }],
      isToolEnabled: (name: string) => toolEnabled[name] ?? true,
      setToolEnabled,
      catalogComponents: [{ name: "Chart", schema: {} }],
      isCatalogComponentEnabled: (name: string) => catalogEnabled[name] ?? true,
      setCatalogComponentEnabled,
    };
    return { core, setToolEnabled, setCatalogComponentEnabled };
  }

  it("shows the Capabilities tab and renders both sections", async () => {
    const { core } = createCapabilitiesCore();
    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = core as unknown as WebInspectorElement["core"];
    (inspector as unknown as { isOpen: boolean }).isOpen = true;
    (inspector as unknown as { selectedMenu: string }).selectedMenu =
      "capabilities";
    (
      inspector as unknown as { handleMenuSelect: (k: string) => void }
    ).handleMenuSelect("capabilities");
    inspector.requestUpdate();
    await inspector.updateComplete;
    const text = inspector.shadowRoot?.textContent ?? "";
    expect(text).toContain("Frontend tools");
    expect(text).toContain("A2UI catalog components");
    expect(text).toContain("greet");
    expect(text).toContain("Chart");
  });

  it("calls setToolEnabled(false) when a tool switch is toggled off", async () => {
    const { core, setToolEnabled } = createCapabilitiesCore();
    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = core as unknown as WebInspectorElement["core"];
    (inspector as unknown as { isOpen: boolean }).isOpen = true;
    (inspector as unknown as { selectedMenu: string }).selectedMenu =
      "capabilities";
    (
      inspector as unknown as { handleMenuSelect: (k: string) => void }
    ).handleMenuSelect("capabilities");
    inspector.requestUpdate();
    await inspector.updateComplete;
    const switches =
      inspector.shadowRoot?.querySelectorAll<HTMLButtonElement>(
        'button[role="switch"]',
      ) ?? [];
    switches[0]?.click();
    await inspector.updateComplete;
    expect(setToolEnabled).toHaveBeenCalledWith("greet", false, undefined);
    const refreshed =
      inspector.shadowRoot?.querySelectorAll<HTMLButtonElement>(
        'button[role="switch"]',
      ) ?? [];
    expect(refreshed[0]?.getAttribute("aria-checked")).toBe("false");
  });

  it("calls setCatalogComponentEnabled when a catalog switch is toggled", async () => {
    const { core, setCatalogComponentEnabled } = createCapabilitiesCore();
    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = core as unknown as WebInspectorElement["core"];
    (inspector as unknown as { isOpen: boolean }).isOpen = true;
    (inspector as unknown as { selectedMenu: string }).selectedMenu =
      "capabilities";
    (
      inspector as unknown as { handleMenuSelect: (k: string) => void }
    ).handleMenuSelect("capabilities");
    inspector.requestUpdate();
    await inspector.updateComplete;
    const switches =
      inspector.shadowRoot?.querySelectorAll<HTMLButtonElement>(
        'button[role="switch"]',
      ) ?? [];
    switches[switches.length - 1]?.click();
    await inspector.updateComplete;
    expect(setCatalogComponentEnabled).toHaveBeenCalledWith("Chart", false);
  });

  it("hides Capabilities when the A2UI catalog is empty", async () => {
    const { core } = createCapabilitiesCore();
    (core as { catalogComponents: unknown[] }).catalogComponents = [];
    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    inspector.core = core as unknown as WebInspectorElement["core"];
    (inspector as unknown as { isOpen: boolean }).isOpen = true;
    (inspector as unknown as { selectedMenu: string }).selectedMenu =
      "capabilities";
    (
      inspector as unknown as { handleMenuSelect: (k: string) => void }
    ).handleMenuSelect("capabilities");
    inspector.requestUpdate();
    await inspector.updateComplete;
    const root = inspector.shadowRoot;
    const text = root?.textContent ?? "";
    expect(
      root?.querySelector('button[data-inspector-menu-key="capabilities"]'),
    ).toBeNull();
    expect(text).not.toContain("A2UI catalog components");
  });
});

describe("WebInspectorElement defaultAnchor", () => {
  const STORAGE_KEY = "cpk:inspector:state";

  type ButtonAnchorInternals = {
    contextState: {
      button: {
        anchor: { horizontal: "left" | "right"; vertical: "top" | "bottom" };
        anchorOffset: { x: number; y: number };
        position: { x: number; y: number };
        size: { width: number; height: number };
      };
    };
    hasCustomPosition: { button: boolean; window: boolean };
    pointerId: number | null;
    pointerContext: "button" | "window" | null;
    isDragging: boolean;
    draggedDuringInteraction: boolean;
    handlePointerUp: (event: PointerEvent) => void;
  };

  function getButtonAnchorInternals(
    inspector: WebInspectorElement,
  ): ButtonAnchorInternals {
    return inspector as unknown as ButtonAnchorInternals;
  }

  function createPointerUpEvent(pointerId = 1): PointerEvent {
    return {
      pointerId,
      currentTarget: null,
      preventDefault: vi.fn(),
    } as unknown as PointerEvent;
  }

  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    document.querySelectorAll("cpk-web-inspector").forEach((el) => el.remove());
    window.localStorage.clear();
  });

  it("defaults the launcher button anchor to top-right when unset", async () => {
    const inspector = new WebInspectorElement();
    document.body.appendChild(inspector);
    await inspector.updateComplete;

    expect(
      getButtonAnchorInternals(inspector).contextState.button.anchor,
    ).toEqual({
      horizontal: "right",
      vertical: "top",
    });
  });

  it("positions the launcher button at the configured defaultAnchor", async () => {
    const inspector = new WebInspectorElement();
    inspector.defaultAnchor = { horizontal: "left", vertical: "bottom" };
    document.body.appendChild(inspector);
    await inspector.updateComplete;

    expect(
      getButtonAnchorInternals(inspector).contextState.button.anchor,
    ).toEqual({
      horizontal: "left",
      vertical: "bottom",
    });
  });

  it("falls back to top-right when defaultAnchor is invalid", async () => {
    const inspector = new WebInspectorElement();
    inspector.defaultAnchor = {
      horizontal: "center",
      vertical: "middle",
    } as unknown as WebInspectorElement["defaultAnchor"];
    document.body.appendChild(inspector);
    await inspector.updateComplete;

    expect(
      getButtonAnchorInternals(inspector).contextState.button.anchor,
    ).toEqual({
      horizontal: "right",
      vertical: "top",
    });
  });

  it("does not let a persisted default (hasCustomPosition: false) override defaultAnchor", async () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        button: {
          anchor: { horizontal: "right", vertical: "top" },
          anchorOffset: { x: 16, y: 16 },
          hasCustomPosition: false,
        },
      }),
    );

    const inspector = new WebInspectorElement();
    inspector.defaultAnchor = { horizontal: "left", vertical: "bottom" };
    document.body.appendChild(inspector);
    await inspector.updateComplete;

    expect(getButtonAnchorInternals(inspector).hasCustomPosition.button).toBe(
      false,
    );
    expect(
      getButtonAnchorInternals(inspector).contextState.button.anchor,
    ).toEqual({
      horizontal: "left",
      vertical: "bottom",
    });
  });

  it("preserves a persisted dragged position (hasCustomPosition: true) over defaultAnchor", async () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        button: {
          anchor: { horizontal: "left", vertical: "top" },
          anchorOffset: { x: 24, y: 24 },
          hasCustomPosition: true,
        },
      }),
    );

    const inspector = new WebInspectorElement();
    inspector.defaultAnchor = { horizontal: "right", vertical: "bottom" };
    document.body.appendChild(inspector);
    await inspector.updateComplete;

    expect(getButtonAnchorInternals(inspector).hasCustomPosition.button).toBe(
      true,
    );
    expect(
      getButtonAnchorInternals(inspector).contextState.button.anchor,
    ).toEqual({
      horizontal: "left",
      vertical: "top",
    });
    expect(
      getButtonAnchorInternals(inspector).contextState.button.anchorOffset,
    ).toEqual({
      x: 24,
      y: 24,
    });
  });

  it("persists hasCustomPosition: true when dragging finishes and keeps it across remount", async () => {
    const inspector = new WebInspectorElement();
    inspector.defaultAnchor = { horizontal: "left", vertical: "bottom" };
    document.body.appendChild(inspector);
    await inspector.updateComplete;

    const internals = getButtonAnchorInternals(inspector);
    // Simulate dragging to the top-right corner of the viewport.
    internals.pointerId = 1;
    internals.pointerContext = "button";
    internals.isDragging = true;
    internals.draggedDuringInteraction = true;
    internals.contextState.button.position = {
      x: window.innerWidth - internals.contextState.button.size.width - 16,
      y: 16,
    };
    internals.handlePointerUp(createPointerUpEvent(1));

    const persisted = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!);
    expect(persisted.button.hasCustomPosition).toBe(true);
    expect(persisted.button.anchor).toEqual({
      horizontal: "right",
      vertical: "top",
    });

    inspector.remove();

    const remounted = new WebInspectorElement();
    remounted.defaultAnchor = { horizontal: "left", vertical: "bottom" };
    document.body.appendChild(remounted);
    await remounted.updateComplete;

    expect(getButtonAnchorInternals(remounted).hasCustomPosition.button).toBe(
      true,
    );
    expect(
      getButtonAnchorInternals(remounted).contextState.button.anchor,
    ).toEqual({
      horizontal: "right",
      vertical: "top",
    });
  });

  it("moves the launcher when defaultAnchor changes before a drag, and ignores changes after a drag", async () => {
    const inspector = new WebInspectorElement();
    inspector.defaultAnchor = { horizontal: "left", vertical: "bottom" };
    document.body.appendChild(inspector);
    await inspector.updateComplete;

    inspector.defaultAnchor = { horizontal: "left", vertical: "top" };
    await inspector.updateComplete;
    expect(
      getButtonAnchorInternals(inspector).contextState.button.anchor,
    ).toEqual({
      horizontal: "left",
      vertical: "top",
    });

    const internals = getButtonAnchorInternals(inspector);
    internals.pointerId = 2;
    internals.pointerContext = "button";
    internals.isDragging = true;
    internals.draggedDuringInteraction = true;
    internals.contextState.button.position = {
      x: window.innerWidth - internals.contextState.button.size.width - 16,
      y: window.innerHeight - internals.contextState.button.size.height - 16,
    };
    internals.handlePointerUp(createPointerUpEvent(2));

    inspector.defaultAnchor = { horizontal: "left", vertical: "top" };
    await inspector.updateComplete;
    expect(
      getButtonAnchorInternals(inspector).contextState.button.anchor,
    ).toEqual({
      horizontal: "right",
      vertical: "bottom",
    });
  });

  it("forwards options.defaultAnchor through configureWebInspectorElement", () => {
    const inspector = new WebInspectorElement();
    const anchor = { horizontal: "left" as const, vertical: "bottom" as const };

    configureWebInspectorElement(
      inspector,
      null,
      { development: true },
      { defaultAnchor: anchor },
    );

    expect(inspector.defaultAnchor).toEqual(anchor);
  });

  it("recomputes launcherHudSide when defaultAnchor moves the launcher while the HUD is open", async () => {
    const inspector = new WebInspectorElement();
    inspector.defaultAnchor = { horizontal: "left", vertical: "bottom" };
    document.body.appendChild(inspector);
    await inspector.updateComplete;

    const button =
      inspector.shadowRoot?.querySelector<HTMLElement>(".console-button");
    expect(button).not.toBeNull();
    vi.spyOn(button!, "getBoundingClientRect").mockImplementation(() => {
      const { x, y, width, height } =
        getButtonAnchorInternals(inspector).contextState.button.position.x >= 0
          ? {
              x: getButtonAnchorInternals(inspector).contextState.button
                .position.x,
              y: getButtonAnchorInternals(inspector).contextState.button
                .position.y,
              width:
                getButtonAnchorInternals(inspector).contextState.button.size
                  .width,
              height:
                getButtonAnchorInternals(inspector).contextState.button.size
                  .height,
            }
          : { x: 0, y: 0, width: 34, height: 34 };
      return {
        left: x,
        top: y,
        right: x + width,
        bottom: y + height,
        width,
        height,
        x,
        y,
        toJSON: () => ({}),
      } as DOMRect;
    });

    const hudInternals = inspector as unknown as {
      launcherHudOpen: boolean;
      launcherHudSide: "left" | "right";
    };
    hudInternals.launcherHudOpen = true;
    hudInternals.launcherHudSide = "right";

    inspector.defaultAnchor = { horizontal: "right", vertical: "bottom" };
    await inspector.updateComplete;
    await inspector.updateComplete;

    expect(hudInternals.launcherHudSide).toBe("left");
  });
});
