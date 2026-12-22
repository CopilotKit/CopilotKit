# v1 to 2.0 mappings

Every example imports from the 2.0 package roots. In 2.0, the `/v2` subpaths of React, Vue and the runtime are deprecated aliases of the package roots. Move every `/v2` import to the root.

## Provider

`<CopilotKitProvider>` is the 2.0 provider. The codemod already renamed `<CopilotKit>` to it and `agent` to `agentId`. 2.0 still exports `CopilotKit` as an alias of `CopilotKitProvider`, so an import of `CopilotKit` from `@copilotkit/react-core` is valid. The alias takes the 2.0 props, so check its props the same way. Use `CopilotKitProvider` in new code. For the other v1 props:

| v1 prop                                                | 2.0                                                                                                      |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `threadId`                                             | `<CopilotChat threadId="...">`, or wrap the chat in `<CopilotChatConfigurationProvider threadId="...">`  |
| `guardrails_c`, `cloudRestrictToTopic`, `authConfig_c` | Removed. Ask the user how they want to replace them.                                                     |
| `forwardedParameters`                                  | Removed. Set model parameters on the agent.                                                              |
| `transcribeAudioUrl`, `textToSpeechUrl`                | Removed. Voice input goes through the runtime's transcription service.                                   |
| `onError={(event) => ...}` with `event.type`           | Same prop, new event: `{ error, code, context }`. Read `event.code` where the handler read `event.type`. |

## Angular runtime config

2.0 throws in production when `provideCopilotKit` gets no `runtimeUrl`, `licenseKey`, `agents`, or `selfManagedAgents`. The codemod marks these calls with a TODO. Add the runtime URL that the app uses. If the app sets it later with `updateRuntime`, also give it at startup:

```ts
import { provideCopilotKit } from "@copilotkit/angular";

export const copilotKitProviders = provideCopilotKit({
  runtimeUrl: "/api/copilotkit",
});
```

