import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AbstractAgent } from "@ag-ui/client";
import type { McpUiDownloadFileRequest } from "@modelcontextprotocol/ext-apps";
import { bindMcpApp, MCP_APPS_PROTOCOL_VERSION } from "../session";
import type {
  FetchedResource,
  McpAppSession,
  McpAppSessionOptions,
} from "../session";

type Contents = McpUiDownloadFileRequest["params"]["contents"];
type Reply = {
  id?: string;
  result?: Record<string, unknown>;
  error?: { code: number };
};
const nativeURL = URL;
const blobs: Blob[] = [];
const saved: Array<{ name: string; href: string }> = [];
const revoke = vi.fn();
let sessions: McpAppSession[] = [];
let requestId = 0;
const dialogPrototype = HTMLDialogElement.prototype;
const originalShowModal = Object.getOwnPropertyDescriptor(
  dialogPrototype,
  "showModal",
);
const originalClose = Object.getOwnPropertyDescriptor(dialogPrototype, "close");

beforeEach(() => {
  vi.useFakeTimers();
  blobs.length = 0;
  saved.length = 0;
  revoke.mockClear();
  vi.stubGlobal(
    "URL",
    class extends nativeURL {
      static createObjectURL(blob: Blob) {
        blobs.push(blob);
        return `blob:download-${blobs.length}`;
      }
      static revokeObjectURL = revoke;
    },
  );
  Object.defineProperty(dialogPrototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(dialogPrototype, "close", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
      this.dispatchEvent(new Event("close"));
    },
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    function (this: HTMLAnchorElement) {
      saved.push({ name: this.download, href: this.href });
    },
  );
});

afterEach(async () => {
  sessions.forEach((session) => session.teardown());
  sessions = [];
  await vi.runOnlyPendingTimersAsync();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const [key, descriptor] of [
    ["showModal", originalShowModal],
    ["close", originalClose],
  ] as const) {
    if (descriptor) Object.defineProperty(dialogPrototype, key, descriptor);
    else delete (dialogPrototype as unknown as Record<string, unknown>)[key];
  }
});

function fromIframe(iframe: HTMLIFrameElement, data: unknown) {
  window.dispatchEvent(
    new MessageEvent("message", {
      data,
      source: iframe.contentWindow,
      origin: "",
    }),
  );
}

async function mount(options?: McpAppSessionOptions) {
  const content = {
    resourceUri: "ui://exports/widget",
    serverHash: "server-hash",
    serverId: "exports",
    result: { content: [] },
  };
  const read = vi.fn(
    async (uri: string): Promise<FetchedResource[]> => [
      { uri, text: "<p>Widget</p>", mimeType: "text/html" },
    ],
  );
  const runAgent = vi.fn<AbstractAgent["runAgent"]>(
    async (input?: Parameters<AbstractAgent["runAgent"]>[0]) => ({
      result: {
        contents: await read(
          input?.forwardedProps?.__proxiedMCPRequest?.params?.uri,
        ),
      },
      newMessages: [],
    }),
  );
  const agent = {
    agentId: "agent",
    threadId: "thread",
    isRunning: false,
    subscribe: () => ({ unsubscribe() {} }),
    runAgent,
  } as unknown as AbstractAgent;
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  const replies: Reply[] = [];
  vi.spyOn(iframe.contentWindow!, "postMessage").mockImplementation(
    (message: Reply) => {
      replies.push(message);
    },
  );
  const session = bindMcpApp({
    iframe,
    getAgent: () => agent,
    getContent: () => content,
    host: { runAgent: async () => ({ result: undefined, newMessages: [] }) },
    options,
  });
  sessions.push(session);
  await vi.advanceTimersByTimeAsync(1);
  fromIframe(iframe, {
    jsonrpc: "2.0",
    method: "ui/notifications/sandbox-proxy-ready",
    params: {},
  });
  await vi.advanceTimersByTimeAsync(1);
  async function request(method: string, params: unknown) {
    const id = `request-${++requestId}`;
    fromIframe(iframe, { jsonrpc: "2.0", id, method, params });
    await vi.advanceTimersByTimeAsync(1);
    return id;
  }
  const init = await request("ui/initialize", {
    appInfo: { name: "exports", version: "1" },
    appCapabilities: {},
    protocolVersion: MCP_APPS_PROTOCOL_VERSION,
  });
  fromIframe(iframe, {
    jsonrpc: "2.0",
    method: "ui/notifications/initialized",
    params: {},
  });
  await vi.advanceTimersByTimeAsync(1);
  return {
    session,
    iframe,
    read,
    runAgent,
    agent,
    content,
    request,
    capabilities: replies.find((reply) => reply.id === init)?.result
      ?.hostCapabilities,
    download: (contents: Contents) => request("ui/download-file", { contents }),
    reply: (id: string) => replies.find((reply) => reply.id === id),
  };
}

