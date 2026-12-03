"use client";

import { CopilotKit } from "@copilotkit/react-core/v2";
import Main from "./Main";
import {
  ModelSelectorProvider,
  useModelSelectorContext,
} from "@/lib/model-selector-provider";

export default function ModelSelectorWrapper() {
  return (
    <ModelSelectorProvider>
      <Home />
    </ModelSelectorProvider>
  );
}

function Home() {
  const { agent } = useModelSelectorContext();

  // showDevConsole={false} turns off CopilotKit's error toast, which is on by
  // default on localhost. A failed run already explains itself in the chat
  // (RunErrorProvider in Main.tsx), and the toast covered the chat input.
  return (
    <CopilotKit
      runtimeUrl="/api/copilotkit"
      enableInspector={false}
      showDevConsole={false}
      agent={agent}
      useSingleEndpoint={false}
    >
      <Main />
    </CopilotKit>
  );
}
