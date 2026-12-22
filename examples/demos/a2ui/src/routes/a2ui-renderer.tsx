import { ClientOnly, createFileRoute } from "@tanstack/react-router";
import { A2uiRendererPage } from "../components/A2uiRendererPage";

export const Route = createFileRoute("/a2ui-renderer")({ component: Page });

function Page() {
  return (
    <ClientOnly fallback={null}>
      <A2uiRendererPage />
    </ClientOnly>
  );
}
