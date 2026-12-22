// TODO(copilotkit-2.0): The 1.x chat renderer (`createA2UIMessageRenderer`, its option and action types, `A2UITheme`, `a2uiDefaultTheme`) was removed in 2.0. Pass `generativeUI={{ renderer: a2uiRenderer({ catalog, theme }) }}`, with `a2uiRenderer` from "@copilotkit/a2ui/dom", to the provider instead: the chat draws the A2UI surfaces itself. Delete the renderer and its `renderActivityMessages` entry. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
import { createA2UIMessageRenderer } from "@copilotkit/react-core";
import { CopilotChat } from "@copilotkit/react-core";
// TODO(copilotkit-2.0): CopilotKit 2.0 draws A2UI with `@copilotkit/a2ui` and does not use the `@a2ui/*` renderers or their themes. Delete this import if it served the 1.x client, and pass colors as `theme` to `a2uiRenderer`. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
import * as LitA2UI from "@a2ui/lit";
import type { RendererProps } from "@copilotkit/a2ui/react-catalog";
import { A2UIMiddleware } from "@ag-ui/a2ui-middleware";

const renderer = createA2UIMessageRenderer({ theme: LitA2UI.theme });
// TODO(copilotkit-2.0): 2.0's runtime runs the A2UI middleware itself for `generativeUI: { a2uiVersion: "0.9" }`. Delete this one, or the agent gets two, and move its options (`injectA2UITool`, ...) to `generativeUI`. See https://docs.copilotkit.ai/generative-ui/components/from-a2ui#keep-a-v09-agent
export const middleware = new A2UIMiddleware({ injectA2UITool: true });

export const Badge = ({ props }: RendererProps<{ text: string }>) => (
  <em>{props.text}</em>
);

export function isSurface(activityType: string) {
  // TODO(copilotkit-2.0): 2.0 sends A2UI surfaces as `generative-ui-surface` activities, with the A2UI 1.0 operations in `content.operations` (not `a2ui_operations`), and `generativeUI.renderer` draws them. When the runtime has generative UI on, `a2ui-surface` activities no longer reach the client, so this code never runs. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
  return activityType === "a2ui-surface";
}

export function Chat() {
  return <CopilotChat renderActivityMessages={[renderer]} />;
}