If the app has no runtime, ask the user which runtime URL to use. See [Angular: a missing runtime throws in production](https://docs.copilotkit.ai/migrate/providers-2.0#angular-a-missing-runtime-throws-in-production).

## Hooks

The examples in this section are React. For `@copilotkit/vue`, read "Vue" at the end of this file.

### `useCopilotReadable` → `useAgentContext`

```tsx
import { useAgentContext } from "@copilotkit/react-core";

function UserContext() {
  useAgentContext({
    description: "The current user",
    value: { name: "Ada" },
  });
  return null;
}
```

### `useCopilotAction` → `useFrontendTool`

`parameters` is a Zod schema in 2.0, not a `Parameter[]` list.

```tsx
import { useFrontendTool } from "@copilotkit/react-core";
import { z } from "zod";

function MyComponent() {
  useFrontendTool({
    name: "myTool",
    description: "Run my tool",
    parameters: z.object({}),
    handler: async () => "done",
  });
  return null;
}
```

A v1 action that only had a `render` and needed the user to answer becomes `useHumanInTheLoop`:

```tsx
import { useHumanInTheLoop } from "@copilotkit/react-core";
import { z } from "zod";

function Confirmation() {
  useHumanInTheLoop({
    name: "confirmAction",
    description: "Ask the user to confirm",
    parameters: z.object({}),
    render: ({ respond }) => (
      <button onClick={() => respond?.(true)}>Confirm</button>
    ),
  });
  return null;
}
```

### `useRenderToolCall` → `useRenderTool`

Registers a renderer for a tool that runs on the backend. The 2.0 hook named `useRenderToolCall` is a different, low-level API: it takes no arguments, and a call with the 1.x arguments throws.

```tsx
import { useRenderTool } from "@copilotkit/react-core";
import { z } from "zod";

function StatusTool() {
  useRenderTool({
    name: "showStatus",
    parameters: z.object({}),
    render: ({ status, result }) => (
      <div>{status === "complete" ? result : "Running..."}</div>
    ),
  });
  return null;
}
```

### `useLangGraphInterrupt` → `useInterrupt`

```tsx
import { useInterrupt } from "@copilotkit/react-core";

function ApprovalInterrupt() {
  useInterrupt({
    render: ({ resolve }) => (
      <button onClick={() => resolve({ approved: true })}>Approve</button>
    ),
  });
  return null;
}
```

### `useCopilotChatSuggestions` → `useConfigureSuggestions`

```tsx
import { useConfigureSuggestions } from "@copilotkit/react-core";

function Suggestions() {
  useConfigureSuggestions({
    suggestions: [{ title: "Help", message: "Help me get started" }],
  });
  return null;
}
```

### `useCoAgent`, `useCoAgentStateRender`, `useCopilotChat` → `useAgent`

`useAgent` returns the agent: its messages, its state, and the methods that run it. Read https://docs.copilotkit.ai/reference/v2/hooks/useAgent and rewrite each use against it.

### `useThreads()` for the current thread → `useCopilotChatConfiguration`

In 1.x, `useThreads()` returned the current thread. In 2.0, `useThreads({ agentId })` lists the threads of an agent. A call without arguments throws, and so does a read of a 1.x field from the result:

| v1 field of `useThreads()` | 2.0, on `useCopilotChatConfiguration()` |
| -------------------------- | --------------------------------------- |
| `threadId`                 | `threadId`                              |
| `setThreadId(threadId)`    | `setActiveThreadId(threadId)`           |
| `isThreadIdExplicit`       | `hasExplicitThreadId`                   |

```tsx
import { useCopilotChatConfiguration } from "@copilotkit/react-core";

function ThreadLabel() {
  const config = useCopilotChatConfiguration();
  return <span>{config?.threadId}</span>;
}
```

## Components

`CopilotChat`, `CopilotPopup`, and `CopilotSidebar` moved from `@copilotkit/react-ui` to `@copilotkit/react-core`, and their props changed. Check each prop against the component's docs page. The components add their own styles. Delete every CopilotKit stylesheet import, in JavaScript and in CSS.

```tsx
import { CopilotChat } from "@copilotkit/react-core";

function App() {
  return <CopilotChat agentId="my-agent" />;
}
```

### Angular `CopilotChatTextarea`

`CopilotChatTextarea` from `@copilotkit/angular` has no `ngAfterViewInit()` in 2.0. It measures its height after each render. The codemod deletes `super.ngAfterViewInit()` in subclasses and removes `override` from their `ngAfterViewInit`. If a subclass still calls `ngAfterViewInit()` on another instance of the text box, delete that call. See [Chat UI in 2.0](https://docs.copilotkit.ai/migrate/chat-2.0#angular-text-box) for the behavior changes in the chat input, recorder, sidebar, and previews.

## Chat labels and renderer lists

### Complete `CopilotChatLabels` objects

2.0 adds label keys, so a complete labels object fails to type-check. Spread the defaults and keep only the keys the app changes:

```ts
import { CopilotChatDefaultLabels } from "@copilotkit/core";
import type { CopilotChatLabels } from "@copilotkit/core";

export const labels: CopilotChatLabels = {
  ...CopilotChatDefaultLabels,
  chatInputPlaceholder: "Ask me anything...",
};
```

If the object is only an override, type it as `Partial<CopilotChatLabels>` instead.

### `renderToolCalls` and `renderActivityMessages` changed in place

Both are read-only arrays in 2.0. Give the setter a new list:

```tsx
import { useCopilotKit } from "@copilotkit/react-core";
import type { ReactToolCallRenderer } from "@copilotkit/react-core";

function useExtraRenderer(renderer: ReactToolCallRenderer<unknown>) {
  const { copilotkit } = useCopilotKit();
  copilotkit.setRenderToolCalls([...copilotkit.renderToolCalls, renderer]);
}
```

To add one renderer from a component, prefer `useRenderTool`.

### Angular copy buttons

`copied` on `CopilotChatUserMessageCopyButton` and `CopilotChatAssistantMessageCopyButton` is a read-only signal. The codemod marks each `.copied.set(...)` and `.copied.update(...)` with a TODO. To copy the text and show the check mark, call `handleCopy()` on the button. It copies the `content` input and shows the check mark for 2 seconds. If the app copies by its own logic, render its own button in the `copyButton` slot and keep the state in that button.

```ts
this.copyButton().handleCopy();
```

## Markdown rendering

2.0 renders assistant messages with `@copilotkit/markdown`, not Streamdown. It does streaming-safe GFM, tables, autolinks, and citations. It does not do syntax highlighting, KaTeX math, or mermaid diagrams. Docs: https://docs.copilotkit.ai/migrate/markdown-renderer

The `markdownRenderer` slot and the provider's `markdownRenderer` prop take one of these:

- a class string, which still works;
- a config object for the built-in renderer: `className`, `nodeRenderers`, `caret`, `options`, `onLinkClick`, `onCitationClick`;
- a component that takes `MarkdownRendererProps` (`{ content, isStreaming?, className? }`).

Fix each Streamdown prop that the codemod marked:

| Streamdown prop                                                                                                                                                         | 2.0                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `components` (keyed by HTML tag)                                                                                                                                        | `nodeRenderers`, keyed by node type: `a` → `link`, `h1`-`h6` → `heading` (`node.level`), `pre`/`code` → `codeBlock`/`inlineCode`, `img` → `image`, `table` → `table`, `li` → `listItem` |
| `shikiTheme`                                                                                                                                                            | `nodeRenderers.codeBlock` with your highlighter, or a renderer component                                                                                                                |
| `remarkPlugins`, `rehypePlugins`, `remarkRehypeOptions`                                                                                                                 | A `react-markdown` renderer component (example below)                                                                                                                                   |
| `mermaid`, `controls`                                                                                                                                                   | A renderer component (Streamdown in the app), or delete the prop                                                                                                                        |
| `isAnimating`, `parseIncompleteMarkdown`, `mode`, `BlockComponent`, `parseMarkdownIntoBlocksFn`                                                                         | Delete the prop                                                                                                                                                                         |
| `allowedElements`, `disallowedElements`, `allowElement`, `skipHtml`, `unwrapDisallowed`, `urlTransform`, `allowedLinkPrefixes`, `allowedImagePrefixes`, `defaultOrigin` | Delete the prop. The built-in renderer escapes raw HTML and allows only safe URLs                                                                                                       |

A node renderer gets `node`, `children`, and `defaultNode`. Wrap `defaultNode` to restyle a node and keep the built-in output. If you render `node.url` yourself, it is the raw model output, and the built-in URL check does not run on it.

```tsx
import type { DefaultMarkdownRendererProps } from "@copilotkit/react-core";

// Module scope, so the value keeps its identity between renders.
const markdownRenderer: DefaultMarkdownRendererProps = {
  className: "prose",
  nodeRenderers: {
    link: ({ defaultNode }) => <span className="my-link">{defaultNode}</span>,
    codeBlock: ({ node }) => (
      <pre className="my-code">
        <code data-lang={node.info}>{node.text}</code>
      </pre>
    ),
  },
};
```

If the app needs highlighting, math, diagrams, or remark/rehype plugins, ask the user first. Then plug in a renderer component, defined at module scope:

```tsx
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { MarkdownRendererProps } from "@copilotkit/react-core";

function ReactMarkdownRenderer({ content }: MarkdownRendererProps) {
  return <Markdown remarkPlugins={[remarkGfm]}>{content}</Markdown>;
}

<CopilotKitProvider runtimeUrl="/api/copilotkit" markdownRenderer={ReactMarkdownRenderer}>
```

For Streamdown, install `streamdown` in the app and render `<Streamdown>{content}</Streamdown>` in the same way.

CSS that targets `[data-streamdown]` no longer matches. Search the stylesheets for `data-streamdown` and move those rules to the `nodeRenderers` output or to `className`.

Vue: delete every `useKatexStyles` import and call, including in `.vue` files. The export was removed.

Code that reads the `@copilotkit/markdown` AST (the codemod marks imports of `StreamingMarkdownAstNode`, `StreamingMarkdownNodeType`, `StreamingMarkdownNodeRendererKey`, and `VueStreamingMarkdownNodeRendererKey`):

- Add a `math` case to each exhaustive `switch (node.type)` and to each map keyed by every node type. The parser makes `math` nodes (`text`, `display`) only when the `enableMath` option is `true`.
- A task-list item (`- [x] done`) is a `list-item` node with `checked: true` or `checked: false`. Its text no longer starts with `[ ]` or `[x]`. Read `node.checked` instead of the text.

Behavior changes with no code to mark (tell the user, do not change code): Angular now uses the same renderer as React and Vue, so raw HTML in model output shows as text and a single newline is a soft break. Angular no longer installs `marked` or `dompurify`. React and Vue render task-list items as disabled checkboxes. Docs: https://docs.copilotkit.ai/migrate/markdown-renderer#rendering-changes-in-20

## Generative UI

Docs: https://docs.copilotkit.ai/migrate/generative-ui-2.0

`OpenGenerativeUIContentSchema` and `GenerateSandboxedUiArgsSchema` from `@copilotkit/vue` and `@copilotkit/angular` are Standard Schemas, not zod schemas. They have no `.parse`, `.safeParse`, `.shape`, or other zod members, and they cannot go into a zod schema. Validate with `["~standard"].validate(value)`. It returns `{ value }` or `{ issues }` and does not throw:

```ts
import { OpenGenerativeUIContentSchema } from "@copilotkit/vue";

const result = OpenGenerativeUIContentSchema["~standard"].validate(value);
if (result instanceof Promise) throw new Error("unexpected async schema");
if (result.issues) throw new Error(result.issues[0]?.message);
const content = result.value;
```

If the code composed the schema into a zod schema, write those fields in zod in the app.

Angular `CopilotA2UIRecovery` is removed in 2.0, with `readA2UILifecycleContent` and the other A2UI exports of `@copilotkit/angular`. Its members (`lifecycle`, `retryRevealed`, `debugExposure`, `label`, `phase`, `failureDiagnostics`, `retryDiagnostics`) are gone with it. Generative UI shows no A2UI v0.9 progress or retry UI. When the agent's recovery stops after its last attempt, the runtime sends a surface with status `"error"`. The agent's error is the one `rejected` entry of that surface. Delete the code that read the recovery. To show that state, pass a `chatCard` component to `provideGenerativeUI` from `@copilotkit/angular/generative-ui`: it gets the `surface`, `surfaceId`, `isStreaming`, `error`, and `rejected` inputs. To log each failure, pass `onError` to `provideGenerativeUI`.

The Open Generative UI placeholder element (test id `open-generative-ui-placeholder`) was removed. While the agent generates, tests can query `open-generative-ui-progress-overlay` and `open-generative-ui-spinner`. Once generation ends, neither shows.

## A2UI

Docs: https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui

A 1.x A2UI app keeps its catalog in 2.0. `@copilotkit/a2ui` replaces `@copilotkit/a2ui-renderer`, and `generativeUI.renderer` draws the A2UI surfaces in the chat. The codemod already did the mechanical part:

| 1.x                                                                               | 2.0                                                                                                                                             |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `createCatalog`, `CatalogDefinitions`, `CatalogRenderers`, `RendererProps`        | The same names, from `@copilotkit/a2ui/react-catalog`                                                                                           |
| `DynamicStringSchema`, `DataBindingSchema`, `ChildListSchemaV1`, `ActionSchemaV1` | The same names, from `@copilotkit/a2ui/react-catalog`                                                                                           |
| `<CopilotKitProvider a2ui={{ catalog, theme }}>`                                  | `<CopilotKitProvider generativeUI={{ renderer: a2uiRenderer({ catalog, theme }) }}>`, with `a2uiRenderer` from `@copilotkit/a2ui/dom`           |
| `a2ui={{}}`, `a2ui={{ catalog: basicCatalog }}`                                   | `generativeUI={{ renderer: a2uiRenderer() }}`. It draws the basic components.                                                                   |
| `generativeUI={{ theme }}` and `a2ui={{ catalog }}` on one provider               | `generativeUI={{ renderer: a2uiRenderer({ catalog }), theme }}`                                                                                 |
| `provideCopilotKit({ ..., a2ui: { catalog, theme } })`                            | `provideCopilotKit({ ... })` and `provideGenerativeUI({ renderer: a2uiRenderer({ catalog, theme }) })` from `@copilotkit/angular/generative-ui` |
| `import { z } from "zod-v3"`, `z.record(value)`                                   | `import { z } from "zod"`, `z.record(z.string(), value)`                                                                                        |
| `new CopilotRuntime({ a2ui: { agents, injectA2UITool } })`                        | `new CopilotKitRuntime({ generativeUI: { a2uiVersion: "0.9", agents, injectA2UITool } })`                                                       |
| `new CopilotRuntime({ a2ui: { enabled: false } })`                                | Deleted.                                                                                                                                        |

The definitions and the renderers do not change. A renderer still gets `{ props, children, dispatch }`. Do not rewrite them as `createGenerativeUI` components.

A finished React provider:

```tsx
import { CopilotKitProvider } from "@copilotkit/react-core";
import { a2uiRenderer } from "@copilotkit/a2ui/dom";
import { myCatalog } from "./catalog";

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <CopilotKitProvider
      runtimeUrl="/api/copilotkit"
      generativeUI={{ renderer: a2uiRenderer({ catalog: myCatalog }) }}
    >
      {children}
    </CopilotKitProvider>
  );
}
```

### Provider

```text
TODO(copilotkit-2.0): The `a2ui` option is deprecated in 2.0. Pass its catalog and theme to the A2UI renderer: `generativeUI={{ renderer: a2uiRenderer({ catalog, theme }) }}`, with `a2uiRenderer` from "@copilotkit/a2ui/dom". If the provider already has `generativeUI`, add `renderer` to it. `renderer` does not go with `ui` or `map`, so keep one of them. Then delete `a2ui`. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
```

The codemod did not move this `a2ui` for one of these reasons:

- **The value is a variable.** Find `catalog` and `theme` in it. Pass them to `a2uiRenderer({ catalog, theme })` in `generativeUI`.
- **`generativeUI` has `ui` or `map`.** The app also uses Standard UI. Ask the user which one to keep.
- **`generativeUI` has `renderer`.** Keep one renderer. Pass the catalog of `a2ui` to it.

Then delete `a2ui`.

```text
TODO(copilotkit-2.0): These `a2ui` options have no 2.0 equivalent: actions go to the agent (`onAction`), and `loadingComponent`, `recovery` and `includeSchema` are gone (the renderer always sends its catalog). Delete them, then delete `a2ui`. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
```

The codemod moved `catalog` and `theme` to the renderer. The options it left in `a2ui` have no 2.0 equivalent:

| 1.x `a2ui` option  | 2.0                                                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `onAction`         | Removed. Each action goes to the agent. If `onAction` ran app code (analytics, navigation), ask the user where that code must go. |
| `loadingComponent` | Removed. Ask the user whether the default progress UI is fine.                                                                    |
| `recovery`         | Removed.                                                                                                                          |
| `includeSchema`    | Removed. The renderer sends its catalog with each run.                                                                            |

Then delete `a2ui`. In a `.vue` template, the codemod did not change `:a2ui`. Replace it with `:generativeUI="{ renderer: a2uiRenderer({ catalog, theme }) }"` by hand.

```text
TODO(copilotkit-2.0): The `a2ui` option is deprecated in 2.0. Add `provideGenerativeUI({ renderer: a2uiRenderer({ catalog, theme }) })` next to `provideCopilotKit`, with `provideGenerativeUI` from "@copilotkit/angular/generative-ui" and `a2uiRenderer` from "@copilotkit/a2ui/dom", and delete `a2ui`. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
```

The `provideCopilotKit` call is not in a providers array, `a2ui` is not an object literal, or the array already has `provideGenerativeUI`. Add the renderer wherever the app collects its providers. If `provideGenerativeUI` is already there, add `renderer` to it:

```ts
import type { ApplicationConfig } from "@angular/core";
import { provideCopilotKit } from "@copilotkit/angular";
import { provideGenerativeUI } from "@copilotkit/angular/generative-ui";
import { a2uiRenderer } from "@copilotkit/a2ui/dom";

export const appConfig: ApplicationConfig = {
  providers: [
    provideCopilotKit({ runtimeUrl: "/api/copilotkit" }),
    provideGenerativeUI({ renderer: a2uiRenderer() }),
  ],
};
```

### Angular and Vue custom catalogs

```text
TODO(copilotkit-2.0): Angular custom A2UI components are not supported yet in 2.0. `a2uiRenderer` draws the basic A2UI components. Take this catalog out of `a2uiRenderer({ catalog })` until custom components are supported. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
TODO(copilotkit-2.0): Vue custom A2UI components are not supported yet in 2.0. `a2uiRenderer` draws the basic A2UI components. Take a Vue catalog out of `a2uiRenderer({ catalog })` until custom components are supported. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
TODO(copilotkit-2.0): `@copilotkit/angular/a2ui` was removed in 2.0. `provideGenerativeUI({ renderer: a2uiRenderer() })` draws the basic A2UI components, and Angular custom A2UI components are not supported yet. Delete this import when nothing needs it. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
```

`a2uiRenderer` takes `@copilotkit/a2ui` catalogs only. A catalog from `createAngularCatalog`, or one built from `createVueComponent`, does not fit, and the build fails on it. The basic components still render without it.

1. Tell the user that their custom components do not render in 2.0 yet. Ask before you delete them.
2. Delete `catalog` from `a2uiRenderer({ catalog })`.
3. Delete the code that builds the custom catalog, and its imports of `@copilotkit/angular/a2ui` or `createVueComponent`.

### Names that left `@copilotkit/a2ui-renderer`

```text
TODO(copilotkit-2.0): `Name` was removed with `@copilotkit/a2ui-renderer` in 2.0. <what to use instead> See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
```

The codemod deleted the name from the import, so the code that uses it does not compile. Replace it:

| 1.x name                                                                           | 2.0                                                                                                                                           |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `A2UIRenderer`, `A2UIProvider`, and other names that render surfaces               | The chat draws the surfaces with `generativeUI.renderer`. Delete the code.                                                                    |
| `viewerTheme`, `defaultTheme`, `injectStyles`, `Theme`, `ThemeProvider`            | `a2uiRenderer` adds its own styles. Pass colors as `theme` (`--a2ui-*` CSS variables) to `a2uiRenderer({ catalog, theme })`. Delete the code. |
| `createA2UICatalog`, `Catalog`, `A2UIComponentDefinition`, `ComponentRegistration` | `createCatalog(definitions, renderers, { catalogId, includeBasicCatalog })` from `@copilotkit/a2ui/react-catalog`.                            |
| `filterCatalog`                                                                    | Pass `createCatalog` only the components you want. `includeBasicCatalog: true` adds the basic components.                                     |
| `basicCatalog`, `initializeDefaultCatalog`                                         | `a2uiRenderer()` draws the basic components. Delete the code.                                                                                 |
| `ChildListSchema`, `ActionSchema`, `DynamicString`, `DataBinding`                  | `ChildListSchemaV1`, `ActionSchemaV1`, or a zod schema. For a type, use `z.infer<typeof DynamicStringSchema>`.                                |
| `extractSchema`, `extractA2UISchema`                                               | The renderer sends its catalog with each run. Delete the code.                                                                                |
| `useA2UIContext`, `useA2UIState`, `useA2UIActions`, `useA2UIStore`, `useA2UIError` | In a renderer, use `props` (with `set<Prop>` setters) and `dispatch`. For errors, pass `onError` to `a2uiRenderer`.                           |

```text
TODO(copilotkit-2.0): `@copilotkit/a2ui-renderer` was replaced by `@copilotkit/a2ui` in 2.0. `createCatalog` and the schema helpers are in "@copilotkit/a2ui/react-catalog", and `a2uiRenderer` from "@copilotkit/a2ui/dom" draws the surfaces in the chat. Import those names from there, and delete the rest. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
```

A namespace import, or a re-export with a name that left the package. Import `createCatalog` and the schema helpers from `@copilotkit/a2ui/react-catalog`, and replace the other names as in the table above.

### Chat renderer, activities, and `@a2ui/*` imports

```text
TODO(copilotkit-2.0): The 1.x chat renderer (`createA2UIMessageRenderer`, its option and action types, `A2UITheme`, `a2uiDefaultTheme`) was removed in 2.0. Pass `generativeUI={{ renderer: a2uiRenderer({ catalog, theme }) }}`, with `a2uiRenderer` from "@copilotkit/a2ui/dom", to the provider instead: the chat draws the A2UI surfaces itself. Delete the renderer and its `renderActivityMessages` entry. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
```

Move the catalog and theme of `createA2UIMessageRenderer({ ... })` to `a2uiRenderer({ catalog, theme })` on the provider. Then delete the renderer and its entry in `renderActivityMessages`.

```text
TODO(copilotkit-2.0): 2.0 sends A2UI surfaces as `generative-ui-surface` activities, with the A2UI 1.0 operations in `content.operations` (not `a2ui_operations`), and `generativeUI.renderer` draws them. When the runtime has generative UI on, `a2ui-surface` activities no longer reach the client, so this code never runs. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
```

If the code only drew the surface, delete it. If it read the operations for another reason, read `content.operations` of the `generative-ui-surface` activity.

```text
TODO(copilotkit-2.0): CopilotKit 2.0 draws A2UI with `@copilotkit/a2ui` and does not use the `@a2ui/*` renderers or their themes. Delete this import if it served the 1.x client, and pass colors as `theme` to `a2uiRenderer`. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
```

Delete the import when it served only the 1.x client. Keep it when the app uses the package for something else.

### Runtime

```text
TODO(copilotkit-2.0): The runtime `a2ui` option moved to `generativeUI: { a2uiVersion: "0.9", ...options }` in 2.0. The codemod could not move this one: its value is not an object literal, its `enabled` is not `true` or `false`, or `generativeUI` already sets one of its keys. Move it by hand, or delete it if it was off. See https://docs.copilotkit.ai/generative-ui/components/from-a2ui#before-and-after
```

Move the options under `generativeUI` with `a2uiVersion: "0.9"`, which keeps the v0.9 behavior for the agents:

```ts
import { CopilotKitRuntime } from "@copilotkit/runtime";

const runtime = new CopilotKitRuntime({
  agents: { shop },
  generativeUI: { a2uiVersion: "0.9", agents: ["shop"], injectA2UITool: true },
});
```

If `generativeUI` already sets a key that `a2ui` also set (for example `agents`), ask the user which value to keep. If `enabled` was `false`, delete `a2ui`. `a2uiVersion` can also be a map from agent id to version.

## Runtime

2.0 has no service adapters (`OpenAIAdapter`, `AnthropicAdapter`, ...) and no GraphQL endpoint. A model runs in a `BuiltInAgent`, and `createCopilotKitRuntimeHandler` serves the runtime. A v1 Next.js route:

```ts
const runtime = new CopilotRuntime();
const serviceAdapter = new OpenAIAdapter();

export const POST = async (req: NextRequest) => {
  const { handleRequest } = copilotRuntimeNextJSAppRouterEndpoint({
    runtime,
    serviceAdapter,
    endpoint: "/api/copilotkit",
  });
  return handleRequest(req);
};
```

becomes, in `app/api/copilotkit/[[...slug]]/route.ts`:

```ts
import {
  CopilotKitRuntime,
  createCopilotKitRuntimeHandler,
} from "@copilotkit/runtime";
import { BuiltInAgent } from "@copilotkit/runtime/agent";
import { openaiText } from "@tanstack/ai-openai";

const runtime = new CopilotKitRuntime({
  agents: { default: new BuiltInAgent({ model: openaiText("gpt-5.5") }) },
});

const handler = createCopilotKitRuntimeHandler({
  runtime,
  basePath: "/api/copilotkit",
});

export const GET = handler;
export const POST = handler;
```

The codemod automatically migrates supported local Express/Hono factories, their mounts, and Next.js wrappers. Preserve the generated app-owned Express router: it keeps mount prefixes, hook request URLs, exact single-route matching, and fallthrough intact. Remaining adapter TODOs need manual handling, especially custom CORS callbacks or implicit header reflection.

For Express, mount `createCopilotKitNodeListener` from `@copilotkit/runtime/node` under the runtime prefix with `basePath: "/"`. For Hono, pass `c.req.raw` to `createCopilotKitRuntimeHandler` from `@copilotkit/runtime`. Neither factory returns a framework router. The `/express` and `/hono` subpaths and all `createCopilotEndpoint*` aliases were removed. Set `mode: "single-route"` for former single-route factories and `cors: true` to retain the old permissive default. Replace `handle(app)` and `app.fetch(request)` with direct handler calls. See [runtime HTTP handlers in 2.0](https://docs.copilotkit.ai/migrate/runtime-2.0) for CORS option changes and channel lifecycle.

`runtime.licenseChecker` is removed. Replace each read with `await runtime.getLicenseChecker()`. It returns `undefined` when the runtime does not use Intelligence. If the read is in a function that is not async, make the function async and update its callers.

```ts
const status = (await runtime.getLicenseChecker())?.getStatus();
```

`@copilotkit/runtime` requires Node.js `^20.19.3 || >=22.13.0`. If `engines.node`, `.nvmrc`, a Dockerfile, or CI pins an earlier Node.js version, tell the user. Do not change it without asking.

### Runtime names

Each 2.0 runtime name is the old name with "Kit" after "Copilot". `@copilotkit/runtime` and `@copilotkit/runtime/node` export only the 2.0 names. The deprecated 1.x paths `@copilotkit/runtime/v2` and `@copilotkit/runtime/v2/node` also export the old names, as aliases of the 2.0 names. An import of an old name from a `/v2` path builds and runs, but the editor marks it as deprecated.

The codemod renamed each use that it found, and it moved each `/v2` import to the package root. If a file still imports an old name from a `/v2` path, import the 2.0 name from the package root. If the build reports an old name, rename it:

| Old name                      | 2.0 name                         |
| ----------------------------- | -------------------------------- |
| `CopilotRuntime`              | `CopilotKitRuntime`              |
| `CopilotSseRuntime`           | `CopilotKitSseRuntime`           |
| `CopilotIntelligenceRuntime`  | `CopilotKitIntelligenceRuntime`  |
| `createCopilotRuntimeHandler` | `createCopilotKitRuntimeHandler` |
| `createCopilotNodeListener`   | `createCopilotKitNodeListener`   |
| `createCopilotNodeHandler`    | `createCopilotKitNodeHandler`    |
| `createNodeFetchHandler`      | `createCopilotKitNodeHandler`    |
| `NodeCopilotListener`         | `NodeCopilotKitListener`         |

These types get "Kit" after "Copilot" too:

- `CopilotRuntimeConstructor`, `CopilotRuntimeOptions`, `CopilotRuntimeLike`, `CopilotRuntimeMemoryConfig`, `CopilotRuntimeUser`, `CopilotRuntimeLearningConfig`, `CopilotRuntimeLearningContext`, `CopilotRuntimeLogger`
- `CopilotRuntimeHandlerOptions`, `CopilotRuntimeFetchHandler`, `CopilotRuntimeFetchHandlerWithChannels`, `CopilotRuntimeHooks`, `CopilotCorsConfig`
- `CopilotSseRuntimeOptions`, `CopilotSseRuntimeLike`, `CopilotIntelligenceRuntimeOptions`, `CopilotIntelligenceRuntimeLike`
- `NodeCopilotListenerWithChannels`

`createCopilotKitNodeListener`, `createCopilotKitNodeHandler`, `NodeCopilotKitListener`, and `NodeCopilotKitListenerWithChannels` import from `@copilotkit/runtime/node`. The other names import from `@copilotkit/runtime`.

A re-export of an old name keeps that name: the codemod exports the 2.0 name under the old one. Keep it, because other modules can import the old name from that file.

## Built-in Agent

`BuiltInAgent` imports from `@copilotkit/runtime/agent`, and it runs on TanStack AI. The codemod already moved the imports. `createSafeUrlDownload` also imports from `@copilotkit/runtime/agent`, and it does not need the `ai` package. The AI SDK helpers (`convertMessagesToVercelAISDKMessages`, `convertToolsToVercelAITools`, ...) moved to `@copilotkit/runtime/agent/ai-sdk`.

`model` takes a TanStack AI text adapter, not a model string. The codemod rewrote each model string it could read:

| 1.x model string                                      | 2.0 `model`                          | Package                  | API key from                                                                                                    |
| ----------------------------------------------------- | ------------------------------------ | ------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `"openai/gpt-5"`, `"openai:gpt-5"`                    | `openaiText("gpt-5")`                | `@tanstack/ai-openai`    | `OPENAI_API_KEY`                                                                                                |
| `"anthropic/claude-sonnet-4-6"`                       | `anthropicText("claude-sonnet-4-6")` | `@tanstack/ai-anthropic` | `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`)                                                                 |
| `"google/..."`, `"gemini/..."`, `"google-gemini/..."` | `geminiText("gemini-2.5-pro")`       | `@tanstack/ai-gemini`    | `GOOGLE_API_KEY`, then `GEMINI_API_KEY`                                                                         |
| `"vertex/gemini-2.5-pro"`                             | `vertexText("gemini-2.5-pro")`       | `@tanstack/ai-vertex`    | `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION` (or the `GOOGLE_VERTEX_*` names), or `GOOGLE_VERTEX_API_KEY` |

Each adapter reads its key from the environment, so you do not pass it. If TypeScript rejects a model name, the adapter package does not list that model.

Install the packages the app needs. The runtime installs `@tanstack/ai`, but not the adapters:

1. Add the package from the table for each adapter the code imports.
2. Add `@tanstack/ai` only if the code imports from it, such as the `AnyTextAdapter` type below. Use a version in the runtime's range (`^1.2.0`).
3. If a `BuiltInAgent` used `mcpServers`, add `@tanstack/ai-mcp`.
4. If the code imports from `@copilotkit/runtime/agent/ai-sdk`, keep or add `ai`.
5. Remove `@ai-sdk/*` packages that the code no longer imports.

The codemod moved `maxRetries` into the `retry` option: `maxRetries: 3` became `retry: { maxRetries: 3 }`.

Fix the TODOs:

| TODO on                                                       | 2.0                                                                                                                                                                                                                    |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model` with a string or a variable                           | Pass an adapter from the table. For `minimax/...`, ask the user which OpenAI-compatible adapter to use.                                                                                                                |
| `model: openai("...")` (an AI SDK model)                      | Pass a TanStack adapter (`openaiText("gpt-5.5")` from `@tanstack/ai-openai`). To keep the AI SDK model, use a `type: "aisdk"` factory.                                                                                 |
| `temperature`, `maxOutputTokens`, `topP`, `topK`, `seed`, ... | Removed. Put the provider's own option names in `modelOptions`, for example `modelOptions: { temperature: 0.2 }`. Check the names in the provider docs.                                                                |
| `providerOptions`                                             | Removed. Move the options for this provider into `modelOptions`. For reasoning effort, use the `reasoning` option, for example `reasoning: { level: "high" }`.                                                         |
| `apiKey`                                                      | Removed. The adapter reads its key from the environment. To pass a key in code, use the `create*` adapter factory, such as `createOpenaiChat(model, apiKey)`.                                                          |
| `urlDownload`                                                 | Removed. The provider gets attachment URLs as they are. Delete the key, and tell the user.                                                                                                                             |
| `mcpServers`, `mcpClients`                                    | Removed. Create each client with `createMCPClient` from `@tanstack/ai-mcp` (example below). Pass the clients as `mcp: { clients: [client] }`. The agent keeps them open across runs. Close them when the server stops. |
| `resolveModel`, `classifyModelSpec`                           | Removed. Pass an adapter as `model`. To handle a model name that the client forwards, set the `resolveModel` option on the agent config (below).                                                                       |
| `BuiltInAgentModel`, `ModelSpecifier`                         | Removed. Use `AnyTextAdapter` from `@tanstack/ai`.                                                                                                                                                                     |
| `MCPClientConfig`, `MCPClientProvider`, `MCPClient`, ...      | Import the MCP client types from `@tanstack/ai-mcp`.                                                                                                                                                                   |

An agent with an adapter, a retry limit, an MCP client, and a resolver for forwarded model names:

```ts
import { BuiltInAgent } from "@copilotkit/runtime/agent";
import { anthropicText } from "@tanstack/ai-anthropic";
import { createMCPClient } from "@tanstack/ai-mcp";
import { openaiText } from "@tanstack/ai-openai";

const docs = await createMCPClient({
  transport: { type: "http", url: "https://mcp.example.com/mcp" },
});

const agent = new BuiltInAgent({
  model: anthropicText("claude-sonnet-4-6"),
  modelOptions: { temperature: 0.2 },
  retry: { maxRetries: 3 },
  mcp: { clients: [docs] },
  resolveModel: (name) =>
    name === "gpt-5.5" ? openaiText("gpt-5.5") : undefined,
});
```

If `resolveModel` returns `undefined`, the agent keeps its configured `model`.

See [Built-in Agent in 2.0](https://docs.copilotkit.ai/migrate/runtime-2.0#built-in-agent).

## LangGraph

`LangGraphAgent` and `LangGraphHttpAgent` now come from `@ag-ui/langgraph`. That package does not handle CopilotKit's own LangGraph events. If the Python agent calls `copilotkit_emit_message`, `copilotkit_emit_state`, `copilotkit_emit_tool_call`, or `copilotkit_exit`, tell the user: those calls stop reaching the UI.

## Angular

`CopilotChatConfiguration` has no `_setOverride` in 2.0. The codemod rewrites `this._setOverride(threadId, explicit)` in a subclass to `this.setActiveThreadId(threadId, { explicit })`. A subclass that defines its own `_setOverride` gets a TODO: 2.0 does not call that method. Move its code into overrides of `setActiveThreadId` and `startNewThread`:

```ts
@Injectable()
export class AuditedChatConfiguration extends CopilotChatConfiguration {
  override setActiveThreadId(
    threadId: string,
    options?: { explicit?: boolean },
  ): void {
    console.log("thread", threadId);
    super.setActiveThreadId(threadId, options);
  }
}
```

`setActiveThreadId` and `startNewThread` now log a warning when the `threadId` option controls the thread. The call is still ignored.

## Vue

`@copilotkit/vue` serves the 2.0 API from its root. Docs: https://docs.copilotkit.ai/reference/vue

The codemod migrated the `.ts` and `.js` files and the `<script>` blocks of `.vue` files. It did not change templates. It already did this:

| v1                                                                                         | 2.0                                                                                                                                        |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `@copilotkit/vue/v2`                                                                       | `@copilotkit/vue`                                                                                                                          |
| `@copilotkit/vue/v2/generative-ui` (and `/chart`, `/map`)                                  | `@copilotkit/vue/generative-ui` (and `/chart`, `/map`)                                                                                     |
| `import "@copilotkit/vue/styles.css"`                                                      | Deleted. The components add their own styles.                                                                                              |
| `CopilotKit`, `CopilotKitProps`                                                            | Not renamed. 2.0 keeps them as aliases of `CopilotKitProvider` and `CopilotKitProviderProps`, so `<CopilotKit>` in a template still works. |
| `useCopilotAction` with `renderAndWaitForResponse` or `renderAndWait`                      | `useHumanInTheLoop`, with that key renamed to `render`                                                                                     |
| `useCopilotAction` with `available: "frontend"` or `"disabled"`, `parameters` and `render` | `useRenderTool`. Its render gets the arguments as `parameters`.                                                                            |
| Any other `useCopilotAction`, also one with a `render` and no `handler`                    | `useFrontendTool`. `available: "remote"` is `available: false`, and `available: "enabled"` is deleted.                                     |
| A literal `Parameter[]` in `parameters`                                                    | `z.object({ ... })`, with `import { z } from "zod"`                                                                                        |
| `useCopilotReadable` without deps                                                          | `useAgentContext({ description, value })`                                                                                                  |

The 2.0 hooks take the same deps (Vue watch sources) as their second argument, so the converted `useCopilotAction` calls keep them.

This v1 code has no TODO:

- A `<script>` block in a language other than JavaScript or TypeScript. The codemod does not read it.
- The `<script>` blocks after a template that has the text `<script>` in an expression. The codemod does not find them.
- Code that imports a v1 name (`useCopilotAction`, `FrontendAction`, ...) through a file with `export * from "@copilotkit/vue"`.

Search the `.vue` files for `@copilotkit/vue/v2`, `useCopilotAction` and `useCopilotReadable`. Fix what is left, and what the build reports, with this section.

### `useCopilotAction` that is left

```text
TODO(copilotkit-2.0): `useCopilotAction` was removed in 2.0. Use `useFrontendTool` from "@copilotkit/vue" instead. Its API is different: https://docs.copilotkit.ai/reference/vue/hooks/useFrontendTool
TODO(copilotkit-2.0): `useCopilotAction`: For `renderAndWaitForResponse`, use `useHumanInTheLoop`. For a render-only action (`available: "frontend"` or `"disabled"`) or a catch-all (`name: "*"`), use `useRenderTool`.
```

Rewrite each call that is left the way v1 Vue ran it:

- **A catch-all** (`name: "*"`): `useRenderTool({ name: "*", render }, deps)`. It draws each tool call that has no renderer of its own.
- **`renderAndWaitForResponse` with other keys** (`followUp`, `available`, `handler`, `render` or `webmcp`): v1 gave `useHumanInTheLoop` only `name`, `description`, `parameters`, the render and `agentId`. Write `useHumanInTheLoop` with those keys. Delete the other keys: v1 did not use them. If the call also has `render`, v1 used `render`.
- **A render-only call with a `handler`**: v1 drew it with `useRenderTool` and never ran the handler. Write `useRenderTool` without the handler. Tell the user that v1 never ran it.
- **A render-only call without `parameters` or `render`**: v1 registered nothing and logged a warning. Ask the user whether to delete the call or to finish it as `useRenderTool`.
- **A spread, or `parameters` that are not a literal array**: Pick the hook from the table above. Write `parameters` as a Zod schema.

```vue
<script setup lang="ts">
import { h } from "vue";
import { useHumanInTheLoop, useRenderTool } from "@copilotkit/vue";

// v1: renderAndWaitForResponse with followUp: false, which v1 ignored.
useHumanInTheLoop({
  name: "approve",
  render: ({ respond }) =>
    h("button", { onClick: () => respond?.("ok") }, "Approve"),
});

// v1: a catch-all (name: "*").
useRenderTool({
  name: "*",
  render: ({ name, status }) => h("span", `${name}: ${status}`),
});
</script>
```

A render that reads `result` gets one more TODO. 2.0 passes `result` as a string, and v1 parsed it as JSON first. Parse it with `JSON.parse` where the render reads it as an object.

### `useCopilotReadable` that is left

```text
TODO(copilotkit-2.0): `useCopilotReadable` was removed in 2.0. Use `useAgentContext` from "@copilotkit/vue" instead. Its API is different: https://docs.copilotkit.ai/reference/vue/hooks/useAgentContext
TODO(copilotkit-2.0): `useCopilotReadable`: `useAgentContext` takes no deps and returns no id. To keep the context current, pass a ref, a getter or a reactive object as `value`.
```

The Vue `useAgentContext` takes no deps. It updates the context by itself when `value` is a ref, a getter or a reactive object. For a call with deps, pass a getter that reads the state that the deps watched. Then delete the deps:

```vue
<script setup lang="ts">
import { ref } from "vue";
import { useAgentContext } from "@copilotkit/vue";

const todos = ref<string[]>([]);

// v1: useCopilotReadable({ description: "Todo count", value: todos.value.length }, [todos]);
useAgentContext({
  description: "Todo count",
  value: () => todos.value.length,
});
</script>
```

If the call has `convert`, call it in the getter: `value: () => convert("Todo count", todos.value)`.

Two more cases keep this TODO:

- **The returned id is used.** `useAgentContext` returns nothing, and it removes the context when the component unmounts. To control the context by id, get `copilotkit` from `useCopilotKit()`. Then `copilotkit.value.addContext({ description, value })` returns the id, and `copilotkit.value.removeContext(id)` removes the context. There, `value` is a string, so use `JSON.stringify` for an object.
- **`available: "disabled"`.** v1 added no context for this call. Delete the call. Tell the user. If `available` changes at run time, move the call into a small component that the template shows with `v-if`.

### Removed Vue types

```text
TODO(copilotkit-2.0): `FrontendAction` was removed in 2.0. Use `VueFrontendTool` from "@copilotkit/vue" instead. Its API is different: https://docs.copilotkit.ai/reference/vue/hooks/useFrontendTool
```

| v1 Vue                                        | 2.0                                                                                                                                                              |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FrontendAction<T>`, `UseFrontendToolArgs<T>` | `VueFrontendTool<Args>`, where `Args` is the type of the arguments object (`{ title: string }`). Its `parameters` is a Zod schema, and `available` is a boolean. |
| `UseCopilotReadableOptions`                   | `AgentContextInput`: `{ description, value }`. It has no `available` or `convert`.                                                                               |
| `CatchAllFrontendAction`                      | No type. Register the renderer with `useRenderTool({ name: "*", render })`.                                                                                      |

### `useFrontendTool` with a `Parameter[]` list

```text
TODO(copilotkit-2.0): `useFrontendTool`: The v2 API uses a Zod schema instead of the v1 Parameter[] shape. https://docs.copilotkit.ai/reference/vue/hooks/useFrontendTool
```

The v1 Vue `useFrontendTool` took a `Parameter[]` list. Write `parameters` as a Zod schema, as in the calls that the codemod converted. Change `available: "disabled"` to `available: false`. Delete `available: "enabled"`. If the render reads `result`, parse it as above.

```vue
<script setup lang="ts">
import { ref } from "vue";
import { useFrontendTool } from "@copilotkit/vue";
import { z } from "zod";

const todos = ref<string[]>([]);

useFrontendTool({
  name: "clearTodos",
  description: "Delete every todo",
  parameters: z.object({ confirm: z.boolean() }),
  handler: ({ confirm }) => {
    if (confirm) todos.value = [];
  },
});
</script>
```
