# Changelog — monorepo lane

Every `@copilotkit/*` package listed under `scopes.monorepo` in
`release.config.json`. They share one version.

`release / create-pr` prepends a section here for each release, and
`release / publish` reads the newest section back as the GitHub Release body.
To change what ships, edit the section on the release PR branch before merging.

The other release lanes keep their own file:
[`packages/angular/CHANGELOG.md`](packages/angular/CHANGELOG.md) and
[`packages/channels/CHANGELOG.md`](packages/channels/CHANGELOG.md).

Entries begin with the first release cut after this file was added. Earlier
releases have no changelog: the per-package files from the changesets era stopped
at `1.55.2` while the lane shipped `1.69.3`, and they are recoverable from git
history (for example `git show v1.69.3:packages/core/CHANGELOG.md`).

## 1.93.2 - 2026-12-26

This release improves the reliability of the runtime when handling large run events and makes client tool argument validation more robust and bounded.

### Fixes

#### Runtime

- **Keep runner messages below the size limit when sending large events (#8906).** Previously, a run that produced more data than a single message could hold would silently lose events: the connection was closed or the message permanently refused, and the runner dropped that message and everything behind it. The runner now:
  - Splits events into smaller messages (at most 32 events and 4,000,000 bytes per message), sending any larger event on its own.
  - Sends an oversized `RUN_STARTED` without its `state`, `tools`, `context`, and `forwardedProps` so the run can continue (the agent still receives the full input).
  - Ends a run with a clear `RUN_ERROR` (code `RUNNER_EVENT_TOO_LARGE`) that names the offending event's type and size when a single event exceeds the storage limit, instead of retrying indefinitely.
  - Still delivers run-ending events where possible, and no longer crashes the Node process on events that can't be serialized to JSON (for example, those containing a `BigInt` or a function) — such events are handled gracefully and the run is ended or the value is omitted.

  **New public API:** `@copilotkit/runtime/v2` now exports a `RunnerEventTooLargeError` class so you can detect and handle oversized events:

  ```ts
  import { RunnerEventTooLargeError } from "@copilotkit/runtime/v2";

  runner.run(request).subscribe({
    error: (error) => {
      if (error instanceof RunnerEventTooLargeError) {
        console.error(error.eventType, error.eventBytes);
      }
    },
  });
  ```

  Existing APIs are unchanged, and this change does not alter any stored data.

- **Bound the work of checking client tool arguments (#8935).** `BuiltInAgent` used to build a full JSON Schema validator for each frontend tool on every run. It now uses a lightweight evaluator that stops after a fixed number of steps, covering types, `required`, `properties`, `additionalProperties`, `enum`, `const`, number/length/size limits, tuples, `allOf`/`anyOf`/`oneOf`/`not`, and local `$ref`s. This prevents deeply nested or recursive schemas from blowing up validation cost.

  **Behavior change:** the server no longer rejects a tool call based on keywords the new check doesn't evaluate (`pattern`, `format`, `patternProperties`, `propertyNames`, `dependencies`, `dependentRequired`, `dependentSchemas`, `unevaluatedProperties`, `unevaluatedItems`, `contains`, `uniqueItems`, `if`, `$dynamicRef`, `$recursiveRef`). Arguments are also accepted when validation hits its step/depth limit or encounters a non-local `$ref`. Frontend handlers that rely on these keywords should validate them directly. The schema sent to the model is unchanged.

#### Shared

- **Expand more nested references in tool schemas (#8935).** `convertJsonSchemaToZodSchema` previously stopped expanding references after 5,000 nodes, so schemas with mutually-referencing definitions or a large definition reused in many places could lose fields that came after them. The limit is now 20,000 nodes; anything beyond that falls back to `z.any()`.

## 1.93.1 - 2026-12-19

This release fixes a realtime reconnection bug that caused CopilotKit clients to repeatedly fail reconnecting to the realtime gateway, keeping memory, thread, and agent realtime channels alive through gateway and runtime deploys.

### Fixes

- **Mint a fresh join token before every realtime reconnect** (#8869). The realtime gateway consumes a join token on its first handshake, but `@copilotkit/core` previously reused a fixed token on every reconnect. Phoenix auto-reconnects therefore resent the already-spent token and were refused (`join_token_spent_or_expired`). Sockets whose connection parameters carry a join token now request a fresh token before each reconnect attempt, with jittered backoff so clients that lose the gateway together don't all return at once.

  This change also makes realtime connections resilient to transient outages:
  - **Realtime survives deploys.** A failed token refresh no longer counts as a failed connection; it's retried with capped, jittered backoff. Memory and thread channels now give up only after both repeated errors _and_ a sustained outage, so a gateway or runtime deploy no longer ends realtime for good. Give-up errors and logs now name the underlying failure.
  - **Project memory channel recovers on its own.** The memory project channel now has its own health check. When it goes down while the user channel stays up, `realtimeStatus` reports a new `"degraded"` state and the channel restarts with a fresh token after a backoff; once it rejoins, the status returns to `"connected"`.
  - **Accurate connection status.** A dropped memory socket now reports `"connecting"` (and returns to `"connected"` when it reopens) instead of continuing to show `"connected"` during an outage.
  - **Agent runs no longer hang.** The agent's join-token refresh now aborts a stalled `/connect` request after 15s and retries, and ends the run immediately when the reconnect finds nothing to restore, instead of retrying for minutes.
  - **Hidden pages stay quiet.** A `pagehide` now cancels any in-flight token refresh or pending retry so a backgrounded page doesn't open a new socket; `pageshow` resumes with a freshly minted token.

The web inspector's realtime indicator now shows `"degraded"` as its own state.

If you use CopilotKit's realtime features (memory, threads, or agent sessions), upgrading is recommended to stop reconnect loops and keep realtime connected through outages.

**Note:** `MemoryRealtimeStatus` gains a new `"degraded"` value. If you exhaustively handle its states, add a case for `"degraded"`.

## 1.93.0 - 2026-12-16

This release updates the MCP Apps widget sandbox in `@copilotkit/mcp-apps-renderer` ([#8830](https://github.com/CopilotKit/CopilotKit/pull/8830)). We recommend upgrading.

### Breaking Changes

If your widget makes requests, embeds frames, or loads remote assets, update `_meta.ui.csp` on the UI resource your MCP server returns.

- List the origins your widget contacts through `fetch`, XHR, or WebSocket in `connectDomains`. Include your page's own origin if the widget makes requests to it. Without a list, the browser blocks these connections.
- List origins for nested iframes in `frameDomains`. Without a list, the browser blocks nested frames.
- List additional origins for images, styles, fonts, media, and scripts in `resourceDomains`. The page's origin, `data:`, and `blob:` remain available. Inline styles and scripts still work. Scripts can still load from `localhost` on any port.
- Replace native form submissions with bridge tool calls. Use `ui/open-link` for external links. The host limits the relay to the widget frame and closes it when it detects navigation.

See the [MCP Apps migration guide](https://github.com/CopilotKit/CopilotKit/blob/8295895952daa8b32d46ca3cf880d37473306fd9/showcase/shell-docs/src/content/docs/migrate/mcp-apps-sandbox.mdx) for examples.

## 1.92.1 - 2026-12-13

This release improves streaming reliability and run handling in the runtime, adds accessibility and production polish to the A2UI and Inspector surfaces, and fixes several chat input and message-queueing issues in React. It also includes a security fix — upgrading is recommended.

### Features

#### Runtime

- `/connect` requests now forward `lastSeenEventId` to `AgentRunner.connect`, allowing compatible self-hosted runtimes to resume a stream from the last event a client received. Explicitly empty and omitted cursors are handled distinctly. (#8581)
- Added `connectReplayRunLimit` to cap how much history a cursorless `/connect` replays. (#8781)

### Fixes

#### Runtime

- Preserve a run's ending when Intelligence stops acknowledging events. (#8789)
- Validate non-Zod tool arguments (Valibot, ArkType, and other Standard Schema libraries) in `BuiltInAgent` before they reach a tool's `execute`. Invalid arguments are now rejected with the offending field path in the error message, and validated values — including schema defaults and transforms — are forwarded. Zod validation is unchanged. (#8072)
- Drop state-delta operations whose `path` or `from` references unsafe prototype pointer segments (`__proto__`, or `constructor` immediately followed by `prototype`), so they neither mutate tracked state nor appear in normalized deltas. Ordinary `constructor` and `prototype` field names are still supported. (#8073)
- Report `status: "error"` when a `render_ui` call has every operation rejected and nothing is drawn, with the rejection details retained so the model can correct the call. Calls with at least one accepted operation still report `"rendered"`. (#8273)

#### React

- Fixed `CopilotChatInput` throwing "Maximum update depth exceeded" and dropping characters during rapid input bursts by skipping no-op slash-command query updates. (#8048)
- Messages submitted while a send is waiting — behind a human-in-the-loop confirmation card, an in-flight run, or a pending connection — now appear the moment the composer clears, stay visible without duplication, keep their order, and are sent once the block resolves. New optional `queuedMessages` props on `CopilotChatView` and `CopilotChatMessageView` expose these in custom layouts. (#8266)

#### React Native

- Resolve successful responses on Android when OkHttp reports only the final `readyState === 4` event. A `200` with a body no longer fails with a spurious network error; the safety net now only fires on genuine transport failures (`status === 0`). (#8110)

#### runtime-client-gql

- Close the GraphQL stream after a handled error so consumers awaiting the next chunk no longer hang. With no handler configured, the error is surfaced through the generic error path instead of being dropped. (#7743)

#### A2UI

- Choice chips now expose their selected state via `aria-pressed` to assistive technology across React and Vue, and Vue chips are marked `type="button"` so they don't submit forms. (#7744)
- Unknown-component diagnostics are now hidden from end users in production builds across React and Vue, while development builds keep the `Unknown component: <type>` message. Sibling nodes continue to render. (#8265)

#### Web Inspector

- Header resolution failures are now surfaced in the Inspector: they are classified as run errors so they appear in the error UI, and failed thread overrides restore the pinned thread. (#8271, #4e71083)
- Aligned the news launcher's accessible name with its visible "New" + title text (WCAG 2.5.3) and verified the badge contrast. (#8240)

#### Shared

- `stripIntelligenceRoutingFields` now also removes the `organization_id` and `project_id` fields the Intelligence gateway adds to relayed events, eliminating repeated AG-UI enforcement warnings per event. (#8252)

### Security

This release includes a security fix. Upgrading is recommended.

## 1.92.0 - 2026-12-08

This release includes an important security fix for credentialed CORS handling, along with several reliability and layout fixes across the runtime and React packages. Upgrading is recommended.

### Breaking Changes

#### Credentialed CORS now requires an explicit origin (#8493)

Previously, configuring `cors: { credentials: true }` without a `cors.origin` caused the runtime to reflect each request's own origin back with `Access-Control-Allow-Credentials: true`. This has been corrected: that configuration now sends **no** CORS headers (for both preflight and actual responses) and logs a one-time warning.

**Migration:** If you use credentialed CORS, set `cors.origin` to the intended origin (string, array, or function). This was already the documented requirement. An explicit `origin: "*"` is unchanged. An empty or `null` origin counts as unset, so a line such as `origin: process.env.CORS_ORIGIN || ""` with the variable unset also sends no CORS headers now.

### Fixes

#### Runtime

- Report every declared AG-UI adapter framework as itself (#8633).
- Continue id-less `TEXT_MESSAGE_CHUNK` and `TOOL_CALL_CHUNK` events in `afterRequestMiddleware` messages, so middleware now sees the full text and tool-call arguments instead of truncated content — most visible with OpenAI-style agents that send a tool-call id only on the first delta (#7981).
- Support loading channels in Worker runtimes (e.g. Cloudflare/Workerd): package metadata is now resolved lazily with a safe fallback, channel intelligence loads via a statically-resolvable dynamic import, and Workerd's message-only module-not-found errors now surface the usual install guidance (#8560).
- Reduce memory use during a run: `BuiltInAgent` no longer retains every step's request body for the whole run (#8618), and `GenerativeUIMiddleware` no longer copies the conversation on every event (#8617).

#### React

- Keep unmeasured rows stable in long, virtualized v2 chat threads so sending a message no longer jumps the view up the history before returning to the bottom. This also covers width changes while pinned, discarded renders, and switching between threads (#8407).
- Stop the tool-hook dependency comparison (`useFrontendTool`, `useRenderTool`, and related hooks) from overflowing the stack when comparing cyclic dependencies of different lengths (#8514).
- Open the attachment drop zone only for drags that carry files. Text and link drags are now left to the browser, so dragging a selection over the chat no longer opens the "Drop files here" overlay or swallows the drop (#8473, also in `@copilotkit/vue`).

#### Core

- `completePartialMarkdown` no longer appends a stray closer to text that is already complete. Intraword underscores (`snake_case`), `*`/`_` next to whitespace (`2 * 3`), and matching brackets (`arr[0]`, `[ ]` task items) are no longer treated as open delimiters, while genuinely unfinished emphasis, brackets, code, and links are still completed (#8400).

#### A2UI Renderer

- Keep full-width basic catalog components inside their container. Components with both `width: 100%` and side margins (Image, Video, AudioPlayer, Card, Tabs, Divider, TextField, ChoicePicker, Slider, and DateTimeInput) no longer overflow their container or run into a Card's padding (#8567, also in `@copilotkit/vue`).

### Other

This release also includes a security fix delivered via dependency upgrades.

## 1.91.0 - 2026-12-01

This release adds opt-in WebMCP exposure for frontend tools, brings pagination to thread message reads, and fixes reconnection and metadata-preservation bugs.

## Features

- **Expose frontend tools to WebMCP with `defaultWebMCPTools`** (#8577): A new provider-level setting lets you expose every eligible CopilotKit frontend tool through WebMCP, so your own agent — and any compatible browser agent visiting the page — can call them. The setting is **off by default**; without it, only tools that explicitly set `webmcp` are registered, exactly as before.
  - Available on `CopilotKitCore` (config, `setDefaultWebMCPTools()`, and a `defaultWebMCPTools` getter), the React and Vue `CopilotKitProvider` (and their v1 wrappers).
  - A tool's own `webmcp` value always wins: with the setting on, `webmcp: false` keeps a single tool private.
  - When enabled, a tool is exposed only if it has both a `handler` and a `description`. Human-in-the-loop tools, render-only tools, and the built-in `generateSandboxedUi` tool are never exposed.
  - **New registration lifecycle:** `CopilotKitCore` gains `startWebMCP()`, `stopWebMCP()`, and a `deferWebMCP` config option so registrations no longer outlive their owner. React registers in a commit-phase effect and releases on unmount; Vue releases in `onBeforeUnmount`. This also fixes `webmcp: true` registrations that previously lingered on the page after a provider unmounted.
  - **Security note:** When the setting is on, any WebMCP-aware browser agent can call every handler-backed tool on the page, including `agentId`-scoped ones (WebMCP is page-level). Check authorization in every handler before turning it on.

- **Paginate thread message reads** (#8609): The runtime now passes `after`, `before`, and `limit` query params through to Intelligence on `GET /threads/:threadId/messages`, so apps can fetch only new messages or page through long transcripts instead of re-reading the whole thread each time.
  - `after` and `before` are forwarded only as non-empty strings of at most 256 characters; `limit` only as a positive whole number (values above 1000 are passed through, since the platform caps at 1000). Invalid values are dropped.
  - Responses pass the platform's new `after`, `before`, and `page` fields through unchanged. All new fields are optional and the change is backward compatible: older platforms and the local runner ignore the params and return the full transcript with no new fields. Treat a response with none of the new fields as a full transcript.

## Fixes

- **Retry the Intelligence socket when its opening handshake is refused on Node 22** (#8574): On Node 22, the built-in WebSocket raises only `error` (no `close`) when a server refuses or fails the opening handshake, so the runner never retried — a new run would strand silently, and a connected run would fail ~60 seconds later. The runner now arms its one-second reconnect watchdog from `error` as well, cycling the socket and recovering as it already did after a close. Node 22 now retries every ~2.5 seconds; timing on Node 24 and later is unchanged.

- **Keep tool result metadata when reconciling run results** (#8481): When a run ended, `reconcilePendingResults` rebuilt tool messages field by field and dropped the `TOOL_CALL_RESULT` event's `metadata` — both when restoring a result a snapshot had dropped and when promoting a kept placeholder. Both paths now preserve metadata (merged with `mergeMetadata` for placeholders), so details like LangGraph tool artifacts survive reconciliation. Results without metadata are unchanged.

## 1.90.2 - 2026-11-23

This is a maintenance release that keeps all `monorepo` lane packages in sync at version `1.90.2`. There are no functional changes since the previous release.

## What's Changed

No user-facing changes. All packages listed below were republished at `1.90.2` to maintain version alignment across the monorepo:

- `@copilotkit/a2ui-renderer`
- `@copilotkit/agentcore-runner`
- `@copilotkit/core`
- `@copilotkit/learning`
- `@copilotkit/mcp-apps-renderer`
- `@copilotkit/react-core`
- `@copilotkit/react-native`
- `@copilotkit/react-textarea`
- `@copilotkit/react-ui`
- `@copilotkit/runtime`
- `@copilotkit/runtime-client-gql`
- `@copilotkit/sdk-js`
- `@copilotkit/shared`
- `@copilotkit/sqlite-runner`
- `@copilotkit/voice`
- `@copilotkit/vue`
- `@copilotkit/web-components`
- `@copilotkit/web-inspector`

No migration steps are required. You can safely upgrade to `1.90.2`.

## 1.90.1 - 2026-11-23

This release adds fullscreen support for MCP Apps widgets and improves telemetry accuracy, alongside an important breaking change to runtime thread history and debug event handling.

## Breaking Changes

### Runtime: stored thread history retained, debug feed now opt-in (#8117)

Stored in-memory thread messages are now preserved when clients omit history, while agent updates and the configured run-history limit are still respected. Reconnect replay includes the stored message snapshot, so retained text messages survive run eviction and rejected same-ID client edits no longer replace the stored copy on reconnect.

The `debug` flag now enables the `/cpk-debug-events` feed only in development or test. In all other environments — including an unset `NODE_ENV` — the feed requires `exposeDebugEvents: true`. This opt-in does not bypass the Intelligence runtime's web-identity route gate, and an available feed contains events from all threads.

**Migration:** Production deployments that relied on `debug` to serve `/cpk-debug-events` must now explicitly set `exposeDebugEvents: true` and restrict access to the route.

## Features

### MCP Apps: fullscreen display mode (#7760)

MCP Apps widgets can now switch between `inline` and `fullscreen` display modes in React and Vue via `ui/request-display-mode`. Key details:

- Fullscreen uses a native modal `<dialog>` in the browser top layer, so the surface reliably fills the viewport regardless of the chat container's layout.
- Widget content stays mounted across mode changes — toggling never reloads the widget — and the previous inline height is restored on return.
- Requests are honored only when both the host and the widget support the mode; unsupported requests (including `pip`) leave the current mode unchanged.
- Fullscreen is granted only on a genuine user gesture within the widget, and never immediately after a user exits fullscreen, preventing widgets from forcing the page inert.
- Fullscreen provides an exit button, supports returning to inline with Escape (focus lands on the exit button so Escape works immediately), and locks page scrolling (ref-counted across widgets) until fullscreen ends.
- Integrators can keep widgets inline via `<CopilotKit mcpApps={{ hostContext: { availableDisplayModes: ["inline"] } }}>` in React or `<CopilotKitProvider :mcp-apps="...">` in Vue.

New session API: `onDisplayModeChange`, `session.setDisplayMode(mode, containerDimensions?)`, and `session.getDisplayMode()`, plus shared dialog-surface and scroll-lock helpers in the bridge-free `/activity` entry.

### Core: continue capture after Intelligence seals a Trajectory (#8521)

Capture now continues on a new Trajectory after Intelligence seals the current one.

## Fixes

- **Runtime:** Connect telemetry is now captured after agent validation. Previously the `oss.runtime.copilot_request_created` event was emitted before the agent ID was validated, so a client retry-looping against a nonexistent agent billed one event per attempt indefinitely. The capture now runs after the 404 guard, so an unknown agent ID emits nothing; the event is otherwise unchanged on the success path.

## Documentation

- Telemetry comments now accurately describe how anonymous connect events are sampled at the telemetry sink per its configuration, composing the sink's rate into any client-stamped rate, and clarify that the lambda wire is left unsampled at the source by design.

## 1.90.0 - 2026-11-20

This release adds framework-level telemetry to the runtime and sends the CopilotKit version to the Intelligence gateway, giving the gateway the context it needs to tailor behavior to a client's version.

## Features

### Runtime now reports the agent framework each adapter declares (#8500)

The runtime now emits a new telemetry event, `oss.runtime.agent_identified`, which reports the framework each agent runs on. This helps CopilotKit understand which framework integrations are in active use.

- **Sent once per agent class and name per server process**, on the first run of each agent. Apps that build a new `CopilotRuntime` on every request still send it only once.
- The event is derived from the adapter's AG-UI `identity.type`, matched against a fixed list (`langgraph`, `mastra`, `built-in`, `crewai`, `adk`, and others). Unrecognized values report as `other`; agents with no declaration report as `undeclared`.
- `BuiltInAgent` now declares `identity: { type: "built-in" }`. An identity override that sets only a name preserves the type.
- `LangGraphAgent` and `MastraAgent` already declare their frameworks (`langgraph` and `mastra`).

**Privacy and safety:**

- The event never sends agent names, descriptions, URLs, or a developer's free-text `identity.type`.
- It respects the existing telemetry opt-out.
- The capabilities lookup runs in the background with a 2-second timeout, and never delays, blocks, or fails a request.
- The event is sent only to the CopilotKit telemetry sink, never to Segment.
- Identification runs during the request handler after forwarded headers are applied, so adapters that fetch capabilities remotely (such as ADK) use the caller's auth.

The pinned runtime events are unchanged, so other runtime SDKs require no changes.

### Core sends the CopilotKit version to the Intelligence gateway (#8476)

The `@copilotkit/core` client now includes its CopilotKit version as a socket parameter when connecting the thread socket. This lets the Intelligence gateway tailor behavior to a client's version — for example, to safely send a thread's stored history early only to clients (1.89.0 and later) that hold it until replay completes.

This is an internal connection-level change with no visible behavior difference. Older gateways ignore the parameter. The memory and thread-list sockets are unchanged.

## 1.89.0 - 2026-11-17

This release improves performance and reliability for long Intelligence threads, adds support for distinct agent display names, and expands MCP Apps with model-context sharing.

## Features

- **Separate agent IDs and display names** (#7868): Built-in and proxied agents can now have an optional `name` display label that differs from their registry ID. The registry ID is still used for routing, and a blank or whitespace-only name falls back to the agent ID. Display names are reflected in runtime information, and existing agent instances are preserved when names are refreshed.

- **MCP Apps model-context sharing** (#7811): MCP App widgets can now report their state (a selection, active filters, a cart) to the model via `ui/update-model-context` in React, Vue, and Angular. The shared state is scoped to the agent and conversation, included in the next run's context, and retained in memory while the page is open. This is **off by default** and opt-in:
  - React/Vue: `mcpApps={{ modelContext: true }}` on `CopilotKitProvider`
  - Angular: `provideMCPApps({ modelContext: true })`

  While disabled, the host does not announce the capability and answers `-32601 Method not found`. Because any MCP server the agent uses can write to this context, enable it only for trusted servers.

  This also introduces several additions to the `@copilotkit/core` public API: `upsertContext(id, context)` for atomic create-or-replace, an optional `ScopedContext.threadId` to scope an entry to one conversation, a `threadId` argument on `getContextForAgent`, and `subscribeToThreadDeletions` on thread stores. Generated suggestions now stay tied to the conversation they were made for.

## Fixes

- **Faster loading of long Intelligence threads** (#8247): Replayed history is now held until replay completes and applied in a single burst rather than one websocket frame at a time. Opening a 32,819-event thread previously froze the tab for minutes; it now appears in one update a few seconds after the click. This also brings a number of chat rendering fixes, mostly in Safari:
  - The loading spinner's arc now spins inside the icon, fixing an off-center wobble in Safari.
  - Chat rows that render nothing now take 0px instead of a 100px placeholder, shrinking tool-heavy histories dramatically.
  - Finished messages render in static mode with no empty first frame; only the message being written uses streaming Markdown.
  - Overscan now reaches at least a viewport's height, fixing scroll jumps when scrolling up through long threads.
  - Scroll corrections are held while the reader is scrolling and settle smoothly once scrolling stops, eliminating scroll-position jumps.

- **Intelligence runner durability and replay handling** (#7826):
  - Healthy but slow gateways no longer time out runs. The 60s durability deadline now counts from the last acknowledged batch rather than when the oldest event was queued.
  - Per-event queue scans have been removed to avoid quadratic work on long runs, and runs are no longer kept fully in memory.
  - The pending-event queue is now bounded by a configurable `maxPendingEvents` (default 50,000); exceeding it fails the run with `RunnerEventQueueFullError`.
  - A new `onEventDeliveryStats` runtime option reports acknowledgement latency, pending event count, and the age of the oldest pending event per batch.
  - Live runs now settle when their replay fails, producing a typed `IntelligenceReplayFailedError` (`code: "INTELLIGENCE_REPLAY_FAILED"`) instead of hanging, and restore the reconnect cursor so the next connect doesn't skip undelivered history.
  - `onError` now distinguishes replayed run errors from live ones via `context.phase` (`"replay"`, `"live"`, or `"unknown"`), so apps no longer show stale errors from an old run's history. `IntelligenceReplayFailedError` and `RunErrorPhase` are re-exported from `@copilotkit/react-core`.
  - A2UI renderers (React, Vue, Angular) now pass a copy of operation payloads to the processor, so form input is no longer written back into conversation history.

- **Keep all tool calls when merging duplicate messages** (#8408): When two copies of an assistant message share an id and both carry tool calls, the chat view now keeps the calls from both copies instead of dropping those held only by the earlier copy. A blank copy still never replaces a populated one.

- **Credentialed CORS preflights** (#8011): When credentials are enabled and an origin is explicitly allowed, the runtime now echoes the browser's `Access-Control-Request-Headers` on preflight responses instead of answering with `*`, which the Fetch spec disallows for credentialed requests. This unblocks the cookie-auth setup (`credentials: true` with an explicit origin) for the Hono endpoint. A configured `allowHeaders` still takes precedence, and non-credentialed and wildcard-reflection cases keep `*`.

## 1.88.0 - 2026-11-13

This release adds server-side agent runs through Intelligence, richer Learning capture, and several fixes to chat rendering and tool-call handling. It also includes one breaking change to thread naming.

## Breaking Changes

### Thread naming no longer runs your agent (#8377)

Thread naming (`generateThreadNames`, on by default) previously ran a clone of your app's agent to write a title. Because `runAgent({ tools: [] })` only removes frontend tools, agents that bind their own server-side tools (such as LangGraph) would often repeat the user's task during the title run, call write tools, and loop to the recursion limit — retried up to three times per new thread.

The runtime now never runs your agent to name a thread:

| `generateThreadNames` | Before                          | After                                                                                                                                                    |
| --------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `true` (default)      | Agent clone runs, up to 3 times | Title is the first user message, cut to 8 words. No model runs.                                                                                          |
| `{ model, apiKey? }`  | (did not exist)                 | One direct `generateText` call with no tools, no retries, and a 15s timeout. Falls back to the first user message if it fails or returns no valid title. |
| `false`               | No naming                       | No naming                                                                                                                                                |

**Migration:** Apps that set nothing now get the first user message as the title instead of a model-generated summary. To restore summary titles, set `generateThreadNames: { model: "openai/gpt-5-mini" }`. The `model` option accepts a `"provider/model"` string or an AI SDK `LanguageModel`, and a new public type `ThreadNameGenerationConfig` is exported.

Messages with attachments are now named from their text parts only, so file URLs and base64 data no longer leak into titles or title prompts. A thread whose first message has no text is not named.

## Features

### Server-side agent runs with `runAgentInThread` (#8392)

`@copilotkit/runtime/v2` now exports `runAgentInThread`, which runs an agent in an Intelligence Thread from the server with no client attached — for scheduled runs, agent hand-offs, and runs that resume once a person answers. The run is stored in the Thread exactly as a browser's run is, so the person sees it when they open the Thread.

```ts
const { newMessages, stopped } = await runAgentInThread({
  runtime, // a CopilotRuntime configured with intelligence, or { intelligence }
  agent: assistant.clone(),
  agentId: "assistant",
  threadId,
  userId,
  messages: [{ id: randomUUID(), role: "user", content: "Summarize today" }],
  signal: AbortSignal.timeout(5 * 60_000),
});
```

It creates the Thread if needed, takes and renews its lock, reads the Thread's history and stored state once the lock is held, runs the agent, stores only messages the Thread does not already hold, and releases the lock on every path. A busy Thread rejects with `PlatformRequestError` 409; a failed run, a lost lock, or a stop that never ends rejects with a `ThreadRunError`. Options carry tools, context, forwardedProps, resume, a Learning Container, analytics context, a request id, an `AgentSubscriber` for live events, and `onLockLost`. With only `{ intelligence }`, it needs no runtime or runner wiring, so a job worker can run without them.

Managed Channel runs now share the same lock lifecycle, which also fixes a lock leak: attaching Channel Memory now happens inside the locked section, so a Memory setup error releases the lock instead of leaving it to expire.

### Richer Learning capture (#8378)

The Learning collector gains three additions:

- **Field labels on edits.** `input` events now carry `target.label`, the field's caption from `aria-labelledby`, `aria-label`, or its `<label>` elements, cleaned the same way click labels are. It never comes from the value, placeholder, `title`, or the field's own text. A select adds its chosen options (`Deal stage: Negotiation`), so Learning can tell which fields a person corrects repeatedly without capturing typed text.
- **SDK and app version.** The start `page` event now carries `sdkVersion` (set at build time) and `appVersion`, a new option passed through Core on both capture paths.
- **Page errors.** A new `page.error` event captures `uncaught` errors, promise `rejection`s, failed `resource` loads, `invalid` native form validation (with the field label, never the value), and `alert` text. Messages and alert text are cleaned like labels and capped. Each distinct error is sent at its 1st, 10th, 100th, … occurrence, with at most 50 per session. Error capture is on by default (`capture.errors: false` disables it); alert text is opt-in with `capture.alerts: true`, since it can contain page content such as names. The gzip size budget rises from 10 KiB to 11 KiB.

Note: `page.error` is now a reserved built-in name, so `emit("page.error")` from app code is refused.

## Fixes

- **core:** Intelligence channel rejoins now resume from the confirmed cursor instead of replaying the run from the start (#8394). Previously, a `phx_error` or socket reconnect re-sent static join params, causing the gateway to replay from `RUN_STARTED`, failing verification with `Cannot send 'RUN_STARTED' while a run is still active` and moving the saved cursor backward. Join params are now evaluated per rejoin and use connect mode with the latest cursor once a durable cursor exists, the cursor never moves backward within a run, and already-delivered events are dropped before reaching verification or subscribers.
- **core:** Calls to a frontend tool that was advertised at the start of a run but unregistered before the result is processed (for example, when its component unmounts mid-run) are now answered when the run finishes cleanly (#8010). Such a call receives a `Tool not found: <name>` error result and a `TOOL_NOT_FOUND` event, so the thread can continue instead of every later message failing with a missing tool result. This applies only to names the client advertised for that run, on a cleanly finished run, when nothing else handles the call and it has no real result; interrupted, cancelled, and failed runs leave their calls open, and a `*` wildcard tool still takes precedence.
- **react-core:** The chat virtualizer now keys rows by row key instead of by index (#8188). With `groupMessages` or `transformMessages`, indexes shift as tool calls fold together or stand-ins drop out, which meant cached row heights belonged to the wrong rows and the view jumped. Row heights now stay with their rows, and rows that leave the list are dropped from the estimate.
- **react-core:** A reply's trailing thinking now folds into its work summary (#8381). Reasoning messages that came after a reply's last tool call were left outside the work phase, so a stack of `Thought for 2 seconds` lines stayed on screen permanently. Work now reaches past the last call over trailing thinking, while a single live reasoning line shimmers during the turn and the full trace returns when the folded work summary is expanded. Replies with no tool calls keep their thinking visible, unchanged.

## 1.87.1 - 2026-11-12

This patch release fixes A2UI rendering for catalogs that declare protocol version 1.0 when streaming Direct JSON.

## Fixes

- **Fix A2UI 1.0 Direct JSON rendering** (#8370): Bumped `@ag-ui/a2ui-middleware` to `0.0.16` in `@copilotkit/runtime` and `@copilotkit/shared`. Previously, Direct JSON snapshots were always stamped as `v0.9`, causing surfaces whose catalog declared `protocolVersion: "1.0"` to fail with a version mismatch error (e.g. _"specification version (1.0) does not match message protocol version (v0.9)"_). Snapshots are now stamped with the version declared by the catalog. The Express transport was already correct, and `v0.9` catalogs continue to behave as before.

## 1.87.0 - 2026-11-11

This release adds support for rendering A2UI 1.0 operations alongside the existing v0.9 protocol, so agents emitting native 1.0 surfaces (such as those from ADK) now render correctly without breaking existing integrations.

## Features

- **A2UI 1.0 rendering support** (#8353) — `A2UIMessageRenderer` now renders native 1.0 `a2ui_operations` alongside v0.9 surfaces, with v0.9 remaining the default. The SDK's multi-version processor includes a native React basic catalog, and both protocol versions can coexist in chat history with their metadata preserved.
- **Explicit 1.0 custom catalogs** (#8353) — You can now configure explicit 1.0 custom catalogs while keeping the v0.9 default. Native 1.0 schemas and generation guidelines are now advertised and exported, and user actions can include catalog IDs, messages, and extension metadata.
- **Markdown formatting for native 1.0 text** (#8353) — Native Text now supports safe Markdown headings, paragraphs, emphasis, and strong emphasis, rendered as safe React elements.
- **Accessibility attributes** (#8353) — Common accessibility fields are now applied to basic DOM elements across built-in components.

## Fixes

- **Preserve edits across snapshot replay** (#8353) — Inline A2UI snapshots now replay component and data changes without remounting, preserving local edits across later streaming snapshots.
- **Native 1.0 snapshot safety** (#8353) — Native 1.0 A2UI snapshots are now replayed safely in `react-core`.
- **Primitive data bindings** (#8353) — Surfaces bound to primitive data are now revealed correctly, and bound text is coerced to strings (including numeric zero) to match SDK behavior.
- **Preserve bindings and legacy payloads** (#8353) — SDK bindings and legacy payloads are retained when filtering surfaces.
- **Merged catalog themes** (#8353) — Merged native catalogs now retain the basic theme schema.
- **Component rendering corrections** (#8353) — Improved slider step handling, text-field placeholders, video poster safety, and rendering with custom catalogs.

## Notes

- Automatic generation-catalog switching for updates to older cards is not yet included (tracked in PNI-801).
- The AG-UI Direct JSON streaming middleware fix is still required before 1.0 works end to end in that mode.

## 1.86.0 - 2026-11-11

This release extends native generative UI to Vue and React Native, bumps the A2UI middleware, and hardens the runtime's MCP Apps and A2UI integration.

## Features

### Native generative UI for Vue (#8280)

Vue apps can now let agents render their own Vue components, matching the generative UI already available in React. The new `@copilotkit/vue/v2/generative-ui` entry exports the same names as React's `/v2/generative-ui`.

- **Setup:** enable the feature with `<CopilotKitProvider :generativeUI="{ ui }">`. Both the tool transport (`render_ui`) and the markdown transport (a2ui fences) are supported.
- **Where UI renders:** agents render into the chat or into a `<GenerativeUISurface id="...">` placed anywhere on the page. The surface's default slot is its fallback content.
- **App integration:** `useGenerativeUIState` and `useGenerativeUIFunction` connect generated UI to your app's state and functions.
- **Standard catalog:** `standardUI` ships all 69 components as Vue SFCs. Chart and Map are opt-in via `app.use(GenerativeUIChart)` and `app.use(GenerativeUIMap)`; without them, Chart falls back to a table and Map to a list.
- **Chat card:** a `#generative-ui-surface` slot on `CopilotChat`, `CopilotPopup`, and `CopilotSidebar` replaces the default card.
- **Compatibility:** standard component IDs work on Vue 3.3 and 3.4 (not just 3.5+ `useId`).

> **Note:** write the binding in camelCase (`:generativeUI`). Vue reads `:generative-ui` as a different prop (`generativeUi`).

This change is additive and opt-in — nothing changes unless an app sets `generativeUI` or imports `/v2/generative-ui`. As part of the port, `toError`, `withCause`, the surface activity content parser, and several framework-free catalog helpers moved into `@copilotkit/shared/generative-ui` and `@copilotkit/core/generative-ui`; React and Angular re-export them, so their public exports are unchanged.

### Native generative UI for React Native (#8260)

React Native apps can now let agents render their own native components via the new `@copilotkit/react-native/generative-ui` entry. No runtime changes are required.

- **`GenerativeUIProvider`:** goes inside `CopilotKitProvider` and supplies React Native host elements (overridable with `host`). Tool transport only for now.
- **`GenerativeUIActivity`:** renders any agent's activity message surface, in a chat list or on a screen with no chat at all (for example, a home screen composed by a background agent run).
- **`GenerativeUISurface`:** a named target with `onGenerationStart` (StrictMode-safe) in place of the DOM `autoScroll`.
- **New react-core entry `@copilotkit/react-core/v2/generative-ui/native`:** a DOM-free entry exposing the catalog API, hooks, root wiring, and `SurfaceView` without react-dom, KaTeX, or streamdown. Existing web output is unchanged.
- **Hermes/Metro compatibility:** `@copilotkit/shared` adds `cloneValue` (uses native `structuredClone` when available, otherwise a deep-copy fallback with matching semantics). The engine and host elements avoid browser-only APIs, and every published entry imports polyfills first.
- **Error containment:** throwing app or host fallbacks stay inside their node, any thrown value becomes an `Error` (with the original value as its `cause`), malformed activity messages are skipped with a dev warning, and failures are reported once per place until content changes.

`zod` remains an optional peer at `>=3.0.0`; pin `zod@^3.25` since `child()`/`childList()` return zod 3 schemas.

**Not yet included on React Native:** the markdown transport, a native standard catalog, `theme`, and rendering surfaces inside the prebuilt RN `CopilotChat`.

### A2UI middleware bump (#8137)

`@ag-ui/a2ui-middleware` is bumped to `0.0.15`, enabling the opt-in `a2uiGenerationToolNames` option on `CopilotRuntime`'s `a2ui` config. This also pulls in upstream behavior changes:

- After the middleware answers a render call in the current run, it continues the agent with that result in the same run (up to 10 rounds).
- A render call left unanswered by an earlier run is now answered with a `cancelled` result at `RUN_STARTED`, rather than `rendered` at `RUN_FINISHED`.

## Fixes

- **runtime:** pin `@ag-ui/mcp-apps-middleware` to exactly `0.1.1` (#8319). This prevents fresh installs from selecting `0.1.2`/`0.1.3`, whose automatic continuations can replay resume inputs. A2UI conformance checks were also aligned so the runtime validates A2UI action history in the private user context for the TypeScript driver.

## 1.85.0 - 2026-11-06

This release introduces native Generative UI for Angular, adds analytics context forwarding for Intelligence runs, and fixes several reliability issues around Intelligence run stops and A2UI rendering.

## Features

### Native Generative UI for Angular (#8105)

Angular apps can now render the same agent-driven surfaces as React, from the same A2UI v1.0 operations. The new `@copilotkit/angular/generative-ui` entry ports React's native generative UI, including all 69 components of the `copilotkit/standard@1` catalog.

- `provideGenerativeUI({ ui })` as the root provider, with a signal-based node renderer that binds inputs, models, and outputs.
- Named surfaces with fallback content, inline chat activity rendering, app state connection, and app function registration.
- chart.js, MapLibre, and Lucide load on first use as optional peers; highlight.js and KaTeX load lazily in chat.

As part of this work, the generative UI catalog, standard catalog declarations, and engine moved into shared entry points (`@copilotkit/shared/generative-ui` and `@copilotkit/core/generative-ui`) so React and Angular run the same code. The public API of `@copilotkit/react-core/v2/generative-ui` is unchanged.

### Analytics context forwarding for Intelligence (#8215)

Apps can now attribute their Intelligence runs by passing `forwardedProps.__copilotkitAnalyticsContext` on a run. The runtime forwards this object as `analyticsContext` on the thread lock request so Intelligence can label the accepted run and its summary with the app's own attribution.

- The runtime never reads the fields — it only validates that the value is a plain JSON-serializable object under 4 KB. Missing, malformed, or oversized context is ignored with a warning (that never logs the content) and never fails a run.
- The context is stripped from the run input as soon as the request is parsed, so it never reaches the agent, the stored `RUN_STARTED` input, SSE agents, or suggestion agents.

Runtime-triggered stops (the stop route or a server-side `runner.stop`) are now recorded with Intelligence the same way a browser Stop is, so a stopped run correctly reads as `cancelled` instead of a normal finish. Stops relayed by Intelligence and runs that finish normally are not recorded as runtime-side stops.

## Fixes

### Runtime

- **Intelligence lock held until the run's final events (#8236).** The runner previously released the thread lock as soon as a run errored, before its last events reached the gateway — which rejected them as an `active_lock_mismatch`, hiding the real error and preventing clean thread resumption. The lock is now held until the final events are delivered.
- **`oss.runtime.instance_created` fires once per runtime (#8243).** This telemetry event was being emitted multiple times per request for v1 users on runtime ≥1.74. The v2 handler is now the sole emitter, a `WeakSet` guard ensures at most one event per runtime object, and `runtime.framework` now correctly reflects the entry point you called instead of being overwritten with `"node-http"`. Dashboards will show lower (corrected) counts for v1 users after upgrade.

### Core

- **Intelligence stop cleanup scoped to the run it stopped (#8237).** A follow-up sent within ~10 seconds of pressing Stop could stay stuck on "Thinking": the stop's cleanup tore down whatever run was current rather than the one it actually stopped. `abortRun` now records the channel, socket, and run ID it stops and only cleans those up, and only when a newer run has started.

### A2UI

- **Recover React bind-time failures on data updates (#8226).** A React A2UI component that called a binding (e.g. `formatNumber`) before its data arrived would keep its failure card after a data-only update. The binding error is now retained in the adapter's snapshot and the failed component is re-evaluated when its bound props change, clearing the error once it evaluates cleanly. Sibling components remain isolated.
- **Upgraded `@a2ui/web_core` to 0.15.0 (#8211)** across `core`, `a2ui-renderer`, `react-core`, and `vue`. This release adapts to several upstream behavior changes:
  - Component updates are now validated against the catalog before rendering; rejected updates surface a per-surface alert that clears on the next successful component update.
  - Expression failures now arrive on the surface error channel and show as a component failure card.
  - Button actions are invoked without passing the click event (`props.action?.()`).
  - Noncanonical v0.9 envelopes carrying extra top-level routing metadata are normalized before strict validation, preserving nested action IDs.

  Note: because validation is now always on, a component that arrives before its required props will show an error until a valid update arrives, rather than rendering with props missing.

## 1.84.1 - 2026-11-03

This patch release improves A2UI catalog serialization so that composed custom component trees are correctly recognized by agent SDKs.

## Fixes

- **Preserve catalog references and capabilities** in `@copilotkit/a2ui-renderer` (#8120). The serialized A2UI catalog previously dropped component-reference descriptions and callable capabilities, preventing agent SDKs from recognizing composed custom component trees. Reused Zod schemas could also generate local references to paths that no longer existed after schema wrapping. This release:
  - Exports inline schemas before applying the REF descriptor contract, preserving property order.
  - Includes function and theme capabilities in the serialized output.
  - Retains support for legacy and minimal catalog objects that lack function metadata.
  - Emits catalog schema output with available component, function, and theme schemas — including references, descriptions, defaults, and reusable types.
  - Presents custom components and their schemas consistently across React, Angular, and Vue providers, with an option to omit schema details.

These changes keep the frontend catalog as the source of truth for catalog generation, while making serialized payloads smaller and more reliable for prompt-only agents and SDKs.

## 1.84.0 - 2026-11-03

### Features

- feat(genui-eval): measure the generative UI prompt across models, and ship the improved prompt (#8102) (d168487)

### Fixes

- fix(react-core): show scroll-to-bottom only when messages are below (#8159) (3a956ad)
- fix(react-core,vue): deprecate the inputMode prop CopilotChat ignores (#8152) (a7c4dde)
- fix(react-native): pass CopilotChat's agent and thread to its hooks (#8136) (035c0db)
- fix(vue): forward every chat-view slot through CopilotSidebar and CopilotPopup (#8135) (117de16)
- fix(react-native): draw the interrupt element in the prebuilt chat (#8133) (bfb8236)
- fix(runtime): make OpenAIAssistantAdapter honor disabled tools (#8131) (c5d73ce)
- fix(genui)!: require canonical A2UI 1.0 messages (#8155) (57a2fbf)
- fix: correct generative UI schemas and eval evidence (#8121) (8e843ae)
- fix(react-core): preserve virtual chat position on width changes (#7370) (f1bab1d)
- fix: reuse frontend results when resuming interrupts (#7998) (6cfc310)
- fix(core): ignore malformed tool-call entries in the filter repair (#7984) (9cc2d2c)
- fix(core): pair reused tool-call ids by transcript order (#7996) (c6124c7)
- fix(runtime): carry the tool name onto LangChain ToolMessage (#7327) (e1281c7)
- fix(react-core): widen input and header slot types to accept plain components (#7170) (fa171c7)

### Other Changes

- Fix/2653: show loading indicator while chat thread is connecting (#7988) (590a6ca)

### Breaking Changes

- fix(genui)!: require canonical A2UI 1.0 messages (#8155) (57a2fbf)
  Gen UI requires version "1.0" and capability key "1.0".
  Pre-release v1.0 operations and capability envelopes are no longer accepted.
  Demos must update their payloads and align agent SDK/CopilotKit versions.

## 1.83.0 - 2026-10-28

### Other Changes

- Merge commit from fork (4693af4)

## 1.82.0 - 2026-10-27

### Features

- feat(runtime): send one request id per user request on the Intelligence lock call (#7936) (d028e14)
- feat(react-core,vue,angular): translate the chat's remaining hard-coded strings through labels (#7867) (4ca3a23)
- feat(showcase): add runnable Vue documentation (#6222) (136f515)

### Fixes

- fix(a2ui-renderer,react-core,vue): theme the A2UI basic catalog in dark mode (#7866) (6bc87e7)
- fix(react-core): treat runs started via runAgent as local in CopilotChat (#7889) (ed78b19)
- fix(runtime): pass BuiltInAgent's system prompt via streamText `system`, not `messages` (#7881) (8863a2a)
- fix(react-core): keep a tool call group's look from its first call (#8028) (ef8f126)
- fix(a2ui): omit component schemas from catalog context when includeSchema is false (React, Vue, Angular) (#7810) (a57920b)
- fix(react-textarea): join blocks, not text nodes, in editorToText (#7628) (7d1f273)
- fix(core): reopen MCP Apps while native approvals are pending (#7900) (b1d7e02)
- fix(runtime): only clone the response when afterRequestMiddleware is set (#8012) (2c74500)
- fix(runtime): keep error messages out of telemetry and honour a late opt-out (#8016) (063a7a9)
- fix: keep MCP URL credentials out of logs and validate MCP Apps CSP domains (#8017) (2d3f4ca)
- fix(react-textarea): fill the cleared block in replaceEditorText (#7626) (b0570a0)

## 1.81.0 - 2026-10-27

### Features

- feat: native generative UI (createGenerativeUI, tool and markdown transports, standard catalog, inspector pane) (#7819) (2aff26d)
- feat(runtime): add server-side Learning management methods (#7977) (6960c50)

### Fixes

- fix(inspector): accept local dashboards and retry Learning status (#7966) (44247a4)
- fix(runtime): run v1 service adapters through their own process() again (#7756) (2d7362b)
- fix(vue): keep CopilotChat full width in a flex row (closes PE-1053) (#8008) (0c7efff)
- fix(react-native): time out stalled streams, not long ones (#7954) (3b5617b)
- fix(shared): withhold unterminated numbers in partialJSONParse (#7950) (d01d9c7)
- fix(react-core): let a custom chat input layout grow its textarea (#7964) (3cc0e69)
- fix(runtime): handle pre-parsed request bodies in createCopilotNodeHandler (#7970) (37ed094)

### Breaking Changes

None

## 1.80.0 - 2026-10-24

### Features

- feat(react-core): collect reply ratings with comments for Automatic Learning (#7828) (4930320)
- feat(react-core): collapse tool calls made in a row (#7938) (f0a2490)

### Fixes

- fix(mcp-apps)!: give MCP App widgets an opaque origin by default (#7896) (b0c1736)
- fix(core): scope stopAgent and run aborts to one agent (#7920) (dd9f04b)
- fix(release): release @copilotkit/learning with the monorepo packages (#7949) (56c1056)
- fix(a2ui-renderer): return the onAction promise so dispatchAction waits for it (#7911) (6429c79)
- fix(mcp-apps-renderer): refuse open-links that resolve off-origin (#7635) (4177870)
- fix(a2ui-renderer)!: type createCatalog renderer props as the binder resolves them (#7815) (0ea6f28)
- fix(runtime): send RUN_ERROR when an SSE run fails instead of an empty stream (#7917) (3f73c87)
- fix(runtime): expose nested LangGraph tool metadata on copilotkit.actions (#7870) (08f41c8)
- fix(core): keep the error on tool calls that throw without a message (b4cb0ef)
- fix(core): set error on the tool message when a tool handler throws (59ba1aa)
- fix(core): don't move a tool result in front of reasoning stored before it (#7901) (7e8e10b)
- fix(core): always re-pair tool results with their calls before sending a run (#7877) (4225da2)
- fix(core): restore missing frontend tool results on reopen (#7847) (99f29ee)
- fix(react-core): preserve chat scroll after hidden host (#7425) (49c7f17)
- fix(react-core): accept a render-only useCopilotAction, and name the action in its config error (closes PE-921) (#7875) (d65c046)
- fix(react-core,vue,angular): name the chat's icon-only buttons from labels (#7865) (8c6620b)
- fix(runtime): keep tool-only assistant turns in afterRequestMiddleware messages (#7861) (a1f9a2f)
- fix(runtime-client-gql): declare the packages its published types import (#7818) (f46dcbb)
- fix(web-inspector): show Trajectory evidence on Learning Insights (#7812) (7b446f8)
- fix(react-core): don't stringify tool-hook deps (closes PE-848) (#7830) (d8a2ccb)

### Other Changes

- perf(core): avoid repeated tool-call repair (#7748) (2c19c57)
- docs(runtime): mark BuiltInAgentModel ids as suggestions, list current GPT-5 ids (#7957) (25bdfe6)
- refactor: remove unreachable modules from react-core, runtime and shared (#7918) (03198b0)
- perf(runtime): request only message ids for the run-start history lookup (#7796) (e29aa9f)

### Breaking Changes

- fix(mcp-apps)!: give MCP App widgets an opaque origin by default (#7896) (b0c1736)
  MCP App widgets now run in a sandbox without
  allow-same-origin, so they get an opaque origin and cannot use
  localStorage, sessionStorage, IndexedDB or cookies.
  Requests from a widget that need CORS, such as module scripts and fetch,
  are now sent with Origin: null. Serve public widget assets with
- fix(a2ui-renderer)!: type createCatalog renderer props as the binder resolves them (#7815) (0ea6f28)
  `createCatalog` renderers (and the deprecated
  `createA2UICatalog` `render`) now get props typed as the A2UI binder
  resolves them, so code written against the raw schema types can stop
  compiling.
  Call Action props as functions, for example `props.onPress()`, instead
  of reading them as action objects.
  Use bound props as plain values (`props.level` is a `number`) and drop
  handling of the `{ path }` and `{ call }` shapes, which renderers never
  receive at runtime.
  A plain `z.array(z.string())` prop now resolves to `any` like a child
  list, so annotate callback parameters, for example
  `props.children.map((id: string) => …)`.

## 1.79.1 - 2026-10-15

### Features

- feat(runtime): assign Trajectories to Learning Spaces on the server (#7601) (81ca993)

### Fixes

- fix(web-inspector): coalesce streaming transcript refreshes (#7832) (16a1b46)
- fix(a2ui-renderer): type RendererProps.children as (id, basePath?) (#7801) (5bdb483)
- fix(release): stop one scope's version line freezing another's (refs OSS-1107) (#6856) (93b2ecd)

## 1.79.0 - 2026-10-12

### Features

- feat(learning): name clicked controls with a privacy-safe label (refs PE-712) (#7769) (6b593cb)
- feat: evaluate request headers when each request is sent (sync and async builders) (#7510) (b7f0b96)

### Fixes

- fix(sdk-js): fold app context into the leading system message (refs PE-728) (#7759) (7e97c05)
- fix(react-core): keep CopilotChat visible beside the threads drawer in a flex row (closes PE-788) (#7780) (8de118e)
- fix(learning): debounce text edits and retire failed capture sockets (#7692) (04bc56a)

### Breaking Changes

- feat: evaluate request headers when each request is sent (sync and async builders) (#7510) (b7f0b96)
  A `headers` builder now runs when each request is sent,
  not on each provider render (React, Vue and Angular). A new token from the
  builder no longer reloads the thread list or rejoins realtime, so an app
  that switches users must remount the provider (for example
  `key={userId}`) or call `setHeaders`. Otherwise the new user keeps seeing
  the previous user's threads.

## 1.78.0 - 2026-10-09

### Features

- feat(react-core)!: start Trajectory capture for every learning object (#7747) (d38d016)

### Fixes

- fix(runtime): let COPILOTKIT_OPENAI_API choose the OpenAI API, and log the Chat Completions switch (refs PE-706) (#7754) (9158409)
- fix(runtime): keep slash model ids intact and use chat completions on OpenAI-compatible endpoints (refs PE-706) (#7726) (d1bdd92)
- fix(react-core,vue,angular): keep features enabled when the entitlement lookup times out (refs PE-533) (#7652) (be3a15c)
- fix(runtime): log a not-yet-created thread lookup at debug, not error (refs PE-678) (#7728) (c88c376)
- fix(runtime): default GoogleGenerativeAIAdapter to gemini-3.5-flash (#7716) (6b550dc)

### Other Changes

- docs: recommend Gemini 3.x model ids new API keys can call (refs PE-690) (#7715) (4dc033a)

### Breaking Changes

- fix(runtime): let COPILOTKIT_OPENAI_API choose the OpenAI API, and log the Chat Completions switch (refs PE-706) (#7754) (9158409)
  With `OPENAI_BASE_URL` set to a host other than OpenAI or Azure,
  `"openai/..."` model strings now use the Chat Completions API (#7726).
  Through a proxy in front of OpenAI (LiteLLM, Portkey, Helicone), models and
  options that only the Responses API supports, such as reasoning summaries,
  stop working. Set `COPILOTKIT_OPENAI_API=responses` to keep the Responses API.
- feat(react-core)!: start Trajectory capture for every learning object (#7747) (d38d016)
  A `learning` object without `trajectoryId` now starts capture after mount.
  To keep starting capture yourself with `startTrajectory()`, add
  `autoStart: false`, for example `learning={{ onError, autoStart: false }}`.

## 1.77.2 - 2026-10-08

### Features

- feat(runtime): tell apart Trajectory setup errors at connect (#7699) (8bd4389)

## 1.77.1 - 2026-10-07

### Features

- feat(react-core): add groupMessages to CopilotChatMessageView (#7650) (0143a22)
- feat(web-inspector): remote HUD copy and destinations (#7667) (b111c24)
- feat(core): link chat Threads to authenticated Trajectories after a run starts (#7645) (9a0db13)
- feat(core): let a frontend tool resume its pending calls on reconnect (#7615) (a0480fa)

### Fixes

- fix(runtime): keep MCP resource reads off conversation locks (#7678) (e7c023f)
- fix(shared): guide generated UI handlers to render results (#7679) (8a458e7)
- fix(runtime): retry thread-lock renewal within the lock TTL (#7569) (abf8182)
- fix(runtime): ping Intelligence sockets every 15s so 30s proxy idle timeouts don't drop runs (#7568) (75f5721)
- fix(runtime): a thread that does not exist yet is not a server error on read (#7430) (b8c331e)
- fix(opengenui): define the ready-DOM initialization contract (#7662) (d966b88)
- fix(react-core): wait for thread replay before sending prompts (#7657) (0a2e6d0)
- fix(runtime): let the v2 runtime start on Cloudflare Workers (#7609) (7f40d35)
- fix(react-core): make useCoAgent's start, run and stop work, through the v2 core (#7610) (6373ce7)
- fix(runtime): stop naming a stale middleware version in the MCP Apps policy error (#7612) (f21e006)

### Other Changes

- chore(deps): bump @ag-ui/\* to 1.0.2 (PNI-551) (#7648) (d4afb51)

## 1.77.0 - 2026-10-02

### Features

- feat(react-core): make intelligence indicator auto-mount configurable (#6612) (a161b38)
- feat(learning): capture raw browser activity as AG-UI events (#7556) (1840e7c)
- feat(mcp-apps): consolidate the Vue and Angular hosts onto the shared package (#7161) (06f61ae)
- feat(web-inspector): add an option to hide the Inspector indefinitely (#7542) (20ee84c)

### Fixes

- fix(deps): bump @ag-ui/langgraph to 0.0.44 so a stop cancels the LangGraph run (#7600) (f1a9bb6)
- fix(a2ui): keep generated controls from submitting host forms (#7392) (214614a)
- fix(react, vue): preserve popup rounded corners (#6473) (0629f84)
- fix(a2ui-renderer): contain malformed component values (#7583) (a9b1c26)
- fix(core): pass ContentPart[] tool handler results through to the tool message (#7544) (579d0f7)
- fix(web-inspector): send onboarding_run_id on the Learning setup prompt click (#7561) (c69b965)
- fix: preserve LangGraph catalogs with merged AG-UI properties (#7558) (9c6f1dd)

### Other Changes

- Improve Inspector conversation readability and tool-call presentation (#7374) (632b050)
- docs(runtime): document the agentId the Intelligence threads list requires (refs PE-476) (#7562) (16dbbdf)

## 1.76.0 - 2026-09-30

### Features

- feat: AG-UI 1.0 for CopilotKit (#7270) (7693a04)

### Fixes

- fix(runtime): stop reusing per-response provider ids as message ids (#7522) (5832fff)
- fix(web-inspector): fit and scale the Inspector on small screens (#7529) (5135c56)
- fix(runtime): prefix MCP tools whose names collide instead of dropping them (#7495) (c7c4538)

## 1.75.2 - 2026-09-30

### Fixes

- fix(react-core): use new run IDs for standard interrupt resumes (#7001) (081e745)
- fix(vue): stop cloning run state six times per row for message slots (#7525) (bd39b04)

## 1.75.1 - 2026-09-29

### Features

- feat(angular)!: render A2UI without Lit and support web component cat… (#7504) (b3d1aad)

### Fixes

- fix(core): distinguish Intelligence replay errors from live failures (#7353) (278a78d)
- fix(mcp-apps-renderer): follow the host page's dark theme (#7467) (2476de1)
- fix(runtime): forward imported backend thread identity (#7489) (5fd09ab)
- fix: PE-440 onboarding docs gaps; un-deprecate sdk-js/langgraph (#7518) (7a7a500)
- fix(react-core): compare purity-scan entry keys with forward slashes (#7445) (a1fbc07)

### Breaking Changes

- feat(angular)!: render A2UI without Lit and support web component cat… (#7504) (b3d1aad)

## 1.75.0 - 2026-09-28

### Features

- feat(react-core): add transformMessages to CopilotChatMessageView (#7488) (eb460b3)

### Fixes

- fix(core): keep the reconnect cursor when a control frame repeats an old checkpoint (#7490) (d3c36bb)
- fix(runtime): enforce basePath segment boundary in single-route mode (#7341) (15437bb)

### Upgrade notes

- `@copilotkit/react-core` now requires `@tanstack/react-virtual` `^3.14.13` (#7488).
  A 3.13.x entry already in your lockfile satisfied the old `^3.13.0` range and keeps a
  one-frame scroll twitch in long chats. If your lockfile has an older version, update it
  (e.g. `pnpm update @tanstack/react-virtual`).

## 1.74.0 - 2026-09-25

### Features

- feat(web-inspector): support targeted notifications in What's New (#6956) (9434edd)
- feat: consume learned skills from multiple containers across SDKs (#7384) (6252d10)
- feat(web-inspector): track launcher HUD impressions and actions (#7376) (bbf420b)

### Fixes

- fix(threads-drawer): never lock the drawer on an unresolved entitlement (#7441) (f3961c1)
- fix(core): stop refreshing realtime credentials for a socket that never opens (#7421) (a933af0)
- fix(react-core): stop per-message state cloning and the virtual-scroll tug of war (#7243) (5b02c02)
- fix(runtime): stop a Memory policy that grants nothing from failing the run (#7352) (eb594d6)
- fix(web-inspector): tell the automatic HUD intro apart from a user open (#7381) (ad5d77d)

### Other Changes

- Use first user message when thread naming fails (#7007) (8711d85)

## 1.73.3 - 2026-09-22

### Features

- feat(onboarding): copy a hosted prompt link instead of the CLI command (refs PE-217) (#7348) (6f8d0ae)

### Fixes

- fix(inspector): keep conversation results and failures accurate (#7361) (9b3ccbb)

## 1.73.2 - 2026-09-22

No changes since last release.

## 1.73.1 - 2026-09-21

This release makes Express an optional peer dependency so Express 5 apps can compile against the runtime, adds a `messageFilter` for trimming conversation history, and fixes several human-in-the-loop, MCP, and Intelligence transport issues across the client and runtime.

## Breaking Changes

### `@copilotkit/runtime`: Express is now an optional peer dependency (#7278)

`express` is no longer a hard dependency of `@copilotkit/runtime`. It moves to an optional peer dependency with a widened range of `^4.18.0 || ^5.0.0`. This fixes compilation failures for Express 5 apps, where the runtime previously shipped Express 4 types and `app.use(copilotRouter)` failed with a missing `.param()` type error.

**What you need to do:**

- **If you mount the Express adapter,** install Express yourself: `npm install express` (`^4.18.0 || ^5.0.0`). Hono, Next.js, and Node consumers no longer install Express transitively (a saving of ~68 packages / 3.9 MB).
- **If you're on npm/yarn and previously relied on hoisted Express**, you must now declare it directly.
- **If you're pinned to Express `< 4.18`**, npm installs will fail with `ERESOLVE` until you upgrade. (The floor moved from `^4.21.2` to `^4.18.0`; the security-floor choice is now yours to make.)

**Type changes:**

- `CopilotExpressRouter` is now declared structurally rather than as Express's own `Router`. The methods consumers use (`use`, `get`, `post`, `put`, `patch`, `delete`, `options`, `all`, `route`, `param`) are all preserved, so mounting and configuring the returned router keeps compiling. The internal `stack` member is no longer typed.
- `createCopilotEndpointSingleRouteExpress` now returns `CopilotExpressRouter` rather than Express's `Router`. If you annotated its result as `: Router`, widen the annotation.
- Handler parameters on the structural methods are typed as `any`, so handlers are no longer type-checked against Express's `Request`/`Response`.

If you mount the Express adapter without Express installed, you'll now get a clear error at call time telling you to install it or use the Hono adapter instead.

v1 users are unaffected — `copilotRuntimeNodeExpressEndpoint` delegates to the Hono node-http endpoint and never imported Express.

## Features

- **`@copilotkit/core`, `@copilotkit/react-core`: trim the history sent to a runtime agent (#6926).** A new `messageFilter` lets you rewrite the conversation history CopilotKit sends on each run — useful when your backend already stores the thread (LangGraph, Mastra, Strands, etc.) and re-sending it inflates request bodies or duplicates context. Set it via the `messageFilter` prop on `<CopilotKit>` (also available on Vue, Angular, and React Native providers) or `CopilotKitCore`:

  ```tsx
  <CopilotKit
    runtimeUrl="/api/copilotkit"
    messageFilter={(messages) => messages.slice(-1)}
  >
    {children}
  </CopilotKit>
  ```

  The filter rewrites only the request body — the rendered transcript is untouched. Tool-call/result pairs are automatically repaired so a trimmed pair can't produce a protocol error, and a filter that throws or returns invalid data falls back to the full thread with a warning. Intelligence and suggestion runs are exempt. It applies to runtime-discovered agents too.

- **`@copilotkit/react-core`: `useFrontendTools` for variable-length tool lists (#6994).** Register a set of frontend tools built from state, props, or a backend response — something `useFrontendTool` (singular) couldn't do since it registers exactly one tool per call.

  ```tsx
  useFrontendTools(
    reports.map((report) => ({
      name: `open_${report.id}`,
      description: `Open the ${report.title} report`,
      handler: async () => navigate(`/reports/${report.id}`),
    })),
    [navigate],
  );
  ```

  The hook keys on a value signature (including `description`), removes exactly the tools a render registered when they drop out of the array, and compares `deps` by identity so a changed callback re-registers correctly. Exported from `@copilotkit/react-core/v2` and `/v2/headless`.

## Fixes

- **`@copilotkit/react-core`: v2 entry can now be imported from a server component (#7328).** The v2 entry previously carried star re-exports of external packages, breaking builds on Next.js App Router (Next 15 with webpack by default, and Next 16 with webpack) when `CopilotKitProvider` was placed in `app/layout.tsx`. Exports are now listed explicitly; the public surface is unchanged.

- **`@copilotkit/react-core`, `@copilotkit/vue`: stable chat row keys prevent HITL remount flash (#6152).** Chat rows were keyed by `message.id`, but a message's id can change mid-turn (e.g. LangChain swapping a placeholder id for the provider's final id). This caused rows to remount — visibly flashing a rendered HITL approval card during a tool's `executing → complete` transition. Rows are now keyed stably using tool-call ids as anchors, with zero behavioral change for conversations without tool calls.

- **`@copilotkit/core`, `@copilotkit/vue`: wait for the user on provider HITL tools, and abort wildcard handlers (#7315).** Vue's `humanInTheLoop` provider prop resolved immediately instead of waiting for user input, so the HITL UI flashed and disappeared; it now stays pending until `respond` is called and brings the prop path to parity with React and the `useHumanInTheLoop` composable. Separately, wildcard (`name: "*"`) tool handlers in core never received the abort signal, so a wildcard HITL tool stayed pending forever when the run was stopped — they now receive it.

- **`@copilotkit/runtime`: resolve v1 agents per request so actions and MCP see the caller (#7157).** The v1 `CopilotRuntime` shim resolved agents once at startup. Now:
  - A dynamic `actions` function runs per request with that request's `forwardedProps` and URL.
  - Request-supplied `mcpServers` / `mcpEndpoints` are honored.
  - MCP clients are keyed by credential (plus the client factory and endpoint config) rather than by URL alone, fixing cross-tenant client sharing (#2407). The cache is process-wide, LRU-capped at 100, closes evicted clients, and keeps clients alive while a run is calling their tools. MCP endpoint details are redacted in logs and tool descriptions.
  - A caller-supplied `agents` factory is now actually invoked per request instead of being discarded.
  - Tools attach to a per-request clone, so concurrent requests can't see each other's tools.

  **Note:** because MCP destinations are now caller-controlled, deployments that don't intend browser-chosen servers must reject them in their own `createMCPClient`. `runtime.instance.agents` is now a per-request factory function at runtime — resolve it with `resolveAgents(runtime.instance.agents, request)`.

- **`@copilotkit/core`, `@copilotkit/runtime`: Stop cancels only the run the client aborted (#6982).** Pressing Stop could cancel a newer run started on the same thread. The client now sends the specific `runId` it started (only while it can prove that run is still its own open run on that thread), and the runtime parses an optional `{ runId }` body for every runtime kind. Bodies carrying any other key, or non-JSON, are rejected with `400`. Old and new clients/runtimes remain compatible in every combination. (`@copilotkit/sqlite-runner` still ignores `runId`, so run-scoped stops behave thread-wide there.)

- **`@copilotkit/core`: honor single-route transport for Intelligence chat (#7069).** Intelligence chat and reconnect now use the configured single-route mount instead of posting to unsupported `/agent/{run,connect}` paths. Trailing slashes on the runtime URL are preserved, and Intelligence join requests no longer follow redirects (preventing chat bodies from being forwarded elsewhere).

- **`@copilotkit/core`: carry a changed runtime mode onto a preserved proxy agent (#7178).** If a runtime changed mode under an open page (e.g. a redeploy dropping `intelligence` to `sse`), every later run kept taking the Intelligence delegate path and threw. The new mode is now pushed onto the preserved agent, with any stale delegate torn down safely — no full reload needed.

- **`@copilotkit/web-inspector`: let embedding pages own the thread title (#7336).** Added a `showThreadTitle` property (defaulting to `true`) so hosts that render their own thread heading can hide the Inspector's duplicate while keeping the conversation toolbar, tabs, messages, and metadata drawer.

- **`@copilotkit/web-inspector`: add Intelligence access and preserve Learning shortcuts (#7194).** The Learning results view header now has an **Open Intelligence** button that opens the runtime-provided app origin (including custom deployments). Existing scoped Learning shortcuts retain their destinations, new-tab behavior, and telemetry.

## Other Changes

- **`@copilotkit/web-inspector`: aligned Inspector navigation and thread conversation layout (#7334).** Saved threads now open in a conversational view using the existing message renderer, with terminology updated to **Rich Threads**, **Automatic Learning**, and **Conversation**. The thread title and conversation actions stay visible while scrolling, the thread list can be hidden, and Expand/Collapse controls are unified into a single toggle. The event timeline, raw AG-UI events, state, and metadata remain accessible.

- **`@copilotkit/shared`: reuse attachment and rich UI event transforms (#7272).** Attachment content construction now lives in `@copilotkit/shared` and is reused across frameworks. A new `@copilotkit/shared/event-transforms` server-only entry adds `transformRecordedEvents`, letting importers pass recorded AG-UI events through the Open GenUI and A2UI converters without executing agents or tools.

## 1.73.0 - 2026-09-19

This release brings automatic Learning skill delivery to BuiltInAgent, more resilient SSE streaming, and richer runtime telemetry, alongside a set of targeted fixes across core, react-core, and Vue.

## Features

- **BuiltInAgent can now consume published Learning skills** through an optional `learnedSkills` configuration — no wrapper or separate adapter package required (#7254). Classic mode automatically adds the catalog and executable skill tools, and factory callbacks receive `{ catalog, tools }`. When skills are available, classic mode now defaults to 10 steps so the model can act on loaded guidance; an explicit `maxSteps` still takes precedence.
- **Runtime telemetry now reports which vendor a run actually reached** (#7183). Because the AI SDK reports the same provider label (e.g. `openai.responses`) whether a model points at OpenAI, Azure, OpenRouter, or a local endpoint, runs now emit a classified `llmHostClass` derived from the resolved endpoint. Only the closed classification is emitted — never the raw host — so customer-identifying details such as Azure resource names stay out of telemetry.

## Fixes

- **Keep quiet SSE streams alive** (#6984). Long-running reasoning or slow tools could leave a stream silent long enough for proxies, load balancers, or browsers to drop the connection. The runtime now writes a `: keep-alive` SSE comment after a configurable idle period. A new `sseKeepAliveIntervalSeconds` option controls this (default 15, `0` disables); the interval is idle-based, so active streams add nothing.
- **Finalize suggestion streams without buffering events** (#6983). The suggestion path no longer retains every provider event in memory just to close unfinished messages and tool calls at the end. A new incremental finalizer in `@copilotkit/shared` observes events as they stream and keeps only the ids of open lifecycles.
- **Serve the debug event feed only where it was asked for** (#7210). The `GET /cpk-debug-events` feed was previously served whenever `NODE_ENV` was unset, meaning a plain `node server.js` could expose full conversation content. The feed is now gated on a single predicate: either `debug` is explicitly enabled on the runtime, or `NODE_ENV` is exactly `"development"`. See the migration note below.
- **Unsample anonymous runtime telemetry and emit each event once** (#7177). Anonymous events are no longer locally sampled by default, and v1 root-runtime requests no longer emit duplicate rows for each per-request event. Every event now carries a `telemetry_surface` field (`"v1"` or `"v2"`), and the surviving events carry better attribution, including accurate `requestType` values. `COPILOTKIT_TELEMETRY_SAMPLE_RATE` remains available as an opt-down, and `COPILOTKIT_TELEMETRY_DISABLED` remains the opt-out.
- **Name the real replacement in v1 deprecation notices** (#7212). Several v1 exports claimed no v2 replacement existed when one did. Deprecation tooltips now point `LangGraphHttpAgent` to `HttpAgent` from `@ag-ui/client`, and the endpoint factories (`copilotRuntimeNextJSAppRouterEndpoint`, `copilotRuntimeNodeHttpEndpoint`, `copilotRuntimeNodeExpressEndpoint`) to their renamed v2 handlers.
- **Warn in development when a tool is registered with no parameters schema** (#7206). A tool registered without a `parameters` schema is advertised to the model as taking no arguments, with no prior signal to the developer. Core now emits a development-only warning (once per tool) that names the tool and explains how to fix it — including writing `parameters: z.object({})` to declare a zero-argument tool on purpose. Production builds are unaffected.
- **Keep the `runtimeUrl` trailing slash for single-route requests** (#7033). A `runtimeUrl` such as `https://host/service/copilotkit/` was slash-stripped before use, so single-route requests hit the slash-free URL. Because a trailing slash can select a different proxy or gateway location, the endpoint is now used verbatim for single-route targets, while path-joined REST routes still avoid double slashes. There is no behavior change for URLs without a trailing slash.
- **Include readable context in `CopilotTask`** (#6474). `CopilotTask` can once again include entries registered through `useCopilotReadable`. Readable context is bridged from `getContextForAgent()` and appended without replacing existing document/tree output, and agent-scoped contexts remain filtered.
- **Vue: replace listener introspection with reactive callbacks** (#7188). Vue scoped slots could lose a statically declared `@stop` listener after transitioning from idle to running, because capability gating relied on non-reactive vnode props. Scoped-slot command handlers are now always callable, with capability gated by explicit `canStop`, `canAddFile`, and `canTranscribe` flags on `#input` and `#welcome-screen`. See the migration note below.
- **Allow a plain `FC` for the `chatView` slot** (#7126, #7156). `chatView` no longer requires namespace static members; a normal `FC<CopilotChatViewProps>` now assigns without `Object.assign` or a cast. This is a type-only change.
- **Ship missing license notices** (#7125). The `@copilotkit/shared` and `@copilotkit/vue` packages declared MIT but omitted their license files; these now include explicit MIT `LICENSE` files.

## Documentation

- Stopped promising tool-argument validation across the `useFrontendTool` reference pages for react-core, Vue, and react-native (#7215). These schemas drive the advertised tool schema and TypeScript inference; runtime arguments are JSON-parsed but not validated against the schema.

## Breaking Changes

### Debug event feed gating (#7210)

If your self-hosted runtime relied on the debug event feed being served with an unset or non-`development` `NODE_ENV`, it will now return `404`. To restore access:

- Set `NODE_ENV=development`, **or**
- Explicitly enable `debug` on the runtime, which works in any environment.

Production (`NODE_ENV=production`) behavior is unchanged.

### Vue chat slot capability gating (#7188)

Custom `#input` and `#welcome-screen` slots now always receive command handlers, so `v-if="onStop"` is no longer a reliable capability signal. If you gated custom controls on the presence of `onStop`, switch to the new `canStop` (and sibling `canAddFile` / `canTranscribe`) flags. Default controls are unchanged.

### Telemetry emitter renames (#7177)

The `telemetry_emitter` values for the Python and .NET runtimes were normalized to `runtime-python` and `runtime-dotnet` (from `native-python` and `native`). If you filter telemetry on these emitter values, update your queries accordingly.

## 1.72.0 - 2026-09-15

This release repairs several v1 runtime surfaces that were silently broken since v1.50.0 and removes the deprecated `useRenderTool` shim from React Native.

## Breaking Changes

### React Native: `useRenderTool` no longer accepts `description` or `handler` (#7118)

`@copilotkit/react-native` now re-exports react-core's `useRenderTool` directly and no longer ships its own render-tool implementation. The routing shim introduced in 1.68 — which forwarded calls carrying `description` or `handler` to `useFrontendTool` — has been removed.

**Migration:**

- A `useRenderTool` call that passes `description` or `handler` no longer type-checks and no longer registers a tool. Rename it to `useFrontendTool` with the same config object. The compiler error is `TS2769: No overload matches this call` (the offending property is named in the nested per-overload detail).
- A render body reading `args` still needs to be renamed to `parameters`; the shim never covered this.
- The wildcard `name: "*"` continues to paint unmatched tool calls without registering a tool named `*`.

## Fixes

### Runtime: v1 `actions` and `mcpServers` execute again (#6931)

In-process `action.handler` and MCP `tool.execute` were advertised to the model but never invoked — every call returned `undefined`, producing a malformed `TOOL_CALL_RESULT` with no `content` that reached the browser as a Zod error. Both are now restored, and actions that genuinely cannot run return a readable string instead of `undefined`. Additional fixes:

- `mcpServers` is now attached independently of `actions`, so MCP-only runtimes receive their tools.
- Tool attachment is now idempotent — repeated endpoint construction no longer advertises duplicate copies of every action to the model.
- MCP endpoints that were unreachable at first resolution now retry and recover instead of staying toolless for the runtime's lifetime.

### Runtime: adapter configuration is honored (#6931)

- `ExperimentalOllamaAdapter` now builds a real model from Ollama's OpenAI-compatible endpoint (fixing `Unknown provider "ollama"`) and accepts a new `baseUrl` option to name a host.
- `UnifyAdapter` now falls back to `process.env.UNIFY_API_KEY` instead of authenticating with the literal placeholder string, which caused 401s on the default path.
- `GoogleGenerativeAIAdapter` now uses the configured `apiKey` and honors the `apiVersion` option when the caller sets it (carried on the base URL). The provider default of `v1beta` is left untouched.

### Runtime & React Textarea: MCP auth and CopilotTextarea crash (#6931)

- The MCP `sse` transport now sends auth headers correctly (wrapped in `requestInit`), so servers requiring authentication no longer answer 401 and silently fail to connect.
- `CopilotTextarea` insertion/editing no longer throws `TypeError: runtimeClient.asStream is not a function`. It now returns an empty stream (matching the autosuggestions hook) with a one-time warning that the v1 backend it relied on was removed in v1.50.0.

**Note:** `LangChainAdapter` still throws, and `BedrockAdapter` was intentionally left unchanged — both require separate design decisions.

## 1.71.2 - 2026-09-12

This release adds native Intelligence runtime support to `@copilotkit/runtime` and improves how the Inspector handles ephemeral threads.

## Features

- **Native Intelligence runtimes and shared conformance** (#6967): The TypeScript runtime now consumes the released `@ag-ui/mcp-apps-middleware@^0.1.0` and runs against the same cross-language conformance suite as CopilotKit's native runtimes. This release also includes several runtime hardening fixes:
  - Enforces MCP tool visibility filtering and unambiguous account/proxy selection, rejecting proxy requests outside the selected agent scope.
  - Preserves identity and request-boundary contracts — SDK update precedence and mounted routing are retained, browser identity aliases can no longer override the authenticated user, and stop requests are cloned before application authentication consumes the body.
  - Validates AG-UI tool arguments against their JSON schemas, keeping relaxed structured output limited to the A2UI tool.
  - Preserves safe failure reporting and completion analytics — failures are reported without private diagnostic payloads, and completion counts are retained for streams containing `RUN_ERROR`.
  - Advertises and consumes the January MCP Apps MIME type correction (`text/html;profile=mcp-app`).

## Fixes

- **Preserve the ephemeral Threads upgrade path in the Inspector** (#7098): The Inspector no longer treats any Threads list endpoint as durable Threads support. OSS apps using an in-memory agent runner can now inspect ephemeral conversations while still seeing a clear path to durable Threads:
  - The full Rich Threads setup CTA is shown when Threads are unavailable, or when Intelligence is off and no local threads exist.
  - When the first ephemeral thread appears, the Inspector switches to the thread list with a "Keep your threads" banner explaining that history can disappear on restart.
  - "Make them permanent" opens the full setup view inline, with a sticky "Back to your threads" link to return to local history.
  - The banner and setup override are removed once Intelligence becomes available.
- **Remove optional feedback prompt copy from Inspector onboarding** (#7099): Dropped an unnecessary optional diagnostic-feedback instruction from the shared feature setup prompt used by Threads and Learning, while retaining the instruction not to reveal credentials.

## 1.71.1 - 2026-09-11

This release focuses on runtime MCP fixes, React hook performance, and improvements to the Inspector's onboarding experience.

## Fixes

### Runtime

- **MCP SSE headers now reach the wire** (#6930): v2 MCP `sse` servers accepted a `headers` auth map (for example, `Authorization: Bearer …`), but those headers were never sent, causing auth-required servers to 401 and drop their tools from the run. Headers are now passed via `requestInit`. No public type change.
- **Removed a duplicate `@ag-ui/client` install** (#7095): `@copilotkit/runtime` bundled `@ag-ui/mcp-middleware@0.0.1`, which pinned `@ag-ui/client` as an exact dependency and nested a second copy alongside the one consumers already had. Because `@ag-ui/client` carries types, the duplicate produced confusing type errors (for example, a mismatch naming a private `_debug` property) for anyone also depending on `@ag-ui/client`. Bumping to `0.0.2` moves the client to a peer dependency, so it resolves to the host's copy.

### React Core

- **Stopped unnecessary `useInterrupt` re-renders** (#6969): `useInterrupt` receives interrupt events through its own agent subscription, but was still re-rendering on every message, state, and run-status update. It now skips that update subscription entirely.

### Web Inspector

- **Unified locked Threads onboarding** (#7094): Threads availability is now gated on the Runtime Threads capability rather than license metadata, so every locked state shows the same Rich Threads setup guidance (product header, Copy setup prompt, Talk to an Engineer CTA, and video). Empty Threads views no longer display local example threads.
- **Learning setup prompt now targets Learning** (#7037): The Learning pane's "Copy setup prompt" button previously copied a Threads prompt (`--intent add-rich-threads`) and announced "Threads setup prompt copied." It now correctly targets Learning (`--intent add-learning`), including the accessible label. Learning does not require the Threads feature.
- **Hide enabled features from the launcher HUD** (#7075): The launcher heads-up display no longer shows Rich Threads or Automatic Learning once they're enabled. When only the dismiss action remains, the HUD collapses to a compact, centered state with no pointer.

## Improvements

### Web Inspector

- **Shorter copied onboarding prompt** (#7030): The prompt copied from the Inspector and feature cards now opens with a single command — `npx --yes copilotkit@latest onboard start --run <run-id>` — instead of two sentences of coding-agent identification. Identification moves into the prompt graph. The old wording still works against the published CLI.
- **Feature buttons point at CLI intent routes** (#7004): The Inspector's seven per-feature "Copy setup prompt" buttons now emit `onboard start … --intent <slug>`, targeting the CLI's feature routes instead of duplicating setup prose in the Inspector. Each tile maps to exactly one intent, enforced by the type system and a test.

### Skills

- **Consolidated packaged skills** (#7029): The nine packaged knowledge skills have been replaced with two entry points (`copilotkit` and `copilotkit-cli`) that look answers up rather than restating a stale copy of the documentation. As part of this, the `skills` directory is no longer included in the published tarballs for `@copilotkit/react-core`, `@copilotkit/runtime`, and `@copilotkit/a2ui-renderer`.
- **Audited react-core skill claims** (#6997): Corrected several stale or incorrect citations and stopped documenting Cloud keys (`publicApiKey` / `publicLicenseKey`) as the path to CopilotKit Intelligence, which is configured server-side on the runtime.

## 1.71.0 - 2026-09-09

This release converges React Native's render-tool hooks onto react-core, improves Copilot context timing during page navigation, and adds provider-level agent configuration. It also includes fixes for nullable tool schemas, the Vue human-in-the-loop lifecycle, and the Inspector experience.

## Breaking Changes

### `@copilotkit/react-native`: render-tool hooks converged onto react-core (#6533)

React Native's `useRenderTool` was previously an alias that forwarded to `useFrontendTool`, which caused a range of subtle bugs — most notably, a wildcard renderer (`name: "*"`) registered a frontend tool literally named `*` rather than a display-only fallback. This release removes React Native's own implementation and re-exports core's two distinct hooks, so each capability has exactly one implementation — and `"*"` works as a real wildcard on React Native for the first time.

**What's removed:** `RenderToolProps`, `RenderToolFunction`, and `UseRenderToolOptions` are gone from `@copilotkit/react-native`. `useRenderTool` still exists this release as a **deprecated shim** that routes by call shape and warns in development (once per tool name); it is scheduled for removal in the next minor.

**Migration:**

| Before                                                                    | After                                                                                                    |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `useRenderTool({ name, description, parameters, handler, render }, deps)` | `useFrontendTool({ …identical object }, deps)` — the shim keeps this working with a warning this release |
| renderer-only registration (previously impossible)                        | `useRenderTool({ name, parameters, render, agentId? }, deps)`                                            |
| wildcard registered a tool named `*`                                      | `useRenderTool({ name: "*", render })` — now works like the web                                          |
| render props `{ args, status, … }`                                        | `{ parameters, status, … }` — **not** covered by the shim; the render body still needs the rename        |
| `RenderToolProps<T>` (args-shaped)                                        | `RenderToolProps<S>` (parameters-shaped, generic over schema)                                            |
| bare `RenderToolProps`                                                    | now requires the schema type argument (`TS2314`)                                                         |
| `UseRenderToolOptions<T>`                                                 | gone — write the config inline                                                                           |
| `RenderToolFunction<T>`                                                   | gone — use the opt-in `FrontendToolRenderFunction<T>` from `/headless` to narrow renderer return types   |

Note that some call shapes (hoisted configs, spread props, and untyped/`@ts-nocheck` call sites) will not be caught by the compiler — the shim's development warning is the only signal for those, so audit them by hand. `status` also moves from the `ToolCallStatus` enum to core's string-literal union; this is not a break, as enum members remain assignable to their own literal types.

## Features

- **`@copilotkit/react-core`: provider-level agent selection** (#6892). You can now set a default agent directly on `CopilotKitProvider` via the `agentId` prop, rather than only on `<CopilotChat>` or the v1 compatibility component. It acts as the last fallback before the default agent and is consulted by `CopilotChat`, `CopilotThreadsDrawer`, `useAgent`, `useSuggestions`, and nested chat configuration — an explicit `agentId` still wins everywhere. Sibling chats keep their own thread identities.
- **`@copilotkit/react-core`: renderers can return `null`** (#6533). Tool-call renderers may now return `null` to intentionally suppress UI, via widened return types on `useRenderTool` and `defineToolCallRenderer`. This reaches React Native consumers as well.
- **`@copilotkit/web-inspector`: escape actions for Learning setup** (#6995). The Learning onboarding flow is now reversible: a "Go back" action returns to the overview, and you can re-copy the setup prompt without leaving the flow, with copy confirmation, automatic reset, and failure feedback.

## Fixes

- **`@copilotkit/react-core`: v1 readables register before sibling effects run** (#6968). `useCopilotReadable` now registers in a layout effect instead of a passive effect, so an earlier-mounted consumer (such as a chat's connect request) no longer runs against an empty context store during page transitions.
- **`@copilotkit/runtime`: accept nullable frontend tool schemas** (#6958). Nullable tool fields that reach the built-in agent as `anyOf: [{type: "string"}, {type: "null"}]` no longer throw `Invalid JSON schema`. Required nullable fields still require a value; optional fields can be omitted; invalid non-null values still fail validation. Covers nullable unions, arrays, and Zod-generated fields.
- **`@copilotkit/vue`: human-in-the-loop lifecycle aligned with React** (#5965). `useHumanInTheLoop` now honors its `AbortSignal` (rejecting aborted or in-flight interactions with an explicit abort error instead of hanging), exposes the full render contract including `toolCallId` and static `agentId`, routes statuses through an exhaustive check, and preserves exact scoped-renderer cleanup on scope disposal.
- **`@copilotkit/react-core`: improve Inspector message shortcuts** (#6974). Message shortcuts now stay in sync with Inspector visibility. Adds a wrench shortcut with a hover menu and a hide-until-reload action, adds `CopilotChat.inspectorTools` (with provider settings taking precedence), and restricts the Inspector to local development.
- **Release notes now actually ship** (#6830). GitHub Release bodies were falling back to a bare `Release <tag>` because the generated notes were gitignored and never reached the release branch. Release notes are now recorded in a source-controlled `CHANGELOG.md` per release lane, scoped to the packages in each lane, and read back as the release body. (This is the machinery producing these very notes.)
