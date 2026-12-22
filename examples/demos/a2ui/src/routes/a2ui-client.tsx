import { ClientOnly, createFileRoute } from "@tanstack/react-router";
import { A2uiClientPage } from "../components/A2uiClientPage";

export const Route = createFileRoute("/a2ui-client")({ component: Page });

function Page() {
  return (
    <ClientOnly fallback={null}>
      <A2uiClientPage />
    </ClientOnly>
  );
}
