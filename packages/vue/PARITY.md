# React-to-Vue Parity Guide (`@copilotkit/vue`)

This document is the living parity map for the Vue port.
Keep it updated whenever React parity work lands in `packages/vue`.

## Scope and source of truth

- Primary implementation and parity-matrix scope: `packages/vue/**`. This file may point to executable Vue integration surfaces without duplicating their ownership data.
- Canonical source: `packages/react-core/`, `packages/react-ui/`, `packages/react-textarea/`.
- Goal: semantic parity plus high discoverability.
- Current priority: package parity within the established Vue package, documentation, and Showcase integration boundaries. Avoid broad shared-policy changes.

## Package boundary and documentation placement

- `@copilotkit/vue` follows the same single-package direction as `@copilotkit/react`.
- Core hooks/providers/types and UI-facing rendering primitives should live in this package.
- Keep scope aligned with React's package surface; avoid introducing a parallel `vue-ui` package split.
- Long-form user documentation and API reference belong in `showcase/shell-docs/`.
- Keep `README.md` as the npm-facing package entry point for installation and concise usage.
- Runnable visual examples belong to the Showcase Vue host and generated frontend catalogs; Storybook is not the canonical integration surface.
- Keep parity policy, translation rules, checklist, and the living React-to-Vue matrix in this file.
- Showcase coverage and build ownership live in `showcase/shared/frontend-registry.json`, the generated frontend catalogs, and the existing Showcase validation/build workflows. Link to those sources instead of duplicating cell counts, feature counts, or a second coverage table here.
- Vue documentation governance: React root IA is canonical; Vue navigation is derived and filtered through frontend resolution; shared pages and Vue variants follow the established policy; automated tests, not a duplicated route table, verify parity.
- Vue-local documentation exceptions preserve the shared AG-UI Streams, thread-import, and Inspector pages without changing other frontend policy, while keeping A2UI and detailed v1 material outside the accepted Vue surface.

## Verification boundary

- Package behavior is verified by the Vue package's Nx test, type-check, lint, and build targets as applicable.
- Existing Showcase validation and build workflows provide automatic canonical-artifact, integration-image staging/build, and hosting-contract validation for relevant pull requests.
- There is no full automatic Vue browser/runtime matrix on every pull request. Artifact and image-build success is not browser/runtime passing evidence.
- Currently visible consumer type failures remain outside this passing evidence; this document does not suppress, allowlist, or redefine them.

## API compatibility policy

- Keep public API names and shapes as close to React as possible unless this document defines an intentional Vue divergence.
- If Vue requires a difference, choose the smallest possible divergence and document it here.
- Prefer explicit type exports from `.ts` files and re-export from package barrels.
- Keep provider/hook/type barrels aligned with React export intent.

## Translation decision tree

Use this decision rule for every React feature:

1. If the React surface is headless/data-oriented:
   Port as a Vue composable/provider/type with near-identical runtime semantics.
2. If the React surface is render-bridge oriented (`render*` arrays or `useRender*` hooks):
   Translate to Vue composable state plus slot-based rendering at chat/view boundaries.
3. Keep behavior parity even when API shape differs:
   Preserve matching precedence, fallback behavior, lifecycle semantics, and edge-case handling.

## Near-100% translation rule

Agents must classify each React feature and its tests before porting.

### When a feature is near-100% translatable

A React feature/test is near-100% translatable when all of the following are true:

1. The Vue public API can keep the same conceptual surface with no meaningful API redesign.
2. The runtime behavior, precedence rules, lifecycle semantics, and error handling can be preserved directly.
3. The implementation boundary is still recognizable in the same package area and file structure.
4. The tests can exercise the same behavior without replacing the core assertion model with Vue-specific customization mechanics such as slots, emits, or different component boundaries.

Examples usually include:

- headless composables
- provider behavior
- core state/lifecycle integration tests
- behavior where Vue is only a framework translation, not an API redesign

### Required rules for near-100% translatable work

If a feature is near-100% translatable, follow these rules strictly:

1. Mirror the React implementation shape as closely as Vue allows without degrading Vue correctness.
2. Mirror file names and suite boundaries one-to-one where practical.
3. Keep `describe` blocks and test case names word-for-word identical to React for the matching cases.
4. Do not add Vue-only wording, regroup cases, or broaden/narrow scope in the mirrored subset.
5. Port the same behavioral assertions first; only then add minimal Vue harness glue needed to execute them.
6. If React has a dedicated feature test file, do not hide the Vue port inside a broader generic test file.
7. Mirror test approach and depth, not only test names:
   - same system boundary (`CopilotChat` flow vs renderer-only unit boundary)
   - same trigger path (user interaction + streamed events vs direct prop injection)
   - same assertion depth (appearance/disappearance, error paths, precedence/fallback checks)
8. If the Vue suite keeps React test names but validates a different boundary or shallower behavior, it must be marked `partial` in the matrix and treated as incomplete parity work.

This rule exists to maximize discoverability. Someone reading the React package should be able to find the Vue counterpart immediately in both implementation and tests.

### When a feature is not near-100% translatable

A feature is not near-100% translatable when one or more of these are true:

1. React relies on a render-prop, render-hook, JSX callback, or component composition pattern that Vue should expose through slots or a different public boundary.
2. Matching React literally would create a non-idiomatic or unstable Vue API.
3. The same behavior must be preserved, but the test needs a different assertion boundary because Vue exposes the feature through slots, emits, or a different component split.

In those cases:

1. Preserve behavioral parity, not literal API parity.
2. Keep the React counterpart obvious through naming, file placement, and explicit matrix mapping.
3. Document the divergence in this file.
4. Discuss the divergence with the user before introducing a new or expanded Vue-specific API translation.

If an agent is unsure whether a feature belongs in the near-100% bucket, the default action is to discuss it with the user before proceeding.

## Architectural decision: Render APIs -> Slots

Vue intentionally keeps slots as the primary customization model.
For render bridges, the mirror strategy is deterministic slot translation at chat view boundaries, with a small number of approved secondary programmatic APIs where strict parity requires framework-managed registration semantics.

### Translation map

| React surface                                                  | Vue surface                                          |
| -------------------------------------------------------------- | ---------------------------------------------------- |
| `renderToolCalls` / `useRenderToolCall` specific tool renderer | `#tool-call-<toolName>`                              |
| `renderToolCalls` wildcard renderer (`name: "*"` )             | `#tool-call`                                         |
| `renderActivityMessages` specific activity renderer            | `#activity-<activityType>`                           |
| `renderActivityMessages` fallback renderer                     | `#activity-message`                                  |
| `renderCustomMessages` (`position: "before"`)                  | `#message-before` or provider `renderCustomMessages` |
| `renderCustomMessages` (`position: "after"`)                   | `#message-after` or provider `renderCustomMessages`  |

### Deterministic rules

1. Keep precedence equivalent to React: specific match first, fallback second.
2. Keep status semantics equivalent for tools: `inProgress` -> `executing` -> `complete`.
3. Keep built-in MCP apps fallback behavior: if no matching slot handles `mcp-apps`, render `MCPAppsActivityRenderer`.
4. Keep built-in A2UI fallback behavior: if no matching slot handles `a2ui-surface` and the runtime reports `a2uiEnabled: true`, render `A2UISurfaceActivityRenderer`.
5. Keep slot payloads stable and parity-tested against React behavior, not component internals.
6. Keep public Vue interaction APIs idiomatic: use emits for component-level UI interactions such as `@submit-message`, `@input-change`, `@select-suggestion`, `@edit-message`, `@switch-to-branch`, `@thumbs-up`, `@thumbs-down`, `@read-aloud`, and `@regenerate`.
7. Keep slot payload actions imperative: use slot payload callbacks such as `onCopy`, `onEdit`, `goPrev`, `goNext`, and `onSubmitMessage` for slotted control surfaces.
8. Only keep public callback props for true command-style flows that must be awaited by the child. Current command exception: `CopilotChatView.onFinishTranscribeWithAudio`. Event-shaped `onX` props may also mirror an existing `defineEmits` event when a component must reactively gate its default controls; scoped-slot commands remain always-available local handlers and never infer listener presence through Vue instance internals.
9. If a programmatic renderer registration path is used, prefer Vue SFC/components over handwritten `h(...)` render functions when either can express the same behavior.
10. Keep slots as the primary public customization mechanism. Component-based registered renderers are acceptable for programmatic registration, but they do not replace the slot-first model.
11. `renderCustomMessages` is an approved secondary provider API in Vue because ordered multi-renderer registration and agent-scoped precedence cannot be expressed honestly through a single slot function alone.

This is a constraint for future parity work: new React render-hook behavior should be mirrored by extending slot contracts, not by re-introducing provider render props in Vue.

### Interaction callback and capability map

Vue components expose optional callback props when the component must reactively decide whether a built-in control is available. Scoped slots receive stable command functions plus explicit capability flags, so slot consumers never need to infer availability from function presence.

