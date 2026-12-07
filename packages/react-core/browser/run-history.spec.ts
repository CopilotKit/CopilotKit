import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

// Videos are opt-in so CI keeps its normal artifact footprint.
test.use({ video: process.env.CPK_RECORD_HISTORY === "1" ? "on" : "off" });

const threadId = "history-browser-thread";
const transcript = (start: number, count: number) =>
  Array.from({ length: count }, (_, i) => {
    const n = start + i;
    return {
      id: `line-${n}`,
      role: n % 2 ? "assistant" : "user",
      content:
        n % 2
          ? `Review ${n}: ${"The build passed the checks. ".repeat(1 + (n % 5))}`
          : `Please check build ${n}.`,
    };
  });

/** Emulate the two servers at their HTTP and Phoenix wire boundaries. */
async function serve(page: Page, rows: number, legacy = false) {
  const requested: Array<Record<string, unknown>> = [];
  let release: (() => void) | undefined;
  let live: (() => void) | undefined;
  let requests = 0;
  let firstResponseAt = 0;
  await page.route("**/agent/default/connect", async (route) => {
    requests++;
    await route.fulfill({
      json: {
        threadId,
        runId: null,
        joinToken: "browser-fixture",
        realtime: {
          clientUrl: "ws://127.0.0.1:15185/client",
          topic: "thread:" + threadId,
        },
        ...(legacy ? {} : { runHistoryVersion: 1 }),
      },
    });
  });
  await page.routeWebSocket("**/client/websocket**", (socket) => {
    socket.onMessage((raw) => {
      const [joinRef, ref, topic, event, payload] = JSON.parse(raw.toString());
      const send = (event: string, data: object, reply: string | null = null) =>
        socket.send(JSON.stringify([joinRef, reply, topic, event, data]));
      if (event !== "phx_join") {
        send("phx_reply", { status: "ok", response: {} }, ref);
        return;
      }
      requested.push(payload);
      send("phx_reply", { status: "ok", response: {} }, ref);
      const before = payload.run_history?.before;
      const pushPage = () => {
        send("ag_ui_event", {
          type: "MESSAGES_SNAPSHOT",
          ...(!legacy && { metadata: { cpki_run_history_page: "replace" } }),
          messages: before ? transcript(0, 80) : transcript(80, rows),
        });
        send("replay_complete", {
          latestEventId: before ? "old" : "current",
          ...(legacy
            ? {}
            : {
                runHistory: {
                  version: 1,
                  olderCursor: before ? null : "page-1",
                  newerCursor: before ? "page-1" : "page-2",
                  watermark: null,
                  hasNewer: false,
                },
              }),
        });
        if (before || legacy) send("stream_idle", {});
      };
      if (before) release = pushPage;
      else {
        firstResponseAt = Date.now();
        pushPage();
        live = () => {
          send("ag_ui_event", {
            type: "RUN_STARTED",
            threadId,
            runId: "live",
            input: { messages: [] },
          });
          send("ag_ui_event", {
            type: "TEXT_MESSAGE_START",
            messageId: "live-message",
            role: "assistant",
          });
          send("ag_ui_event", {
            type: "TEXT_MESSAGE_CONTENT",
            messageId: "live-message",
            delta: "Live progress arrived.",
          });
          send("ag_ui_event", {
            type: "TEXT_MESSAGE_END",
            messageId: "live-message",
          });
          send("ag_ui_event", {
            type: "RUN_FINISHED",
            threadId,
            runId: "live",
          });
          send("stream_idle", {});
        };
      }
    });
  });
  return {
    requested,
    firstResponseAt: () => firstResponseAt,
    requests: () => requests,
    release: () => release?.(),
    live: () => live?.(),
  };
}

/** Read the rendered anchor and its offset from the actual scrollport. */
async function geometry(page: Page, anchor?: string) {
  return page.evaluate((anchor) => {
    let el: HTMLElement | null = document.querySelector(
      '[data-testid="copilot-message-list"]',
    );
    while (
      el &&
      (!/(auto|scroll)/.test(getComputedStyle(el).overflowY) ||
        el.scrollHeight <= el.clientHeight + 1)
    )
      el = el.parentElement;
    if (!el) throw new Error("No chat scrollport");
    const viewport = el.getBoundingClientRect();
    const mounted = [
      ...el.querySelectorAll<HTMLElement>("[data-scroll-anchor]"),
    ];
    const row = mounted.find((item) => {
      if (anchor) return item.dataset.scrollAnchor === anchor;
      const bounds = item.getBoundingClientRect();
      return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
    });
    return {
      key: row?.dataset.scrollAnchor,
      offset: row ? row.getBoundingClientRect().top - viewport.top : null,
      mounted: mounted.length,
      top: el.scrollTop,
      bottom: el.scrollHeight - el.scrollTop - el.clientHeight,
    };
  }, anchor);
}

