# Shared regression evidence

## Agent event identity

Baseline: `d6de4ddd0f4ad09f4d0d07312cd07b945b519b54`.
Case: `runner.agent-cannot-forge-event-identity`.

The case sends two distinct agent events with the same forged durable event ID and sequence.
The TypeScript runtime failed with `Agent-supplied identity reached the durable gateway` before the fix.
The runner now removes agent-controlled durable identity before it assigns its own values.
Other metadata remains intact. Internal retries retain the assigned identity.

This intentionally strengthens the TypeScript reference in `packages/runtime/src/v2/runtime/runner/intelligence.ts`.
The durable gateway requires unique event IDs and consecutive sequence numbers.
An agent cannot assign these transport fields or collapse distinct events into one.

The following command failed before the fix and passed after the public runtime build:

```sh
pnpm nx run runtime-conformance:conformance -- --filter runner.agent-cannot-forge-event-identity -- node tools/runtime-conformance/typescript-driver.mjs
```

## Late A2UI identifiers

Baseline: `d6de4ddd0f4ad09f4d0d07312cd07b945b519b54`.
Case: `a2ui.late-identifiers-preserve-painted-surface`.

The case sends complete components before the surface ID, catalog ID, and progressive data.
Python failed with `A late surfaceId must not replace a painted surface`.
.NET failed with `A late catalogId must not replace a painted catalog`.
TypeScript already passed the same case.
Both fixes retain the surface and catalog from the first painted components.
Later data updates still reach that surface.

This preserves the streaming identity contract in the TypeScript A2UI middleware.
The following commands failed before the fixes and passed after them:

```sh
pnpm nx run runtime-conformance:conformance -- --filter a2ui.late-identifiers-preserve-painted-surface -- packages/runtime-python/.venv/bin/python packages/runtime-python/examples/conformance.py
pnpm nx run runtime-conformance:conformance -- --filter a2ui.late-identifiers-preserve-painted-surface -- dotnet packages/runtime-dotnet/driver/bin/Release/net9.0/Runtime.Driver.dll
```

The .NET command requires a rebuilt driver after a source change.
These results come from local socket tests against the shared platform fixture.
They do not claim deployed-service or browser validation.

## Aggregate CI gate

The scope test first failed because the stub did not select a runtime source change.
The result test first failed because the stub rejected a complete successful matrix.
Both passed after the gate implementation.
The rejection cases cover failed, cancelled, missing, and unexpectedly skipped jobs.
A real Git rename test also failed when a runtime file moved outside `packages/`.
The scope command now disables rename detection so it includes deleted paths. The same test then passed.

```sh
node --test tools/runtime-conformance/test/gate.test.mjs
```

## CI scope cost

The unrelated-frontend case failed because any `packages/` path triggered all native jobs.
The gate now selects runtime packages and the `core`, `shared`, and `aimock` test dependencies.
The same test passes for changes confined to React packages and documentation scripts.

## Preserve completion analytics after RUN_ERROR (human review)

Source: `packages/runtime/src/v2/runtime/handlers/intelligence/run.ts` on main
`e2702705e9` captures `agent_execution_stream_ended` whenever the runner observable completes.
A `RUN_ERROR` event does not prevent that completion callback. The PR had changed this
count while removing private error text. That count change was not part of the privacy fix.

The existing `telemetry.error-content-is-private` case now requires one error event and
one completion event after a terminal `RUN_ERROR`, while retaining every privacy assertion.
Before the fix, TypeScript, Python, Go, .NET, and Ruby/Rack all timed out waiting for the
completion event. The TypeScript unit tests also failed their completion-event assertions.

Each runtime now separates stream completion from the error outcome. Raw upstream messages
and error codes remain excluded from analytics. Observable errors and startup rejection
still do not create a TypeScript completion event. The GTM month-close query was not available;
this correction restores the existing event behavior rather than changing its meaning.

Focused reproduction:

```sh
node tools/runtime-conformance/run.mjs --filter telemetry.error-content-is-private -- node tools/runtime-conformance/typescript-driver.mjs
```

All 102 shared cases passed on TypeScript, Python, Go, .NET, Ruby/Rack, and Ruby/Rails
after the correction (612 executions). TypeScript runtime tests (2,339), native tests,
typechecks, builds, and native lint passed. The harness passed its 23 tests, including
negative stub rejection. This is local socket and unit evidence, not deployed-service proof.

