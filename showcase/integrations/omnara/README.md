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

Local fixture-only deployments can set `OMNARA_PROFILE` in `showcase/.env`
(`.env.local` for Next.js) to `copilotkit-showcase-aimock-pni773`. The two
fixture-session settings below are optional in that configuration.

### Live demos and dashboard fixtures on one deployment

Set `OMNARA_PROFILE` to the live profile and `OMNARA_FIXTURE_PROFILE` to
`copilotkit-showcase-aimock-pni773` (or the corresponding profile ID). Both
profiles use the same configured Omnara project and API key. Set
`SHOWCASE_FIXTURE_SESSION_KEY` on the backend to a dedicated, randomly
generated 32-byte secret encoded as lowercase hex. Set
`SHOWCASE_FIXTURE_SESSION_KEYS` on the harness workers to a JSON map from the
exact Omnara origin to that same secret. See the
[harness configuration](../../harness/README.md#fixture-session-authentication).

The adapter selects the profile when it issues the signed thread session.
Public sessions use the live profile. Authenticated D4, D5, and D6 sessions
use the fixture profile. A marked probe with missing or invalid credentials
fails before launching an agent. Keep the signed thread credential in memory.

The preview banner and canned suggestions follow the deployment's default
profile. With a live default, browser probes still use the fixture profile
and supply their own prompts.

The fixture profile must use `copilotkit-aimock` / `aimock`, with fixed
`X-AIMock-Context: omnara` and `X-AIMock-Strict: true` provider headers.
The adapter checks the selected profile before fixture runs. Verify the
provider endpoint and strict-mode traffic in the AIMock journal. Omnara
executes model calls on its hosted service, so the Showcase container's
`OPENAI_BASE_URL` does not affect where those calls go. For direct validation,
run the fixture checks serially while the provider lacks per-run IDs.

Every probe thread launches a hosted agent that stays active until it is
archived, and Omnara limits the active agents of an organization. Fixture runs
therefore archive idle agents of the fixture profile once they have been quiet
for an hour, at most every 15 minutes. Agents of the live profile are kept.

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