for (const rows of [48, 50, 52]) {
  test(`loads earlier turns on upward scroll without moving the reader (${rows} latest messages)`, async ({
    page,
  }, testInfo) => {
    const server = await serve(page, rows);
    await page.goto("/run-history");
    const list = page.getByTestId("copilot-message-list");
    await expect(list.locator("[data-scroll-anchor]").first()).toBeVisible();
    await expect
      .poll(async () => (await geometry(page)).top)
      .toBeGreaterThan(1000);
    const readyMs = Date.now() - server.firstResponseAt();
    await list.hover();
    // Hold the page response while the reader reaches the beginning.
    // Some native wheel implementations clamp one event to one viewport.
    await expect
      .poll(
        async () => {
          await page.mouse.wheel(0, -40000);
          return (await geometry(page)).top;
        },
        { intervals: [50, 100] },
      )
      .toBeLessThan(2);
    await expect.poll(() => server.requested.length).toBe(2);
    const before = await geometry(page);
    const responseAt = Date.now();
    server.release();
    await expect(page.getByText("Start of conversation")).toBeAttached();
    await expect(page.getByText("Start of conversation")).not.toBeFocused();
    const pageMs = Date.now() - responseAt;
    await expect
      .poll(async () => (await geometry(page, before.key)).key)
      .toEqual(before.key);
    const after = await geometry(page, before.key);
    expect(Math.abs(after.offset! - before.offset!)).toBeLessThanOrEqual(2);
    expect(after.mounted).toBeLessThan(rows);
    // Include transport, AG-UI reduction, React and the first browser layout.
    // The CI ceiling allows slow runners while catching a whole-thread restore.
    expect(readyMs).toBeLessThan(3000);
    expect(pageMs).toBeLessThan(2000);
    server.live();
    await page.getByRole("button", { name: "Scroll to bottom" }).click();
    await expect(page.getByText("Live progress arrived.")).toBeVisible();
    expect(server.requested[0].run_history).toMatchObject({ version: 1 });
    expect(server.requested[1].run_history).toMatchObject({ before: "page-1" });
    await testInfo.attach("scroll-metrics", {
      body: JSON.stringify({
        initialRows: rows,
        totalRows: rows + 80,
        readyMs,
        pageMs,
        anchorDriftPx: Math.abs(after.offset! - before.offset!),
        mountedRows: after.mounted,
        credentialRequests: server.requests(),
      }),
      contentType: "application/json",
    });
  });
}

test("an earlier Intelligence server loads its history in one connection", async ({
  page,
}) => {
  const server = await serve(page, 48, true);
  await page.goto("/run-history");
  await expect(page.getByText("Please check build 80.")).toBeAttached();
  await expect(
    page.getByRole("button", { name: "Load earlier messages" }),
  ).toHaveCount(0);
  expect(server.requests()).toBe(1);
  expect(server.requested).toHaveLength(1);
  expect(server.requested[0]).not.toHaveProperty("run_history");
});

test("keeps the keyboard reader at the history control through the final page", async ({
  page,
}) => {
  // A short transcript can already be at the history threshold during layout.
  // Start below the threshold so the keyboard action initiates this page.
  const server = await serve(page, 28);
  await page.goto("/run-history");
  const list = page.getByTestId("copilot-message-list");
  await expect(list.locator("[data-scroll-anchor]").first()).toBeVisible();
  await expect
    .poll(async () => (await geometry(page)).top)
    .toBeGreaterThan(500);
  const button = page.getByRole("button", { name: "Load earlier messages" });
  await button.evaluate((element) =>
    (element as HTMLElement).focus({ preventScroll: true }),
  );
  await page.keyboard.press("Enter");
  await expect.poll(() => server.requested.length).toBe(2);
  await expect(
    page.getByRole("button", { name: "Loading earlier messages" }),
  ).toBeFocused();
  server.release();
  await expect(page.getByText("Start of conversation")).toBeFocused();
});