## Preserve shipped route matching and SDK update precedence (human review)

Source: the router and `updateThread` implementation on main `e2702705e9`.
The TypeScript router accepts known suffix routes inside an explicit base path.
The trusted server SDK applies `updates` after explicit user and agent fields.
The PR had changed both behaviors without requiring a migration.

Four route tests and the SDK update test failed against the changed behavior, then
passed after restoring the shipped implementations. Browser thread mutations still
remove untrusted identity fields at the HTTP handler. The shared
`threads.trusted-identity-and-mutations` case passes through the real runtime.

The full TypeScript suite then exposed a fixture error at
`routing.no-legacy-dispatch`: it expected `/unknown/info` to return 404 even though
`/info` is a supported TypeScript suffix route. That negative assertion now uses
`/unknown/not-a-route`, which has no supported suffix. The separate TypeScript
route tests retain positive suffix-matching assertions. The rejection of JSON
single-route dispatch and unknown agents remains unchanged.

## Calibrate foreign-thread privacy against the platform service

Source: Intelligence commit `c5265330cee3d9e8d42d262f3a20cb72fb6fe33b`,
`apps/app-api/src/routes/threads-routes.ts` (`assertThreadUserOwnership` and
`getThreadForAppUser`) and `apps/app-api/src/errors/registry.ts` (`THREAD_NOT_FOUND`).
The service hides a foreign thread with HTTP 404, the same as a missing thread.
Its `appUserBodySchema` accepts the runtime's `userId` alias.

The fixture instead returned 403. A direct fixture test failed with `403 !== 404`
before the correction. The fixture and the three shared ownership-status assertions
now require 404. Assertions that a foreign caller cannot stop the agent or access
thread data remain unchanged. Agent mismatch and memory-policy denials remain 403.

This is source calibration against the platform repository, not deployed-platform
execution. The previously recorded live-demo directory is absent from this workspace;
a current test-project configuration is still needed for hosted-service validation.

After both fixture corrections, all 102 shared cases pass on each of the six drivers
(612 executions). The harness passes 24 tests, including the independent ownership-status
fixture regression. This does not validate identity aliases or deployed-service behavior.

## Remove the TypeScript MCP fork (human review)

The local `IntelligenceMCPAppsMiddleware` implementation was removed in favor of
`@ag-ui/mcp-apps-middleware`. Its transport fixes now live in AG-UI PR #2718.
The CopilotKit integration retains the six real HTTP/SSE tests against the imported package.

Three new scope tests failed before the integration change: ordinary runs attached middleware
when no server was configured or selected, and the proxy path used the local implementation.
Ordinary runs now skip MCP middleware when no server is selected. Proxy requests still use
the upstream empty-server guard, preventing requests scoped to another agent from reaching
the model. Strict discovery preserves the prior failure boundary without a second implementation.

The draft pins upstream commit `b86ec049180a696b0a51957f75bea6d683390c54` by its exact
pkg.pr.new URL and integrity hash. A frozen install passes. Only that dependency's lock entries
changed; unrelated peer dependency resolution changes from installation were discarded.
A released AG-UI package must replace this preview before CopilotKit #6967 leaves draft.

The upstream package passes 82 tests, typecheck, build, and CI. The six downstream transport
tests and three scope tests pass. All 2,342 TypeScript runtime tests, typecheck, and build pass.

All 102 existing shared cases pass on each driver after extraction and fixture calibration.
The later human findings for identity aliases, deletion reasons, current MCP metadata,
Ruby heartbeat recovery, and .NET 8 support remain open and are not proved by that count.

## Browser identity aliases (human review, September 10)

Intelligence `c5265330` in `apps/app-api/src/routes/threads-routes.ts` resolves
`endUserId ?? end_user_id ?? userId`. The fixture previously accepted only `userId`.
The eight `access.thread-identity-*` cases now check both aliases on message reads,
thread lists, updates, and archives. They require rejection to match the same request
without a spoofed alias and verify that foreign thread data remains unchanged.
The TypeScript SDK maps these REST errors to 500; native runtimes preserve 404.
This change preserves those existing error mappings while closing the identity bypass.

