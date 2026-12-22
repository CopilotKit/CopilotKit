import type { ApplicationConfig } from "@angular/core";
import { provideCopilotKit } from "@copilotkit/angular";
import { z } from "zod";
// TODO(copilotkit-2.0): `@copilotkit/angular/a2ui` was removed in 2.0. `provideGenerativeUI({ renderer: a2uiRenderer() })` draws the basic A2UI components, and Angular custom A2UI components are not supported yet. Delete this import when nothing needs it. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
import {
  createAngularCatalog,
  DynamicStringSchema,
} from "@copilotkit/angular/a2ui";
import { Airport, Arrow } from "./flight-components";
import { provideGenerativeUI } from "@copilotkit/angular/generative-ui";
import { a2uiRenderer } from "@copilotkit/a2ui/dom";

const definitions = {
  Airport: {
    description: "An airport by IATA code, with its city under it.",
    props: z.object({ code: DynamicStringSchema, city: DynamicStringSchema }),
  },
  Arrow: { props: z.object({}) },
};
const renderers = { Airport, Arrow };
// TODO(copilotkit-2.0): Angular custom A2UI components are not supported yet in 2.0. `a2uiRenderer` draws the basic A2UI components. Take this catalog out of `a2uiRenderer({ catalog })` until custom components are supported. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
export const myCatalog = createAngularCatalog(definitions, renderers, {
  catalogId: "acme/flights",
  includeBasicCatalog: true,
});

export const appConfig: ApplicationConfig = {
  providers: [
    provideCopilotKit({
      runtimeUrl: "/api/copilotkit",
    }),
    provideGenerativeUI({ renderer: a2uiRenderer({ catalog: myCatalog }) }),
  ],
};

export const basicConfig: ApplicationConfig = {
  providers: [
    provideCopilotKit({ runtimeUrl: "/api/copilotkit" }),
    provideGenerativeUI({ renderer: a2uiRenderer() }),
  ],
};

export const notInArray = provideCopilotKit({
  runtimeUrl: "/api/copilotkit",
  // TODO(copilotkit-2.0): The `a2ui` option is deprecated in 2.0. Add `provideGenerativeUI({ renderer: a2uiRenderer({ catalog, theme }) })` next to `provideCopilotKit`, with `provideGenerativeUI` from "@copilotkit/angular/generative-ui" and `a2uiRenderer` from "@copilotkit/a2ui/dom", and delete `a2ui`. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
  a2ui: { catalog: myCatalog },
});
