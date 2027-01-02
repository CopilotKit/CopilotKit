import { useLayoutEffect } from "react";
import { CopilotKitProvider } from "@copilotkit/react-core/v2";
import {
  GenerativeUISurface,
  biUI,
  useGenerativeUIRuntime,
} from "@copilotkit/react-core/v2/generative-ui";
import type { GenerativeUIConfig } from "@copilotkit/react-core/v2/generative-ui";
import { Header } from "#app/components/header.tsx";
import { SAMPLES, operationsOf, surfaceIdOf } from "#app/gallery/samples.ts";

const generativeUI: GenerativeUIConfig = { ui: biUI };
const GALLERY_THREAD = "gallery";

type SurfaceManager = NonNullable<
  ReturnType<typeof useGenerativeUIRuntime>
>["manager"];
type SurfaceContent = Parameters<SurfaceManager["ingest"]>[2];

// No agent runs on this page. The samples' A2UI operations go into the
// provider's surface manager, the way the agent's operations do in the chat,
// and each surface renders where its <GenerativeUISurface> is.
export default function GalleryPage() {
  return (
    <CopilotKitProvider
      runtimeUrl="/api/copilotkit"
      generativeUI={generativeUI}
      enableInspector={false}
    >
      <div className="min-h-dvh">
        <Header />
        <Gallery />
      </div>
    </CopilotKitProvider>
  );
}

function Gallery() {
  const manager = useGenerativeUIRuntime()?.manager;

  useLayoutEffect(() => {
    if (!manager) return;
    manager.setActiveThread(GALLERY_THREAD);
    for (const sample of SAMPLES) {
      const surfaceId = surfaceIdOf(sample);
      manager.ingest(GALLERY_THREAD, undefined, {
        surfaceId,
        target: surfaceId,
        catalogId: biUI.id,
        operations: operationsOf(sample) as SurfaceContent["operations"],
        status: "ready",
        rejected: [],
      });
    }
  }, [manager]);

  return (
    <main className="mx-auto grid max-w-6xl gap-6 p-6 md:grid-cols-2">
      {SAMPLES.map((sample) => (
        <section
          key={sample.id}
          data-gallery={sample.id}
          className="flex min-w-0 flex-col gap-3 rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
        >
          <div>
            <h2 className="font-mono text-sm font-semibold text-slate-900">
              {sample.name}
            </h2>
            <p className="text-sm text-slate-500">“{sample.question}”</p>
          </div>
          <GenerativeUISurface id={surfaceIdOf(sample)} autoScroll={false} />
        </section>
      ))}
    </main>
  );
}
