Community-maintained Svelte 5 components and runes for CopilotKit. This package
is tested with `@copilotkit/core` **1.87.1**, pinned exactly because the Svelte
bindings use internal thread APIs. Its releases are independent of the core
packages and it is not part of the CopilotKit monorepo build.

The package provides a context provider, rune-based state factories,
lifecycle-managed tool registrations, and chat components backed by
[Copilot Runtime](https://docs.copilotkit.ai/backend/copilot-runtime).

The package covers chat and agent interaction. Check the compatibility table
below before replacing a frontend that depends on advanced renderers or
developer tooling.

## Requirements

- Svelte 5
- Node.js 20 or later
- A Copilot Runtime endpoint

## Install

```bash
pnpm add @copilotkit/svelte
```

Add `zod` when you register typed frontend tools.

## Add the provider and styles

Place the provider above every component that uses a CopilotKit factory or
registration. Import the public stylesheet once at the application root.

```svelte
<script lang="ts">
  import "@copilotkit/svelte/styles.css";
  import { CopilotKitProvider } from "@copilotkit/svelte";

  let { children } = $props();
</script>

<CopilotKitProvider runtimeUrl="/api/copilotkit">
  {@render children()}
</CopilotKitProvider>
```

### Global CSS resets

The stylesheet ships in a low-priority layer and only targets elements inside
`[data-copilotkit]`, so it does not reset your application's own markup. Avoid
adding `* { margin: 0; padding: 0 }` or similar resets at the application root:
they also strip spacing from the chat's internal elements, which makes message
spacing and markdown blocks collapse. Reset only what you need, for example:

```css
*,
*::before,
*::after {
  box-sizing: border-box;
}
```

## Render chat

```svelte
<script lang="ts">
  import { CopilotChat } from "@copilotkit/svelte";
</script>

<div class="chat-shell">
  <CopilotChat agentId="default" />
</div>

<style>
  .chat-shell {
    height: 700px;
  }
</style>
```

The runtime must expose the selected agent ID. If `agentId` is omitted, the
chat uses the runtime's `default` agent.

## Compatibility

| Area                                   | Initial Svelte support     | Notes                                                                                                                                                                                                                                                                   |
| -------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime connection and AG-UI streaming | Supported                  | Includes message updates, run state, and agent state invalidation.                                                                                                                                                                                                      |
| Inline chat                            | Supported                  | Use `CopilotChat`; lower-level chat and message components are also exported.                                                                                                                                                                                           |
| Popup and sidebar chat                 | Supported                  | `CopilotPopup` and `CopilotSidebar` keep the chat mounted while closed, so generated thread state persists across open/close. Pass an explicit `threadId` to share state across surfaces.                                                                               |
| Frontend tools                         | Supported                  | Register one with `registerFrontendTool`, or a runtime-length list with `registerFrontendTools`; registrations clean up with their component.                                                                                                                          |
| Agent context                          | Supported                  | Connect reactive application data with `connectAgentContext`.                                                                                                                                                                                                           |
| Suggestions                            | Supported                  | Register generation with `configureSuggestions` (static or dynamic configs, reactive updates, cleanup on destroy); observe the result with `createSuggestions`.                                                                                                         |
| Threads                                | Supported                  | `createThreads` lists pages, fetches more, and renames/archives/unarchives/deletes threads. `CopilotThreadsDrawer` is a prebuilt controller for the framework-agnostic `@copilotkit/web-components` drawer.                                                              |
| Chat configuration                     | Supported                  | `CopilotChatConfigurationProvider` shares agent, thread, labels, and modal/drawer state with descendants; read it with `useCopilotChatConfiguration`.                                                                                                                   |
| Interrupts                             | Headless                   | Observe and resolve AG-UI interrupts with `createInterrupt`.                                                                                                                                                                                                            |
| Attachments                            | Supported                  | `createAttachments` validates/uploads files (drag-drop, picker, scoped paste) and `CopilotChat` wires it into the composer with `attachments={{ enabled: true }}`. See the attachments example below.                                                                   |
| Tool-call rendering                    | Supported in prebuilt chat | Renderers from `registerRenderToolCall` (including the `"*"` wildcard fallback) mount inside `CopilotChat`; a `toolCall` slot override still wins when provided. Use `registerDefaultToolCallRenderer` to register the `"*"` fallback directly.                        |
| Human approval                         | Supported with custom UI   | `registerHumanInTheLoop` mounts its renderer in the prebuilt chat and matches concurrent calls by tool-call ID. The provider-level `humanInTheLoop` prop is unsupported and throws; use the registration instead.                                                       |
| Custom message renderers               | Supported in prebuilt chat | Pass `renderCustomMessages` to the provider; matching `before`/`after` renderers mount around every message with run, message-index, and state-snapshot context. Unmatched messages keep their generic rendering.                                                        |
| Activity message renderers             | Supported in prebuilt chat | Pass `renderActivityMessages` to the provider; renderers match by `activityType` (plus a `"*"` wildcard) with optional `agentId` scoping and Standard Schema-validated content. Unmatched activity falls back to a generic label.                                          |
| Memories                               | Supported headless API     | `createMemories` lists, adds, updates, removes, recalls, and refreshes platform memories with reactive store state. The demo runtime does not expose memory endpoints, so the hook reports them as unavailable there.                                                    |
| A2UI and Open Generative UI            | Not yet supported          | Built-in catalogs, renderers, and sandbox helpers are planned.                                                                                                                                                                                                          |
| CoAgent/LangGraph state renderers      | Not yet supported          | Use the lower-level agent binding for state today.                                                                                                                                                                                                                      |
| Learning APIs                          | Not yet supported          | `useLearnFromUserAction` and learning containers are deprecated React legacy APIs; new Svelte code should not depend on them.                                                                                                                                            |
| Audio/transcribe input                 | Not yet supported          | `CopilotChat` accepts `inputMode` but only renders the text composer today.                                                                                                                                                                                              |
| Inspector and developer console        | Not yet supported          | Use Runtime and browser diagnostics while developing.                                                                                                                                                                                                                   |

## Reactive agent state

Stateful APIs use `create*` names because they create rune-backed state and
subscriptions. Keep the returned object intact and read its live getters in
markup; plain destructuring snapshots a getter and loses reactivity.

```svelte
<script lang="ts">
  import { createAgent, useCopilotKit } from "@copilotkit/svelte";
  import { isRunCompletionAware } from "@copilotkit/core";

  const agentHandle = createAgent({ agentId: "default" });
  const { copilotkit } = useCopilotKit();

  async function send(content: string) {
    const agent = agentHandle.agent;
    if (!agent) return;

    const maybeAware: unknown = agent;
    const activeRunCompletionPromise = isRunCompletionAware(maybeAware)
      ? maybeAware.activeRunCompletionPromise
      : undefined;
    if (agent.isRunning && activeRunCompletionPromise) {
      try {
        await activeRunCompletionPromise;
      } catch (error) {
        console.error("The active CopilotKit run failed before this send", error);
      }
    }

    agent.addMessage({
      id: crypto.randomUUID(),
      role: "user",
      content,
    });
    await copilotkit.runAgent({ agent });
  }
</script>

{#if agentHandle.isRunning}
  <p>Agent is thinking…</p>
{/if}
```

Use `$derived` only when you want a local alias or computed value:

```svelte
<script lang="ts">
  const { messages, isRunning } = $derived(agentHandle);
</script>
```

## Register a frontend tool

Registration APIs use `register*` names. They register during component setup
and unregister when the component is destroyed.

```svelte
<script lang="ts">
  import { registerFrontendTool } from "@copilotkit/svelte";
  import { z } from "zod";

  registerFrontendTool({
    name: "showToast",
    description: "Show a notification in the browser",
    parameters: z.object({ message: z.string() }),
    handler: async ({ message }) => {
      alert(message);
      return "Notification shown";
    },
  });
</script>
```

Set `agentId` to scope a registration to one agent. Omit it to make the tool
available to every agent connected through the provider.

## Render tool calls in chat

Registered renderers mount inside `CopilotChat`. Return a string for simple
status output, or a Svelte snippet for rich UI. A `"*"` registration acts as
the fallback when no named renderer matches.

```svelte
<script lang="ts">
  import { registerRenderToolCall } from "@copilotkit/svelte";
  import { z } from "zod";

  registerRenderToolCall({
    name: "lookupWeather",
    parameters: z.object({ city: z.string().optional() }),
    render: ({ status, toolCallId, parameters, result }) =>
      `weather:${toolCallId}:${status}:${String(parameters["city"] ?? "")}:${result ?? ""}`,
  });

  registerRenderToolCall({
    name: "*",
    render: ({ name, status }) => `${name}:${status}`,
  });
</script>
```

Scope with `agentId` to render only calls for one agent. For interactive
approval UI, use `registerHumanInTheLoop` instead: its `render` receives
`respond` while `status === "executing"` — render a snippet with an approve
button that calls `respond(result)` to resolve that tool call ID.

## Register a component in one call

`registerComponent` composes `registerFrontendTool` and
`registerRenderToolCall`: it registers a model-facing tool (so the agent
invokes it to display UI) and paints matching calls with your render function,
which receives the tool parameters directly. Both registrations clean up with
their component.

```svelte
<script lang="ts">
  import { registerComponent } from "@copilotkit/svelte";
  import { z } from "zod";

  registerComponent({
    name: "showWeatherCard",
    description: "Show a weather card for a city",
    parameters: z.object({ city: z.string() }),
    render: ({ city }) => `${city} weather card`,
  });
</script>
```

## Configure suggestions

`configureSuggestions` registers suggestion generation with the core (static or
dynamic configs, mirroring React's `useConfigureSuggestions`) and unregisters
when the component is destroyed. Pass a getter thunk for reactive updates.
`createSuggestions` remains the observation API wired into `CopilotChat`.

```svelte
<script lang="ts">
  import { configureSuggestions } from "@copilotkit/svelte";

  configureSuggestions({
    suggestions: [{ title: "Plan a trip", message: "Plan a trip for me" }],
  });

  // Dynamic alternative:
  // configureSuggestions({ instructions: "Suggest helpful follow-ups" });
</script>
```

`null`, `undefined`, or `available: "disabled"` registers nothing. An explicit
`consumerAgentId` scopes the config; otherwise the enclosing chat agent (or the
default agent) is used.

## Render custom and activity messages

Pass renderer lists to the provider; they mount inside `CopilotChat` with the
same matching semantics as React V2. Custom renderers wrap every message at
`before`/`after` positions and receive run, message-index, and state-snapshot
context (state updates re-render through a single view-level agent
subscription). Activity renderers match by `activityType` (with `"*"` wildcard
and optional `agentId` scoping) and receive Standard Schema-validated
`content` (any Standard Schema works — Zod is just the example below).
Renderer output is plain text (`string`/`number`) or a snippet function;
anything else falls through to the next renderer, then to the generic
fallback.

```svelte
<script lang="ts">
  import { CopilotKitProvider } from "@copilotkit/svelte";
  import { z } from "zod";

  let { children } = $props();
</script>

<CopilotKitProvider
  runtimeUrl="/api/copilotkit"
  renderCustomMessages={[
    {
      render: ({ message, position }) => `${position}:${message.id}`,
    },
  ]}
  renderActivityMessages={[
    {
      activityType: "weather-card",
      content: z.object({ city: z.string() }),
      render: ({ content }) => `${content.city} weather card`,
    },
  ]}
>
  {@render children()}
</CopilotKitProvider>
```

## Attach files

Pass `attachments` to `CopilotChat` to wire `createAttachments` into the
composer (file picker, drag-drop overlay, scoped paste, upload queue).
`attachments={true}` enables defaults; pass a config object to customize.

```svelte
<script lang="ts">
  import { CopilotChat } from "@copilotkit/svelte";
</script>

<CopilotChat
  agentId="default"
  attachments={{ enabled: true, accept: "image/*,.pdf", maxSize: 10 * 1024 * 1024 }}
/>
```

Use `createAttachments` directly only when building a custom composer. It
exposes `fileInputAction`/`containerAction` Svelte actions for DOM refs,
plus `processFiles`, `handleFileUpload`, drag handlers, and
`consumeAttachments()`.

## Work with threads headlessly

`createThreads` exposes the thread store for custom thread UIs. Inputs
are reactive getters, so updates to `agentId`, `enabled`, `limit`, or
`includeArchived` refetch automatically. For the prebuilt drawer, see the
next section.

```svelte
<script lang="ts">
  import { createThreads } from "@copilotkit/svelte";

  const threads = createThreads({ agentId: "default", limit: 20 });

  function rename(id: string) {
    void threads.renameThread(id, "Trip plan");
  }
</script>

{#if threads.isLoading}
  <p>Loading threads…</p>
{:else if threads.error}
  <p>{threads.error.message}</p>
{:else}
  <ul>
    {#each threads.threads as thread (thread.id)}
      <li>
        {thread.name ?? thread.id}
        <button onclick={() => rename(thread.id)}>Rename</button>
        <button onclick={() => void threads.archiveThread(thread.id)}>Archive</button>
        <button onclick={() => void threads.deleteThread(thread.id)}>Delete</button>
      </li>
    {/each}
  </ul>
  {#if threads.hasMoreThreads}
    <button onclick={() => threads.fetchMoreThreads()}>Load more</button>
  {/if}
{/if}
```

## Prebuilt threads drawer

`CopilotThreadsDrawer` wraps the framework-agnostic
`@copilotkit/web-components` drawer. It reads threads from `createThreads`,
feeds the element its state, and routes selection, archive, delete, pagination,
and open/close events back into the thread store and chat configuration.
Selection and "new thread" switch the surrounding chat automatically.

Wrap the chat and the drawer in `CopilotChatConfigurationProvider` so both
share one agent and thread. `useCopilotChatConfiguration` exposes the same
configuration to your own controls.

```svelte
<!-- ChatShell.svelte -->
<script lang="ts">
  import {
    CopilotChat,
    CopilotThreadsDrawer,
    useCopilotChatConfiguration,
  } from "@copilotkit/svelte";

  const configuration = useCopilotChatConfiguration();

  function toggleDrawer() {
    configuration?.setDrawerOpen(!configuration.drawerOpen);
  }
</script>

<button onclick={toggleDrawer}>Threads</button>
<CopilotThreadsDrawer label="Conversations" recentLabel="Recent conversations" />
<CopilotChat welcomeScreen={true} />
```

```svelte
<!-- App.svelte -->
<script lang="ts">
  import { CopilotChatConfigurationProvider } from "@copilotkit/svelte";
  import ChatShell from "./ChatShell.svelte";
</script>

<CopilotChatConfigurationProvider agentId="default">
  <ChatShell />
</CopilotChatConfigurationProvider>
```

`CopilotChatConfigurationProvider` takes `agentId`, an optional controlled
`threadId`, and `labels`. When `threadId` is controlled, imperative switching
from the drawer is ignored so the parent stays the source of truth. Without a
provider, `CopilotChat` owns an equivalent configuration for its own subtree.

## Work with memories

`createMemories` binds the core memory store. It lists the current user's
memories and exposes `refresh`, `addMemory`, `updateMemory`, `removeMemory`,
and `recallMemories`. Reads are reactive; mutations are server-authoritative.

```svelte
<script lang="ts">
  import { createMemories } from "@copilotkit/svelte";

  const memories = createMemories();

  async function save(content: string) {
    await memories.addMemory({ content, kind: "topical" });
  }
</script>

{#each memories.memories as memory (memory.id)}
  <p>{memory.content}</p>
  <button onclick={() => void memories.removeMemory(memory.id)}>Remove</button>
{/each}

{#if !memories.isAvailable}
  <p>This runtime does not expose the memory endpoints.</p>
{/if}
```

## Dynamic tool lists and fallback rendering

`registerFrontendTools` registers a whole list and reacts when its length
changes. Pass a getter so Svelte can track the list.

```svelte
<script lang="ts">
  import { registerFrontendTools } from "@copilotkit/svelte";
  import { z } from "zod";

  let reports = $state([{ id: "q1", title: "Q1" }]);

  registerFrontendTools(() =>
    reports.map((report) => ({
      name: `open_${report.id}`,
      description: `Open the ${report.title} report`,
      parameters: z.object({}),
      handler: async () => openReport(report.id),
    })),
  );
</script>
```

`registerDefaultToolCallRenderer` installs the `"*"` renderer used when no
name-matched renderer exists.

```svelte
<script lang="ts">
  import { registerDefaultToolCallRenderer } from "@copilotkit/svelte";

  registerDefaultToolCallRenderer({
    render: ({ name, status }) => `${name}: ${status}`,
  });
</script>
```

## API naming

| React concept                               | Svelte 5 API                                                                                                                                  |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `useAgent`                                  | `createAgent`                                                                                                                                 |
| `useFrontendTool`                           | `registerFrontendTool`                                                                                                                        |
| `useFrontendTools`                          | `registerFrontendTools`                                                                                                                       |
| `useDefaultRenderTool`                      | `registerDefaultToolCallRenderer`                                                                                                             |
| `useMemories`                               | `createMemories`                                                                                                                              |
| `CopilotChatConfigurationProvider`          | `CopilotChatConfigurationProvider`                                                                                                            |
| `useCopilotChatConfiguration`               | `useCopilotChatConfiguration`                                                                                                                 |
| `CopilotThreadsDrawer`                      | `CopilotThreadsDrawer`                                                                                                                        |
| `useAgentContext`                           | `connectAgentContext`                                                                                                                         |
| `useRenderToolCall` (`useRenderTool` in V1) | `registerRenderToolCall`                                                                                                                      |
| `useComponent`                              | `registerComponent`                                                                                                                           |
| `useHumanInTheLoop`                         | `registerHumanInTheLoop`                                                                                                                      |
| `useInterrupt`                              | `createInterrupt`                                                                                                                             |
| `useThreads`                                | `createThreads`                                                                                                                               |
| `useAttachments`                            | `createAttachments`                                                                                                                           |
| `useSuggestions`                            | `createSuggestions` (observation; pair with `configureSuggestions` to register generation)                                                    |
| `useConfigureSuggestions`                   | `configureSuggestions`                                                                                                                        |
| `useCapabilities`                           | `createCapabilities`                                                                                                                          |
| `useKatexStyles`                            | `loadKatexStyles`                                                                                                                             |
| Provider accessor (`useCopilotKit`)         | `useCopilotKit`                                                                                                                               |

React V1 names such as `useCopilotAction`, `useCopilotReadable`, and
`useCopilotChat` are not part of the Svelte API. Prefer the Svelte `create*`,
`register*`, and `connect*` functions.

## Remaining limitations

This release does not claim full React parity. Still missing:

- Audio/transcribe input mode (the composer is text-only today).
- Provider-level `humanInTheLoop` prop (throws; use `registerHumanInTheLoop`).
- A2UI and Open Generative UI renderers/sandbox helpers.
- CoAgent/LangGraph state renderers.
- React's deprecated learning hooks and learning containers.
- Inspector and developer console.

## Try it

The [SvelteKit demo](./examples/demo) renders chat (with a threads drawer and
dynamic batch-registered tools), sidebar, popup, and memories tabs with
attachments enabled. Copy `examples/demo/.env.example` to `examples/demo/.env.local`, add one of
`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GOOGLE_API_KEY`, then run:

```bash
cd community/svelte
pnpm install
pnpm build
cd examples/demo
pnpm install
pnpm dev
```

The [3D world example](./examples/3d-world) is a variant where the copilot
builds a live Three.js scene through batch-registered frontend tools. It shows
agent context carrying the scene snapshot, a fallback tool-call renderer, and a
reactive `$effect` that syncs a runes store into an imperative renderer.

```bash
cd community/svelte/examples/3d-world
pnpm install
cp .env.example .env.local
pnpm dev
```

## Next compatibility milestones

1. Audio/transcribe input mode.
2. A2UI/Open Generative UI renderers and sandbox helpers.
3. CoAgent state renderers.
4. Inspector tooling.
5. Public API reference pages and lifecycle examples for every exported factory.
