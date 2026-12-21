# @copilotkit/a2ui

Your agent sends A2UI messages and you want to show that UI in the browser. This package reads A2UI v0.9 and v1.0 messages, keeps the surface state, and renders the 18 basic components with plain DOM.

It has no runtime dependencies. It works with any transport.

- `@copilotkit/a2ui`: the engine. It has no DOM code.
- `@copilotkit/a2ui/dom`: `renderSurface` and the basic catalog renderers.

## Install

```sh
npm install @copilotkit/a2ui
```

## Quick start

```ts
import {
  MessageProcessor,
  basicCatalog,
  basicCatalogV09,
} from "@copilotkit/a2ui";
import {
  basicDomCatalog,
  injectBasicCatalogStyles,
  renderSurface,
} from "@copilotkit/a2ui/dom";

injectBasicCatalogStyles();
const views = new Map<string, { dispose(): void }>();

const processor = new MessageProcessor(
  [basicCatalog, basicCatalogV09],
  undefined,
  {
    // User actions and processing errors, ready to send back to the agent.
    outboundListener: (message) => sendToAgent(message),
  },
);
processor.onSurfaceCreated((surface) => {
  const view = renderSurface(surface, document.body, {
    components: basicDomCatalog,
  });
  views.set(surface.id, view);
});
processor.onSurfaceDeleted((id) => {
  views.get(id)?.dispose();
  views.delete(id);
});

// Call this for each batch of messages from the agent.
processor.processMessages(messagesFromAgent);
```

`sendToAgent` and `messagesFromAgent` are your transport. When the user clicks a button, `sendToAgent` gets the action with its context resolved:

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

A bad message never stops the stream. The processor sends an error message to `sendToAgent` and keeps the valid components on the page.

## Add your own component

1. Declare the props of the component with a JSON Schema in a `Catalog`. The engine validates every instance against it.
2. Write a renderer that returns an element.
3. Pass the renderer to `renderSurface` next to the basic ones.

```ts
import {
  BASIC_COMPONENTS,
  BASIC_FUNCTIONS,
  Catalog,
  commonTypeRef,
} from "@copilotkit/a2ui";
import {
  basicDomCatalog,
  el,
  renderSurface,
  setText,
} from "@copilotkit/a2ui/dom";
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

renderSurface(surface, container, {
  components: { ...basicDomCatalog, Badge },
});
```

`ctx.prop` calls your callback now and again each time the bound data changes. A framework app can use the engine alone and render surfaces with its own components.

## Styles

`injectBasicCatalogStyles()` adds one `<style>` element to the page. You can also put the `basicCatalogStyles` string in your own CSS. The rules have zero specificity, so your CSS wins. Theme them with CSS custom properties:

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

## Size

Measured minified and gzipped:

- `@copilotkit/a2ui`: about 18 kB.
- `@copilotkit/a2ui/dom`: about 10 kB, and it uses the engine above.
