import { CopilotChatView, CopilotKitProvider as Provider } from "@copilotkit/react-core";

export function App({ Disclaimer }: { Disclaimer: () => null }) {
  // TODO(copilotkit-2.0): `A2UIRenderer` was removed with `@copilotkit/a2ui-renderer` in 2.0. The chat draws A2UI surfaces with `generativeUI={{ renderer: a2uiRenderer({ catalog, theme }) }}`, with `a2uiRenderer` from "@copilotkit/a2ui/dom". Delete the code that rendered them. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
  return (
    <Provider runtimeUrl="/api/copilotkit">
      <CopilotChatView /* TODO(copilotkit-2.0): `disclaimer` was removed from `CopilotChatView`. Pass it to the input slot: `input={{ disclaimer: ... }}`. */ disclaimer={Disclaimer} />
      <A2UIRenderer surfaceId="main" registry={{}} />
    </Provider>
  );
}
