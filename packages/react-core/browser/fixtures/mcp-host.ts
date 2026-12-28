import { CopilotKitCore } from "@copilotkit/core";
import {
  MCPAppsActivityContentSchema,
  ɵMcpAppHost,
} from "@copilotkit/core/mcp-apps/activity";
import * as renderer from "@copilotkit/core/mcp-apps";
import type { AbstractAgent } from "@ag-ui/client";

const uri = "ui://fixture/card";
const calls: unknown[] = [];
const messages: unknown[] = [];
const contexts = new Map<string, unknown>();
let turns = 0;

interface Request {
  method: string;
  params: { uri?: string; name?: string };
}

export async function mountRuntime() {
  const core = new CopilotKitCore({
    runtimeUrl: location.origin + "/api/copilotkit",
    runtimeTransport: "rest",
    deferInitialConnection: true,
  });
  await core.reconnect();
  const agent = core.getAgent("default");
  if (!agent) throw new Error("Missing runtime agent");
  await core.runAgent({ agent });
  const activity = agent.messages.find(
    (message) =>
      message.role === "activity" && message.activityType === "mcp-apps",
  );
  if (activity?.role !== "activity") throw new Error("Missing MCP activity");
  const app = new ɵMcpAppHost({
    host: core,
    importRenderer: async () => renderer,
  });
  app.setAgent(agent);
  app.setContent(MCPAppsActivityContentSchema.parse(activity.content));
  app.setContainer(document.querySelector("main")!);
}

export function mount(
  html: string,
  options: {
    blob?: boolean;
    modelContext?: boolean;
    streaming?: boolean;
    resourceModes?: string[];
    resources?: boolean;
    dataProxy?: boolean;
    optionalHandlers?: boolean;
  },
) {
  const saved: unknown[] = [];
  const downloads: unknown[] = [];
  const agent = {
    agentId: "local",
    threadId: "thread",
    isRunning: false,
    addMessage({ role, content }: { role: string; content: string }) {
      messages.push({ role, content });
    },
    async runAgent(input: {
      forwardedProps: { __proxiedMCPRequest: Request };
    }) {
      const request = input.forwardedProps.__proxiedMCPRequest;
      calls.push(request);
      if (request.method === "resources/read") {
        if (request.params.uri === "data://fixture") {
          return {
            result: {
              contents: [{ uri: "data://fixture", text: "local data" }],
            },
            newMessages: [],
          };
        }
        const body = options.blob ? { blob: html } : { text: html };
        return {
          result: {
            contents: [
              {
                uri,
                ...body,
                mimeType: "text/html;profile=mcp-app",
                _meta: {
                  ui: {
                    availableDisplayModes: options.resourceModes,
                    csp: { baseUriDomains: ["https://cdn.example"] },
                  },
                },
              },
            ],
          },
          newMessages: [],
        };
      }
      if (request.method !== "tools/call" || request.params.name !== "lookup")
        throw Error("Unexpected tool");
      return {
        result: { content: [{ type: "text", text: "found" }] },
        newMessages: [],
      };
    },
  };
  const host = {
    async runAgent() {
      turns++;
      return { result: undefined, newMessages: [] };
    },
    upsertContext(key: string, entry: unknown) {
      contexts.set(key, entry);
    },
    removeContext(key: string) {
      contexts.delete(key);
    },
  };
  let session: renderer.McpAppSession;
  const app = new ɵMcpAppHost({
    host,
    sessionOptions: {
      modelContext: options.modelContext,
      useDataUrlProxy: options.dataProxy,
      hostCapabilities: {
        ...(options.resources ? { serverResources: {} } : {}),
        viewState: { maxBytes: 64 },
        sampling: {},
        downloadFile: {},
      },
      handlers: options.optionalHandlers
        ? {
            onsetviewstate: ({ state }) => {
              saved.push(state);
              return Promise.resolve({});
            },
            ondownloadfile: ({ contents }) => {
              downloads.push(contents);
              return Promise.resolve({ isError: false });
            },
            oncreatesamplingmessage: () =>
              Promise.resolve({
                model: "fixture",
                role: "assistant",
                content: { type: "text", text: "static" },
              }),
          }
        : {},
      hostContext: { theme: "dark", locale: "en-US", viewState: null },
    },
    importRenderer: async () => ({
      bindMcpApp(opts) {
        session = renderer.bindMcpApp(opts);
        return session;
      },
    }),
  });
  const content = {
    resourceUri: uri,
    serverHash: "hash",
    serverId: "local",
    toolInput: { id: 7 },
    result: {
      content: [],
      structuredContent: { answer: 42 },
      _meta: { trace: "one" },
    },
  };
  const container = document.querySelector("main")!;
  if (options.streaming) {
    // A streaming host can display the view before the final activity exists.
    const iframe = document.createElement("iframe");
    container.appendChild(iframe);
    session = renderer.bindMcpApp({
      iframe,
      host,
      getContent: () => content,
      getAgent: () => agent as unknown as AbstractAgent,
    });
    session.sendToolInputPartial({ id: 1 });
  } else {
    app.setAgent(agent as unknown as AbstractAgent);
    app.setContent(content);
    app.setContainer(container);
  }
  return {
    state: () => ({
      calls,
      messages,
      turns,
      saved,
      downloads,
      contexts: [...contexts.values()],
      ...app.getState(),
    }),
    fullscreen: () => app.setDisplayMode("fullscreen"),
    inline: () => app.setDisplayMode("inline"),
    resend: () => app.setContent(content),
    cancel: () => session.sendToolCancelled("user stopped"),
    complete: () => session.sendToolInput({ id: 7 }),
    partial: () => session.sendToolInputPartial({ id: 9 }),
    destroy: () => app.destroy(),
  };
}