test("a custom view opens a thread, retries a failed page, renders live messages, and switches threads", async ({
  page,
}) => {
  const peer = await serve(page, 2);
  await page.route("**/info", (route) =>
    route.fulfill({
      json: {
        version: "1.0.0",
        agents: { default: { description: "Assistant", capabilities: {} } },
        mode: "intelligence",
        intelligence: { wsUrl: "ws://127.0.0.1:15185/client" },
      },
    }),
  );
  let credentials = 0;
  await page.route("**/agent/default/connect", async (route) => {
    credentials++;
    if (credentials === 2)
      return route.fulfill({ status: 503, body: "Try again" });
    if (credentials >= 4)
      return route.fulfill({ status: 404, body: "Unknown thread" });
    await route.fallback();
  });
  await page.goto("/custom-run-history");
  await expect(page.getByText("Please check build 80.")).toBeVisible();
  await page.getByRole("button", { name: "Load earlier messages" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "Retry earlier messages" }).click();
  await expect(
    page.getByRole("button", { name: "Loading earlier messages" }),
  ).toBeVisible();
  await expect.poll(() => peer.requested.length).toBe(2);
  peer.release();
  await expect(page.getByText("Start of conversation")).toBeVisible();
  await expect(page.getByRole("listitem")).toHaveCount(82);
  await expect(page.getByRole("listitem").first()).toHaveText(
    "Please check build 0.",
  );
  peer.live();
  await expect(page.getByRole("listitem")).toHaveCount(83);
  await page.getByRole("button", { name: "Switch thread" }).click();
  await expect(page.getByRole("listitem")).toHaveCount(0);
  await expect.poll(() => credentials).toBe(4);
});

test("a custom view shows the complete old-server stream without a paging control", async ({
  page,
}) => {
  const peer = await serve(page, 2, true);
  await page.route("**/info", (route) =>
    route.fulfill({
      json: {
        version: "1.0.0",
        agents: { default: { description: "Assistant", capabilities: {} } },
        mode: "intelligence",
        intelligence: { wsUrl: "ws://127.0.0.1:15185/client" },
      },
    }),
  );
  await page.goto("/custom-run-history");
  await expect(page.getByRole("listitem")).toHaveCount(2);
  await expect(
    page.getByRole("button", { name: "Load earlier messages" }),
  ).toHaveCount(0);
  expect(peer.requested[0]).not.toHaveProperty("run_history");
});

test("a gateway-free CopilotChat keeps its scroll anchor and streams a new message over the runtime HTTP API", async ({
  page,
}) => {
  const sockets: string[] = [],
    metadata: string[] = [],
    requests: Array<{ mode: string; body: any }> = [];
  page.on("websocket", (s) => sockets.push(s.url()));
  const idle = {
    events: [],
    nextCursor: null,
    latestEventId: null,
    activeRunId: null,
    lockFree: true,
    historyWindow: null,
  };
  let releaseEarlier!: () => void,
    releaseTerminal!: () => void,
    terminalReady = false;
  const waitEarlier = new Promise<void>((r) => {
    releaseEarlier = r;
  });
  const waitTerminal = new Promise<void>((r) => {
    releaseTerminal = r;
  });
  await page.route("**/info", (r) =>
    r.fulfill({
      json: {
        version: "1.0",
        mode: "intelligence",
        agents: { default: { description: "Chat", capabilities: {} } },
        intelligence: { threadTransport: "http" },
        threadEndpoints: {
          list: false,
          inspect: false,
          mutations: false,
          realtimeMetadata: false,
        },
      },
    }),
  );
  await page.route("**/threads/subscribe", (r) => {
    metadata.push("subscribe");
    return r.fulfill({ status: 500 });
  });
  await page.route("**/agent/default/run", (r) => {
    requests.push({ mode: "run", body: r.request().postDataJSON() });
    return r.fulfill({
      json: {
        threadId,
        runId: "canonical",
        transport: "http",
        runHistoryVersion: 1,
      },
    });
  });
  await page.route("**/agent/default/connect", async (r) => {
    const body = r.request().postDataJSON(),
      q = body.threadReplay;
    requests.push({ mode: "connect", body });
    if (q?.streamMode === "run") {
      if (q.lastSeenEventId) {
        terminalReady = true;
        await waitTerminal;
        return r.fulfill({
          json: {
            ...idle,
            latestEventId: "e5",
            events: [
              {
                type: "TEXT_MESSAGE_CONTENT",
                messageId: "m",
                delta: " reply.",
              },
              { type: "TEXT_MESSAGE_END", messageId: "m" },
              { type: "RUN_FINISHED", threadId, runId: "canonical" },
            ],
          },
        });
      }
      return r.fulfill({
        json: {
          ...idle,
          activeRunId: "canonical",
          lockFree: false,
          latestEventId: "e2",
          events: [
            { type: "RUN_STARTED", threadId, runId: "canonical" },
            { type: "TEXT_MESSAGE_START", role: "assistant", messageId: "m" },
            {
              type: "TEXT_MESSAGE_CONTENT",
              messageId: "m",
              delta: "Streaming HTTP",
            },
          ],
        },
      });
    }
    if (q?.runHistory?.before) await waitEarlier;
    const old = !!q?.runHistory?.before;
    return r.fulfill({
      json: {
        ...idle,
        events: [
          {
            type: "MESSAGES_SNAPSHOT",
            metadata: { cpki_run_history_page: "replace" },
            messages: old ? transcript(0, 80) : transcript(80, 52),
          },
        ],
        runHistory: {
          version: 1,
          olderCursor: old ? null : "r80",
          newerCursor: old ? "r79" : "r131",
          watermark: null,
          hasNewer: false,
          revision: "one",
        },
      },
    });
  });
  await page.goto("/run-history?runtime=1");
  const list = page.getByTestId("copilot-message-list");
  await expect(list.locator("[data-scroll-anchor]").first()).toBeVisible();
  await expect
    .poll(async () => (await geometry(page)).top)
    .toBeGreaterThan(1000);
  await list.hover();
  await expect
    .poll(
      async () => {
        await page.mouse.wheel(0, -40000);
        return (await geometry(page)).top;
      },
      { intervals: [50, 100] },
    )
    .toBeLessThan(2);
  await expect
    .poll(
      () =>
        requests.filter((x) => x.body.threadReplay?.runHistory?.before).length,
    )
    .toBe(1);
  const before = await geometry(page);
  expect(before.key).toBeTruthy();
  releaseEarlier();
  await expect
    .poll(async () => (await geometry(page, before.key)).top)
    .toBeGreaterThan(200);
  const after = await geometry(page, before.key);
  expect(after.key).toBe(before.key);
  expect(Math.abs(after.offset! - before.offset!)).toBeLessThanOrEqual(2);
  await list.hover();
  await page.getByRole("button", { name: "Scroll to bottom" }).click();
  await expect.poll(async () => (await geometry(page)).bottom).toBeLessThan(4);
  const input = page.getByRole("textbox").first();
  await input.fill("Continue this thread");
  await input.press("Enter");
  await expect
    .poll(() => requests.filter((r) => r.mode === "run").length)
    .toBe(1);
  await expect(page.getByText("Streaming HTTP", { exact: true })).toBeVisible();
  await expect.poll(() => terminalReady).toBe(true);
  releaseTerminal();
  await expect(
    page.getByText("Streaming HTTP reply.", { exact: true }),
  ).toBeVisible();
  const run = requests.find((x) => x.mode === "run")!.body;
  expect(run.forwardedProps.__copilotkitRunHistory.fromMessageId).toBe(
    "line-80",
  );
  expect(run.messages.some((m: any) => m.id === "line-0")).toBe(false);
  expect(
    requests
      .filter((r) => r.body.threadReplay?.streamMode === "run")
      .map((r) => r.body.threadReplay.lastSeenEventId),
  ).toEqual([undefined, "e2"]);
  expect(sockets).toEqual([]);
  expect(metadata).toEqual([]);
});

