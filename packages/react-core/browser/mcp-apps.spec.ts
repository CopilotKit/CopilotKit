import { expect, test as base } from "@playwright/test";
import type { Page } from "@playwright/test";
import { build } from "esbuild";

import type { mount } from "./fixtures/mcp-host";
import { withMcpAppsRuntime } from "../../runtime/browser/mcp-apps.mjs";
import type { RuntimeFixture } from "../../runtime/browser/mcp-apps.mjs";

declare global {
  interface Window {
    fixture: { mount: typeof mount };
    host: ReturnType<typeof mount>;
  }
}

const test = base.extend<{ runtime: RuntimeFixture }>({
  runtime: async ({}, use) => withMcpAppsRuntime(widget, hostScript, use),
});
let hostScript: string;
let widget: string;

// Compile once. No dev server, model, API token, remote MCP server or CDN for the widget.
test.beforeAll(async () => {
  const bundle = async (file: string) => {
    const result = await build({
      entryPoints: [file],
      write: false,
      bundle: true,
      minify: true,
      format: "iife",
      globalName: "fixture",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    return result.outputFiles[0].text;
  };
  const [host, view] = await Promise.all([
    bundle("browser/fixtures/mcp-host.tsx"),
    bundle("../core/browser/mcp-view.ts"),
  ]);
  hostScript = host;
  widget = `<!doctype html><meta charset="utf-8"><button>Expand ☀</button><script>${view.replace(/<\/script/gi, "<\\/script")}</script>`;
});

const proxy = 'iframe[data-testid="mcp-app-iframe"]';
async function open(
  page: Page,
  runtime: RuntimeFixture,
  options: Parameters<typeof mount>[0] & RuntimeFixture["options"] = {},
) {
  Object.assign(runtime.options, options);
  await page.goto(runtime.origin);
  await page.evaluate((options) => {
    window.host = window.fixture.mount(options);
  }, options);
  await page.getByRole("button", { name: "Show card" }).click();
  const view = page.frameLocator(proxy).frameLocator("iframe");
  await expect(view.locator("body")).toHaveAttribute("data-ready", "true");
  if (!options.streaming)
    await expect
      .poll(() => view.locator("body").evaluate(() => window.events.at(-1)))
      .toMatchObject(["toolresult", {}]);
  return view;
}

test("SDK handshake, queued input, result, resizing and per-server RPC", async ({
  page,
  runtime,
}) => {
  const view = await open(page, runtime, { blob: true, resources: true });
  await expect(view.getByRole("button")).toHaveText("Expand ☀");
  await expect(page.locator(proxy)).toHaveCSS("height", "217px");
  const snapshot = await view.locator("body").evaluate(async () => {
    const { app, events } = window;
    const tool = await app.callServerTool({
      name: "lookup",
      arguments: { id: 7 },
    });
    const data = await app.readServerResource({ uri: "data://fixture" });
    return {
      events,
      tool,
      data,
      context: app.getHostContext(),
      capabilities: app.getHostCapabilities(),
    };
  });
  expect(snapshot.context).toMatchObject({
    platform: "web",
    theme: "dark",
    locale: "en-US",
    displayMode: "inline",
    availableDisplayModes: ["inline", "fullscreen"],
  });
  expect(snapshot.capabilities).toMatchObject({
    message: { text: {} },
    openLinks: {},
    logging: {},
    serverTools: {},
    serverResources: {},
  });
  for (const name of [
    "updateModelContext",
    "sampling",
    "viewState",
    "downloadFile",
  ]) {
    expect(snapshot.capabilities).not.toHaveProperty(name);
  }
  expect(snapshot.events.slice(-2)).toEqual([
    ["toolinput", { arguments: { id: 7 } }],
    [
      "toolresult",
      {
        content: [{ type: "text", text: "card result" }],
        structuredContent: { answer: 42 },
        _meta: { trace: "one" },
      },
    ],
  ]);
  expect(snapshot.tool.content).toEqual([{ type: "text", text: "found" }]);
  expect(snapshot.data.contents).toEqual([
    { uri: "data://fixture", text: "local data" },
  ]);
  expect(runtime.reads).toEqual(["ui://fixture/card", "data://fixture"]);
  expect(runtime.calls).toEqual(["card", "lookup"]);
});

test("chat, model context, logs and links stay on their advertised channels", async ({
  page,
  runtime,
}) => {
  const view = await open(page, runtime, { modelContext: true });
  await page.evaluate(() => {
    window.open = (url, target, features) => {
      document.body.dataset.link = JSON.stringify([url, target, features]);
      return null;
    };
  });
  const log = page.waitForEvent("console", (m) =>
    m.text().includes("[MCPAppsRenderer] App log:"),
  );
  const result = await view.locator("body").evaluate(async () => {
    const { app } = window;
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: "hello" }],
    });
    await app.updateModelContext({ structuredContent: { selection: 1 } });
    await app.updateModelContext({ structuredContent: { selection: 2 } });
    await app.sendLog({ level: "info", data: "log" });
    await app.openLink({ url: "https://example.org/widget" });
    return app.openLink({ url: "javascript:alert(1)" });
  });
  expect(result.isError).toBe(true);
  await expect(page.locator("body")).toHaveAttribute(
    "data-link",
    JSON.stringify([
      "https://example.org/widget",
      "_blank",
      "noopener,noreferrer",
    ]),
  );
  await log;
  const state = await page.evaluate(() => window.host.state());
  expect(state.messages).toEqual(["hello"]);
  await expect.poll(() => runtime.turns.at(-1)?.message).toBe("hello");
  await view.locator("body").evaluate(() => window.app.updateModelContext({}));
  expect(await page.evaluate(() => window.host.state().contexts)).toEqual([]);
  expect(state.contexts).toHaveLength(1);
  expect(state.contexts[0]).toMatchObject({
    threadId: expect.any(String),
    agentIds: ["default"],
    value: expect.stringContaining('"selection":2'),
  });
});

