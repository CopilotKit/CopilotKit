"use client";

import dynamic from "next/dynamic";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TripsProvider } from "@/lib/hooks/use-trips";
import {
  CopilotChatConfigurationProvider,
  CopilotKit,
  CopilotSidebar,
  useCopilotChatConfiguration,
} from "@copilotkit/react-core/v2";
import { useEffect } from "react";
import { useMediaQuery } from "@/lib/hooks/use-media-query";
import {
  MessageViewWithRunError,
  RunErrorProvider,
} from "@/components/RunError";
import { DemoHeader } from "@/components/DemoHeader";

// Disable server-side rendering for the MapCanvas component, this
// is because Leaflet is not compatible with server-side rendering
//
// https://github.com/PaulLeCam/react-leaflet/issues/45
const MapCanvas = dynamic(
  () => import("@/components/MapCanvas").then((module) => module.MapCanvas),
  {
    ssr: false,
    loading: () => (
      <div className="ck-glass h-full animate-pulse" aria-label="Loading map" />
    ),
  },
);

function MainContent() {
  const setModalOpen = useCopilotChatConfiguration()?.setModalOpen;
  const isDesktop = useMediaQuery("(min-width: 900px)");

  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const copilotOpenParam = urlParams.get("copilotOpen");
    if (copilotOpenParam !== null) {
      setModalOpen?.(copilotOpenParam === "true");
    } else {
      setModalOpen?.(isDesktop);
    }
  }, [setModalOpen, isDesktop]);

  return (
    <TooltipProvider>
      <TripsProvider>
        <div className="relative z-10 flex h-dvh flex-col gap-2 p-2">
          <DemoHeader
            title="Travel Planner"
            description="Ask for a trip. The agent finds places, pins them, and asks before it changes anything."
            sourceHref="https://github.com/CopilotKit/CopilotKit/tree/main/examples/v1/travel"
          />
          <main className="min-h-0 flex-1">
            <MapCanvas />
          </main>
        </div>
      </TripsProvider>
    </TooltipProvider>
  );
}

export default function Home() {
  // With a Copilot Cloud public key the chat talks to Copilot Cloud, which must
  // have the "travel" agent registered. Without one (the default) it uses the
  // local runtime route, which forwards to the Python agent.
  const publicApiKey = process.env.NEXT_PUBLIC_CPK_PUBLIC_API_KEY;

  return (
    <CopilotKit
      runtimeUrl={publicApiKey ? undefined : "/api/copilotkit"}
      publicApiKey={publicApiKey}
      // The chat says why a run failed (RunErrorProvider); the dev console's
      // toast would repeat it over the map.
      showDevConsole={false}
    >
      <RunErrorProvider agentId="travel">
        <CopilotChatConfigurationProvider
          agentId="travel"
          isModalDefaultOpen={false}
        >
          <MainContent />
          <CopilotSidebar
            defaultOpen={false}
            width="clamp(340px, 30vw, 440px)"
            messageView={MessageViewWithRunError}
            labels={{
              modalHeaderTitle: "Travel Planner",
              welcomeMessageText:
                "Where to next? I can plan a trip, find places to visit, and update your trips. You approve every change.",
              chatInputPlaceholder: "Plan a trip…",
            }}
          />
        </CopilotChatConfigurationProvider>
      </RunErrorProvider>
    </CopilotKit>
  );
}
