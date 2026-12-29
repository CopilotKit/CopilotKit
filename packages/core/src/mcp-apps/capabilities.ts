import type {
  AppBridge,
  McpUiHostCapabilities,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import { MCP_APPS_MODEL_CONTEXT_CAPABILITY } from "./model-context";
import type { McpAppSessionOptions } from "./session";

type Handlers = NonNullable<McpAppSessionOptions["handlers"]>;

export function resolveCapabilities(
  configured: McpUiHostCapabilities,
  handlers: Handlers,
  storeModelContext: boolean,
) {
  // Announce the capability only when the context is really stored, and never
  // keep one a frontend passed in its options without the opt-in and the
  // storage behind it.
  const hostCapabilities = { ...configured };
  if (storeModelContext) {
    hostCapabilities.updateModelContext = MCP_APPS_MODEL_CONTEXT_CAPABILITY;
  } else {
    delete hostCapabilities.updateModelContext;
  }
  if (!handlers.ondownloadfile) delete hostCapabilities.downloadFile;
  if (!handlers.oncreatesamplingmessage) delete hostCapabilities.sampling;
  if (!handlers.onsetviewstate && !hostCapabilities.viewState?.readOnly) {
    delete hostCapabilities.viewState;
  }

  return hostCapabilities;
}

export function installHandlers(
  bridge: AppBridge,
  handlers: Handlers,
  hostCapabilities: McpUiHostCapabilities,
  isActive: () => boolean,
) {
  // The bridge validates requests and responses, serializes view-state
  // writes and enforces the configured byte limit. Only the host knows
  // how to store state, approve a download or provide sampling.
  const assertActive = () => {
    if (!isActive()) throw new Error("The MCP App session is inactive.");
  };
  if (hostCapabilities.downloadFile && handlers.ondownloadfile) {
    bridge.ondownloadfile = (params, extra) => {
      assertActive();
      const callback = handlers.ondownloadfile;
      if (!callback) throw new Error("The MCP App handler was revoked.");
      return callback(params, extra);
    };
  }
  if (hostCapabilities.sampling && handlers.oncreatesamplingmessage) {
    bridge.oncreatesamplingmessage = (params, extra) => {
      assertActive();
      const callback = handlers.oncreatesamplingmessage;
      if (!callback) throw new Error("The MCP App handler was revoked.");
      return callback(params, extra);
    };
  }
  if (hostCapabilities.viewState && handlers.onsetviewstate) {
    bridge.onsetviewstate = (params, extra) => {
      assertActive();
      const callback = handlers.onsetviewstate;
      if (!callback) throw new Error("The MCP App handler was revoked.");
      return callback(params, extra);
    };
  }
}
