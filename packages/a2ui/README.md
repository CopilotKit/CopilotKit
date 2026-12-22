# @copilotkit/a2ui

Your agent sends A2UI messages and you want to show that UI in the browser. This package reads A2UI v0.9 and v1.0 messages, keeps the surface state, and renders the 18 basic components with plain DOM.

It has no runtime dependencies. It works with any transport.

- `@copilotkit/a2ui/react`: the `A2uiClient` component, the `useA2ui` hook and `A2uiSurfaces`. React is an optional peer dependency.
- `@copilotkit/a2ui/react-catalog`: `createCatalog` and the Zod prop schemas, for your own React components. React, React DOM and Zod are optional peer dependencies.
- `@copilotkit/a2ui/dom`: `mountA2ui`, `renderSurface`, and the basic catalog renderers.
- `@copilotkit/a2ui`: the engine. It has no DOM code.

## Install

```sh
npm install @copilotkit/a2ui
```

## Quick start

The agent writes its UI in an `a2ui` code fence, with one A2UI JSON message on each line. The client renders each line when the line is complete, so the UI builds up while the reply streams.

### React

```tsx
import { useState } from "react";
import { a2uiInstructions } from "@copilotkit/a2ui";
import { A2uiClient } from "@copilotkit/a2ui/react";
import type { A2uiReply } from "@copilotkit/a2ui/react";

// Send this to the agent as context or in the system prompt.
const instructions = a2uiInstructions();

export function AgentUi() {
  const [messages, setMessages] = useState<A2uiReply[]>([]);

  async function send(text: string) {
    const content = await askAgent(text, instructions);
    setMessages((list) => [
      ...list,
      { id: crypto.randomUUID(), role: "assistant", content },
    ]);
  }

  return (
    <div>
      <button type="button" onClick={() => void send("Book a table")}>
        Book a table
      </button>
      <A2uiClient
        messages={messages} // { id, role, content }: the A2UI of assistant messages renders
        onAction={(message) => void send(JSON.stringify(message))}
      />
    </div>
  );
}
```

`askAgent` is your transport. To render while a reply streams, keep the same message `id` and give the longer `content` each time. `A2uiClient` takes the props of a `div`, for example `className`. To call `write` or `process` yourself, use `useA2ui` with the same options and render `<A2uiSurfaces a2ui={a2ui} />`.

### Plain DOM

```ts
import { mountA2ui } from "@copilotkit/a2ui/dom";

const client = mountA2ui(document.body, {
  // User actions, ready to send back to the agent.
  onAction: (message) => sendToAgent(JSON.stringify(message)),
  onError: (error) => console.warn(error),
});

// Send client.instructions to the agent as context or in the system prompt.

// Call it with the whole reply each time the reply grows.
client.write(reply.id, reply.text);

// A2UI that arrives as JSON, for example in A2A data parts.
client.process(messagesFromAgent);
```

`sendToAgent`, `reply`, and `messagesFromAgent` are your transport. `mountA2ui` gives each surface its own element in the container, and adds the styles of the basic components to the page.

When the user clicks a button, `onAction` gets the action with its context resolved:

```json
{
  "version": "1.0",
  "action": {
    "name": "book",
    "surfaceId": "booking",
    "sourceComponentId": "submit",
    "timestamp": "2026-12-21T10:00:00.000Z",
    "context": { "name": "Ada" },
    "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"
  }
}
```

A bad message never stops the stream. The client skips the invalid component, calls `onError`, and keeps the valid components on the page.

## Tell the agent how to answer

`a2uiInstructions(catalog)` returns the text that teaches an agent to answer for this client:

- the fence format: one A2UI JSON message on each line, inside an `a2ui` code fence.
- the order of the messages, data binding, and how actions come back.
- the JSON Schema of each component of the catalog.

`a2uiInstructions()` gives this text for the basic catalog. `instructions` from `useA2ui` and `mountA2ui` is this text for the first catalog in `catalogs`. To put it in the system prompt on your server, call it there:

```ts
import { a2uiInstructions } from "@copilotkit/a2ui";

export const systemPrompt = [
  "You are a helpful assistant.",
  a2uiInstructions(),
].join("\n\n");
```

For A2UI v0.9, call `a2uiInstructions(basicCatalogV09, { version: "v0.9" })`.

To work with the text of a reply yourself:

- `createA2uiTextReader()`: `read(replyId, text)` returns `{ messages, errors }` for the lines that completed since the last call.
- `splitA2uiText(text)`: the prose and the A2UI lines of a reply.
- `stripA2uiFences(text)`: the prose only, for a transcript.
- `readActionMessage(text)`: the action message in a user message, or `undefined`.

## Add your own component

1. Declare the props of the component with a JSON Schema in a `Catalog`. The engine validates every instance against it.
2. Write a renderer that returns an element.
3. Give the catalog to `catalogs` and the renderer to `components`, next to the basic ones.

```ts
import {
  BASIC_COMPONENTS,
  BASIC_FUNCTIONS,
  Catalog,
  basicCatalog,
  commonTypeRef,
} from "@copilotkit/a2ui";
import { basicDomCatalog, el, mountA2ui, setText } from "@copilotkit/a2ui/dom";
import type { DomComponentRenderer } from "@copilotkit/a2ui/dom";

const shopCatalog = new Catalog(
  "https://example.com/catalogs/shop.json",
  [
    ...BASIC_COMPONENTS,
    {
      name: "Badge",
      schema: {
        type: "object",
        properties: { label: commonTypeRef("DynamicString") },
        required: ["label"],
        additionalProperties: false,
      },
    },
  ],
  BASIC_FUNCTIONS,
);

const Badge: DomComponentRenderer = (ctx) => {
  const badge = el(ctx.document, "span", { class: "badge" });
  ctx.prop("label", (label) => setText(badge, label));
  return badge;
};

mountA2ui(document.body, {
  catalogs: [shopCatalog, basicCatalog],
  components: { ...basicDomCatalog, Badge },
});
```

