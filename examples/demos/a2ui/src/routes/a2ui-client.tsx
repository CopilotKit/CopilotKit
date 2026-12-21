import { ClientOnly, createFileRoute } from "@tanstack/react-router";
import { A2uiClientPage } from "../components/A2uiClientPage";

export const Route = createFileRoute("/a2ui-client")({ component: A2uiClient });

function A2uiClient() {
  return (
    <ClientOnly fallback={null}>
      <A2uiClientPage />
    </ClientOnly>
  );
}
