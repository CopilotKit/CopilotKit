# Architecture & Packages

## Three-Layer Architecture

```
Frontend (React/Angular/Vanilla)  →  Runtime (Express/Hono server)  →  Agent (LangGraph/CrewAI/BuiltIn/Custom)
```

All layers communicate via the **AG-UI protocol** — an event-based standard streamed over SSE.

## Package Structure

All packages live flat under `packages/` using the `@copilotkit/` scope. `react-core` and `runtime` are dual-version packages: deprecated v1 implementations stay under `src/v1-deprecated/`, the package root is routed through `src/v1-deprecated-compatibility.ts`, and current code lives under `src/v2/` (published under the package's `/v2` subpaths). They remain a single published package; `src/v1-deprecated/` is not a public subpath. `react-ui` and `vue` also ship `src/v2/` trees.

## Packages

- **shared**: Common utilities, types, and constants used across all other packages.
- **core**: The `CopilotKitCore` orchestrator — the central brain on the frontend. Manages the agent registry, tool registry, context store, and event subscriptions. All framework packages (React, Angular, Vanilla) wrap this.
- **react-core**: The public `<CopilotKit>` provider and hooks. Wraps core for React.
- **react-ui**: Chat UI components — `CopilotChat`, `CopilotPopup`, `CopilotSidebar`, `CopilotPanel`.
- **react-textarea**: The `CopilotTextarea` component for AI-assisted text editing.
- **angular**: Angular DI tokens, services, and signal-based state. Same concepts as React but using Angular patterns (`inject()`, signals, `AgentStore`).
- **runtime**: The server-side `CopilotRuntime` class that receives HTTP requests and delegates to agents. Provides Express and Hono adapters. Contains the `AgentRunner` abstraction for managing thread/conversation state. Also includes GraphQL server and LLM adapters.
- **runtime-client-gql**: urql-based GraphQL client for frontend-to-runtime communication.
- **agent**: The `BuiltInAgent` — a default agent implementation powered by the Vercel AI SDK. Used when developers don't bring their own agent framework.
- **voice**: Voice input and transcription support.
- **web-inspector**: A debug console (Lit web component) for inspecting agent communication in development.
- **sqlite-runner**: An `AgentRunner` implementation that persists thread state to SQLite instead of memory.
- **sdk-js**: Helpers for LangGraph/LangChain agent integration.

## Request Lifecycle

1. **Init**: Frontend creates `CopilotKitCore` → fetches agent info from runtime → creates a `ProxiedCopilotRuntimeAgent` instance per remote agent.
2. **User sends message**: Message is added to the agent, then `runAgent()` is called.
3. **HTTP request**: A POST is sent to the runtime with a `RunAgentInput` payload containing messages, registered tools, context, threadId, and state.
4. **Runtime processing**: Request middleware runs → agent is resolved and cloned → `AgentRunner` executes the agent.
5. **SSE stream back**: Agent emits AG-UI events streamed to the frontend: run lifecycle events, text message chunks (streaming), and optional tool call events.
6. **Frontend tool execution**: When the agent calls a frontend tool, Core looks up the handler in its registry, executes it locally in the browser, and sends the result back to the agent which continues processing.
7. **UI update**: Core updates its message store and notifies subscribers → React/Angular re-renders.

## Core Concepts

### AG-UI Protocol

All agent↔UI communication is event-based. Events follow a structured lifecycle: `RUN_STARTED` → `STEP_STARTED` → message/tool events → `STEP_FINISHED` → `RUN_FINISHED`. Events are streamed over SSE and validated with Zod schemas. The `EventType` enum in `@ag-ui/core` defines all event types.

### ProxiedCopilotRuntimeAgent

The frontend representation of a remote agent, defined in `@copilotkit/core`. Implements the `AbstractAgent` interface but translates calls into HTTP requests to the runtime, streaming SSE events back. Created automatically when the runtime reports available agents.

### AgentRunner

An abstract class on the runtime side responsible for managing thread state (conversation history, agent state). The default `InMemoryAgentRunner` is ephemeral; `SQLiteAgentRunner` provides persistence. Custom runners can be built for any storage backend.

### Tool Registration

Tools can be **frontend tools** (handler runs in the browser, registered via `useFrontendTool`) or **backend tools** (handler runs on the server, defined in the agent config). Tools can be scoped to a specific agent via `agentId`, or available to all agents by omitting it.

### Context

Application data sent alongside messages to give agents awareness of the current UI state. Registered via `useAgentContext(description, data)` where data is any JSON-serializable value. Automatically included in every agent run.

### Multi-Agent

Multiple agents can be registered in a single `CopilotRuntime`. Each agent gets its own endpoint, message thread, state, and optionally scoped tools. The frontend selects which agent to interact with via `useAgent({ agentId })`.

### Middleware

`CopilotRuntime` supports `beforeRequestMiddleware` and `afterRequestMiddleware` for cross-cutting concerns like authentication, logging, and request/response transformation.

## Debug Mode

CopilotKit includes a built-in debug mode for both the runtime and client that provides detailed logging of the AG-UI event pipeline.

### Enabling Debug Mode

**Runtime (server-side):**

```ts
const runtime = new CopilotRuntime({
  debug: true, // Full debug output with Pino structured logging
});
```

**Client (React):**

```tsx
<CopilotKit debug={true} runtimeUrl="...">
  {children}
</CopilotKit>
```

### Granular Configuration

Both accept a config object for fine-grained control:

```ts
debug: {
  events: true,    // Log every event emitted/received (default: true)
  lifecycle: true,  // Log request/run lifecycle (default: true)
  verbose: false,   // Log full payloads vs summaries (default: false; boolean `debug: true` also leaves verbose off)
}
```

### What Gets Logged

**Runtime:** Agent run started, SSE stream opened/completed/errored, every AG-UI event emitted (with Pino structured logger).

**Client:** The resolved debug configuration is threaded onto each proxied agent and forwarded to the AG-UI transport layer (the `HttpAgent` debug config and its `transformChunks` logger). CopilotKit core also emits client-side debug output through `logger` (an alias of `console` in `@copilotkit/shared`), for example the `parseToolArguments` fallback in `run-handler.ts`.

### Architecture

The `DebugConfig` type and `resolveDebugConfig()` normalizer live in `@copilotkit/shared`. The runtime and client toggles are independent — enabling one does not affect the other.
