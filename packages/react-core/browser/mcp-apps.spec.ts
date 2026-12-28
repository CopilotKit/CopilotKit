import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { build } from "esbuild";

import type { mount, mountRuntime } from "./fixtures/mcp-host";
import { withMcpAppsRuntime } from "../../runtime/browser/mcp-apps.mjs";

declare global {
  interface Window {
    fixture: { mount: typeof mount; mountRuntime: typeof mountRuntime };
    host: ReturnType<typeof mount>;
  }
}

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
    });
    return result.outputFiles[0].text;
  };
  const [host, view] = await Promise.all([
    bundle("browser/fixtures/mcp-host.ts"),
    bundle("../core/browser/mcp-view.ts"),
  ]);
  hostScript = host;
  widget = `<!doctype html><meta charset="utf-8"><button>Expand ☀</button><script>${view.replace(/<\/script/gi, "<\\/script")}</script>`;
});

async function open(page: Page, options: Parameters<typeof mount>[1] = {}) {
  await page.route("**/mcp-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><main></main>",
    }),
  );
  await page.goto("/mcp-test");
  await page.addScriptTag({ content: hostScript });
  await page.evaluate(
    ({ html, options }) => {
      window.host = window.fixture.mount(html, options);
    },
    {
      html: options.blob ? Buffer.from(widget).toString("base64") : widget,
      options,
    },
  );
  const view = page.frameLocator("main > iframe").frameLocator("iframe");
  await expect(view.locator("body")).toHaveAttribute("data-ready", "true");
  return view;
}

test("SDK handshake, queued input, result, resizing and per-server RPC", async ({
  page,
}) => {
  const view = await open(page, { blob: true, resources: true });
  await expect(view.getByRole("button")).toHaveText("Expand ☀");
  await expect(page.locator("main > iframe")).toHaveCSS("height", "217px");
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
  expect(snapshot.events).toEqual([
    ["toolinput", { arguments: { id: 7 } }],
    [
      "toolresult",
      {
        content: [],
        structuredContent: { answer: 42 },
        _meta: { trace: "one" },
      },
    ],
  ]);
  expect(snapshot.tool.content).toEqual([{ type: "text", text: "found" }]);
  expect(snapshot.data.contents).toEqual([
    { uri: "data://fixture", text: "local data" },
  ]);
  const state = await page.evaluate(() => window.host.state());
  expect(state.calls).toMatchObject([
    { method: "resources/read", params: { uri: "ui://fixture/card" } },
    { method: "tools/call", params: { name: "lookup", arguments: { id: 7 } } },
    { method: "resources/read", params: { uri: "data://fixture" } },
  ]);
  for (const call of state.calls)
    expect(call).toMatchObject({ serverId: "local", serverHash: "hash" });
});

test("chat, model context, logs and links stay on their advertised channels", async ({
  page,
}) => {
  const view = await open(page, { modelContext: true });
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
  expect(state.messages).toEqual([{ role: "user", content: "hello" }]);
  expect(state.turns).toBe(1);
  await view.locator("body").evaluate(() => window.app.updateModelContext({}));
  expect(await page.evaluate(() => window.host.state().contexts)).toEqual([]);
  expect(state.contexts).toHaveLength(1);
  expect(state.contexts[0]).toMatchObject({
    threadId: "thread",
    agentIds: ["local"],
    value: expect.stringContaining('"selection":2'),
  });
});

test("fullscreen requires a gesture and restores the same inline widget", async ({
  page,
}) => {
  const view = await open(page);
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
    await page.locator("main > iframe").evaluate((frame) => frame.style.height),
  ).toBe("100%");
  await page.evaluate(() => {
    window.host.resend();
    window.host.inline();
  });
  await expect
    .poll(() => body.evaluate(() => window.app.getHostContext()?.displayMode))
    .toBe("inline");
  await expect(page.locator("main > iframe")).toHaveCSS("height", "217px");
  expect(await body.evaluate(() => window.events.length)).toBe(2);
});

test("resource modes can disallow fullscreen even on click", async ({
  page,
}) => {
  const view = await open(page, { resourceModes: ["inline"] });
  const button = view.getByRole("button");
  await button.click();
  await expect(button).toHaveAttribute("data-mode", "inline");
  await page.evaluate(() => window.host.fullscreen());
  expect(await page.evaluate(() => window.host.state().displayMode)).toBe(
    "inline",
  );
});

test("partial arguments stop at completion and cancellation is terminal", async ({
  page,
}) => {
  const view = await open(page, { streaming: true });
  await page.evaluate(() => {
    window.host.complete();
    window.host.partial();
    window.host.cancel();
    window.host.cancel();
  });
  await expect
    .poll(() => view.locator("body").evaluate(() => window.events))
    .toEqual([
      ["toolinputpartial", { arguments: { id: 1 } }],
      ["toolinput", { arguments: { id: 7 } }],
      ["toolcancelled", { reason: "user stopped" }],
    ]);
});

test("opaque frames enforce the declared base URI and block undeclared connections", async ({
  page,
}) => {
  const view = await open(page);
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
}) => {
  await open(page);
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
}) => {
  const view = await open(page);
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
  expect(state.turns).toBe(0);
  expect(state.contexts).toEqual([]);
  expect(state.calls).toHaveLength(1);
});

test("the widget can ask the host to dismiss it", async ({ page }) => {
  const view = await open(page);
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
}) => {
  const view = await open(page, { optionalHandlers: true });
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
  expect(state.downloads).toEqual([
    [
      {
        type: "resource",
        resource: { uri: "file:///report.txt", text: "example" },
      },
    ],
  ]);
  expect(state.turns).toBe(0);
});

test("the runtime delivers the widget, enforces tool visibility and receives chat", async ({
  page,
}) => {
  await withMcpAppsRuntime(widget, async (runtime) => {
    await page.goto(runtime.origin);
    await page.addScriptTag({ content: hostScript });
    await page.evaluate(() => window.fixture.mountRuntime());
    const view = page
      .frameLocator("main > iframe")
      .frameLocator("iframe")
      .locator("body");
    await expect(view).toHaveAttribute("data-ready", "true");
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
      .poll(() => runtime.turns)
      .toEqual([
        { tools: ["card"] },
        { tools: ["card"], message: "from the widget" },
      ]);
    expect(result.events).toMatchObject([
      ["toolinput", { arguments: {} }],
      ["toolresult", { content: [{ type: "text", text: "card result" }] }],
    ]);
    expect(result.lookup.content).toEqual([
      { type: "text", text: "lookup result" },
    ]);
    expect(result.denied).toContain("Tool not visible to apps");
    expect(runtime.calls).toEqual(["card", "lookup"]);
  });
});

test("the standalone proxy can use the spec flags without inheriting the host origin", async ({
  page,
}) => {
  const view = await open(page, { dataProxy: true });
  const proxy = page.locator("main > iframe");
  await expect(proxy).toHaveAttribute(
    "sandbox",
    "allow-scripts allow-same-origin",
  );
  expect(
    await page
      .frameLocator("main > iframe")
      .locator("body")
      .evaluate(() => window.origin),
  ).toBe("null");
  expect(await view.locator("body").evaluate(() => window.origin)).toBe("null");
  await expect(proxy).toHaveCSS("height", "217px");
});