test("fullscreen requires a gesture and restores the same inline widget", async ({
  page,
  runtime,
}) => {
  const view = await open(page, runtime);
  const body = view.locator("body");
  expect(
    await body.evaluate(() =>
      window.app.requestDisplayMode({ mode: "fullscreen" }),
    ),
  ).toEqual({ mode: "inline" });
  await view.getByRole("button").click();
  await expect
    .poll(() => body.evaluate(() => window.app.getHostContext()?.displayMode))
    .toBe("fullscreen");
  expect(
    await page.locator(proxy).evaluate((frame) => frame.style.height),
  ).toBe("100%");
  await page.getByRole("button", { name: "Exit fullscreen" }).click();
  await expect
    .poll(() => body.evaluate(() => window.app.getHostContext()?.displayMode))
    .toBe("inline");
  await expect(page.locator(proxy)).toHaveCSS("height", "217px");
  expect(
    await body.evaluate(
      () =>
        window.events.filter(
          (event) => Array.isArray(event) && event[0] === "toolresult",
        ).length,
    ),
  ).toBe(1);
});

test("resource modes can disallow fullscreen even on click", async ({
  page,
  runtime,
}) => {
  const view = await open(page, runtime, { resourceModes: ["inline"] });
  const button = view.getByRole("button");
  await button.click();
  await expect(button).toHaveAttribute("data-mode", "inline");
  await expect(
    page.getByRole("button", { name: "Exit fullscreen" }),
  ).toHaveCount(0);
});

for (const cancel of [false, true]) {
  test(
    "delivers partial input before the agent finishes, then " +
      (cancel ? "cancels" : "completes"),
    async ({ page, runtime }) => {
      const view = await open(page, runtime, { streaming: true });
      const events = () => view.locator("body").evaluate(() => window.events);
      await expect
        .poll(events)
        .toEqual([["toolinputpartial", { arguments: {} }]]);
      expect(runtime.calls).toEqual([]);
      runtime.finish(cancel);
      if (cancel) {
        await expect.poll(events).toMatchObject([
          ["toolinputpartial", {}],
          ["toolcancelled", {}],
        ]);
        expect(runtime.calls).toEqual([]);
      } else {
        await expect
          .poll(async () => (await events()).slice(-2))
          .toMatchObject([
            ["toolinput", { arguments: { id: 7 } }],
            ["toolresult", { structuredContent: { answer: 42 } }],
          ]);
        expect(runtime.calls).toEqual(["card"]);
      }
    },
  );
}

test("opaque frames enforce the declared base URI and block undeclared connections", async ({
  page,
  runtime,
}) => {
  const view = await open(page, runtime);
  const result = await view.locator("body").evaluate(async () => {
    const base = document.createElement("base");
    base.href = "https://cdn.example/";
    document.head.append(base);
    const violation = new Promise<string>((resolve) =>
      document.addEventListener(
        "securitypolicyviolation",
        (e) => resolve(e.effectiveDirective),
        { once: true },
      ),
    );
    await fetch("https://blocked.invalid").then(
      () => {
        throw Error("Unexpected access");
      },
      () => undefined,
    );
    return [window.origin, document.baseURI, await violation];
  });
  expect(result).toEqual(["null", "https://cdn.example/", "connect-src"]);
});

