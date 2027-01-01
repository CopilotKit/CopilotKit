// Events sent before PostHog is up (shell-docs src/lib/telemetry/analytics.ts)
// wait in a queue. The queue is also kept in the tab's sessionStorage, so a
// click that takes the tab somewhere else first ("Get early access", which
// leaves for the wait list) is sent by the next docs page view in that tab.
// PostHog and the browser are faked: nothing here is sent anywhere.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

type Sent = {
  name: string;
  props?: Record<string, unknown>;
  timestamp?: Date;
};

// Every capture made by any page view, in order.
const sent: Sent[] = [];

/** One page view's PostHog: down until `init` is called. */
function fakePostHog() {
  const posthog = {
    __loaded: false,
    init: () => {
      posthog.__loaded = true;
    },
    capture: (
      name: string,
      props?: Record<string, unknown>,
      options?: { timestamp?: Date },
    ) => {
      sent.push({ name, props, timestamp: options?.timestamp });
    },
  };
  return { default: posthog };
}

// analytics.ts imports through shell-docs' `@/` alias, which this package
// doesn't resolve; the queue needs neither module's real contents.
vi.mock("@/proto/data", () => ({ FRAMEWORKS: [] }));
vi.mock("@/lib/base-path", () => ({ withBasePath: (path: string) => path }));

const KEY = "cpk-docs-pending-events";
const POSTHOG_KEY = "phc_test";
const T0 = Date.parse("2026-12-01T10:00:00Z");
const MINUTE = 60_000;

const CLICK = "docs.channel_early_access_clicked";
const CLICK_PROPS = {
  channel: "whatsapp",
  location: "hero",
  destination:
    "https://dashboard.operations.copilotkit.ai/early-access/channels-whatsapp",
};

type TabStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** A tab's sessionStorage, backed by `store`. */
function storageOf(store: Map<string, string>): TabStorage {
  return {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => void store.set(k, String(v)),
    removeItem: (k) => void store.delete(k),
  };
}

/** A browser tab on the docs. Its sessionStorage outlives each page view. */
function openTab(storage?: TabStorage | null) {
  const store = new Map<string, string>();
  const sessionStorage = storage === undefined ? storageOf(store) : storage;
  vi.stubGlobal("sessionStorage", sessionStorage ?? undefined);
  vi.stubGlobal("window", {
    location: new URL("https://docs.example/"),
    ...(sessionStorage ? { sessionStorage } : {}),
  });
  return store;
}

/**
 * A full load of a docs page in the open tab: the module starts over, with a
 * PostHog of its own that is not up yet.
 */
async function pageView() {
  vi.resetModules();
  // vitest matches a mock by where the import resolves. analytics.ts finds
  // posthog-js in shell-docs' node_modules when that app's dependencies are
  // installed and nowhere when they aren't, so the fake is set for both.
  const posthog = fakePostHog();
  vi.doMock("posthog-js", () => posthog);
  vi.doMock("../../../shell-docs/node_modules/posthog-js", () => posthog);
  return import("../../../shell-docs/src/lib/telemetry/analytics");
}

/** The stored queue, as the page wrote it. */
function stored(store: Map<string, string>): unknown[] {
  return JSON.parse(store.get(KEY) ?? "[]") as unknown[];
}

/** What a browser with storage blocked does on every use of it. */
function blocked(): never {
  throw new DOMException("The operation is insecure.", "SecurityError");
}