const textFile = (
  text = "hello",
  uri = "file:///report.txt",
): Contents[number] => ({
  type: "resource",
  resource: { uri, text, mimeType: "text/plain" },
});
const linkedFile: Contents[number] = {
  type: "resource_link",
  uri: "file:///exports/report.csv",
  name: "report.csv",
};
const dialog = () =>
  document.querySelector<HTMLDialogElement>(
    'dialog[aria-label="Download files"]',
  );
async function approve() {
  dialog()!.querySelectorAll("button")[1].click();
  await vi.advanceTimersByTimeAsync(1);
}
async function bytes(blob: Blob): Promise<number[]> {
  const reader = new FileReader();
  const result = new Promise<number[]>((resolve, reject) => {
    reader.addEventListener("load", () =>
      resolve(Array.from(new Uint8Array(reader.result as ArrayBuffer))),
    );
    reader.addEventListener("error", reject);
  });
  reader.readAsArrayBuffer(blob);
  await vi.advanceTimersByTimeAsync(1);
  return result;
}

describe("ui/download-file through the real AppBridge", () => {
  it("announces support and downloads exact UTF-8 and binary bytes only after confirmation", async () => {
    const app = await mount();
    expect(app.capabilities).toHaveProperty("downloadFile", {});
    const id = await app.download([
      textFile("Été ☀️", "file:///r%C3%A9sum%C3%A9.txt"),
      {
        type: "resource",
        resource: {
          uri: "file:///bytes.bin",
          blob: "AAH/gA==",
          mimeType: "application/octet-stream",
        },
      },
    ]);
    expect(saved).toHaveLength(0);
    expect(app.reply(id)).toBeUndefined();
    expect(dialog()?.textContent).toContain("résumé.txt");
    expect(dialog()?.querySelector("button")?.autofocus).toBe(true);
    await approve();
    expect(app.reply(id)?.result).toEqual({ isError: false });
    expect(saved.map((file) => file.name)).toEqual(["résumé.txt", "bytes.bin"]);
    expect(await bytes(blobs[0])).toEqual(
      Array.from(new TextEncoder().encode("Été ☀️")),
    );
    expect(await bytes(blobs[1])).toEqual([0, 1, 255, 128]);
    expect(blobs.map((blob) => blob.type)).toEqual([
      "text/plain",
      "application/octet-stream",
    ]);
    expect(document.querySelectorAll("a,dialog")).toHaveLength(0);
    expect(revoke).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(revoke.mock.calls).toEqual([
      ["blob:download-1"],
      ["blob:download-2"],
    ]);
  });

  it("supports empty files and treats filenames as text", async () => {
    const app = await mount();
    const id = await app.download([
      textFile("", "file:///..%2F%3Cimg%3E.txt"),
      { type: "resource", resource: { uri: "file:///empty.bin", blob: "" } },
    ]);
    expect(dialog()?.querySelector("img")).toBeNull();
    await approve();
    expect(app.reply(id)?.result?.isError).toBe(false);
    expect(saved[0].name).toBe("__img_.txt");
    expect(blobs.map((blob) => blob.size)).toEqual([0, 0]);
  });

  it("bounds long filenames before trimming their suffix", async () => {
    const app = await mount();
    const id = await app.download([
      textFile("", "file:///a" + "%20".repeat(32_000) + "b.txt"),
      textFile("", "file:///" + "b".repeat(300) + ".txt"),
      textFile("", "file:///%20.%20"),
      textFile("", "file:///CON.txt"),
    ]);
    expect(
      Array.from(dialog()!.querySelectorAll("li"), (item) => item.textContent),
    ).toEqual(["a", "b".repeat(200), "download", "download"]);
    await approve();
    expect(app.reply(id)?.result?.isError).toBe(false);
    expect(saved.map((file) => file.name)).toEqual([
      "a",
      "b".repeat(200),
      "download",
      "download",
    ]);
  });

  it.each(["cancel", "escape", "close"])(
    "returns isError on %s without reading linked resources",
    async (action) => {
      const app = await mount();
      const id = await app.download([linkedFile]);
      if (action === "cancel") dialog()!.querySelector("button")!.click();
      else if (action === "escape")
        dialog()!.dispatchEvent(new Event("cancel", { cancelable: true }));
      else dialog()!.close();
      await vi.advanceTimersByTimeAsync(1);
      expect(app.reply(id)?.result).toEqual({ isError: true });
      expect(app.read).toHaveBeenCalledTimes(1);
      expect(saved).toHaveLength(0);
      expect(dialog()).toBeNull();
    },
  );

  it("resolves links through the bound MCP server only after confirmation", async () => {
    const app = await mount();
    app.read.mockResolvedValueOnce([
      { uri: linkedFile.uri, text: "a,b", mimeType: "text/csv" },
    ]);
    const id = await app.download([linkedFile]);
    expect(app.read).toHaveBeenCalledTimes(1);
    await approve();
    expect(app.runAgent.mock.calls[1][0]?.forwardedProps).toEqual({
      __proxiedMCPRequest: {
        serverHash: "server-hash",
        serverId: "exports",
        method: "resources/read",
        params: { uri: linkedFile.uri },
      },
    });
    expect(app.reply(id)?.result).toEqual({ isError: false });
    expect(saved[0].name).toBe("report.csv");
    expect(await bytes(blobs[0])).toEqual([97, 44, 98]);
  });

  it.each(["wrong URI", "missing data", "read failure", "invalid base64"])(
    "refuses a linked resource with %s without partial downloads",
    async (failure) => {
      const app = await mount();
      if (failure === "read failure")
        app.read.mockRejectedValueOnce(new Error("unavailable"));
      else
        app.read.mockResolvedValueOnce(
          failure === "wrong URI"
            ? [{ uri: "file:///different", text: "wrong" }]
            : [
                {
                  uri: linkedFile.uri,
                  ...(failure === "invalid base64" ? { blob: "invalid!" } : {}),
                },
              ],
        );
      const id = await app.download([textFile(), linkedFile]);
      await approve();
      expect(app.reply(id)?.result).toEqual({ isError: true });
      expect(saved).toHaveLength(0);
    },
  );

  it("rejects malformed base64 before confirmation", async () => {
    const app = await mount();
    const id = await app.download([
      {
        type: "resource",
        resource: { uri: "file:///bad", blob: "not base64!" },
      },
    ]);
    expect(app.reply(id)?.error).toBeDefined();
    expect(dialog()).toBeNull();
  });

  it.each([0, 11])("rejects a request containing %i files", async (count) => {
    const app = await mount();
    const id = await app.download(
      Array.from({ length: count }, () => textFile()),
    );
    expect(app.reply(id)?.result).toEqual({ isError: true });
    expect(dialog()).toBeNull();
  });

  it("bounds the combined decoded size", async () => {
    const app = await mount();
    // Exceed 50 MiB across ten individually valid files. Multibyte text also
    // exercises decoded byte accounting without huge single-string copies.
    const text = "🌍".repeat((5 * 1024 * 1024) / 4 + 1);
    const id = await app.download(
      Array.from({ length: 10 }, () => textFile(text)),
    );
    expect(app.reply(id)?.result).toEqual({ isError: true });
    expect(dialog()).toBeNull();
    expect(saved).toHaveLength(0);
  });

  it("refuses concurrent prompts, including from another widget", async () => {
    const first = await mount();
    const second = await mount();
    const original = await first.download([textFile("first")]);
    const duplicate = await first.download([textFile("second")]);
    const competing = await second.download([textFile("third")]);
    expect(first.reply(duplicate)?.result?.isError).toBe(true);
    expect(second.reply(competing)?.result?.isError).toBe(true);
    expect(document.querySelectorAll("dialog")).toHaveLength(1);
    await approve();
    expect(first.reply(original)?.result?.isError).toBe(false);
    expect(saved).toHaveLength(1);
  });

  it("closes a pending prompt on teardown", async () => {
    const app = await mount();
    await app.download([textFile()]);
    const accept = dialog()!.querySelectorAll("button")[1];
    app.session.teardown();
    accept.click();
    await vi.advanceTimersByTimeAsync(1);
    expect(dialog()).toBeNull();
    expect(saved).toHaveLength(0);
  });

  it("ignores a resource read that finishes after teardown", async () => {
    const app = await mount();
    let finish!: (resources: FetchedResource[]) => void;
    app.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await app.download([linkedFile]);
    await approve();
    app.session.teardown();
    finish([{ uri: linkedFile.uri, text: "late" }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(saved).toHaveLength(0);
  });

  it.each(["thread", "resource", "detached"])(
    "refuses approval after the %s changes",
    async (change) => {
      const app = await mount();
      const id = await app.download([textFile()]);
      if (change === "thread") app.agent.threadId = "other";
      if (change === "resource") app.content.resourceUri = "ui://other/widget";
      if (change === "detached") app.iframe.remove();
      await approve();
      if (change !== "detached")
        expect(app.reply(id)?.result?.isError).toBe(true);
      expect(saved).toHaveLength(0);
    },
  );

  it("closes a prompt when the app cancels its request", async () => {
    const app = await mount();
    const id = await app.download([textFile()]);
    fromIframe(app.iframe, {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: id },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(dialog()).toBeNull();
    expect(saved).toHaveLength(0);
  });

  it.each(["cancelled", "timed out"])(
    "releases a %s running download read without cancelling other widget work",
    async (reason) => {
      const app = await mount();
      let finish!: (resources: FetchedResource[]) => void;
      app.read.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const id = await app.download([linkedFile]);
      await approve();
      app.runAgent.mockResolvedValueOnce({
        result: { content: [] },
        newMessages: [],
      });
      const tool = await app.request("tools/call", {
        name: "next",
        arguments: {},
      });
      expect(app.reply(tool)).toBeUndefined();
      if (reason === "cancelled") {
        fromIframe(app.iframe, {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: id },
        });
      } else {
        await vi.advanceTimersByTimeAsync(60_000);
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(app.reply(tool)?.result).toEqual({ content: [] });
      if (reason === "timed out")
        expect(app.reply(id)?.result?.isError).toBe(true);
      expect(saved).toHaveLength(0);
      const next = await app.download([linkedFile]);
      await approve();
      expect(app.reply(next)?.result?.isError).toBe(false);
      expect(saved).toHaveLength(1);
      finish([{ uri: linkedFile.uri, text: "late result" }]);
      await vi.advanceTimersByTimeAsync(1);
      expect(saved).toHaveLength(1);
    },
  );

  it.each(["cancelled", "timed out"])(
    "never executes a %s queued download read or cancels neighboring tools",
    async (reason) => {
      const app = await mount();
      let finish!: (
        result: Awaited<ReturnType<AbstractAgent["runAgent"]>>,
      ) => void;
      app.runAgent.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const first = await app.request("tools/call", {
        name: "first",
        arguments: {},
      });
      const id = await app.download([linkedFile]);
      await approve();
      app.runAgent.mockResolvedValueOnce({
        result: { content: [] },
        newMessages: [],
      });
      const next = await app.request("tools/call", {
        name: "next",
        arguments: {},
      });
      if (reason === "cancelled") {
        fromIframe(app.iframe, {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: id },
        });
      } else {
        await vi.advanceTimersByTimeAsync(60_000);
      }
      await vi.advanceTimersByTimeAsync(1);
      finish({ result: { content: [] }, newMessages: [] });
      await vi.advanceTimersByTimeAsync(1);
      expect(app.reply(first)?.result).toEqual({ content: [] });
      expect(app.reply(next)?.result).toEqual({ content: [] });
      expect(
        app.runAgent.mock.calls.map(
          ([input]) => input?.forwardedProps?.__proxiedMCPRequest?.method,
        ),
      ).toEqual(["resources/read", "tools/call", "tools/call"]);
      expect(app.read).toHaveBeenCalledTimes(1);
      expect(saved).toHaveLength(0);
    },
  );

  it("still waits for an active agent after cancelling the download's wait", async () => {
    const app = await mount();
    let finish!: (resources: FetchedResource[]) => void;
    app.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const id = await app.download([linkedFile]);
    await approve();
    Object.defineProperty(app.agent, "isRunning", { value: true });
    app.runAgent.mockResolvedValueOnce({
      result: { content: [] },
      newMessages: [],
    });
    const next = await app.request("tools/call", {
      name: "next",
      arguments: {},
    });
    fromIframe(app.iframe, {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: id },
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(app.runAgent).toHaveBeenCalledTimes(2);
    expect(app.reply(next)).toBeUndefined();
    Object.defineProperty(app.agent, "isRunning", { value: false });
    await vi.advanceTimersByTimeAsync(500);
    expect(app.reply(next)?.result).toEqual({ content: [] });
    finish([{ uri: linkedFile.uri, text: "late result" }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(saved).toHaveLength(0);
  });

  it("times out an unanswered prompt and permits a later request", async () => {
    const app = await mount();
    const id = await app.download([textFile()]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(app.reply(id)?.result?.isError).toBe(true);
    expect(dialog()).toBeNull();
    await app.download([textFile()]);
    expect(dialog()).not.toBeNull();
  });

  it.each(["disabled", "unsupported"])(
    "does not advertise or handle downloads when %s",
    async (mode) => {
      if (mode === "unsupported") vi.stubGlobal("URL", nativeURL);
      const app = await mount(
        mode === "disabled" ? { hostCapabilities: {} } : undefined,
      );
      expect(app.capabilities).not.toHaveProperty("downloadFile");
      const id = await app.download([textFile()]);
      expect(app.reply(id)?.error?.code).toBe(-32601);
      expect(dialog()).toBeNull();
    },
  );
});