test("the view receives resource-teardown before the iframe disappears", async ({
  page,
  runtime,
}) => {
  await open(page, runtime);
  const teardown = page.waitForEvent(
    "console",
    (m) => m.text() === "fixture: resource-teardown",
  );
  await page.evaluate(() => window.host.destroy());
  await teardown;
  await expect(page.locator("iframe")).toHaveCount(0);
});

test("JSON-RPC rejects malformed messages and unadvertised methods without side effects", async ({
  page,
  runtime,
}) => {
  const view = await open(page, runtime);
  const responses = await view.locator("body").evaluate(async () => {
    // Go below the SDK so its client-side validation cannot mask a host bug.
    function request(method: string, params: unknown) {
      return new Promise<unknown>((resolve) => {
        function receive(event: MessageEvent) {
          if (event.source !== parent || event.data?.id !== method) return;
          window.removeEventListener("message", receive);
          resolve(event.data);
        }
        window.addEventListener("message", receive);
        parent.postMessage({ jsonrpc: "2.0", method, id: method, params }, "*");
      });
    }
    return Promise.all([
      request("ui/message", {
        role: "system",
        content: [{ type: "text", text: "ignored" }],
      }),
      request("ui/update-model-context", {
        structuredContent: { ignored: true },
      }),
      request("resources/read", { uri: "data://fixture" }),
      request("sampling/createMessage", {}),
      request("ping", {}),
    ]);
  });
  expect(responses).toMatchObject([
    { error: { code: -32602 } },
    { error: { code: -32601 } },
    { error: { code: -32601 } },
    { error: { code: -32601 } },
    { result: {} },
  ]);
  const state = await page.evaluate(() => window.host.state());
  expect(state.messages).toEqual([]);
  expect(runtime.turns).toHaveLength(1);
  expect(state.contexts).toEqual([]);
  expect(runtime.reads).toEqual(["ui://fixture/card"]);
});

test("the widget can ask the host to dismiss it", async ({ page, runtime }) => {
  const view = await open(page, runtime);
  const teardown = page.waitForEvent(
    "console",
    (m) => m.text() === "fixture: resource-teardown",
  );
  await view.locator("body").evaluate(() => window.app.requestTeardown());
  await teardown;
  await expect(page.locator("iframe")).toHaveCount(0);
});

test("optional SDK handlers support view state, downloads and deterministic sampling", async ({
  page,
  runtime,
}) => {
  const view = await open(page, runtime, { optionalHandlers: true });
  const snapshot = await view.locator("body").evaluate(async () => {
    const { app } = window;
    await app.setViewState({ tab: "graph" });
    const tooLarge = await app.setViewState({ tab: "x".repeat(100) }).then(
      () => false,
      () => true,
    );
    const download = await app.downloadFile({
      contents: [
        {
          type: "resource",
          resource: { uri: "file:///report.txt", text: "example" },
        },
      ],
    });
    const sample = await app.createSamplingMessage({
      messages: [{ role: "user", content: { type: "text", text: "test" } }],
      maxTokens: 5,
    });
    return {
      state: app.getHostContext()?.viewState,
      tooLarge,
      download,
      sample,
    };
  });
  expect(snapshot).toMatchObject({
    state: { tab: "graph" },
    tooLarge: true,
    download: { isError: false },
    sample: { model: "fixture", content: { text: "static" } },
  });
  const state = await page.evaluate(() => window.host.state());
  expect(state.saved).toEqual([{ tab: "graph" }]);
  const original = await view.locator("body").elementHandle();
  await page.evaluate(() => window.host.replaceHandlers());
  await expect
    .poll(async () => {
      await original!.evaluate(() => window.app.setViewState({ tab: "table" }));
      return page.evaluate(() => window.host.state().saved.at(-1));
    })
    .toEqual({ updated: { tab: "table" } });
  expect(await original!.evaluate((body) => body.isConnected)).toBe(true);
  expect(state.downloads).toEqual([
    [
      {
        type: "resource",
        resource: { uri: "file:///report.txt", text: "example" },
      },
    ],
  ]);
  expect(runtime.turns).toHaveLength(1);
});

