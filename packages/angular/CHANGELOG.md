# Changelog — angular lane

`@copilotkit/angular`, which versions independently of the monorepo packages
(`scopes.angular` in `release.config.json`).

`release / create-pr` prepends a section here for each release, and
`release / publish` reads the newest section back as the GitHub Release body.
To change what ships, edit the section on the release PR branch before merging.

Entries begin with the first release cut after this file was added. The file
this replaces was a changesets-era artifact that stopped at `1.54.3`, from
before the lane split off onto its own `0.x` line, and it is recoverable from
git history (`git show angular/v0.5.0:packages/angular/CHANGELOG.md`).

## 0.7.0 - 2026-12-07

This release brings native generative UI to Angular, adds support for new MCP Apps display and model-context capabilities, and includes several accessibility and interrupt-handling fixes.

### Features

- **Native generative UI for Angular** (#8105). Angular apps can now let the agent render its own Angular components in the chat or in named places on the page, using the same A2UI v1.0 operations as React. Enable it with `provideGenerativeUI({ ui })` and import `@copilotkit/angular/generative-ui`. Includes all 69 components of the standard catalog. Optional heavy libraries (chart.js, MapLibre, Lucide, highlight.js, KaTeX) load lazily through the `/chart`, `/map`, and `/icons` entries and the chat markdown transport.
- **MCP Apps fullscreen display mode** (#7760). Widgets can request fullscreen through `ui/request-display-mode`. Fullscreen renders in a native `<dialog>` in the browser's top layer, so it fills the viewport, with an exit button, Escape support, and page scroll locked until fullscreen ends. Widget content stays mounted across mode changes, and the previous inline height is restored on return. Keep widgets inline with `provideMCPApps({ hostContext: { availableDisplayModes: ["inline"] } })`.
- **MCP Apps model context sharing** (#7811). A widget can report its state (a selection, filters, a cart) with `ui/update-model-context`, and that state rides along with the next runs of the conversation. Off by default; enable it with `provideMCPApps({ modelContext: true })`. Enable it only for trusted MCP servers, since the widget's state is sent to the agent.
- **Expose every frontend tool to WebMCP** (#8577). A new `defaultWebMCPTools` option on `provideCopilotKit` (default `false`) exposes every eligible frontend tool through WebMCP when enabled. A tool's own `webmcp` value always wins; render-only and human-in-the-loop tools are never exposed. WebMCP registrations now follow the owning injector's lifecycle and are released when it is destroyed.
- **Translatable chat labels** (#7867). The chat's remaining hard-coded strings now route through the `labels` config, including the reasoning header's "Thinking…" and the attachment remove and play buttons. Each keeps its current English text as the default.
- **Accessible names for icon-only chat buttons** (#7865). The send/stop, scroll-to-bottom, and branch-navigation buttons now take accessible names from `provideCopilotChatLabels`, so screen readers announce them and apps can translate them. The send button announces whether it sends or stops a run.

### Fixes

- **Assistant message classes and default capabilities agent** (#8132). `CopilotChatAssistantMessage` now applies the `assistantMessageClass` input to its container, and `injectCapabilities()` with no agent id falls back to the `"default"` agent when there is no chat configuration provider, instead of throwing.
- **Reuse frontend results when resuming interrupts** (#7998). Resolving or cancelling an approval now preserves tool results already received, so a resumed run no longer appends duplicate messages or hangs waiting on tool calls that already finished. Empty tool results are preserved, and saved results survive a reconnect.
- **Restore missing frontend tool results on reopen** (#7847). Reopening a chat with pending frontend tools now restores their missing results under their original call IDs, so the run no longer waits on calls that already completed. The built-in `generateSandboxedUi` acknowledgement is reconstructed when history has the rendered UI but no completion result.
- **Omit component schemas when `includeSchema` is false** (#7810). The A2UI catalog context now honors `a2ui={{ includeSchema: false }}`: it sends the catalog ID and custom component names only, without JSON schemas. Default output (`includeSchema: true`) is unchanged.
- **Preserve A2UI catalog references and capabilities** (#8120). The serialized A2UI catalog now keeps component-reference descriptions, callable capabilities, and reusable type definitions, so composed custom component trees serialize correctly.
- **Upgrade `@a2ui/web_core` to 0.15.0** (#8211). Adapts to upstream behavior changes, including always-on validation of component updates, expression failures routed to the surface error channel, and strict validation of v0.9 message envelopes (routing metadata is now stripped before processing).

### Breaking Changes

- **MCP App widgets run with an opaque origin by default** (#7896). Widgets now run in a sandbox without `allow-same-origin`, so they get an opaque origin and cannot use `localStorage`, `sessionStorage`, IndexedDB, or cookies. Requests from a widget that need CORS, such as module scripts and `fetch`, are now sent with `Origin: null` — serve public widget assets with `Access-Control-Allow-Origin: *`. Classic script tags are unaffected.

  **Migration:** If a widget you trust needs storage, set `allowSameOriginFallback: true` in `provideMCPApps`. This gives every widget your page's origin, so do not enable it with third-party MCP servers.

This release also includes a security fix in MCP App sandboxing; upgrading is recommended.

## 0.6.0 - 2026-10-15

### Features

- feat: evaluate request headers when each request is sent (sync and async builders) (#7510) (b7f0b96)
- feat: add learning package and enhance CopilotChatAssistantMessageRen… (#7700) (a7166d1)

### Fixes

- fix(release): stop one scope's version line freezing another's (refs OSS-1107) (#6856) (93b2ecd)
- fix(react-core,vue,angular): keep features enabled when the entitlement lookup times out (refs PE-533) (#7652) (be3a15c)

### Breaking Changes

- feat: evaluate request headers when each request is sent (sync and async builders) (#7510) (b7f0b96)
  A `headers` builder now runs when each request is sent,
  not on each provider render (React, Vue and Angular). A new token from the
  builder no longer reloads the thread list or rejoins realtime, so an app
  that switches users must remount the provider (for example
  `key={userId}`) or call `setHeaders`. Otherwise the new user keeps seeing
  the previous user's threads.

## 0.5.3 - 2026-10-07

### Features

- feat(core): let a frontend tool resume its pending calls on reconnect (#7615) (a0480fa)
- feat(mcp-apps): consolidate the Vue and Angular hosts onto the shared package (#7161) (06f61ae)
- feat: AG-UI 1.0 for CopilotKit (#7270) (7693a04)
- feat(angular)!: render A2UI without Lit and support web component cat… (#7504) (b3d1aad)
- feat(angular): render A2UI with native Angular components (#7418) (6b883bf)
- feat(web-inspector): support targeted notifications in What's New (#6956) (9434edd)
- feat(core): let an app trim the history it sends to a runtime agent (#6926) (93b055e)
- feat(showcase): run the AWS Strands demos on the native interrupt and register the reasoning cells (#6907) (6bc47ae)

### Fixes

- fix(angular): sanitize rendered assistant markdown (#7683) (5acded9)
- fix(opengenui): define the ready-DOM initialization contract (#7662) (d966b88)
- fix(angular): stop chat components restyling unrelated shadow DOM hosts (#7528) (8e3533f)
- fix(core): distinguish Intelligence replay errors from live failures (#7353) (278a78d)
- fix(showcase): gate voice on transcription credentials (#7031) (0cae177)
- fix(angular): publish configured dev agents to the core (#7447) (6e452e5)
- fix(threads-drawer): never lock the drawer on an unresolved entitlement (#7441) (f3961c1)
- fix(angular): wait for the active run before sending and share one co… (#7365) (59c120e)
- fix: restore pending frontend HITL tools after replay (#7271) (5eec9b0)
- fix(react-core,vue,angular): stable chat row keys prevent HITL remount flash (#6152) (86b6f6e)
- fix(release): make GitHub Release notes actually ship (#6830) (d7846ba)

### Other Changes

- chore(deps): bump @ag-ui/\* to 1.0.2 (PNI-551) (#7648) (d4afb51)
- refactor(angular): make effect dependencies explicit via explicitEffect (#6578) (ff43d80)
- refactor(shared): reuse attachment and rich UI event transforms (#7272) (928d051)

### Breaking Changes

- feat(angular)!: render A2UI without Lit and support web component cat… (#7504) (b3d1aad)
