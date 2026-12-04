# Changelog

## 0.1.1 - 2026-12-03

This patch release fixes `@copilotkit/svelte` so it installs and runs correctly from npm, and makes `CopilotChat` share the same agent as the rest of your app.

### Fixes

#### `CopilotChat` now runs on the shared agent (#8637)

Previously, `CopilotChat` ran on a private per-thread clone of the agent, so a separate `createAgent({ agentId })` elsewhere in your app never saw the chat's conversation. The README's "Reactive agent state" example (reading `isRunning`, calling a custom `send()`) silently tracked a different conversation than the one the chat displayed.

`CopilotChat` now binds to the shared agent and sets its thread directly, matching React's behavior. A standalone `createAgent({ agentId })` placed next to the chat now reflects the chat's messages and state. When the chat switches threads, the previous run is detached and that thread's messages and state are cleared so stale conversations don't carry over.

The public `createAgent({ agentId, threadId })` per-thread clone API is unchanged.

#### Package now works when installed from npm (#8634)

`@copilotkit/svelte@0.1.0` (now deprecated) failed in SvelteKit apps installed from npm — the dev server crashed on startup, and the precompiled output failed during SSR. The package is now built with `@sveltejs/package`, the standard Svelte library format:

- `.ts` and `.svelte.ts` modules compile to `.js`, `.svelte` components ship as source for your app to compile, and types are emitted alongside.
- All export conditions point at the built `dist/` output. The package is ESM-only, as Svelte 5 libraries are.
- Component `<style>` blocks now compile in the consuming app.

Verified end to end from the packed tarball on SvelteKit 2 / Vite 6 and SvelteKit 3 / Vite 8.

If you installed `0.1.0`, upgrade to `0.1.1`.

## 0.1.0 - 2026-12-03

This is the first release of `@copilotkit/svelte`, a community-maintained Svelte 5 integration for CopilotKit. It brings the same Copilot Runtime and AG-UI streaming model used across CopilotKit's other frontends to Svelte, with an API that follows Svelte 5 conventions.

### Features

#### Initial Svelte 5 SDK (#5905)

`@copilotkit/svelte` provides a reactive integration for building AI agent experiences in Svelte, including:

- **Prebuilt chat UI** — inline `CopilotChat`, plus popup and sidebar surfaces that stay mounted while closed to preserve thread state. Includes streaming Markdown with syntax-highlighted code blocks, message controls, and keyboard/dialog accessibility.
- **Frontend tools and agent context** — `registerFrontendTool` and `connectAgentContext`, with registrations that clean up alongside their components.
- **Tool-call rendering** — named and wildcard renderers (`registerRenderToolCall`) mount inside prebuilt chat, with support for explicit slot overrides.
- **Human-in-the-loop** — `registerHumanInTheLoop` mounts custom approval UI and correlates concurrent calls.
- **Reactive agent and thread lifecycle** — `createAgent`, `createThreads` (list, fetch, rename, archive, unarchive, delete via the core runtime transport), `createInterrupt`, and `createCapabilities`.
- **Attachments** — validation and upload helpers wired into the chat composer, with image, audio, video, and document rendering on sent messages.
- **Suggestions** — `createSuggestions` observes existing suggestions (observation only in this release).

**API naming:** The package uses Svelte 5 conventions (`create*`, `register*`, `connect*`, `load*`) rather than React's `use*` hooks. For example, `useAgent` → `createAgent`, `useFrontendTool` → `registerFrontendTool`, `useAgentContext` → `connectAgentContext`. React V1 names such as `useCopilotAction`, `useCopilotReadable`, and `useCopilotChat` are intentionally not reproduced.

#### Independent release line (#8630)

`@copilotkit/svelte` is released on its own `0.x` version line and does not follow the core monorepo's versioning.

### Compatibility

- Tested against `@copilotkit/core` **1.87.1**, pinned exactly because the package consumes internal core thread APIs.
- As a community package, it is best-effort and makes no API stability promise. See the package README for setup and full compatibility details.

### Not yet supported

The following are planned follow-ups and are not part of this initial release:

- Suggestion-generation configuration (suggestions are observation-only)
- A2UI / Open Generative UI
- CoAgent/LangGraph state renderers (use the lower-level agent binding for state)
- Memories / learning APIs
- Prebuilt threads drawer, modal, and audio input
- Inspector / developer console
- The provider-level `humanInTheLoop` prop (use `registerHumanInTheLoop` with custom UI)