| Vue surface                                                 | Callback and capability contract                                                                                                                                           | Intentional Vue shape                                                                            |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `CopilotChatView`                                           | Optional `onStop`, `onAddFile`, and transcription callbacks determine `canStop`, `canAddFile`, and `canTranscribe` for `#input` and `#welcome-screen`.                     | Event-shaped callback props mirror emitted interactions only to support reactive control gating. |
| `CopilotChatInput`                                          | Optional action callbacks gate the corresponding default controls.                                                                                                         | The component emits interactions while callback presence describes availability.                 |
| `CopilotPopupView` / `CopilotSidebarView`                   | Optional callbacks are forwarded only when the corresponding action is available.                                                                                          | Wrapper layers must not turn an absent callback into a truthy no-op capability.                  |
| `CopilotChatUserMessage`                                    | Optional edit and branch-switch callbacks gate controls; branch slot commands expose `canGoPrev` and `canGoNext`.                                                          | `#branch-navigation` receives stable commands even when navigation is unavailable.               |
| `CopilotChatAssistantMessage`                               | Optional feedback, read-aloud, and regenerate callbacks gate toolbar actions.                                                                                              | Toolbar slots stay slot-first while callback props provide reactive availability.                |
| `CopilotSidebarWelcomeScreen` / `CopilotPopupWelcomeScreen` | `#input` receives stable commands plus `canStop`, `canAddFile`, and `canTranscribe`, forwarded from the parent view or derived from optional callbacks when used directly. | Wrapper commands may be stable no-ops, so capability flags are the source of truth.              |
| `LicenseWarningBanner`                                      | Optional `onDismiss` controls whether the dismiss button is rendered.                                                                                                      | A callback prop is used because listener introspection is not reactive or public Vue API.        |

## Architectural decision: Render hooks -> Composable state + slots

Vue also diverges intentionally from React for render-oriented hooks that mix behavior with a render callback.

### Rule

- If a React hook is headless/data-oriented, mirror it as a normal Vue composable with near-identical semantics.
- If a React hook exists primarily to bridge stateful behavior into rendering, translate it into:
  - a Vue composable that owns the behavior/state machine
  - slot/template rendering at the chat/component boundary

This preserves semantic parity with React while avoiding a Vue API that requires userland render functions or TSX for common usage.

### Examples

- Keep as composables: `useAgent`, `useAgentContext`, `useFrontendTool`, `useHumanInTheLoop`, `useSuggestions`, `useConfigureSuggestions`, `useThreads`.
- Translate with this recipe: `useInterrupt`.
- `useRenderTool`, `useDefaultRenderTool`, and `useComponent` are supported in Vue as secondary programmatic APIs; keep slots as the primary customization surface.

### Design constraints

1. The composable owns subscription, filtering, preprocessing, pending state, and imperative actions such as resume/resolve.
2. In-chat presentation should be expressed through named/scoped slots on Vue chat components.
3. External/manual placement may expose reactive state or renderable refs from the composable when needed.
4. Do not require Vue consumers to write `h(...)` render functions or TSX for the primary usage path.
5. Keep divergence minimal and explicit: runtime semantics should still match React.

## Architectural decision: MCP Apps host -> shared framework-agnostic package

`MCPAppsActivityRenderer` no longer implements the app<->host protocol. Vue
consumes `@copilotkit/mcp-apps-renderer` - the same package react-core and
Angular use - so the renderer is a thin adapter: it owns the iframe
(create/mount/size/remove) and wires session hooks to Vue refs, while
`bindMcpApp` owns the protocol.

### Rule

- The hand-rolled JSON-RPC router, sandbox HTML builder, request queue and
  `PROTOCOL_VERSION` literal are deleted, not re-implemented per frontend.
- The bridge-free `/activity` entry is re-exported for activity registration;
  the bridge itself loads through a dynamic `import()` so a non-MCP app does not
  pay for it. Both the root entry and its subpaths stay `external` in
  `vite.config.ts` so that lazy boundary survives the build.
- Session, iframe and fetched resource are held in `shallowRef` (Vue reactivity
  boundary: they cross into the widget and proxies are not clone-safe).
- The bind watcher takes the container element as a source: an `immediate`
  watcher runs before the template ref is populated.
