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
  const server = await serve(page, 8);
  await page.goto("/run-history");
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