test("a custom gateway-free view retries an HTTP page and ignores it after switching threads", async ({
  page,
}) => {
  const sockets: string[] = [];
  page.on("websocket", (socket) => sockets.push(socket.url()));
  const calls: string[] = [];
  let resume!: () => void;
  const delayed = new Promise<void>((r) => {
    resume = r;
  });
  await page.route("**/info", (r) =>
    r.fulfill({
      json: {
        mode: "intelligence",
        version: "1",
        agents: { default: { description: "Chat", capabilities: {} } },
        intelligence: { threadTransport: "http" },
      },
    }),
  );
  await page.route("**/agent/default/connect", async (r) => {
    const body = r.request().postDataJSON();
    const before = body.threadReplay?.runHistory?.before;
    calls.push(body.threadId + ":" + (before ?? "latest"));
    if (before && calls.length === 2)
      return r.fulfill({ status: 503, body: "Page unavailable" });
    if (before) await delayed;
    const id = before ? "stale earlier reply" : body.threadId;
    await r
      .fulfill({
        json: {
          events: [
            {
              type: "MESSAGES_SNAPSHOT",
              metadata: { cpki_run_history_page: "replace" },
              messages: [{ id, role: "assistant", content: id }],
            },
          ],
          nextCursor: null,
          latestEventId: null,
          activeRunId: null,
          lockFree: true,
          historyWindow: null,
          runHistory: {
            version: 1,
            olderCursor: body.threadId === threadId && !before ? "prior" : null,
            newerCursor: "last",
            watermark: null,
            hasNewer: false,
          },
        },
      })
      .catch(() => {});
  });
  await page.goto("/custom-run-history");
  await expect(page.getByRole("listitem")).toHaveText(threadId);
  await page.getByRole("button", { name: "Load earlier messages" }).click();
  await expect(page.getByRole("alert")).toContainText("Page unavailable");
  await page.getByRole("button", { name: "Retry earlier messages" }).click();
  await expect(
    page.getByRole("button", { name: "Loading earlier messages" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Switch thread" }).click();
  await expect(page.getByRole("listitem")).toHaveText("other-thread");
  resume();
  await expect(page.getByText("stale earlier reply")).toHaveCount(0);
  expect(calls).toEqual([
    threadId + ":latest",
    threadId + ":prior",
    threadId + ":prior",
    "other-thread:latest",
  ]);
  expect(sockets).toEqual([]);
});