RED: Go accepted all eight attacks; Ruby accepted updates and archives; TypeScript
accepted both update attacks. The response was 200 and the fixture exposed or changed
the victim thread. Go and Ruby now allowlist browser query/body fields; TypeScript
allowlists update fields before calling its trusted SDK. Focused cases pass on all three.

Commands: `node tools/runtime-conformance/run.mjs --filter access.thread-identity -- <driver>`.
Logs are `/tmp/pr6967-identity-{go,ruby,ts}-red*.log` and matching `*-green.log`.
Native Go/Ruby tests, lint, and build pass; TypeScript tests, typecheck, and build pass.
All 110 shared cases pass on each of the six drivers (660 local case executions).
These are local socket and unit tests, not deployed-platform or browser proof.

## Platform audit reasons, MCP metadata, and idle gateway recovery

The September 10 human review found three missing contract cases.

- Intelligence `c5265330` requires a trimmed deletion reason of 1 to 1000 characters
  in `apps/app-api/src/routes/threads-routes.ts`. The new
  `access.thread-delete-audit-reason` case failed with HTTP 400 in Python, Go, and Ruby.
  Each now supplies a generated audit reason. The fixture enforces the source schema.
- The current [MCP Apps metadata contract](https://apps.extensions.modelcontextprotocol.io/api/variables/server-helpers.RESOURCE_URI_META_KEY.html)
  prefers `_meta.ui.resourceUri` and retains the flat key as fallback.
  `mcp-apps.current-metadata-{nested,both}` failed discovery in TypeScript, Python, Go,
  and .NET; Ruby chose the legacy URI when both keys existed. All five now prefer
  current metadata. TypeScript consumes upstream AG-UI `258fa169`, which passed 84
  tests and all reported CI checks. This remains a draft-only preview dependency.
- `runner.idle-heartbeat-reconnect` closes the gateway during an idle heartbeat.
  Ruby rejoined only to emit its cancellation terminal event: the test found the
  agent disconnected while its platform lease remained valid. Bounded heartbeat
  recovery now keeps the agent alive and serializes reconnects with event ACKs.
  Actual platform renewal failures retain `LOCK_RENEWAL_FAILED`; exhausted gateway
  recovery uses `GATEWAY_UNAVAILABLE`. The focused case passes.

RED logs: `/tmp/pr6967-audit-{python,go,ruby}-red.log`,
`/tmp/pr6967-meta-go-red-corrected.log`, `/tmp/pr6967-meta-ruby-green.log`
(the initial Ruby run records the precedence failure), and
`/tmp/pr6967-heartbeat-ruby-red.log`. Rerun with
`node tools/runtime-conformance/run.mjs --filter <case-id> -- <driver>`.
All 114 cases pass on each of the six drivers (684 local case executions).

## .NET 8 and Agent Framework

The .NET 8 SDK rejected the former net9.0 projects (`NETSDK1045`). After changing
the target, the compiler also rejected `Convert.ToHexStringLower`.
Both libraries, drivers, and tests now target net8.0. Hex formatting uses
`ToHexString(...).ToLowerInvariant()` and preserves the existing hash assertions.
[System.Text.Json 9.0.20](https://www.nuget.org/packages/System.Text.Json/9.0.20)
supports .NET 8 and retains nullable-field checks and out-of-order metadata support;
no response validation was removed.

`pnpm nx run-many -t test,lint,check-types,build -p runtime-dotnet --parallel=1`
and `pnpm nx run-many -t test,pack -p runtime-dotnet --parallel=1` pass using the .NET 8 SDK. The test target includes an actual Microsoft Agent
Framework AG-UI server and the runtime's HTTP agent over loopback HTTP. Its model
is deterministic. Both packed libraries contain net8.0 assemblies. CI installs
.NET 8 and runs the same tests and complete shared suite. This does not prove
hosted-model, browser, or deployed-platform behavior.

## MCP model visibility and account selection

Baseline: `f2926a54e3c0b2140b95c3bd984c1ac6c0d96649`.
Review comments: `3983860329` and `3983860336` on CopilotKit PR #6967.

The five `mcp-apps.visibility-*` cases cover omitted, model, app, both, and empty visibility.
Before the fixes, `mcp-apps.visibility-app` failed in Python, Go, Ruby, and .NET:
`Explicit visibility must include model before a tool enters model input` (`true !== false`).
Discovery now excludes a tool when its explicit visibility does not include `model`.
The cases also call each tool through the iframe proxy and require a tool result without another agent invocation.
This preserves UI access independently of model visibility.
The released TypeScript MCP Apps middleware already passes these cases.
The source contract is the MCP Apps tool `_meta.ui.visibility` field and upstream middleware 0.1.0.

The four `mcp-apps.server-selection-*` cases register two accounts at one URL with distinct credential headers.
Before the fixes, every native runtime sent requests for an ambiguous hash and for an unknown explicit ID.
The assertion was `Ambiguous hashes and unknown explicit IDs must fail before sending credentials`:
Python sent five requests; Go, Ruby, and .NET sent four.
Go also failed `Explicit server ID must select its own credentials` for the second registered account.
Each runtime now resolves an explicit ID without falling back to the hash and requires exactly one matching registration.
The cases require zero MCP requests for rejected selections and inspect every outgoing credential header for accepted selections.
TypeScript middleware 0.1.0 already passes all four cases.

Use either `mcp-apps.visibility` or `mcp-apps.server-selection` as `CASE_FILTER`:

```sh
pnpm nx run runtime-conformance:conformance -- --filter "$CASE_FILTER" -- packages/runtime-python/.venv/bin/python packages/runtime-python/examples/conformance.py
pnpm nx exec --projects=runtime-go -- go build -o /tmp/pr6967-go-driver ./cmd/conformance
pnpm nx run runtime-conformance:conformance -- --filter "$CASE_FILTER" -- /tmp/pr6967-go-driver
pnpm nx run runtime-conformance:conformance -- --filter "$CASE_FILTER" -- ruby packages/runtime-ruby/examples/conformance.rb
pnpm nx run runtime-dotnet:build
pnpm nx run runtime-conformance:conformance -- --filter "$CASE_FILTER" -- dotnet packages/runtime-dotnet/driver/bin/Release/net8.0/Runtime.Driver.dll
pnpm nx run runtime-conformance:conformance -- --filter "$CASE_FILTER" -- node tools/runtime-conformance/typescript-driver.mjs
```

These are local HTTP and Phoenix socket tests. They do not prove browser UI behavior or deployed-service compatibility.
They do not establish support for MCP protocol revision `2026-07-28`.

## January MCP Apps MIME advertisement

Baseline: `6351fd34f9447e77f0746201a39693c2b5d4dc7a`, consuming upstream middleware 0.1.0.
The [January 26 MCP Apps spec](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx#clientserver-capability-negotiation)
requires hosts to advertise `text/html;profile=mcp-app` in the `io.modelcontextprotocol/ui` extension capability.
This extension correction does not require the deferred July core protocol migration.

The three `mcp-apps.standard-mime-*` cases inspect every initialization request during
agent discovery/execution, iframe resource reads, and iframe tool calls.
They require real tool execution or resource content after initialization.
The resource fixture now serves the standard MIME type and the proxy must preserve it.
All three cases failed in Python, Go, Ruby, .NET, and the released TypeScript middleware:
`Every MCP connection must advertise the January MCP Apps MIME type`.
The four native clients now advertise the standard value.
[AG-UI #2722](https://github.com/ag-ui-protocol/ag-ui/pull/2722) updates all three TypeScript client construction sites and adds a real HTTP regression covering them.
The existing five `mcp-apps.visibility-*` cases remain in the full suite; native visibility filtering was fixed in the preceding commit.

Reproduce the MIME cases using the driver commands above with `CASE_FILTER=mcp-apps.standard-mime`.
Rebuild the Go and .NET drivers before checking a source change.
RED logs are `/tmp/mime-{python,go,ruby,dotnet,typescript}-red.log`.
The upstream wire test failed before its correction; its RED log is `/tmp/agui-mime-red.log`.

TypeScript integration validation uses the built upstream correction through a temporary dependency symlink.
The original dependency symlink is restored after the test run.
This proves the proposed upstream fix against the shared contract, not availability in a published release.
The committed dependency remains middleware 0.1.0 until the upstream correction is released.
Consequently these three shared cases remain red for a normal TypeScript installation until that dependency is updated.

## Stop after an active reconnect

Baseline: `71bbd2d42eda81008d8f0bf87df48ff3225807f6`.
The platform connection type already permits an optional `runId`.
The frontend uses this authoritative ID for `stop_run` after a fresh connection.
All five runtime connect handlers omitted the ID. The fixture also omitted it.
The old client case reconnected only after a run completed.

The fixture now returns the current lock's run ID. Idle connections still omit the field.
`connect.active-run-identity` requires the platform ID, despite a different input ID.
It also requires the replacement lock's ID and no ID after lock release.
Before the fix, TypeScript, Python, and .NET failed the active-ID assertion.
The TypeScript error was `Connect must preserve the active platform run ID`:
actual `undefined`, expected `canonical-active-run`.
Python and .NET also omitted `runId`.

The production fix preserves the optional platform field in all five handlers.
The new client cases use the real core package and Phoenix sockets:

- `client.active-reconnect-stop-and-restart` requires one question and one exact partial answer, a canonical Stop frame, agent disconnection, a terminal event, lock release, and another run. It does not require identical cancellation outcome fields across languages.
- `client.network-reconnect-refresh-and-stop` closes the first socket after replay. The agent then emits a distinct suffix through the real runtime writer. Recovery must deliver that suffix exactly once before Stop and retain the cursor and Stop identity. The consumed token requires fresh credentials.
- `client.expired-credential-refresh-and-stop` simulates an expired credential by rejecting the first unused token before upgrade. The client must get a distinct token, replay each message once, and stop the active run. This tests rejection recovery, not the hosted token expiry clock.
- `client.stale-connect-cannot-stop-replacement` supplies credentials from a retired run. Replayed events cannot replace that identity. The stale Stop must leave the active replacement intact.

The fixture tests also cover active, replacement, and idle credentials, plus a one-time network interruption.
These are local socket checks. Browser and deployed-service checks require separate evidence.

The .NET network case also exposed a restart race after terminal persistence released the platform lock.
Go and .NET still retained the previous local run during cleanup and rejected a valid successor.
Both now renew the new lease while they wait for the previous run to finish.
The wait has a deadline and obeys request cancellation and shutdown.
Native regression tests hold the previous lifecycle open and verify no overlapping agent execution.
They also cover canceled admission, bounded waits, successor cleanup during shutdown, and stale Stop requests.

Reproduce the TypeScript failing case on the baseline:

```sh
pnpm nx run runtime-conformance:conformance --args='--filter connect.active-run-identity -- node tools/runtime-conformance/typescript-driver.mjs'
```

## Approval resume uses a fresh run ID

Baseline: `6f66a91e7d`.
Case: `runner.approval-resume-uses-fresh-run`.
Source contract: [AG-UI interrupts](https://docs.ag-ui.com/concepts/interrupts).

A resume uses a new run ID on the same thread. Each resume entry refers to an interrupt ID.
This case checks the complete resume array, distinct run identities, one saved result per answer, and lock release.
It keeps the gateway's terminal-run protection intact.

This is added contract coverage, not the failing frontend regression.
The original React regression failed because the hook sent the interrupted run ID.
The core regression failed because a new wire run ID split logical history.
The native factory regression failed because accepted answers did not produce saved `TOOL_CALL_RESULT` events.
Those regressions live next to the changed implementations.

The fixture tests passed: `pnpm nx run runtime-conformance:test` (27 tests).
The new socket case passed locally for TypeScript, Python, and .NET:

```powershell
pnpm nx run runtime-conformance:conformance --args='--filter runner.approval-resume-uses-fresh-run -- node tools/runtime-conformance/typescript-driver.mjs'
pnpm nx run runtime-conformance:conformance --args='--filter runner.approval-resume-uses-fresh-run -- packages/runtime-python/.venv/Scripts/python.exe packages/runtime-python/examples/conformance.py'
pnpm nx run runtime-conformance:conformance --args='--filter runner.approval-resume-uses-fresh-run -- dotnet packages/runtime-dotnet/driver/bin/Release/net8.0/Runtime.Driver.dll'
```

Go and Ruby toolchains are not installed locally. The full five-language CI gate covers them.
The local browser proof also passed approval, rejection, and cancellation for AI SDK and TanStack against production Intelligence.
Each resumed run used a new run ID and saved exactly one answer.
Stop during an AI SDK resumed run preserved the saved answer and produced a cancelled terminal event.
A separate preexisting pending-interrupt validation failure during reconnect remains outside this approval fix.

## Intelligence thread lock released before the last events

Baseline: `ea197a2dc0ea6675c1f54a3cbada5533d585aa16`.
Native case: `packages/runtime/src/v2/runtime/__tests__/intelligence-lock-release.test.ts`.

The run handler released the thread lock as soon as it saw RUN_ERROR, a few milliseconds before the runner sent the batch carrying that RUN_ERROR.
An Intelligence gateway that checks the lock when it stores each batch refused that batch, and any batch still in flight, as `active_lock_mismatch`.
The run was then reported as "Runner connection dropped" instead of its real error.
On success and on Stop the handler never released the lock itself and relied on the gateway.

Before the fix, 5 of the 7 native tests failed against the TypeScript runtime with `expected 'stored RUN_STARTED TEXT_MESSAGE_START…' to match /\(lock held\)$/`, `expected [ Array(1) ] to deeply equal []` and `expected false to be true`.
The runner now reports RUN_STARTED to the handler, a RUN_ERROR no longer releases the lock, and the handler releases it once when the runner's stream ends, on success, error and Stop.
A runner that gives up, fails to join or dies still releases the lock or lets it expire.

This is a native test rather than a shared case: the lock is released through the handler's REST call, which the public socket contract does not expose.
The test's fake gateway checks the lock for every stored batch, as Intelligence's realtime gateway does.

The following command failed before the fix and passed after, in a local run of the runtime package:

```sh
cd packages/runtime && npx vitest run src/v2/runtime/__tests__/intelligence-lock-release.test.ts
```

## TypeScript A2UI action history

Baseline: `917e84b4ea5141af38fbf794a06c715e0e3f083f`.
Case: `a2ui.action-history-and-catalog`.

The local TypeScript socket case failed reading `assistant.toolCalls` because its assertion still required the synthetic `log_a2ui_event` pair. Published middleware 0.0.15 now supplies complete action JSON as private user context. The TypeScript driver declares that expected contract in its readiness record; the case requires it and rejects fabricated log calls. Port-only legacy drivers retain their existing paired-tool assertions, and the catalog assertion is unchanged.

The same command failed before the test correction and passed after it:

```sh
pnpm nx run runtime-conformance:conformance --args='--filter a2ui.action-history-and-catalog -- node tools/runtime-conformance/typescript-driver.mjs'
```

This is local socket conformance with the existing platform fixture, not live-model or deployed-service validation. No production runtime behavior changed.

## Model context after loading a page of archived runs

Baseline: `3fcde98715`. Shared cases: `runner.paged-history-restores-model-context` and
`runner.paged-history-rejects-stale-or-unknown-format`.

The browser sends the visible part of the conversation and its first message ID.
Each runtime fills the missing prefix from the user's scoped, ordered AG-UI messages.
The prefix includes rich content and tool calls. The visible window keeps the user's
edits and deletions. An unknown boundary returns 412. A platform that cannot
acknowledge the AG-UI format returns 502. Neither error starts the model.

Before the fix Python, Go, Ruby and .NET omitted the archived prefix. TypeScript
failed to deliver the expected tool call from the display DTO to the model. The
stale-boundary case initially received 200 instead of 412. The existing
`runner.client-tool-history-is-preserved` case also checks that clients using
the previous protocol make one ID-only history request.

The following command runs the positive test against the TypeScript driver.
Substitute the second case ID to test both failure responses.

```sh
node tools/runtime-conformance/run.mjs --filter runner.paged-history-restores-model-context -- node tools/runtime-conformance/typescript-driver.mjs
```

All 134 cases passed locally on TypeScript, Python, Go, .NET, Ruby Rack and
Ruby Rails over HTTP and Phoenix with the platform fixture.

## State-only recent runs

At `c46ef1f9d8` all five runtimes returned 412 when a state-only window followed
older model messages. The browser now sends the last model message ID established
by that window. The runtime restores the prefix through that ID, preserves a
proven empty prefix and rejects a deleted boundary. The local socket regression
runs these three cases against a real runtime and its model input.

```sh
node tools/runtime-conformance/run.mjs --filter runner.empty-model-window-keeps-only-the-proven-prefix -- node tools/runtime-conformance/typescript-driver.mjs
```

## Live snapshots and hidden reasoning

A text-only AG-UI message snapshot retains reasoning omitted by the backend.
The browser records which visible reasoning messages the caller deleted. The
runtime uses the same scoped history read to restore the remaining hidden
reasoning in its original position. An unknown snapshot anchor returns 412.
At `46432c1201` the driver restored a deleted user message and dropped
reasoning after the first visible message.

```sh
node tools/runtime-conformance/run.mjs --filter runner.live-snapshot-retains-only-hidden-reasoning -- node tools/runtime-conformance/typescript-driver.mjs
```

## Gateway-free HTTP threads

With the runtime in HTTP mode, the four `http-thread.` cases exercise the public
`/info`, `/connect`, `/run` and `/stop` routes with both Phoenix endpoints disabled.
Before the transport change, Go and Python failed the discovery assertion. Both
then failed on two legal 4.5 MiB deltas because their SSE readers rejected the
first large frame. Each check passed after the runtime changes.

The page test also sends one 17 MiB historical message in an authorized
`MESSAGES_SNAPSHOT`, with a page limit of one. The original Go and .NET
drivers returned 502 because their generic JSON caps rejected this valid read.
The failure occurred on the initial Go HTTP implementation before
`68a5d3eff5` and on .NET commit `542298556e`.
The command below exercises the same public assertion after rebuilding the
driver. It also passed against a packed TypeScript runtime, a Python wheel,
and the Ruby gem through Rack and Rails. The fixture supplies a synthetic
historical page on loopback.

```sh
go -C packages/runtime-go build -o /tmp/copilotkit-go-driver ./cmd/conformance
node tools/runtime-conformance/run.mjs --filter http-thread.pages-scope-and-discovery -- /tmp/copilotkit-go-driver
```

The run test separately seeds a 17 MiB prefix on the authorized model-history
route. It checks that the agent receives the whole stored message followed by
the new user input, while the newly persisted run contains only new messages.
The loopback agent accepts the larger input. The fixture keeps the existing
platform append byte limits.

The durable run test compares all 50 generated text deltas, event IDs, sequence
numbers and the single terminal event. It drops a start response and an append
response after the fixture commits each operation. It also checks the admitted
model session ID, the canonical thread stored with events and the submitted
parent run. The size test verifies an 8 MiB write budget and a new batch after
a definite 413, including a small terminal error when a singleton is too large.

A second runtime process attaches to a quiet producer, fails to stop it as
another user, observes two proof renewals and stops it as the owner. The
fixture records one model invocation, one durable terminal event and no
Phoenix grants or joins. An independent engineering review checked the
assertions, atomic fixture append and separate process launch. In a separate
local integration run against the real App API, the owner invoked the model
once, the second runtime invoked it zero times, the wrong owner received 404,
and the stop produced a durable terminal event.

Run the focused cases with a built driver:

```sh
go -C packages/runtime-go build -o /tmp/copilotkit-go-driver ./cmd/conformance
node tools/runtime-conformance/run.mjs --filter http-thread. -- /tmp/copilotkit-go-driver
```

## Another tab appended messages after a paged view loaded

On baseline `e7ba24e916`, Go and Python both returned 200 and ran the agent
when a caller had missed a second tab's complete turn. Its earlier page
boundary still existed. The two `paged-observed-tail` cases require 412 and
no model invocation for the stale request on HTTP and Phoenix. The loopback
message reader exposes the other writer's committed AG-UI snapshot.

The optional v1 marker `observedThroughMessageId` identifies the last
non-activity message the caller observed. Under the admitted run's lease,
the runtime compares it with the same authorized history already used to
restore model input. A fresh run after reload receives the peer turn.
Intentional local deletion of the observed tail still works. Reasoning
advances the tail, activity does not, and older callers can omit the marker.
The 17 MiB model-history test also supplies a matching marker.

```sh
go -C packages/runtime-go build -o /tmp/copilotkit-go-driver ./cmd/conformance
node tools/runtime-conformance/run.mjs --filter paged-observed-tail -- /tmp/copilotkit-go-driver
node tools/runtime-conformance/run.mjs --filter paged-observed-tail -- packages/runtime-python/.venv/bin/python packages/runtime-python/examples/conformance.py
```