beforeEach(() => {
  sent.length = 0;
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("events sent before PostHog is up", () => {
  test("go out in order, with their original timestamps, once it is", async () => {
    openTab();
    const page = await pageView();
    page.trackEvent("first", { n: 1 });
    vi.setSystemTime(T0 + 2_000);
    page.trackEvent("second");
    expect(sent).toEqual([]);

    vi.setSystemTime(T0 + 5_000);
    page.initPostHog(POSTHOG_KEY);
    expect(sent).toEqual([
      { name: "first", props: { n: 1 }, timestamp: new Date(T0) },
      { name: "second", props: undefined, timestamp: new Date(T0 + 2_000) },
    ]);
  });

  test("are kept in the tab's storage with name, props and timestamp", async () => {
    const store = openTab();
    const page = await pageView();
    page.trackEvent(CLICK, CLICK_PROPS);
    expect(stored(store)).toEqual([
      { name: CLICK, props: CLICK_PROPS, at: T0 },
    ]);
  });

  test("an event sent once PostHog is up is not stored", async () => {
    const store = openTab();
    const page = await pageView();
    page.initPostHog(POSTHOG_KEY);
    page.trackEvent(CLICK, CLICK_PROPS);
    expect(sent).toEqual([
      { name: CLICK, props: CLICK_PROPS, timestamp: undefined },
    ]);
    expect(store.has(KEY)).toBe(false);
  });

  test("at most 100 are kept, in memory and in storage", async () => {
    const store = openTab();
    const first = await pageView();
    for (let n = 0; n < 150; n++) first.trackEvent("event", { n });
    expect(stored(store)).toHaveLength(100);

    first.initPostHog(POSTHOG_KEY);
    expect(sent.map((event) => event.props?.n)).toEqual(
      Array.from({ length: 100 }, (_, n) => n),
    );
  });
});

describe("a click that leaves the docs before PostHog is up", () => {
  test("is sent by the next page view in the tab, with its original timestamp", async () => {
    openTab();
    const first = await pageView();
    first.trackEvent(CLICK, CLICK_PROPS);
    // The tab leaves for the wait list; PostHog never started on this page.

    vi.setSystemTime(T0 + 4 * MINUTE);
    const next = await pageView();
    expect(sent).toEqual([]);
    next.initPostHog(POSTHOG_KEY);
    expect(sent).toEqual([
      { name: CLICK, props: CLICK_PROPS, timestamp: new Date(T0) },
    ]);
  });

  test("is sent ahead of the next page view's own queued events", async () => {
    openTab();
    const first = await pageView();
    first.trackEvent(CLICK, CLICK_PROPS);

    vi.setSystemTime(T0 + MINUTE);
    const next = await pageView();
    next.trackEvent("cli_command_copied", { install_type: "npx" });
    next.initPostHog(POSTHOG_KEY);
    expect(sent).toEqual([
      { name: CLICK, props: CLICK_PROPS, timestamp: new Date(T0) },
      {
        name: "cli_command_copied",
        props: { install_type: "npx" },
        timestamp: new Date(T0 + MINUTE),
      },
    ]);
  });

  test("is not seen by another tab", async () => {
    openTab();
    const first = await pageView();
    first.trackEvent(CLICK, CLICK_PROPS);

    openTab();
    const other = await pageView();
    other.initPostHog(POSTHOG_KEY);
    expect(sent).toEqual([]);
  });
});

describe("nothing is sent twice", () => {
  test("an event queued and sent on one page view is gone from storage", async () => {
    const store = openTab();
    const first = await pageView();
    first.trackEvent(CLICK, CLICK_PROPS);
    first.initPostHog(POSTHOG_KEY);
    expect(sent).toHaveLength(1);
    expect(store.has(KEY)).toBe(false);

    const next = await pageView();
    next.initPostHog(POSTHOG_KEY);
    expect(sent).toHaveLength(1);
  });

  test("an event sent by the next page view is not sent by the one after", async () => {
    const store = openTab();
    const first = await pageView();
    first.trackEvent(CLICK, CLICK_PROPS);

    const second = await pageView();
    second.initPostHog(POSTHOG_KEY);
    expect(sent).toHaveLength(1);
    expect(store.has(KEY)).toBe(false);

    const third = await pageView();
    third.initPostHog(POSTHOG_KEY);
    expect(sent).toHaveLength(1);
  });

  test("a page brought back by Back doesn't resend what a later page view sent", async () => {
    openTab();
    const first = await pageView();
    first.trackEvent(CLICK, CLICK_PROPS);

    const second = await pageView();
    second.initPostHog(POSTHOG_KEY);
    expect(sent).toHaveLength(1);

    // The browser restores the first page with its memory intact, and
    // PostHog starts there only now.
    first.initPostHog(POSTHOG_KEY);
    expect(sent).toHaveLength(1);
  });

  test("a second start of PostHog on the page sends nothing more", async () => {
    openTab();
    const page = await pageView();
    page.trackEvent(CLICK, CLICK_PROPS);
    page.initPostHog(POSTHOG_KEY);
    page.initPostHog(POSTHOG_KEY);
    expect(sent).toHaveLength(1);
  });
});

describe("with analytics off in this environment", () => {
  test("the stored queue is dropped, like the one in memory", async () => {
    const store = openTab();
    const first = await pageView();
    first.trackEvent(CLICK, CLICK_PROPS);
    expect(store.has(KEY)).toBe(true);

    const next = await pageView();
    next.trackEvent("cli_command_copied", { install_type: "npx" });
    next.initPostHog("");
    expect(sent).toEqual([]);
    expect(store.has(KEY)).toBe(false);

    // Nothing queues after that either.
    next.trackEvent(CLICK, CLICK_PROPS);
    expect(store.has(KEY)).toBe(false);
  });

  test("a later page view with analytics on has nothing old to send", async () => {
    openTab();
    const first = await pageView();
    first.trackEvent(CLICK, CLICK_PROPS);
    first.initPostHog("");

    const next = await pageView();
    next.initPostHog(POSTHOG_KEY);
    expect(sent).toEqual([]);
  });
});

describe("when storage fails", () => {
  const tabs: Record<string, () => void> = {
    "every call throws": () =>
      openTab({ getItem: blocked, setItem: blocked, removeItem: blocked }),
    "it is full": () =>
      openTab({
        getItem: () => null,
        setItem: () => {
          throw new DOMException("Quota exceeded.", "QuotaExceededError");
        },
        removeItem: () => {},
      }),
    "it is missing": () => void openTab(null),
    "reaching it throws": () => {
      openTab(null);
      Object.defineProperty(window, "sessionStorage", { get: blocked });
    },
  };

  for (const [name, open] of Object.entries(tabs)) {
    test(`${name}: nothing throws, and the page still sends its own queue`, async () => {
      open();
      const page = await pageView();
      expect(() => page.trackEvent(CLICK, CLICK_PROPS)).not.toThrow();
      vi.setSystemTime(T0 + 3_000);
      expect(() => page.initPostHog(POSTHOG_KEY)).not.toThrow();
      expect(sent).toEqual([
        { name: CLICK, props: CLICK_PROPS, timestamp: new Date(T0) },
      ]);
    });

    test(`${name}: nothing throws with analytics off`, async () => {
      open();
      const page = await pageView();
      expect(() => page.trackEvent(CLICK, CLICK_PROPS)).not.toThrow();
      expect(() => page.initPostHog("")).not.toThrow();
      expect(sent).toEqual([]);
    });
  }

  test("props that can't be stored still go out from memory", async () => {
    const store = openTab();
    const page = await pageView();
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(() => page.trackEvent("looped", loop)).not.toThrow();
    expect(store.has(KEY)).toBe(false);
    page.initPostHog(POSTHOG_KEY);
    expect(sent).toEqual([
      { name: "looped", props: loop, timestamp: new Date(T0) },
    ]);
  });

  test("a stored value that isn't a queue sends nothing and is cleared", async () => {
    for (const value of ["not json", '{"name":"x"}', "42", "null"]) {
      const store = openTab();
      store.set(KEY, value);
      const page = await pageView();
      expect(() => page.initPostHog(POSTHOG_KEY)).not.toThrow();
      expect(sent).toEqual([]);
      expect(store.has(KEY)).toBe(false);
    }
  });

  test("entries that aren't events are skipped", async () => {
    const store = openTab();
    store.set(
      KEY,
      JSON.stringify([
        null,
        "event",
        { name: 5, at: T0 },
        { name: "no-time" },
        { name: "bad-time", at: "yesterday" },
        { name: "bad-props", props: "x", at: T0 },
        { name: CLICK, props: CLICK_PROPS, at: T0 },
      ]),
    );
    const page = await pageView();
    page.initPostHog(POSTHOG_KEY);
    expect(sent).toEqual([
      { name: CLICK, props: CLICK_PROPS, timestamp: new Date(T0) },
    ]);
  });
});

describe("stored events older than 30 minutes", () => {
  test("are dropped, not sent", async () => {
    const store = openTab();
    const first = await pageView();
    first.trackEvent(CLICK, CLICK_PROPS);

    vi.setSystemTime(T0 + 31 * MINUTE);
    const next = await pageView();
    next.initPostHog(POSTHOG_KEY);
    expect(sent).toEqual([]);
    expect(store.has(KEY)).toBe(false);
  });

  test("while newer ones in the same queue are sent", async () => {
    openTab();
    const first = await pageView();
    first.trackEvent("old");
    vi.setSystemTime(T0 + 10 * MINUTE);
    first.trackEvent(CLICK, CLICK_PROPS);

    vi.setSystemTime(T0 + 35 * MINUTE);
    const next = await pageView();
    next.initPostHog(POSTHOG_KEY);
    expect(sent).toEqual([
      {
        name: CLICK,
        props: CLICK_PROPS,
        timestamp: new Date(T0 + 10 * MINUTE),
      },
    ]);
  });

  test("don't take a place in the queue from a new event", async () => {
    const store = openTab();
    const first = await pageView();
    for (let n = 0; n < 100; n++) first.trackEvent("old", { n });

    vi.setSystemTime(T0 + 31 * MINUTE);
    const next = await pageView();
    next.trackEvent(CLICK, CLICK_PROPS);
    expect(stored(store)).toEqual([
      { name: CLICK, props: CLICK_PROPS, at: T0 + 31 * MINUTE },
    ]);
  });
});