`A2uiClient` and `useA2ui` take the same `catalogs` and `components` options. `ctx.prop` calls your callback now and again each time the bound data changes.

For full control, use `MessageProcessor` and `renderSurface` directly: `mountA2ui` is built from them. A framework app can also use the engine alone and render surfaces with its own components.

## Custom React components (createCatalog)

You have React components and you want the agent to use them. `createCatalog` makes a catalog from Zod props and your components. It needs `react`, `react-dom` and `zod` 4.

```sh
npm install @copilotkit/a2ui react react-dom zod
```

```tsx
import { z } from "zod";
import { A2uiClient } from "@copilotkit/a2ui/react";
import type { A2uiReply } from "@copilotkit/a2ui/react";
import {
  ActionSchemaV1,
  DynamicStringSchemaV1,
  createCatalog,
} from "@copilotkit/a2ui/react-catalog";

const catalog = createCatalog(
  {
    Badge: {
      description: "A short status label that the user can click",
      props: z.object({
        label: DynamicStringSchemaV1,
        action: ActionSchemaV1.optional(),
      }),
    },
  },
  {
    Badge: ({ props }) => (
      <button
        type="button"
        className="badge"
        onClick={() => void props.action?.()}
      >
        {props.label}
      </button>
    ),
  },
  { includeBasicCatalog: true },
);

export function AgentUi(props: {
  messages: A2uiReply[];
  onAction: (message: unknown) => void;
}) {
  return (
    <A2uiClient
      messages={props.messages}
      onAction={props.onAction}
      catalogs={[catalog]}
      components={catalog.domComponents}
    />
  );
}
```

Send `a2uiInstructions(catalog)` to the agent, so that it knows `Badge`. With `includeBasicCatalog: true`, the agent can also use the basic components. If a custom component has the name of a basic one, the custom component is used.

Your component gets `props`, `children(id, basePath?)` and `dispatch(action)`. The prop schemas control what `props` holds:

- `DynamicStringSchemaV1`, `DynamicNumberSchemaV1`, `DynamicBooleanSchemaV1`, `DynamicStringListSchemaV1`: the agent can bind the prop to data. You get the current value, and a `set<Prop>` setter (for example `setLabel`) that writes the data.
- `ActionSchemaV1`: a function that sends the action.
- `ChildListSchemaV1`: a list of ids and `{ id, basePath }` items. Render each one with `children(item.id, item.basePath)`.
- Other Zod types: the value as the agent wrote it.

In a CopilotKit app, the catalog is also a renderer: pass `generativeUI={{ renderer: catalog }}`. For a theme or `onError`, pass `catalog.renderer({ theme })`.

Upgrading from `@copilotkit/a2ui-renderer`? Import `createCatalog` and the schema helpers from `@copilotkit/a2ui/react-catalog`. The names do not change. `copilotkit migrate` changes the imports for you.

## Styles

`mountA2ui`, `A2uiClient` and `useA2ui` add one `<style>` element to the page. To put the `basicCatalogStyles` string in your own CSS, pass `styles: false`. The rules have zero specificity, so your CSS wins. Theme them with CSS custom properties:

```css
:root {
  --a2ui-color-primary: #5057cc;
  --a2ui-radius: 12px;
  --a2ui-font-family: system-ui;
}
```

## Names from `@a2ui/web_core`

The engine uses the names of `@a2ui/web_core` for the parts that it has.

| Included                                                                                            | Not included                      |
| --------------------------------------------------------------------------------------------------- | --------------------------------- |
| `MessageProcessor`, `SurfaceGroupModel`, `SurfaceModel`, `SurfaceComponentsModel`, `ComponentModel` | Signals and the reactivity API    |
| `DataModel`, `DataContext`, `ComponentContext`                                                      | Zod schemas and schema generation |
| `Catalog`, `EventEmitter`, the `A2uiError` classes                                                  | Lit components                    |
| The basic functions (`BASIC_FUNCTIONS`, `formatString`, `required`, and more)                       | Agent functions and RPC calls     |
| `injectBasicCatalogStyles`, `setMarkdownRenderer`                                                   | A2UI v0.8 messages                |

This package adds its own names on top:

- `@copilotkit/a2ui`: `a2uiInstructions`, `createA2uiTextReader`, `splitA2uiText`, `stripA2uiFences`, `readActionMessage`.
- `@copilotkit/a2ui/dom`: `mountA2ui`, `a2uiRenderer`.
- `@copilotkit/a2ui/react`: `A2uiClient`, `useA2ui`, `A2uiSurfaces`.
- `@copilotkit/a2ui/react-catalog`: `createCatalog` and the Zod prop schemas.

## Size

Measured minified and gzipped:

- `@copilotkit/a2ui`: about 19.1 kB.
- `@copilotkit/a2ui/dom`: about 11.8 kB, and it uses the engine above.
- `@copilotkit/a2ui/react`: 702 bytes, and it uses the two entries above.
- `@copilotkit/a2ui/react-catalog`: about 2.9 kB, and it uses the engine, the DOM entry, React, React DOM and Zod.
