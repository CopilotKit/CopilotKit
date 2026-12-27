# Showcase aimock

Tagline: aimock fixture-directory layout, context-routing semantics, schema
validation, drift-risk surface, and the manual add/update fixture flow. For
service reconstruction (Railway image / startCommand / baked fixtures) see
[`./RAILWAY.md`](./RAILWAY.md). See the [fixture authoring gotchas](../GOTCHAS.md#fixture-authoring-gotchas)
for current-turn `hasToolResult` matching and context routing, and
[Aimock & Fixture Edge Cases](../GOTCHAS.md#aimock--fixture-edge-cases) for `sequenceIndex` counters.

Deterministic LLM fixture server for showcase E2E testing. Replaces real LLM API calls (OpenAI, Anthropic, Gemini) with pre-recorded responses so Playwright tests can run PR-gated in CI without API keys and without rate limits or non-determinism.

Railway runs the `showcase-aimock` wrapper. Its [Dockerfile](./Dockerfile) pins the upstream AIMock image by digest and copies `shared/`, `d4/` and `d6/` into `/fixtures`. See [Runtime image](./RAILWAY.md#3-runtime-image) for the current pin. The local and CI scripts pin [`@copilotkit/aimock` separately](../scripts/package.json) at 1.37.4.

## What aimock is

aimock ([`@copilotkit/aimock`](https://www.npmjs.com/package/@copilotkit/aimock)) is a general-purpose LLM mock server. It speaks the OpenAI, Anthropic, and Gemini REST shapes (including SSE streaming), loads fixtures from disk at startup, and responds to incoming chat completions by matching the user's message text against fixture `match` criteria.

Railway runs AIMock with `--proxy-only`. Matching requests use the baked fixtures. Unmatched requests go to real providers, so check the journal for fixture hits when testing a new image.

## Directory Structure

```
showcase/aimock/
  shared/              Fixtures loaded by ALL integrations (smoke, universal prompts)
  d4/                  D4-depth fixtures — per-integration, single-demo coverage
    <slug>/            One directory per integration slug (e.g. langgraph-python/)
  d6/                  D6-depth fixtures — per-integration, all-pills coverage
    <slug>/            One directory per integration slug
  README.md            This file
```

**Context routing.** Integrations send their slug in the `X-AIMock-Context` header. A fixture with `match.context` requires the corresponding slug. Fixtures without a context can match across integrations.

**Per-integration isolation.** Every `<slug>/` directory contains fixtures specific to that integration. This prevents cross-contamination: if `mastra` needs a different tool name than `langgraph-python` for the same demo, each has its own fixture file. The `shared/` directory holds fixtures that apply regardless of context (e.g., smoke checks, universal greeting prompts).

## Fixtures in this directory

- **`shared/smoke.json`** — a single minimal fixture (`userMessage: "Respond with exactly: OK"` → `content: "OK"`). Used by `/api/smoke` endpoints in each package to verify the aimock → package → UI round-trip without depending on a real agent.

`userMessage` matches a substring of the latest user message. For overlapping
matches without a `turnIndex`, put more specific prompts first. The
`"Based on the following context, write a concise"` entry comes before the
generic `report` and `plan` fixtures to protect CrewAI's startup probe.

## Sync policy

**Fixtures are hand-maintained.** There is no automated capture, no scheduled re-recording, and no drift-detection job that compares fixture responses against what a real LLM would say. The authoritative behavior is whatever is checked in.

The safety net is two-layered load-time validation, not behavioral verification:

1. **Load-time schema validation** (`--validate-on-load` in the Railway `startCommand` and in every test entrypoint that boots aimock) — the container refuses to start if any fixture uses an unrecognized response key (e.g. `text` instead of `content`). See [#3973](https://github.com/CopilotKit/CopilotKit/pull/3973).
2. **CI schema validation** ([aimock-fixtures.test.ts](../scripts/__tests__/aimock-fixtures.test.ts)) uses the workspace version of `@copilotkit/aimock` to validate the JSON files under `shared/`, `d4/` and `d6/`.

Neither layer catches **behavioral drift** — if a package's agent code changes what it asks the LLM (new prompt, new tool, renamed tool), the existing fixture keeps matching and keeps returning the old response. The test either keeps passing (wrong assertion) or fails at the UI-assertion layer (missing tool call, missing text), and a human has to trace it back to the fixture.

## Adding or updating a fixture

The process is manual. There is no CLI for this directory specifically — aimock's upstream `--record` mode can proxy real API calls and write fixtures, but the showcase repo does not wire it up and does not commit recorded fixtures.

1. Identify the user prompt your test issues and decide what response you need (plain text, a tool call, an error).
2. Add an entry to the appropriate fixture file under `d4/<slug>/` or `d6/<slug>/`. Keep more specific `userMessage` matches above more generic ones.
3. Run the fixture-validation suite from the repository root.
   ```sh
   pnpm nx run @copilotkit/showcase-scripts:test -- aimock-fixtures
   ```
4. Run the integration's E2E tests against the new fixture.
5. Rebuild and deploy the wrapper to make the updated fixtures available on Railway.

When a package's agent code changes in a way that changes its LLM calls, the person making the change is responsible for updating the corresponding fixture. There is no automation to remind you.

## Drift risk

Drift surfaces as **flaky or silently-wrong E2E tests**, not as a dedicated signal. Symptoms and how to respond:

- **Playwright assertion fails** on a UI element that depends on a tool call (`WeatherCard` missing, chart not rendering) → the agent is now calling a differently-named tool than the fixture has; update the fixture's `toolCalls[].name` / `arguments`.
- **Assertion on assistant text fails** → the agent's prompt changed; either update the fixture's `match.userMessage` to the new prompt substring or update the fixture's `content`.
- **`smoke.json` healthcheck fails** against a deployed package (`/api/smoke` returns non-OK) → either the package's smoke route changed or aimock is down; check the Railway service and the smoke-monitor workflow.
- **Container fails to start post-deploy** → load-time validation caught a broken fixture; CI should have caught it first, investigate why it didn't.

There is no scheduled drift-detection job that compares fixture responses against live LLM output. If this becomes a problem, the path forward is to wire aimock's `--record` mode into a periodic workflow that re-captures against real providers and diffs against checked-in fixtures — but that's not built today.

## Related workflows

- [test_e2e-showcase-on-demand.yml](../../.github/workflows/test_e2e-showcase-on-demand.yml) starts the workspace-installed `llmock` CLI with local fixture directories for Playwright tests.
- [showcase_build.yml](../../.github/workflows/showcase_build.yml) builds the Railway wrapper when `showcase/aimock/**` changes. See [verification and promotion](./RAILWAY.md#8-verify-and-promote-the-wrapper).
