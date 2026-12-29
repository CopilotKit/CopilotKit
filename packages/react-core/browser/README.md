# Browser regressions

Run `pnpm nx run @copilotkit/react-core:test:browser` from the workspace root.
Install the matching Chromium first with
`pnpm --dir packages/react-core exec playwright install chromium`.

## MCP Apps

Run just these cases with
`pnpm nx run @copilotkit/react-core:test:browser -- mcp-apps.spec.ts`.

The host loads the built core package. The view in `packages/core/browser`
uses core's installed `@modelcontextprotocol/ext-apps` SDK. Playwright drives
real nested iframes and JSON-RPC over postMessage. No model, API key or
external server is required.

These tests cover the host side of the
[2026-01-26 specification](https://github.com/modelcontextprotocol/ext-apps/blob/v2.2.0/specification/2026-01-26/apps.mdx)
and optional SDK features. One test runs the built CopilotKit Runtime over
HTTP with a deterministic agent and an AIMock MCP server. It checks discovery,
resource loading, app-only and model-only tool visibility, and a chat follow-up.
The remaining cases use local fixtures to isolate host behavior and supply
a fixed sampling response.

## Open Generative UI

The harness bundles the real React renderer and Websandbox. No iframe, script
execution, or browser readiness event is mocked. It listens on localhost only.

- `fixtures/calculator.json` preserves the HTML and JavaScript from PNI-585.
  Registering `DOMContentLoaded` after sandbox readiness leaves it inert.
  The supported variant changes only that readiness wrapper into a directly
  invoked initializer; its counter detects duplicate execution.
- `fixtures/normal-suggestion.json` is an unmodified gpt-6-luna tool
  response generated with the shared tool description on 2026-10-06. The user
  message was the normal Calculator App suggestion:

  > Using the generateSandboxedUi tool, build a modern calculator with standard buttons plus labeled metric shortcut buttons that insert their values into the display when clicked. Use sample company data.

Both supported fixtures exercise live expression delivery and saved-content
replay. Assertions cover arithmetic and metric buttons; the instrumented fixture
also checks initialization counts, reopening, and denied host/storage access.
The captured real-model response keeps CI deterministic and credential-free.

The generation contract guides newly generated code, including a visible update
after each interaction. It cannot prove arbitrary generated JavaScript correct or
rewrite historical payloads.
