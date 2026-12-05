import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { CopilotKitProvider } from "@copilotkit/react-core/v2";
import { SavedThread } from "./custom-run-history";

function Example() {
  const [thread, setThread] = useState("history-browser-thread");
  return (
    <CopilotKitProvider runtimeUrl={location.origin} showDevConsole={false}>
      <button onClick={() => setThread("other-thread")}>Switch thread</button>
      <SavedThread
        threadId={thread}
        renderMessage={(message) =>
          typeof message.content === "string"
            ? message.content
            : JSON.stringify(message.content)
        }
      />
    </CopilotKitProvider>
  );
}
createRoot(document.getElementById("root")!).render(<Example />);
