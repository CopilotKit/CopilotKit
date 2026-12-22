import { bootstrapApplication } from "@angular/platform-browser";
import { provideCopilotKit } from "@copilotkit/angular";
import { App } from "./app";
import { appUI, myTheme } from "./app-ui";
import { provideGenerativeUI } from "@copilotkit/angular/generative-ui";
import { a2uiRenderer } from "@copilotkit/a2ui/dom";

bootstrapApplication(App, {
  providers: [provideCopilotKit({ runtimeUrl: "/api/copilotkit" }), provideGenerativeUI({ renderer: a2uiRenderer({ catalog: appUI, theme: myTheme }) })],
});

export const noCatalog = [
  provideCopilotKit({
    runtimeUrl: "/api/copilotkit",
  }),
  provideGenerativeUI({ renderer: a2uiRenderer({ theme: myTheme }) }),
];

export const unmappedOptions = [
  provideCopilotKit({
    runtimeUrl: "/api/copilotkit",
    // TODO(copilotkit-2.0): These `a2ui` options have no 2.0 equivalent: actions go to the agent (`onAction`), and `loadingComponent`, `recovery` and `includeSchema` are gone (the renderer always sends its catalog). Delete them, then delete `a2ui`. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
    a2ui: { recovery: true },
  }),
  provideGenerativeUI({ renderer: a2uiRenderer({ catalog: appUI }) }),
];
