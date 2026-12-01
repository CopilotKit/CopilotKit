import React from "react";
import { createRoot } from "react-dom/client";
import {
  CopilotChat,
  CopilotKitProvider,
  IntelligenceAgent,
} from "@copilotkit/react-core/v2";

const threadId =
  new URLSearchParams(location.search).get("thread") ??
  "history-browser-thread";
const agent = new IntelligenceAgent({
  agentId: "default",
  runtimeUrl: location.origin,
  url: location.origin.replace("http", "ws") + "/client",
});
createRoot(document.getElementById("root")!).render(
  <CopilotKitProvider
    {...(new URLSearchParams(location.search).has("runtime")
      ? { runtimeUrl: location.origin, showDevConsole: false }
      : { agents__unsafe_dev_only: { default: agent } })}
  >
    <CopilotChat threadId={threadId} />
  </CopilotKitProvider>,
);