- Host-side MCP Apps options travel the same way as React's `mcpApps` prop:
  `<CopilotKitProvider :mcp-apps>` (type `MCPAppsOptions`, the shape of
  Angular's `provideMCPApps()`) is provided through the CopilotKit injection
  key and handed to `bindMcpApp({ options })`.
- The widget surface is a native `<dialog>` opened through the shared
  `ɵshowDialogForMode`: inline in normal flow, fullscreen in the browser top
  layer. The iframe stays inside it across mode changes, so a toggle never
  reloads the widget. The host-initiated exit (close button, Escape) goes
  through `session.setDisplayMode("inline")`, never through local state alone.

### Observable behavior changes vs the previous Vue host

1. Protocol version moves from the hardcoded `2025-06-18` to the ext-apps
   negotiated version; the host returns its own version rather than echoing the
   widget's.
2. `ui/initialize` is validated against the spec schema by the bridge, so a
   widget omitting required fields (e.g. `appCapabilities`) now fails initialize
   instead of receiving a lenient hand-rolled response.
3. `ui/open-link` follows one policy shared by all three frontends: a scheme
   denylist (`javascript:`, `data:`, `vbscript:`, `blob:`, `file:`) that keeps
   custom-scheme deep links working, plus two guarantees Vue did not have -
   embedded credentials refused, and `/path` style relative links resolved.
4. `ui/message` gains the `_meta.copilotkit` extension channel (top-level
   `role`/`followUp` still honored) and the issue #5819 thread-capture guard.
5. Tool input/result are pushed by the session itself for activities that live in
   the agent's message store, keyed on the activity `messageId`; the adapter only
   forwards content for activities rendered from an external messages list.
6. The iframe is created up front and kept across tool input/result updates: it is
   recreated only when the widget identity (`resourceUri`/`serverHash`/
   `serverId`), the agent, the host or the message id changes.
7. Queue guarantees are shared rather than local: a 30s busy-agent timeout, and
   teardown cancels the requests this widget owns instead of every request on its
   thread. Only _waiting_ work is cancelled - `runAgent` exposes no abort.
8. Content rejected by the schema is reported as RECOVERABLE (`onContentError`)
   and cleared when valid content resumes, distinct from a fatal session error.

## Architectural decision: Native generative UI

`@copilotkit/vue/v2/generative-ui` is the Vue framework layer of native
generative UI. The engine is framework-free, and React, Angular and Vue share it:

- `@copilotkit/core/generative-ui`: the surface manager, the dispatcher, the
  function-call runner, the markdown source, the envelope and the debug source.
- `@copilotkit/shared/generative-ui`: the catalog builder, `child` and
  `childList`, the standard declarations, the tokens, the theme and the checks.

Vue adds the same layer that `packages/angular/src/generative-ui` adds for
Angular: `useGenerativeUIRoot`, `SurfaceView`, the error boundaries, the chat
wiring and the standard components as Vue SFCs.

### Prop mapping

| Catalog key                 | React                        | Vue                                                               |
| --------------------------- | ---------------------------- | ----------------------------------------------------------------- |
| Data props                  | Props                        | Vue props, declared explicitly                                    |
| Writable props (`writable`) | `value` prop plus `setValue` | `value` prop plus an `update:value` emit (`defineModel("value")`) |
| Events                      | Function props               | Function props with the same names, which the component awaits    |
| `slots`, `child` and lists  | React nodes in props         | Vue named slots. A `childList` slot returns one VNode per child   |
| A child inside a data prop  | `ReactNode`                  | `VNode`                                                           |

- A component declares its data props explicitly. The SFC compiler cannot
  resolve `GenerativeUIComponentProps` inside `defineProps`.
- A `defineComponent` or SFC that types its props from `typeof ui` while it is
  a component of that `ui` is a circular type. A function component can do it,
  as in React. An override can type itself from the base UI.
- Events stay props, not emits, because the component awaits the
  `GenerativeUIInvokeResult` and checks if the event is bound (deterministic
  rule 8 above).

### Wiring

- `CopilotKitProvider` takes a `generativeUI` prop with the React config type.
  Write the binding in camelCase: `:generativeUI="{ ui }"`. Vue reads
  `:generative-ui` as `generativeUi`, so it does not bind. The existing
  `openGenerativeUI` prop has the same rule.
- `CopilotChat`, `CopilotPopup` and `CopilotSidebar` take a
  `#generative-ui-surface` scoped slot in place of React's
  `generativeUISurface` prop (slot-first rule). The slot props are
  `{ surfaceId, isStreaming, error, rejected, children }`, and `children` is
  the VNode of the surface.
- `GenerativeUISurface` takes React's `fallback` prop as its default slot.
- `errorBoundary.fallback` is a Vue component that gets
  `{ error, retry, surfaceId, componentId }`.
- `CopilotChatAssistantMessage` renders `MarkdownSurfaces` for the markdown
  transport, as React does.

### Optional libraries

- Chart and Map follow the Angular model. They are opt-in Vue plugins with their
  own entries: `GenerativeUIChart` (`/v2/generative-ui/chart`, plus
  `provideGenerativeUIChart` for one subtree) and `GenerativeUIMap`
  (`/v2/generative-ui/map`). `chart.js` and `maplibre-gl` are optional peers.
- Without a plugin, Chart shows its data as a table and Map shows its markers as
  a list. The tests use these fallbacks where React mocks the library.
- Icons follow the React model: Icon loads `lucide-vue-next` with a lazy
  `import()`. There is no icons entry.

### Type tests

`*.test-d.ts` files hold type-only assertions. Vitest does not run them.
`check-types` checks them with `tsconfig.typetests.json`.

### Intentional divergences: engine

1. `GenerativeUISurface` accepts `components` without `ui`. React types the
   pair as a union that rejects this. `defineProps` cannot express that union.
2. React's "renders the fence as code when MarkdownRenderer gets no message id"
   has no Vue case. Vue has no standalone `MarkdownRenderer`, and
   `AssistantMessage.id` is required, so `MarkdownSurfaces` always gets an id.
3. The error boundaries use `onErrorCaptured`. They also catch errors from the
   event handlers, watchers and lifecycle hooks of descendants, not only render
   errors. A thrown value that is not an `Error` becomes an `Error`, as in
   Angular.
4. Server rendering: `useManagerVersion` and the other composables subscribe in
   immediate watchers. Vue does not stop these watchers on the server, so the
   subscriptions stay on the manager and are collected with it.
5. The framework-free standard helpers (styles, URLs, chart config, map
   filters) moved from Angular to `@copilotkit/shared/generative-ui`. Vue and
   Angular import them. React keeps its own copies; moving React is a follow-up.

### Intentional divergences: standard components

1. Lightbox moves the focus to its close button when it opens, and restores the
   focus when it closes. React and Angular do not. It emits `close`.
2. Standard components make their ARIA ids with `useStandardId`. On Vue 3.5
   and later it is `useId`, so server and client ids match. On Vue 3.3 and 3.4
   it falls back to a module counter, which can differ after hydration.
3. DateTimeInput uses a `value` prop and an `update:value` emit, not
   `defineModel`. `defineModel` drops a write of the same value, and that write
   marks a bound value as the user's.
4. Vue adopts these Angular behaviors: Image tracks a failed load per `src`,
   Video goes back to its poster when `url` changes, Carousel sizes its slides
   from `visibleItems`, and Grid, GridItem and CarouselMediaItem send
   `onVisible`.
5. Markup: Modal renders only its trigger on the server and before mount, and
   its dialog gets the theme from `data-a2ui-theme`, not inline variables. Table
   renders a header section as `<thead>`, and a "number" List is `<ol start>`,
   as in React (an Angular host cannot change its tag).

## Vue-specific translation principles

- Providers:
  - use default slots by default
  - preserve React provider semantics for inheritance, precedence, and defaults
- Reactivity:
  - prefer safe, explicit reactivity over clever shortcuts
  - avoid passing Vue reactive proxies into APIs that clone/serialize unless normalized
- Hook dependencies:
  - use Vue `WatchSource`-based dependencies to mirror React deps behavior
- Tool rendering:
  - preserve wildcard, specific, and agent-scoped semantics from React
  - keep slots as the primary public customization model
  - keep raw render functions mainly for renderer-bridge glue or places where template/SFC conversion is genuinely awkward

## Discoverability and naming policy

Keep React-to-Vue mapping obvious for both implementation and tests.

1. Mirror React file names and folder locations where semantics align.
2. For integration-style parity suites, use `*.e2e.test.ts` in Vue when React uses `*.e2e.test.tsx`.
3. When Vue mechanics force a different boundary (for example hook -> slot component), keep one primary counterpart and map it explicitly in the matrix below.
4. Do not hide React feature-specific behavior inside broad generic Vue tests if React has a dedicated suite.
5. For near-100% translatable suites, preserve React `describe`/`it` wording exactly for the mirrored cases.

## Testing and alignment

- Follow an integration-first strategy using real `CopilotKitCore` behavior where practical.
- Maintain parity test coverage for:
  - providers (`CopilotKitProvider`, `CopilotChatConfigurationProvider`)
  - hooks (`useAgent`, `useAgentContext`, `useSuggestions`, `useConfigureSuggestions`, `useFrontendTool`, `useHumanInTheLoop`)
  - type helpers (`defineToolCallRenderer`)
- Keep shared test utilities for agent simulation and provider mounting to reduce drift and duplication.
- Keep Vue `src/__tests__/utils/test-helpers.ts` aligned with React helper exports for framework-agnostic factories/scenario helpers.
- Keep Vue scheduler-flush helpers (`waitForAgentRunSubscription`, `emitAgentEventAndFlush`, `completeAgentAndFlush`) as explicit additive adapters; do not hide framework flush inside parity event factories.
- In this package phase, do not add a CI parity-enforcement check for helper export drift.
- Parity requirement is semantic, not snapshot or structure identity.
- Treat React `StrictMode` identity semantics as framework-specific: Vue parity targets lifecycle behavior invariants under rerender/remount, not same-instance identity across unmount/remount.
- Keep bundling and externalization intent aligned with React package behavior.
- Keep shared dependency versions aligned with sibling packages (`core`, `react`, `angular`) unless an intentional repo-wide upgrade occurs.
- Avoid introducing dynamic type-import workarounds when a direct typed import pattern used by React is available.
- For web inspector behavior, mirror React's runtime loading strategy and use test-time mocks in Vue tests.
- For icons, import only from `src/components/icons/index.ts` and do not import from `lucide-vue-next` directly in feature components.

### Test translation policy

Before writing or editing Vue parity tests:

1. Find the primary React counterpart test file.
2. Decide whether the feature is near-100% translatable using the rule above.
3. If yes, port the matching cases with:
   - the same suite names and test names
   - the same test approach (system boundary and trigger flow)
   - comparable assertion depth
4. If not, keep the behavior coverage equivalent but use Vue-native boundaries and call out the divergence in the matrix or notes.
5. If API divergence seems necessary or likely, stop and discuss with the user before extending the Vue public surface.
6. Never mark a row `matched` when wording is mirrored but approach/depth differs materially from the React counterpart.
7. For near-100% translatable suites, do not introduce fallback test variants (for example renderer-only mounts) just to make the suite pass if React validates the behavior through chat/integration flow.
8. Failures must stay explicit: if strict parity tests fail, keep the parity approach and report the failing cases; do not weaken scope, rename tests, or switch to a shallower boundary as a workaround.
9. For strict parity/e2e suites, prefer `@testing-library/vue` query style (`screen.getBy*`, `screen.findBy*`, `waitFor`) so the Vue assertion model mirrors React Testing Library usage closely.
10. In strict parity/e2e suites, avoid Vue Test Utils `wrapper.get(...)` as the primary assertion/query style unless there is a documented blocker.
11. When a parity test harness can be written with Vue templates/SFC components, do not introduce handwritten `h(...)` render-function harnesses.
12. When Vue-specific coverage is needed in an otherwise strict parity file, keep all React-mirrored cases first (same order and wording), then place Vue-only cases in a separate trailing `describe(...)` block labeled as Vue-specific semantics.
13. Do not emulate React `StrictMode` by introducing runtime remount caches in Vue production code; validate Vue rerender/remount lifecycle invariants directly in Vue tests.

### Slot-system suite translation policy

React slot-system suites need a separate rule from near-100% translatable suites.

#### Fixed architectural decision

- Vue stays slot-first for UI customization surfaces.
- Do not add React-style string/object/component override props to Vue components just to port React slot tests literally.
- Do not add nested prop-drill customization APIs to mirror React slot trees.
- Do not add React-style activity renderer registration props where Vue already uses named/scoped slots.

#### Translation goal

For React slot/customization suites, the parity target is:

- same feature coverage
- same behavioral intent
- same discoverability through dedicated counterpart files
- obvious React-to-Vue case mapping
- Vue-native slot/emits/callback mechanics

It is not:

- literal API-shape parity
- fake React-style override props in Vue tests

#### Required rules for slot-suite ports

1. Keep a dedicated Vue counterpart file when React has a dedicated slot/customization suite.
2. Keep the React counterpart obvious through matching file names, top-level suite titles, and case ordering.
3. Translate each React case by feature, not by API shape:
   - React prop/class override case -> Vue named/scoped slot case for the same visible surface
   - React callback/onClick plumbing case -> Vue slot payload callback or emit case for the same interaction
   - React precedence/fallback case -> Vue slot precedence/fallback case at the equivalent boundary
4. Preserve one React case -> one Vue case whenever practical. Do not collapse multiple React cases into one broad Vue test.
5. Keep React `describe`/`it` wording when it remains honest at the Vue slot boundary.
6. If wording must change because the React name is API-shape-specific, change it minimally and keep the same order so side-by-side mapping stays obvious.
7. Add a short mapping comment only when the React -> Vue translation would not be obvious from structure alone.
8. Do not mark a slot-suite row `matched` if the Vue file is broader, shallower, or validates a different feature than the React counterpart, even if the file names align.

#### Practical translation recipe

Use this default recipe for slot-only Vue counterparts:

1. Start from the React dedicated suite.
2. Keep the same file name in Vue where practical (`*.slots.e2e.test.ts`).
3. Keep the same top-level `describe(...)`.
4. Port cases in the same order.
5. Replace React override-prop setup with Vue slot setup for the same customization surface.
6. Keep assertions focused on the same user-visible outcome or interaction contract.
7. Record the mapping in the matrix/backlog if the file is still partial.

## Test script parity

Vue package scripts should mirror React command surface for tests:

- `test`
- `test:watch`
- `test:coverage`
- `test:ui`

This phase does not enforce coverage thresholds.

## Parity workflow and completion criteria

When React parity work is ported:

1. Identify the impacted React implementation and tests.
2. Apply the translation rules and constraints in this document.
3. Update the Vue implementation inside `packages/vue/src/**`.
4. Add or update equivalent Vue tests with parity-friendly discoverability.
5. Update this matrix in the same change.
6. If divergence is intentional, document it here.

For package-level parity work, all items below are required before a ported React feature is considered complete in this package:

1. API parity:
   Vue public surface is present in `packages/vue/src/**` and exports are wired through the relevant package barrels.
2. Functional parity:
   Runtime behavior and edge-case semantics match React intent, with only minimal documented divergence.
3. Test parity:
   Equivalent behavior coverage exists in Vue tests, including lifecycle and error/edge paths.
4. Code-level docs parity:
   New public hooks/composables include JSDoc on implementation with at least one usage example.
5. Package docs parity:
   Concise npm-facing Vue notes remain documented in `README.md`; long-form user documentation and reference live in shell-docs.

Executable integration follow-up for user-visible features:

1. Visual parity:
   Add or update the corresponding runnable surface in the Showcase Vue host/catalog.
2. Demo/example parity:
   Update the Showcase-owned registry/catalog inputs without duplicating coverage data in this file.

## React -> Vue Parity Matrix

Status values:

- `matched`: equivalent behavior and tests exist.
- `partial`: some behavior/tests exist, but parity depth is incomplete.
- `intentional-divergence`: API shape differs by design, behavior parity still required.
- `unmapped`: the React suite has no Vue counterpart yet. The behavior may be
  covered elsewhere (a shared package, another frontend), which the note states;
  it is still a Vue-side gap.
- `vue-only`: a Vue suite with no React counterpart. Used when Vue covers a
  contract React has not pinned down yet, so the gap is on the React side; it is
  not a licence to add Vue-specific coverage instead of mirroring React.

Current snapshot: most mapped React->Vue counterpart rows are `matched` or
`intentional-divergence`. The exceptions are tracked explicitly in the matrix.
They are in the MCP Apps area and in the generative UI area.

### APIs and render model

| React surface                                                                                                                                    | Vue counterpart                                                                    | Status                 | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `useAgent`, `useAgentContext`, `useSuggestions`, `useConfigureSuggestions`, `useFrontendTool`, `useHumanInTheLoop`, `useInterrupt`, `useThreads` | Same-named Vue composables in `src/hooks`                                          | matched                | Headless/data-oriented parity model. `useAgent` resolves agent IDs with prop -> chat configuration -> default precedence and delegates subscription, throttle, and subscriber error-guarding to `CopilotKitCore.subscribeToAgentWithOptions` (shared core API) — matching React: `onMessagesChanged` and `onStateChanged` share a single leading+trailing throttle window, and `onRunInitialized` / `onRunFinalized` / `onRunFailed` / `onRunErrorEvent` always fire immediately. |
| `renderToolCalls` / `useRenderToolCall`                                                                                                          | `#tool-call-<toolName>` and `#tool-call` slots                                     | intentional-divergence | Slot translation, behavior parity required. Consumer slots remain reactive outside the memo boundary; only the registered fallback renderer is memoized, matching React's renderer-level optimization boundary.                                                                                                                                                                                                                                                                   |
| `renderActivityMessages` / `useRenderActivityMessage`                                                                                            | `#activity-<type>` and `#activity-message` slots                                   | intentional-divergence | Slot translation, behavior parity required.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `renderCustomMessages` / `useRenderCustomMessages`                                                                                               | `#message-before` and `#message-after` slots, plus provider `renderCustomMessages` | intentional-divergence | Slots remain primary; provider registration is the approved secondary parity surface for ordered/agent-scoped custom message renderers.                                                                                                                                                                                                                                                                                                                                           |
| `useRenderTool`, `useDefaultRenderTool`, `useComponent`                                                                                          | Same-named Vue composables in `src/hooks`                                          | matched                | Secondary programmatic APIs now exist with dedicated parity tests, including SFC/component renderer support and React-matching `toolCallId` threading through render-tool prop unions and `CopilotChatToolCallsView` core render props; slots remain the primary customization surface.                                                                                                                                                                                           |
| `createGenerativeUI`, `child`, `childList` (`/v2/generative-ui`)                                                                                 | Same names from `@copilotkit/vue/v2/generative-ui`                                 | intentional-divergence | Same catalog builder. Generated components get the Vue prop mapping: explicit props, `update:x` emits, named slots. See "Architectural decision: Native generative UI".                                                                                                                                                                                                                                                                                                           |
| `CopilotKitProvider` `generativeUI` prop                                                                                                         | `CopilotKitProvider` `generativeUI` prop                                           | matched                | Same config type. Bind it in camelCase (`:generativeUI`).                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `CopilotChat` / `CopilotPopup` / `CopilotSidebar` `generativeUISurface` prop                                                                     | `#generative-ui-surface` scoped slot                                               | intentional-divergence | Slot-first rule. Slot props: `{ surfaceId, isStreaming, error, rejected, children }`.                                                                                                                                                                                                                                                                                                                                                                                             |
| `GenerativeUISurface`                                                                                                                            | `GenerativeUISurface`                                                              | intentional-divergence | `fallback` is the default slot. `components` without `ui` is not a type error.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `useGenerativeUIState`, `useGenerativeUIFunction`, `useGenerativeUIRuntime`, `useGenerativeUIAccessibility`                                      | Same-named Vue composables                                                         | matched                | `useGenerativeUIState` follows a ref value. The handler and the state key unregister when the effect scope is disposed.                                                                                                                                                                                                                                                                                                                                                           |
| `MarkdownSurfaces`, `DefaultGenerativeUIChatCard`                                                                                                | Same-named Vue components                                                          | matched                | `CopilotChatAssistantMessage` renders `MarkdownSurfaces` for the markdown transport.                                                                                                                                                                                                                                                                                                                                                                                              |
| `standardUI`, `exportA2UICatalog`, `GenerativeUIError`                                                                                           | Same names                                                                         | matched                | `standardUI` passes React's catalog fixture. `exportA2UICatalog` and `GenerativeUIError` are re-exported from shared.                                                                                                                                                                                                                                                                                                                                                             |
| `errorBoundary.fallback` render function                                                                                                         | `errorBoundary.fallback` Vue component                                             | intentional-divergence | The component gets `{ error, retry, surfaceId, componentId }`.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Standard Chart (recharts) and Map (maplibre-gl)                                                                                                  | `GenerativeUIChart` (`/chart`) and `GenerativeUIMap` (`/map`) plugins              | intentional-divergence | Angular model: opt-in plugins over optional peers (`chart.js`, `maplibre-gl`), with a table and a list as fallbacks.                                                                                                                                                                                                                                                                                                                                                              |

### Providers

| React test/feature anchor                              | Vue counterpart                                       | Status  | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------ | ----------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CopilotKitProvider.sandboxReplay.test.tsx`            | `CopilotKitProvider.sandboxReplay.test.ts`            | matched | Real provider registration and core restore path: original sandbox results, pending approval gating, saved completions, and ordinary-handler safety.                                                                                                                                                                                                                                                                                                                 |
| `CopilotKitProvider.test.tsx`                          | `CopilotKitProvider.test.ts`                          | matched | Core provider behavior, including the development-only Inspector default, production and SSR guards, hydration-safe post-mount activation, legacy `showDevConsole` isolation, client-only loading, and pre-connection core binding.                                                                                                                                                                                                                                  |
| `CopilotKitProvider.wildcard.test.tsx`                 | `CopilotKitProvider.wildcard.test.ts`                 | matched | Wildcard behavior parity.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `CopilotChatConfigurationProvider.test.tsx`            | `CopilotChatConfigurationProvider.test.ts`            | matched | Configuration provider parity.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `CopilotKitProvider.onError.test.tsx`                  | `CopilotKitProvider.onError.test.ts`                  | matched | Dedicated Vue on-error parity suite.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `CopilotKitProvider.stability.test.tsx`                | `CopilotKitProvider.stability.test.ts`                | matched | Strict counterpart matches provider stability behavior and runtimeUrl setter timing semantics; Vue remount lifecycle invariants are covered explicitly, while literal React StrictMode remount identity is treated as framework-specific.                                                                                                                                                                                                                            |
| `CopilotKitProvider.renderCustomMessages.e2e.test.tsx` | `CopilotKitProvider.renderCustomMessages.e2e.test.ts` | matched | Dedicated strict counterpart uses provider `renderCustomMessages` with React-matching case names and ordering/scoping semantics, with a trailing Vue-specific slot-precedence check.                                                                                                                                                                                                                                                                                 |
| React `CopilotKitProvider.tsx` `debug` prop            | `CopilotKitProvider.debug.test.ts`                    | matched | Vue `CopilotKitProvider` exposes `debug?: DebugConfig` parity with React. Dedicated Vue suite covers initial constructor threading, runtime `setDebug(...)` sync on prop changes, core-instance stability, clearing behavior, and regression safety for neighboring runtime-config prop sync.                                                                                                                                                                        |
| `CopilotKitProvider.license.test.tsx`                  | `CopilotKitProvider.license.test.ts`                  | matched | Dedicated strict counterpart for the `P1` license-banner parity package. Mirrors React case wording 1:1 across the five server-driven banner states (`none` shows "Powered by CopilotKit", `expired` shows the expired banner, `invalid` shows the invalid banner, `valid` shows no banner, missing `licenseStatus` shows no banner). Vue mocks `globalThis.fetch` via `vi.stubGlobal("fetch", ...)` in lockstep with React's `globalThis.fetch =` assignment style. |
| `CopilotKitInspector.notificationContext.test.tsx`     | `CopilotKitInspector.notificationContext.test.ts`     | matched | Both pass the framework and SDK version to the development-only Inspector.                                                                                                                                                                                                                                                                                                                                                                                           |

### Chat/component integration

A2UI routing parity: React and Vue share the `groups by the nested surface id, not a top-level one` regression. Both render a data-bound surface with conflicting routing metadata, strip only the top-level ID before strict v0.9 processing, and retain the nested ID.

| React test anchor                                                                                  | Vue counterpart                                   | Status   | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CopilotChat.e2e.test.tsx`                                                                         | `CopilotChat.e2e.test.ts` + `CopilotChat.test.ts` | matched  | Full strict counterpart exists with React-matching suite/case wording and now passes on Vue chat-flow boundaries.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `CopilotChatPropsRerender.e2e.test.tsx`                                                            | `CopilotChatPropsRerender.e2e.test.ts`            | matched  | Dedicated strict counterpart now covers FOR-75 rerender stability parity through Vue slot analogues (`messageView` + `labels` inline-object regressions) with deterministic render-count assertions.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `copilot-chat-throttle.test.tsx`                                                                   | `copilot-chat-throttle.test.ts`                   | matched  | Dedicated strict counterpart verifies `CopilotChat` throttle forwarding and `CopilotSidebarProps`/`CopilotPopupProps` throttle inheritance parity.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `CopilotChat.attachments.test.tsx`                                                                 | `CopilotChat.attachments.test.ts`                 | matched  | Dedicated strict counterpart mirrors React `onUploadFailed` coverage (`invalid-type`, `file-too-large`, `upload-failed`, multi-reject, and valid-file no-failure), validates Vue attachment drop flow through `CopilotChat`, and now asserts stable attachment action identities across input-only rerenders. Attachment public-surface closure is complete via exported `CopilotChatAttachmentQueue` / `CopilotChatAttachmentRenderer` plus `Attachment` / `AttachmentsConfig` / `AttachmentModality` type exports.                                                                                                                                  |
| `CopilotChat.onError.test.tsx`                                                                     | `CopilotChat.onError.test.ts`                     | matched  | Dedicated strict counterpart exists with React-matching suite and case wording.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `CopilotChat.slots.e2e.test.tsx`                                                                   | `CopilotChat.slots.e2e.test.ts`                   | matched  | Dedicated slot forwarding and override suite.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `CopilotChatActivityRendering.e2e.test.tsx`                                                        | `CopilotChatActivityRendering.e2e.test.ts`        | matched  | Suite/case titles and approach now match React, including the agent handed to activity renderers (now the registry agent with the thread pinned onto it, since thread cloning was removed), both `MockReconnectableAgent` durable-compaction restoration cases (`a2ui-surface` and `open-generative-ui`), and the `IntelligenceAgent /connect` gateway-replay restoration case (`restores a completed A2UI surface from IntelligenceAgent /connect gateway replay`) ported on `N3` with colocated Phoenix mock infrastructure (`MockPhoenixPush` / `MockPhoenixChannel` / `MockPhoenixSocket` / `mockPhoenixSockets` / `triggerJoin` / `serverPush`). |
| `CopilotChatAssistantMessage.slots.e2e.test.tsx`                                                   | `CopilotChatAssistantMessage.slots.e2e.test.ts`   | matched  | Dedicated strict slot counterpart now mirrors React section/case structure (`26` cases) using Vue slot translation boundaries.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `CopilotChatAssistantMessage.test.tsx`                                                             | `CopilotChatAssistantMessage.test.ts`             | matched  | Dedicated strict counterpart now mirrors the React unit suite structure/case wording (`32` mirrored cases) using Vue slot translation, including a `#layout` counterpart for children-render-prop coverage; Vue-only checks are isolated in a trailing block.                                                                                                                                                                                                                                                                                                                                                                                         |
| `CopilotChatAssistantMessage.thumbs.test.tsx`                                                      | `CopilotChatAssistantMessage.thumbs.test.ts`      | matched  | Dedicated strict counterpart for the React `#3457` thumbs callback payload fix. Asserts `@thumbs-up` / `@thumbs-down` emit the full `AssistantMessage` payload (id/role/content) and not an event-shaped object (no `nativeEvent`, `target`, or `currentTarget`).                                                                                                                                                                                                                                                                                                                                                                                     |
| `CopilotChatInput.slots.e2e.test.tsx`                                                              | `CopilotChatInput.slots.e2e.test.ts`              | matched  | Dedicated strict slot counterpart now mirrors the full React matrix (`48` cases) with Vue slot-first translation and React-matching section/case wording.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `CopilotChatInput.test.tsx`                                                                        | `CopilotChatInput.test.ts`                        | matched  | Dedicated strict counterpart mirrors the React suite/case structure and depth, including slash-command behavior plus the trailing container-dimension cache block (resize invalidation, warm-cache keystrokes, and fallback paths). Now also includes an "IME composition parity" block mirroring the React `#3318` guard (no-submit on Enter during composition, `isComposing: true` suppression, `keyCode === 229` suppression, and `compositionend`-then-submit) and the React `#3593` controlled-input clear-notification regressions that assert `update:modelValue("")` is emitted after button-click and Enter-key submits in controlled mode. |
| `CopilotChatSuggestionView.slots.e2e.test.tsx`                                                     | `CopilotChatSuggestionView.slots.e2e.test.ts`     | matched  | Dedicated strict counterpart mirrors the React section/case structure across container/suggestion slots, children-render-function drill-down, and loading-state scenarios using Vue slot translation.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `CopilotChatToolRendering.e2e.test.tsx`                                                            | `CopilotChatToolRendering.e2e.test.ts`            | matched  | Dedicated tool rendering/status suite.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `CopilotChatToolRerenders.e2e.test.tsx`                                                            | `CopilotChatToolRerenders.e2e.test.ts`            | matched  | Strict chat-flow parity rewrite is complete and now passes with React-matching rerender-prevention semantics.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MCPAppsActivityRenderer.e2e.test.tsx`                                                             | `MCPAppsActivityRenderer.e2e.test.ts`             | matched  | Strict counterpart now passes with React-matching MCP activity flow coverage (request/loading/error/content and metadata scenarios).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `MCPAppsUiMessage.e2e.test.tsx`                                                                    | `MCPAppsUiMessage.e2e.test.ts`                    | partial  | Mirrors `ui/message` continuation semantics (`followUp` default/override behavior plus add-message assertions), but not React's `_meta.copilotkit` extension-channel case nor its thread-change follow-up guard. Marked `partial` per rule 8 rather than left `matched`.                                                                                                                                                                                                                                                                                                                                                                              |
| `MCPAppsUpdateModelContext.e2e.test.tsx`                                                           | `MCPAppsUpdateModelContext.e2e.test.ts`           | matched  | Mirrors every React case through the Vue chat: the update refused and kept out of the next run without `mcpApps.modelContext`, `updateModelContext` announced at initialize, the latest state sent with the next user message without a message or a run of its own, carried into a `ui/message` follow-up that waited in the queue while the widget was removed, an image block refused with the previous state kept, and an update refused once the shared agent moved to another conversation.                                                                                                                                                     |
| `MCPAppsActivityRendererSeed.test.tsx`                                                             | `MCPAppsActivityRendererSeed.test.ts`             | matched  | Mirrors the self-subscription wiring: `messageId` is handed to `bindMcpApp`, and an activity absent from the agent store is seeded via `syncContent` right after binding (props that never change afterwards).                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `MCPAppsProxy.e2e.test.tsx`                                                                        | _(missing)_                                       | unmapped | `ui/initialize` negotiation, proxy error codes and the open-link policy are proven at the shared-package level and in Angular, not yet through the Vue adapter.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `MCPAppsRequestDisplayMode.e2e.test.tsx`                                                           | `MCPAppsDisplayMode.e2e.test.ts`                  | matched  | Mirrors every React display-mode case through the Vue adapter: grant with the applied mode in the reply, `pip` kept at the current mode, the current-mode answer for an unavailable request, refusal of an undeclared mode and grant of a declared one, the widget-initiated fullscreen-then-inline round trip with its two `host-context-changed` notifications, `displayMode`/`availableDisplayModes` at initialize, the exit button (with focus on it) and Escape (dialog `cancel`) returning inline and notifying the widget, `containerDimensions` plus the iframe filling the top-layer `<dialog>`, and the page scroll lock.                   |
| _(no React counterpart yet)_                                                                       | `MCPAppsActivityRendererContentError.test.ts`     | vue-only | Vue-first coverage of the recoverable-content contract: a rejected activity update shows an error that DISAPPEARS once valid content resumes, while a fatal session error stays. React wires the same `onContentError` hook but has no DOM counterpart yet.                                                                                                                                                                                                                                                                                                                                                                                           |
| `A2UIMessageRenderer.test.tsx`                                                                     | `A2UIMessageRenderer.test.ts`                     | matched  | Dedicated strict counterpart mirrors the React A2UI rendering matrix (surface render, same-surface in-place update via `updateComponents` text flip, multi-surface independence) using the real `@copilotkit/a2ui-renderer` bridge, and asserts strict default-loading parity with React's `DefaultA2UILoading` (animated dot + `"Generating UI..."` label + three shimmer bars at 80% / 60% / 40% widths with staggered `cpk-a2ui-pulse` opacity animation and inline `@keyframes`). Custom `loadingComponent` override contract stays unchanged; nested-ID routing parity is covered.                                                               |
| `unknown-component.test.tsx` (`@copilotkit/a2ui-renderer`)                                         | `A2UIUnknownComponent.test.ts`                    | matched  | Both render a surface whose middle child names an unregistered type: in production nothing is rendered for it and its siblings are adjacent; in development the `Unknown component: <type>` diagnostic sits between them. Both also cover a page with no `process` global, treated as production.                                                                                                                                                                                                                                                 |
| `OpenGenerativeUIRenderer.test.tsx`                                                                | `OpenGenerativeUIRenderer.test.ts`                | matched  | Dedicated strict counterpart mirrors the full React OpenGenerativeUI matrix — placeholder, final/preview sandbox creation, HTML wrapping/joining, `jsFunctions` and `jsExpressions` execution, recreation on html/function changes, `localApi` handler-identity (e.g. `localApi.addToCart.toBe(handler)`) and multi-handler identity, plus the progressive streaming matrix (chunk-arrival preview, throttled updates, preview→final handoff, `cssComplete` gating, non-meaningful body suppression, fast-path skip).                                                                                                                                 |
| `CopilotChatMessageView.slots.e2e.test.tsx`                                                        | `CopilotChatMessageView.slots.e2e.test.ts`        | matched  | Dedicated slot precedence/fallback suite.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `CopilotChatMessageView.test.tsx`                                                                  | `CopilotChatMessageView.test.ts`                  | matched  | Dedicated strict counterpart mirrors the React file shape and wording, including activity rendering and duplicate-id deduplication behavior.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `CopilotChatUserMessage.slots.e2e.test.tsx`                                                        | `CopilotChatUserMessage.slots.e2e.test.ts`        | matched  | Dedicated strict slot counterpart now mirrors React section/case structure (`26` cases) using Vue slot composition for API-shape differences.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `CopilotChatView.onClick.e2e.test.tsx`                                                             | `CopilotChatView.onClick.e2e.test.ts`             | matched  | Dedicated strict counterpart now mirrors React section/case structure and behavior boundaries (`29` cases), translated through Vue slots where API shape differs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `CopilotChatView.slots.e2e.test.tsx`                                                               | `CopilotChatView.slots.e2e.test.ts`               | matched  | Dedicated strict counterpart now mirrors React section/case structure and slot-system matrix (`43` cases), with Vue slot-first translation while preserving behavioral assertions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `CopilotChatView.pinToSend.test.tsx`                                                               | `CopilotChatView.pinToSend.test.ts`               | matched  | Dedicated strict counterpart for the `pin-to-send` mode parity package (`N2`). Mirrors React case wording 1:1 across `pin-to-send` / `pin-to-bottom` / `none` / boolean back-compat, validating the `data-pin-to-send-spacer` element only renders for `autoScroll === "pin-to-send"`. Trailing Vue-specific block proves `LastUserMessageContext` reactivity (`provide(LastUserMessageKey, ref(...))`) drives `usePinToSend` updates the same way `<Provider value={...}>` rerender does in React.                                                                                                                                                   |
| `CopilotChatView.inputOverlay.test.tsx`                                                            | `CopilotChatView.inputOverlay.test.ts`            | matched  | Dedicated strict counterpart for the `N2` input-overlay parity package. Mirrors React case wording 1:1 across overlay positioning, attachment-queue DOM order above the input, welcome-screen exclusion, and the `paddingBottom = inputContainerHeight + 32` formula. Vue swaps a few React-only testids (`copilot-send-button` → `copilot-chat-input-send`, `copilot-attachment-queue` → `copilot-chat-attachment-queue`) where the React testid does not exist on Vue components.                                                                                                                                                                   |
| `normalize-auto-scroll.test.ts`                                                                    | `normalize-auto-scroll.test.ts`                   | matched  | Dedicated strict counterpart for the `N2` `AutoScrollMode` helper. Mirrors React case wording 1:1 across all 7 cases (default, boolean back-compat, string passthrough, unknown-string fallback).                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| React `CopilotChatInput.tsx` `bottomAnchored` prop + `CopilotChatView.tsx` main-overlay forwarding | `CopilotChatInput.bottomAnchored.test.ts`         | matched  | Dedicated Vue counterpart for the `P1` license-banner offset contract (no React test counterpart exists at this granularity, so the file documents the Vue-side contract directly). Verifies `padding-bottom: var(--copilotkit-license-banner-offset, 0px)` is applied on the `[data-testid="copilot-chat-input-container"]` when `positioning="absolute"`, when `bottomAnchored=true` with `positioning="static"`, and is **not** applied for the welcome-screen static input. Also asserts `CopilotChatView`'s main run-state input forwards `bottomAnchored=true`.                                                                                 |
| React `CopilotChat.tsx` / `CopilotSidebar.tsx` / `CopilotPopup.tsx` inline feature-warning surface | `CopilotChat.licenseWarning.test.ts`              | matched  | Dedicated Vue counterpart for the `P1` inline license-warning parity surface. Mirrors React's `InlineFeatureWarning featureName="Chat"` / `"Sidebar"` / `"Popup"` rendering and `console.warn('[CopilotKit] Warning: "<feature>" feature is not licensed. Visit copilotkit.ai/pricing')` semantics. The default permissive `createLicenseContextValue(null)` path renders no warning; an explicit gated `LicenseContextKey` provided **inside** `CopilotKitProvider` (which itself re-`provide`s the permissive default) renders the inline warning + emits the matching console warning.                                                             |
| `CopilotModalHeader.slots.e2e.test.tsx`                                                            | `CopilotModalHeader.slots.e2e.test.ts`            | matched  | Dedicated strict counterpart now mirrors React section/case structure (`24` cases) via Vue slot translation, including layout/drill-down and mixed integration scenarios.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `CopilotPopupView.slots.e2e.test.tsx`                                                              | `CopilotPopupView.slots.e2e.test.ts`              | matched  | Dedicated strict counterpart now mirrors the full React section/case structure (`31` cases) across header slots, inherited chat-view slots, popup-specific props, integration, and toggle-button matrix. `CopilotPopupView` and `CopilotPopup` now forward every chat-view slot, including message-level slots such as `assistant-message` and `tool-call-<name>`.                                                                                                                                                                                                                                                                                    |
| `CopilotSidebarView.slots.e2e.test.tsx`                                                            | `CopilotSidebarView.slots.e2e.test.ts`            | matched  | Dedicated strict counterpart now mirrors the full React section/case structure (`25` cases) across header slots, inherited chat-view slots, width/mixed customization, integration, and toggle-button matrix. `CopilotSidebarView` and `CopilotSidebar` now forward every chat-view slot, including message-level slots such as `assistant-message` and `tool-call-<name>`.                                                                                                                                                                                                                                                                           |

### Hooks and integration depth

| React test anchor                        | Vue counterpart                                                                 | Status  | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `use-agent-context.test.tsx`             | `use-agent-context.test.ts`                                                     | matched | Base parity exists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `use-agent.e2e.test.tsx`                 | `use-agent.e2e.test.ts` (+ `use-agent.test.ts`)                                 | matched | Dedicated strict e2e counterpart exists and passes with React-matching case wording and behavior boundaries.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `use-agent-throttle.test.tsx`            | `use-agent-throttle.test.ts`                                                    | matched | Dedicated strict counterpart now mirrors the full React throttle/scheduling matrix, including unthrottled immediate message updates, state/run-status microtask batching, trailing-edge timing semantics, cleanup cases, and provider `defaultThrottleMs` coverage. Post-shared-core alignment it also covers: `onStateChanged` throttled in the same shared window as `onMessagesChanged`, `OnStateChanged`-only subscriptions firing on the leading edge, invalid `throttleMs` warnings sourced from `CopilotKitCore.subscribeToAgentWithOptions`, and `onRunErrorEvent` bypassing the shared window.                                                                                                                                                                                                                                                                                                                                                                          |
| `use-agent-context-timing.e2e.test.tsx`  | `use-agent-context-timing.e2e.test.ts`                                          | matched | Dedicated strict counterpart exists and now passes with React-matching follow-up context behavior (`{"spicy":false}` on the second run).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `use-agent-error-state.test.tsx`         | `use-agent-error-state.test.ts`                                                 | matched | Dedicated strict counterpart now matches React error-state behavior by returning a provisional runtime agent instead of throwing when runtime sync fails.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `use-agent-stability.test.tsx`           | `use-agent-stability.test.ts`                                                   | matched | Dedicated strict counterpart now matches React provisional-agent caching semantics across Disconnected->Connecting->Connected transitions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `threadid-propagation.contract.test.tsx` | `use-agent-thread-pinning.test.ts`                                              | matched | Thread cloning was removed from both frameworks. The Vue counterpart covers the replacement contract: one shared instance per agentId (never a copy), chat-configuration thread pinning gated on `hasExplicitThreadId`, and the all-or-nothing `agentId`/`runtimeAgentId`/`threadId` guards.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `use-attachments.test.tsx`               | `use-attachments.test.ts`                                                       | matched | Dedicated strict counterpart validates stable attachment action identities across rerenders/config identity changes, latest-config reads without stale closures, and empty-queue `consumeAttachments()` no-op semantics. Vue-specific trailing coverage verifies uploaded attachment sources remain non-reactive and `structuredClone`-safe before and after `consumeAttachments()`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `use-configure-suggestions.e2e.test.tsx` | `use-configure-suggestions.e2e.test.ts` (+ `use-configure-suggestions.test.ts`) | matched | Dedicated strict e2e counterpart exists and now passes the full React-mirrored suite, including deferred reload behavior during in-progress runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `use-frontend-tool-available.test.tsx`   | `use-frontend-tool-available.test.ts`                                           | matched | Dedicated strict counterpart exists with React-matching suite and case wording.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `use-frontend-tool.e2e.test.tsx`         | `use-frontend-tool.e2e.test.ts` (+ `use-frontend-tool.test.ts`)                 | matched | Dedicated strict e2e counterpart exists and now passes the full React-mirrored suite, including unmount, override, and error-propagation coverage.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `use-interrupt.test.tsx`                 | `use-interrupt.test.ts`                                                         | matched | Dedicated strict counterpart includes the full React case set and naming, including thenable handler support and latest-interrupt-wins behavior.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `use-render-tool.test.tsx`               | `use-render-tool.test.ts`                                                       | matched | Dedicated Vue counterpart exists with React-matching suite/case wording and matching Standard Schema/Zod regression coverage via dedicated counterparts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `use-default-render-tool.test.tsx`       | `use-default-render-tool.test.ts`                                               | matched | Dedicated Vue counterpart exists with React-matching suite/case wording.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `use-component.test.tsx`                 | `use-component.test.ts`                                                         | matched | Dedicated Vue counterpart exists with React-matching suite/case wording and matching Standard Schema/Zod regression coverage via dedicated counterparts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `standard-schema.test.tsx`               | `standard-schema.test.ts`                                                       | matched | Dedicated Vue counterpart exists with React-matching vendor coverage (`zod`, `valibot`, `arktype`) and matching suite/case wording.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `standard-schema-types.test.tsx`         | `standard-schema-types.test.ts`                                                 | matched | Dedicated Vue counterpart exists with React-matching vendor type-inference coverage and matching suite/case wording.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `zod-regression.test.tsx`                | `zod-regression.test.ts`                                                        | matched | Dedicated Vue counterpart exists with React-matching suite/case wording and coverage boundaries.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `use-human-in-the-loop.e2e.test.tsx`     | `use-human-in-the-loop.e2e.test.ts` (+ `use-human-in-the-loop.test.ts`)         | matched | Dedicated strict counterpart passes React-mirrored HITL status, interaction, registration, attribution, abort, and reconnection coverage. Vue adds focused lifecycle assertions for already-aborted signals, one-shot abort cleanup, cleanup-before-respond, exhaustive status props, scoped renderer disposal, and preserving a pending promise across renderer unmount. The abort E2E uses the Vue harness's `CopilotKitCore.stopAgent({ agent })` path because its configured agent may be cloned; this is harness-only lifecycle glue. Vue preserves React's no-settle-on-unmount reconnect/remount behavior. With React's counterpart from CopilotKit #8267 (not yet merged), both cover an aborted request rendering as Complete with `aborted: true`, `error` and no `result`, a stopped request restored from history as aborted, and a real `respond()` staying unflagged; the provider `humanInTheLoop` prop path mirrors React's `CopilotKitProvider.hitl.e2e` cases. |
| `human-in-the-loop-abort.test.ts`        | `src/v2/lib/__tests__/human-in-the-loop-abort.test.ts`                          | matched | Unit counterpart for the abort helper; React's arrives with CopilotKit #8267 (not yet merged), under `packages/react-core/src/v2/utils/__tests__/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `use-suggestions.e2e.test.tsx`           | `use-suggestions.e2e.test.ts` (+ `use-suggestions.test.ts`)                     | matched | Dedicated strict e2e counterpart exists and passes the full mirrored React case set, including clear/reload/loading transitions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `use-threads.test.tsx`                   | `use-threads.test.ts`                                                           | matched | Dedicated strict counterpart preserves the full React case set and wording; Vue now also matches pagination naming (`hasMoreThreads`, `isFetchingMoreThreads`, `fetchMoreThreads`) and filtered public thread shape, with Vue-only reactivity coverage isolated in a trailing `Vue-specific reactive semantics` block.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `use-keyboard-height.test.tsx`           | `use-keyboard-height.test.ts`                                                   | matched | Dedicated strict counterpart mirrors the React `useKeyboardHeight` suite (Visual Viewport unavailable, open/close threshold at 150 px, resize + scroll updates, listener cleanup on unmount); Vue returns readonly refs with matching field names instead of a plain state object, and a chat-view-level integration assertion in `CopilotChatView.slots.e2e.test.ts` proves the `translateY(-keyboardHeight)` transform is forwarded through `CopilotChatView`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `inspector-thread-override.test.tsx`     | `inspector-thread-override.test.ts`                                             | matched | Dedicated integration counterparts mount a real `CopilotChat` and mirror the same eight cases: pinned-thread switching, agent filtering, restoration, consecutive Inspector requests, app-selected and new-thread exits, connect-failure rollback, and request-correlated lifecycle events.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `use-katex-styles.test.tsx`              | `use-katex-styles.test.ts`                                                      | matched | Dedicated strict counterpart mirrors the React `useKatexStyles` suite (dynamic-import success path, failure path with no throw, regression guard that `CopilotChatAssistantMessage.vue` no longer statically imports `katex/dist/katex.min.css` and now calls `useKatexStyles()`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `use-pin-to-send.test.tsx`               | `use-pin-to-send.test.ts`                                                       | matched | Dedicated strict counterpart for the `N2` `usePinToSend` parity package. Mirrors React case wording 1:1 across spacer height math (`viewportHeight - bubbleHeight - topOffset`), `scrollTo` offset (`offsetTop - topOffset`), bi-directional spacer `ResizeObserver` semantics (grows back when content below the pinned message shrinks), and rAF cleanup on unmount. Vue uses `provide(LastUserMessageKey, ref(...))` instead of `LastUserMessageContext.Provider`, and reuses the same jsdom rAF + height-mock harness as React.                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### Generative UI

React anchors are in `packages/react-core/src/v2/generative-ui/`. Angular anchors
are in `packages/angular/src/generative-ui/lib/`. Vue paths are relative to
`src/v2/generative-ui/`. Where Angular has the only counterpart (most standard
components), Vue ports Angular's spec cases.

Engine, chat and wiring:

| React or Angular anchor                                                                            | Vue counterpart                                 | Status                 | Notes                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| React `__tests__/catalog.test.tsx`                                                                 | `__tests__/catalog.test.ts`                     | matched                | Same cases. "replaces the React component ..." reads "replaces the Vue component ...". A trailing Vue-specific block covers child references.                      |
| React `__tests__/child-refs.test.tsx`                                                              | `__tests__/child-refs.test.ts`                  | matched                | "renders Tabs from typed child references" is the "standard Tabs" case of `standard/layout/__tests__/layout-parity.test.ts`.                                       |
| React `__tests__/dynamic-values.test.tsx`                                                          | `__tests__/dynamic-values.test.ts`              | matched                | Same 23 cases.                                                                                                                                                     |
| React `__tests__/generative-ui-surface.test.tsx` (+ the fallback case of `__tests__/ssr.test.tsx`) | `__tests__/generative-ui-surface.test.ts`       | intentional-divergence | Same cases. `fallback` is the default slot. The server case runs `useGenerativeUIRoot` in place of the provider. Vue-specific trailing block.                      |
| React `__tests__/generative-ui.integration.test.tsx`                                               | `__tests__/provider-wiring.e2e.test.ts`         | intentional-divergence | Same 8 cases through the real provider and `CopilotChat`. React's `generativeUISurface` prop is the `#generative-ui-surface` slot. Vue-specific trailing block.    |
| React `__tests__/surface-view.test.tsx`                                                            | `__tests__/surface-view.test.ts`                | matched                | Same cases. The two `useGenerativeUIState` cases are in `__tests__/hooks.test.ts`. Vue-specific block: `defineModel`, named slots, theme stylesheet.               |
| React `__tests__/surface-view.test.tsx` (`useGenerativeUIState` cases)                             | `__tests__/hooks.test.ts`                       | matched                | The two React cases, then Vue-specific blocks for `useGenerativeUIFunction`, `useManagerVersion` and `useGenerativeUIAccessibility`. React has no suite for these. |
| _(React boundaries, no suite of their own)_                                                        | `__tests__/boundaries.test.ts`                  | vue-only               | The `onErrorCaptured` boundaries: default fallback with Retry, host fallback props, non-`Error` values, setup errors, fallback errors.                             |
| React `__tests__/use-generative-ui-root.test.tsx`                                                  | `__tests__/use-generative-ui-root.test.ts`      | matched                | Same 21 cases. Vue-specific block for a new theme, transport or `ui`.                                                                                              |
| React `__tests__/standard-schema.test.tsx`                                                         | `__tests__/standard-schema.test.ts`             | matched                | Same 6 cases.                                                                                                                                                      |
| React `__tests__/ssr.test.tsx`                                                                     | `__tests__/ssr.test.ts`                         | matched                | The surface case. The fallback case is in `__tests__/generative-ui-surface.test.ts`.                                                                               |
| React `__tests__/markdown-context.test.ts`                                                         | `__tests__/markdown-context.test.ts`            | matched                | The engine cases. The `standardUI` block is in `standard/__tests__/compact-schema.test.ts`. Vue-specific block for `useGenerativeUIMarkdownContext`.               |
| React `__tests__/markdown-transport.test.tsx` (context cases)                                      | `__tests__/markdown-transport.test.ts`          | partial                | Same 3 cases, but through `useGenerativeUIRoot`, not `<CopilotKitProvider :generativeUI>` as in React.                                                             |
| React `__tests__/markdown-transport.test.tsx` (rendering cases)                                    | `__tests__/markdown-transport.chat.e2e.test.ts` | intentional-divergence | Same 5 cases through the provider and `CopilotChat`. The no-message-id case is not portable (engine divergence 2).                                                 |
| Angular `__tests__/markdown-surfaces.spec.ts`                                                      | `__tests__/markdown-surfaces.test.ts`           | intentional-divergence | The rendering cases at the `MarkdownSurfaces` boundary. The no-message-id case is not portable. Vue-specific trailing block.                                       |
| Angular `__tests__/chat.spec.ts`                                                                   | `__tests__/chat.test.ts`                        | matched                | The chat activity, function-call and `render_ui` renderers. The raw rejection list case is in `__tests__/provider-wiring.e2e.test.ts`.                             |
| Angular `__tests__/node-bindings.spec.ts`                                                          | `__tests__/node-bindings.test.ts`               | partial                | React has no counterpart. Not ported: "leaves an unbound event without a handler", "replaces the component when the agent sends another type for the same id".     |
| Angular `__tests__/styles.spec.ts`                                                                 | `__tests__/standard-styles.test.ts`             | partial                | `useStandardStyles` and `useThemeStyleSheet`. Not ported: "keeps a theme sheet that another app on the page still uses".                                           |
| React `__tests__/component-props-types.test-d.ts` + `__tests__/overrides-omit-types.test-d.tsx`    | `__tests__/types.test-d.ts`                     | intentional-divergence | Type-only, checked with `tsconfig.typetests.json`. Vue prop mapping: `update:x` emits and slot types, no setters.                                                  |

Standard catalog:

| React or Angular anchor                                                                                       | Vue counterpart                                      | Status   | Notes                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| React `standard/__tests__/standard-ui.test.tsx` (+ the standard case of `__tests__/parameter-order.test.tsx`) | `standard/__tests__/standard-ui.test.ts`             | matched  | Reads React's catalog fixture. The Map shows its list of places with no mock.                                                                                           |
| React `__tests__/markdown-context.test.ts` (`standardUI` block)                                               | `standard/__tests__/compact-schema.test.ts`          | matched  | Same 5 cases.                                                                                                                                                           |
| React `__tests__/null-props.test.tsx`                                                                         | `standard/__tests__/null-props.test.ts`              | matched  | Same 5 cases, next to the standard tests.                                                                                                                               |
| Angular `standard/__tests__/literal-bindings.spec.ts` (React `bindings-parity.test.tsx`)                      | `standard/__tests__/literal-bindings.test.ts`        | matched  | Same 6 cases through `standardUI`, including the Chart, List, FollowUp and ImageGrid cases.                                                                             |
| React `*-parity.test.tsx` and `composites.test.tsx` cases that need two groups                                | `standard/__tests__/cross-group.test.ts`             | matched  | Each case through the real `standardUI`, with React names. Also Angular "Button icons".                                                                                 |
| _(no counterpart)_                                                                                            | `standard/__tests__/foundation.test.ts`              | vue-only | The shared pieces on their own: `useGenerativeUILibrary`, `useOverlayEscape`, `useVisibleOnce` and Lightbox.                                                            |
| React `standard/__tests__/layout.test.tsx`                                                                    | `standard/layout/__tests__/layout.test.ts`           | matched  | Same 19 cases.                                                                                                                                                          |
| React `standard/__tests__/layout-parity.test.tsx` + Angular `standard/layout/__tests__/*.spec.ts`             | `standard/layout/__tests__/layout-parity.test.ts`    | matched  | Layout cases with a test-only Label. The text cases are in `cross-group.test.ts` and `text.test.ts`.                                                                    |
| React `standard/__tests__/text.test.tsx` + Angular `standard/text/__tests__/*.spec.ts`                        | `standard/text/__tests__/text.test.ts`               | matched  | Not ported: React's "block markdown" helpers, which no component uses, and Angular's `math-loading.spec.ts` (Vue imports KaTeX as React does).                          |
| React `standard/__tests__/inputs.test.tsx` + Angular `standard/inputs/__tests__/*.spec.ts`                    | `standard/inputs/__tests__/inputs.test.ts`           | matched  | Same 33 React cases, then the Angular cases React lacks. The icon svg cases are in `cross-group.test.ts`.                                                               |
| React `standard/__tests__/inputs-parity.test.tsx`                                                             | `standard/inputs/__tests__/inputs-parity.test.ts`    | matched  | The input cases. The other cases are in `inputs.test.ts`, `cross-group.test.ts` and the other group suites.                                                             |
| React `standard/__tests__/bindings-parity.test.tsx` (input cases)                                             | `standard/inputs/__tests__/bindings-parity.test.ts`  | matched  | The input cases with stand-ins. The other cases are in `literal-bindings.test.ts` and `table.test.ts`.                                                                  |
| React `standard/__tests__/checks.test.tsx`                                                                    | `standard/inputs/__tests__/checks.test.ts`           | matched  | Same 8 cases with a stand-in Column.                                                                                                                                    |
| React `standard/__tests__/feedback.test.tsx` + Angular `standard/feedback/__tests__/*.spec.ts`                | `standard/feedback/__tests__/feedback.test.ts`       | matched  | Same 17 React cases. Stand-ins replace the components of other groups. The real Button Popover case is in `cross-group.test.ts`.                                        |
| React `standard/__tests__/composites.test.tsx` + Angular `standard/composites/__tests__/*.spec.ts`            | `standard/composites/__tests__/composites.test.ts`   | matched  | The composite cases. CarouselMediaItem, Image lightbox and Button cases are in the layout, media and inputs suites.                                                     |
| React `standard/__tests__/media.test.tsx`                                                                     | `standard/media/__tests__/media.test.ts`             | matched  | Same 18 cases.                                                                                                                                                          |
| React `standard/__tests__/data-media-parity.test.tsx` (media cases)                                           | `standard/media/__tests__/data-media-parity.test.ts` | matched  | The media cases. Table and List cases are in the data suites. The two recharts Chart cases have no Vue form.                                                            |
| Angular `standard/media/__tests__/icon.spec.ts`                                                               | `standard/media/__tests__/icon.test.ts`              | matched  | The Icon cases React lacks. Not ported: the per-app loader case, because Vue imports `lucide-vue-next` as React does.                                                   |
| Angular `standard/media/__tests__/image.spec.ts`                                                              | `standard/media/__tests__/image.test.ts`             | matched  | The Image cases React lacks. The shared cases are in `media.test.ts` and `data-media-parity.test.ts`.                                                                   |
| Angular `standard/media/__tests__/video.spec.ts`                                                              | `standard/media/__tests__/video.test.ts`             | matched  | The Video cases React lacks. The shared cases are in `media.test.ts` and `data-media-parity.test.ts`.                                                                   |
| React `standard/__tests__/data.test.tsx` (Table) + Angular `standard/data/__tests__/table.spec.ts`            | `standard/data/table/__tests__/table.test.ts`        | matched  | With the Table cases of `data-media-parity.test.tsx` and `bindings-parity.test.tsx`.                                                                                    |
| React `standard/__tests__/data.test.tsx` (List) + Angular `standard/data/__tests__/list.spec.ts`              | `standard/data/list/__tests__/list.test.ts`          | matched  | With the List cases of `data-media-parity.test.tsx` and `bindings-parity.test.tsx`.                                                                                     |
| Angular `standard/data/__tests__/map.spec.ts` (React `data.test.tsx` Map)                                     | `standard/data/map/__tests__/map.test.ts`            | matched  | A fake maplibre-gl. The three filter-guard cases are in shared `standard-helpers.test.ts`.                                                                              |
| Angular `standard/data/__tests__/chart.spec.ts`                                                               | `standard/data/chart/__tests__/chart.test.ts`        | partial  | A fake chart.js. The config and format cases are in shared `standard-helpers.test.ts`. Not ported: leader lines, raw values with label positions, mixed scatter values. |

React generative UI suites with no Vue counterpart:

| React anchor                                                                                                                                          | Status                 | Notes                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------- |
| `__tests__/catalog-export.test.ts`, `__tests__/catalog-manifest.test.ts`                                                                              | unmapped               | `exportA2UICatalog` and the manifest come from shared, but no Vue suite runs them on Vue catalogs.        |
| `__tests__/guide-components.test.ts`                                                                                                                  | unmapped               | No Vue check that `standardUI` has every component the markdown guide names.                              |
| `__tests__/parameter-order.test.tsx` (three engine cases)                                                                                             | unmapped               | Only the standard case is ported, in `standard/__tests__/standard-ui.test.ts`.                            |
| `__tests__/renderer-functions.test.tsx`                                                                                                               | unmapped               | `useGenerativeUIRoot` wires the function-call runner, but no Vue suite covers it.                         |
| `__tests__/config-types.test-d.ts`, `create-generative-ui-types.test-d.ts`, `event-handler-types.test-d.ts`, `generative-ui-surface-types.test-d.tsx` | partial                | `__tests__/types.test-d.ts` covers part of this. The surface union is a divergence (engine divergence 1). |
| `standard/__tests__/chart.test.tsx`, `standard/__tests__/chart-scatter.test.tsx`                                                                      | intentional-divergence | recharts suites. Vue draws with chart.js and ports Angular's `chart.spec.ts`.                             |

## Unmapped React Test Backlog

This backlog captures React tests that are intentionally out of scope or not yet represented by a Vue public surface.
It is no longer a list of open strict-port test failures.

Backlog classification:

- `existing-unmapped`: a Vue test file already exists, but the matrix does not yet audit/map it explicitly.
- `missing-parity`: no Vue counterpart exists at the React test boundary yet.
- `intentional-divergence`: React test targets a render-hook or API pattern that Vue should not port literally.
- `api-gap`: Vue does not yet expose an equivalent package surface, so this is not a pure test-port task.

### Chat and component tests

| React test anchor                | Current Vue state                                                                                     | Classification           | Next action                                                                                                                                                        |
| -------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CopilotChatCssClasses.test.tsx` | No dedicated Vue counterpart; Vue does not currently preserve React's legacy v1/v2 CSS class contract | `intentional-divergence` | Excluded from current parity scope. Keep Vue focused on behavioral/customization parity unless package-level styling contract parity is later required explicitly. |

### Hook and helper tests

_No currently open hook/helper items — `use-katex-styles` and `use-keyboard-height` are now mapped in the Hooks parity matrix below._
