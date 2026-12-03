"use client";

import type { ReactNode } from "react";
import {
  CopilotKitProvider,
  useConfigureSuggestions,
} from "@copilotkit/react-core/v2";
import { GlobalStateProvider } from "@/lib/stages";
import { CarSalesChat } from "@/components/car-sales-chat";
import { DemoHeader } from "@/components/DemoHeader";
import { RunErrorProvider } from "@/components/RunError";

/** First messages a visitor can send with one click. */
function ChatSuggestions() {
  useConfigureSuggestions({
    available: "before-first-message",
    suggestions: [
      {
        title: "I'm looking for a family SUV",
        message: "I'm looking for a family SUV",
      },
      {
        title: "Show me your electric cars",
        message: "Show me your electric cars",
      },
      {
        title: "What's your cheapest car?",
        message: "What's your cheapest car?",
      },
    ],
  });

  return null;
}

/**
 * The page frame: providers, the shared header, the orders/visualizer panel
 * (the route's children) and the chat with Fio.
 */
export function AppShell({ children }: { children: ReactNode }) {
  return (
    <CopilotKitProvider runtimeUrl="/api/copilotkit" enableInspector={false}>
      <GlobalStateProvider>
        <ChatSuggestions />
        <div className="relative z-10 flex min-h-dvh flex-col gap-2 p-2 md:h-dvh">
          <DemoHeader
            title="State Machine Copilot"
            description="Buy a car from Fio, one step at a time."
            sourceHref="https://github.com/CopilotKit/CopilotKit/tree/main/examples/v1/state-machine"
          />
          <main className="flex flex-col gap-2 md:grid md:min-h-0 md:flex-1 md:grid-cols-[2fr_3fr]">
            <section
              aria-label="Orders and state"
              className="ck-glass flex h-[560px] min-h-0 flex-col md:h-auto"
            >
              {children}
            </section>
            <RunErrorProvider agentId="default">
              <CarSalesChat className="order-first h-[calc(100dvh-80px)] min-h-[480px] md:order-none md:h-auto md:min-h-0" />
            </RunErrorProvider>
          </main>
        </div>
      </GlobalStateProvider>
    </CopilotKitProvider>
  );
}
