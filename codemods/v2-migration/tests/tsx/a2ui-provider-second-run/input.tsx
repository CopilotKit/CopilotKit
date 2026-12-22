"use client";
import { CopilotKitProvider } from "@copilotkit/react-core";
import { myCatalog, myTheme, a2uiConfig } from "./catalog";
import { a2uiRenderer } from "@copilotkit/a2ui/dom";

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <CopilotKitProvider runtimeUrl="/api/copilotkit" generativeUI={{ renderer: a2uiRenderer({ catalog: myCatalog }) }}>
      {children}
    </CopilotKitProvider>
  );
}

export function EmptyA2UI({ children }: { children: React.ReactNode }) {
  return (
    <CopilotKitProvider
      runtimeUrl="/api/copilotkit"
      generativeUI={{ renderer: a2uiRenderer() }}
    >
      {children}
    </CopilotKitProvider>
  );
}

export function BasicCatalog({ children }: { children: React.ReactNode }) {
  return (
    <CopilotKitProvider runtimeUrl="/api/copilotkit" generativeUI={{ renderer: a2uiRenderer() }}>
      {children}
    </CopilotKitProvider>
  );
}

export function WithTheme({ children }: { children: React.ReactNode }) {
  return (
    <CopilotKitProvider
      runtimeUrl="/api/copilotkit"
      generativeUI={{ renderer: a2uiRenderer({ catalog: myCatalog, theme: myTheme }) }}
    >
      {children}
    </CopilotKitProvider>
  );
}

export function FromVariable({ children }: { children: React.ReactNode }) {
  return (
    <CopilotKitProvider runtimeUrl="/api/copilotkit" /* TODO(copilotkit-2.0): The `a2ui` option is deprecated in 2.0. Pass its catalog and theme to the A2UI renderer: `generativeUI={{ renderer: a2uiRenderer({ catalog, theme }) }}`, with `a2uiRenderer` from "@copilotkit/a2ui/dom". If the provider already has `generativeUI`, add `renderer` to it. `renderer` does not go with `ui` or `map`, so keep one of them. Then delete `a2ui`. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui */ a2ui={a2uiConfig}>
      {children}
    </CopilotKitProvider>
  );
}

export function ThemeOnly({ children }: { children: React.ReactNode }) {
  return (
    <CopilotKitProvider runtimeUrl="/api/copilotkit" generativeUI={{ renderer: a2uiRenderer({ theme: myTheme }) }}>
      {children}
    </CopilotKitProvider>
  );
}

export function WithGenerativeUI({ children }: { children: React.ReactNode }) {
  return (
    <CopilotKitProvider
      runtimeUrl="/api/copilotkit"
      generativeUI={{ renderer: a2uiRenderer({ catalog: myCatalog, theme: myTheme }), errorBoundary: false }}
    >
      {children}
    </CopilotKitProvider>
  );
}

export function WithEmptyGenerativeUI({ children }: { children: React.ReactNode }) {
  return (
    <CopilotKitProvider runtimeUrl="/api/copilotkit" generativeUI={{ renderer: a2uiRenderer() }}>
      {children}
    </CopilotKitProvider>
  );
}

export function WithStandardUI({ children }: { children: React.ReactNode }) {
  return (
    <CopilotKitProvider runtimeUrl="/api/copilotkit" generativeUI={{ ui: myCatalog }} /* TODO(copilotkit-2.0): The `a2ui` option is deprecated in 2.0. Pass its catalog and theme to the A2UI renderer: `generativeUI={{ renderer: a2uiRenderer({ catalog, theme }) }}`, with `a2uiRenderer` from "@copilotkit/a2ui/dom". If the provider already has `generativeUI`, add `renderer` to it. `renderer` does not go with `ui` or `map`, so keep one of them. Then delete `a2ui`. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui */ a2ui={{ catalog: myCatalog }}>
      {children}
    </CopilotKitProvider>
  );
}

export function WithOtherOptions({ children }: { children: React.ReactNode }) {
  return (
    <CopilotKitProvider
      runtimeUrl="/api/copilotkit"
      generativeUI={{
        renderer: a2uiRenderer({ catalog: myCatalog }),
        errorBoundary: false,
      }}
      /* TODO(copilotkit-2.0): These `a2ui` options have no 2.0 equivalent: actions go to the agent (`onAction`), and `loadingComponent`, `recovery` and `includeSchema` are gone (the renderer always sends its catalog). Delete them, then delete `a2ui`. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui */ a2ui={{ loadingComponent: () => null, includeSchema: true }}
    >
      {children}
    </CopilotKitProvider>
  );
}
