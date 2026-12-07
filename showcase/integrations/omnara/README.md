# Omnara Showcase integration

This package registers the published `@ag-ui/omnara` adapter with three
standalone Showcase demos. The canonical standalone starter is
[`examples/integrations/omnara`](../../../examples/integrations/omnara/README.md).
Read [PARITY_NOTES.md](./PARITY_NOTES.md) before interpreting feature coverage.
The integration is undeployed and hidden from product docs pending staging and
public-surface verification in PNI-775.

## Run locally

Use Node.js 22.15 or later. From this directory, run `npm ci`, copy
`.env.example` to `.env.local`, and configure the server-only Omnara values.
Create/apply the profile using the canonical starter's `agent:apply` command;
this package reuses that profile and never creates a provider or changes an
existing profile during a chat. The project must grant access to its model.
Do not use a profile that shadows `change_background`, `get_weather`,
`search_flights`, `get_stock_price`, or `roll_d20` with incompatible definitions.

From the repository root:

```sh
pnpm exec nx run showcase-omnara:dev
```

Open:

- <http://127.0.0.1:3123/demos/agentic-chat>
- <http://127.0.0.1:3123/demos/frontend-tools>
- <http://127.0.0.1:3123/demos/tool-rendering-default-catchall>

`GET /api/health` only reports process liveness. A missing runtime configuration
returns HTTP 503 without revealing credentials. Builds need no credentials.

## Visitor sessions

Each demo opens one native Omnara thread for the life of the page. The runtime
issues a signed credential scoped to that demo and thread. It checks ownership
before run, reconnect, and stop, and uses the verified identity for Omnara.
The browser sends the credential on same-origin requests from the demo, including
when Showcase or Dojo embeds it. The credential lives only in page memory.
Refreshing opens a fresh thread. Omnara retains the previous hosted conversation
according to its [privacy policy](https://www.omnara.com/privacy/#7-data-retention).

Run the demo on one backend process. The in-memory runner supports reconnecting
while the page is open. A process restart ends the session, and the visitor can
start a new chat after a failed turn. Shared Intelligence, cross-device history,
and recovery across backend restarts are outside the launch scope.

## Verify

```sh
pnpm exec nx run-many -p showcase-omnara -t test,typecheck,lint,build
pnpm exec nx run @copilotkit/showcase-scripts:validate-manifests
pnpm exec nx run @copilotkit/showcase-scripts:validate-routes
pnpm exec nx run @copilotkit/showcase-scripts:bundle-content
```

From `showcase/`, the unchanged shared probes are:

```sh
bin/showcase test omnara:agentic-chat --d6 --direct
bin/showcase test omnara:frontend-tools --d6 --direct
bin/showcase test omnara:tool-rendering-default-catchall --d6 --direct
```

They require the local Docker infrastructure and a configured Omnara project.
For these D6 checks, explicitly set `OMNARA_PROFILE` in `showcase/.env`
(`.env.local` when running Next.js directly) to
the isolated `copilotkit-showcase-aimock-pni773` profile in the test project.
Confirm its provider is `copilotkit-aimock` / `aimock`, with fixed
`X-AIMock-Context: omnara` and `X-AIMock-Strict: true` headers. Before starting a
D6 agent run, the runtime requires an explicit server-side `OMNARA_PROFILE` and
uses Omnara's project API to verify the selected profile's current provider
and model. A lookup failure or a mismatch stops the run. The project API
does not verify the provider's endpoint or headers. Use the AIMock journal to
confirm strict fixture traffic during hosted verification.
Keep the selected test profile fixed during a run. The adapter resolves the
profile again at launch and accepts a profile name or ID.
Run the checks serially: the provider cannot yet forward per-run test IDs.
Omnara runs model calls on its hosted service: the local container's
`OPENAI_BASE_URL`/aimock headers do not configure the remote model provider.
PNI-773 must establish public hosted aimock protocol support, strict misses,
fixture context and concurrent isolation before these cells can count as
verified deterministic coverage. No custom mock agent or copied probe is used.

## Demo source and containers

Demo pages, suggestions, styles and backend tool handlers live in this package.
The frontend follows the existing standalone Showcase pages so each demo's
implementation is readable in the Code tab. Tests continue to use the unchanged
shared D6 probes; no probe is copied into this integration.

Use `bin/showcase build omnara` / `bin/showcase up omnara` from `showcase/` to
build and run the integration with the shared Angular and Vue assets.

Docker Compose reads server configuration from `showcase/.env`, matching the
other integrations and the isolation runner. Native Next.js development reads
`showcase/integrations/omnara/.env.local` instead.

Regenerate source bundles from the manifest highlights. `docs_mode` stays
`hidden`; PNI-775 can switch it to `generated` after coverage and publication
checks. Do not hand-edit generated framework data.
