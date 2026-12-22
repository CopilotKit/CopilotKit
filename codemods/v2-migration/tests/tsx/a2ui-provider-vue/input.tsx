import { defineComponent } from "vue";
import { CopilotKitProvider, vueBasicCatalog } from "@copilotkit/vue";
import { appUI } from "./app-ui";
import { createVueComponent } from "@copilotkit/vue";

export const Badge = createVueComponent({ name: "Badge" });

export const Basic = defineComponent(() => () => (
  <CopilotKitProvider runtimeUrl="/api/copilotkit" a2ui={{ catalog: vueBasicCatalog }} />
));

export const Custom = defineComponent(() => () => (
  <CopilotKitProvider runtimeUrl="/api/copilotkit" a2ui={{ catalog: appUI, onAction: () => null }} />
));

export const ThemeOnly = defineComponent(() => () => (
  <CopilotKitProvider runtimeUrl="/api/copilotkit" a2ui={{ theme: { primary: "#0a7" } }} />
));