test("the runtime delivers the widget, enforces tool visibility and receives chat", async ({
  page,
  runtime,
}) => {
  const view = (await open(page, runtime)).locator("body");
  const result = await view.evaluate(async () => {
    const { app, events } = window;
    const lookup = await app.callServerTool({ name: "lookup" });
    const denied = await app.callServerTool({ name: "card" }).then(
      () => null,
      (error: Error) => error.message,
    );
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: "from the widget" }],
    });
    return { events, lookup, denied };
  });
  await expect
    .poll(() =>
      runtime.turns.map((turn) => ({
        ...turn,
        tools: turn.tools.filter(
          (name) => name === "lookup" || name === "card",
        ),
      })),
    )
    .toEqual([
      { tools: ["card"] },
      { tools: ["card"], message: "from the widget" },
    ]);
  expect(result.events.slice(-2)).toMatchObject([
    ["toolinput", { arguments: { id: 7 } }],
    ["toolresult", { content: [{ type: "text", text: "card result" }] }],
  ]);
  expect(result.lookup.content).toEqual([{ type: "text", text: "found" }]);
  expect(result.denied).toContain("Tool not visible to apps");
  expect(runtime.calls).toEqual(["card", "lookup"]);
  await expect(
    page.getByText("from the widget", { exact: true }),
  ).toBeVisible();
});

test("the standalone proxy can use the spec flags without inheriting the host origin", async ({
  page,
  runtime,
}) => {
  const view = await open(page, runtime);
  const frame = page.locator(proxy);
  await expect(frame).toHaveAttribute(
    "sandbox",
    "allow-scripts allow-same-origin allow-forms",
  );
  expect(
    await page
      .frameLocator(proxy)
      .locator("body")
      .evaluate(() => window.origin),
  ).toBe("null");
  expect(await view.locator("body").evaluate(() => window.origin)).toBe("null");
  await expect(frame).toHaveCSS("height", "217px");
});

test("widget form handlers run and native submissions cannot leave the sandbox", async ({
  page,
  runtime,
}) => {
  const view = await open(page, runtime);
  const outer = page.frameLocator(proxy);
  await expect(
    outer.locator('meta[http-equiv="Content-Security-Policy"]'),
  ).toHaveAttribute("content", /form-action 'none'/);
  const requests: string[] = [];
  await page.route("https://example.invalid/**", async (route) => {
    requests.push(route.request().url());
    await route.abort();
  });
  const submitted = await view.locator("body").evaluate((body) => {
    const form = document.createElement("form");
    form.action = "https://example.invalid/submit";
    body.appendChild(form);
    let submitted = false;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      submitted = true;
    });
    form.requestSubmit();
    return submitted;
  });
  expect(submitted).toBe(true);
  // Chromium can fire beforeunload before reporting a CSP violation.
  // The proxy retires the navigating view, so check the network outside it.
  await view.locator("form").evaluate((form) => form.submit());
  await expect(outer.locator("iframe")).toHaveCount(0);
  expect(requests).toEqual([]);
});

test("hosts with a restrictive frame-src can select the opaque srcdoc fallback", async ({
  page,
  runtime,
}) => {
  const view = await open(page, runtime, { dataProxy: false });
  await expect(page.locator(proxy)).toHaveAttribute(
    "sandbox",
    "allow-scripts allow-forms",
  );
  expect(await view.locator("body").evaluate(() => window.origin)).toBe("null");
});

// Run ext-apps/examples/basic-server-vanillajs locally, then set
// MCP_APPS_GET_TIME_PORT=3001 for the test:browser target. CI stays offline.
const getTimePort = process.env.MCP_APPS_GET_TIME_PORT;
if (getTimePort) {
  test("official Get Time app exchanges results and messages through CopilotKit", async ({
    page,
  }) => {
    await withMcpAppsRuntime(
      "",
      hostScript,
      async (runtime) => {
        await page.goto(runtime.origin);
        await page.evaluate(() => {
          window.host = window.fixture.mount({});
        });
        const nextRun = () =>
          page.waitForResponse(
            (response) =>
              response.url() ===
                runtime.origin + "/api/copilotkit/agent/default/run" &&
              response.request().method() === "POST",
          );
        const first = nextRun();
        await page.getByRole("button", { name: "Show card" }).click();
        const view = page.frameLocator(proxy).frameLocator("iframe");
        const time = view.locator("#server-time");
        await expect(time).toHaveText(/^\d{4}-.*Z$/);
        const initial = await time.innerText();
        const activity = await (await first).text();
        expect(activity).toContain("ui://get-time/mcp-app.html");
        expect(activity).toContain(initial);
        const refresh = nextRun();
        await view.locator("#get-time-btn").click();
        const result = await refresh;
        expect(
          result.request().postDataJSON().forwardedProps.__proxiedMCPRequest,
        ).toMatchObject({ method: "tools/call", params: { name: "get-time" } });
        await expect(time).not.toHaveText(initial);
        await expect(time).toHaveText(/^\d{4}-.*Z$/);
        expect(await result.text()).toContain(await time.innerText());
        await view.locator("#message-text").fill("From Get Time");
        await view.locator("#send-message-btn").click();
        await expect
          .poll(() => runtime.turns.at(-1)?.message)
          .toBe("From Get Time");
      },
      Number(getTimePort),
    );
  });
}
