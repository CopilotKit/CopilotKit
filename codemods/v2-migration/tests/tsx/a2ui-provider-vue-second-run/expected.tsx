import { defineComponent } from "vue";
import { CopilotKitProvider } from "@copilotkit/vue";
import { appUI } from "./app-ui";
// TODO(copilotkit-2.0): Vue custom A2UI components are not supported yet in 2.0. `a2uiRenderer` draws the basic A2UI components. Take a Vue catalog out of `a2uiRenderer({ catalog })` until custom components are supported. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
import { createVueComponent } from "@copilotkit/vue";
import { a2uiRenderer } from "@copilotkit/a2ui/dom";

export const Badge = createVueComponent({ name: "Badge" });

export const Basic = defineComponent(() => () => (
  <CopilotKitProvider runtimeUrl="/api/copilotkit" generativeUI={{ renderer: a2uiRenderer() }} />
));

export const Custom = defineComponent(() => () => (
  <CopilotKitProvider runtimeUrl="/api/copilotkit" /* TODO(copilotkit-2.0): Vue custom A2UI components are not supported yet in 2.0. `a2uiRenderer` draws the basic A2UI components. Take a Vue catalog out of `a2uiRenderer({ catalog })` until custom components are supported. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui */ generativeUI={{ renderer: a2uiRenderer({ catalog: appUI }) }} /* TODO(copilotkit-2.0): These `a2ui` options have no 2.0 equivalent: actions go to the agent (`onAction`), and `loadingComponent`, `recovery` and `includeSchema` are gone (the renderer always sends its catalog). Delete them, then delete `a2ui`. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui */ a2ui={{ onAction: () => null }} />
));

export const ThemeOnly = defineComponent(() => () => (
  <CopilotKitProvider runtimeUrl="/api/copilotkit" generativeUI={{ renderer: a2uiRenderer({ theme: { primary: "#0a7" } }) }} />
));
