import React from "react";
import { createRoot } from "react-dom/client";
import {
  CopilotKitProvider,
  CopilotChat,
  useAgent,
  useCopilotKit,
} from "@copilotkit/react-core";
type MCPAppsOptions = NonNullable<
  React.ComponentProps<typeof CopilotKitProvider>["mcpApps"]
>;

export function mount(options: {
  modelContext?: boolean;
  resources?: boolean;
  dataProxy?: boolean;
  optionalHandlers?: boolean;
}) {
  const saved: unknown[] = [];
  const downloads: unknown[] = [];
  const mcpApps: MCPAppsOptions = {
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
  };
  const root = createRoot(document.querySelector("main")!);
  let inspect = () => ({
    contexts: [] as unknown[],
    messages: [] as unknown[],
  });
  function Run() {
    const { agent, isReady } = useAgent({ agentId: "default" });
    const { copilotkit } = useCopilotKit();
    inspect = () => ({
      contexts: Object.values(copilotkit.context),
      messages: agent.messages
        .filter((m) => m.role === "user")
        .map((m) => m.content),
    });
    return (
      <button
        disabled={!isReady}
        onClick={() => void copilotkit.runAgent({ agent })}
      >
        Show card
      </button>
    );
  }
  const render = (config: MCPAppsOptions) =>
    root.render(
      <CopilotKitProvider
        runtimeUrl={location.origin + "/api/copilotkit"}
        runtimeTransport="rest"
        mcpApps={config}
      >
        <Run />
        <CopilotChat agentId="default" />
      </CopilotKitProvider>,
    );
  render(mcpApps);
  return {
    replaceHandlers: () =>
      render({
        ...mcpApps,
        handlers: {
          ...mcpApps.handlers,
          onsetviewstate: ({ state }) => {
            saved.push({ updated: state });
            return Promise.resolve({});
          },
        },
      }),
    state: () => ({ ...inspect(), saved, downloads }),
    destroy: () => root.unmount(),
  };
}
