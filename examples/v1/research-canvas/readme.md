# CoAgents Research Canvas Example

This example demonstrates a research canvas UI.

This example uses CopilotKit v2. See the [v1 to v2 migration guide](https://docs.copilotkit.ai/migrate/v2) when updating another CopilotKit app.

**Live demo:** https://copilotkit.ai/examples/canvas-research

Tutorial Video:

[![IMAGE ALT TEXT](http://img.youtube.com/vi/0b6BVqPwqA0/0.jpg)](http://www.youtube.com/watch?v=0b6BVqPwqA0 "Build Agent-Native Apps with LangGraph & CoAgents (tutorial)")

---

## Run with the Python agent

From this example's directory, install the UI and Python dependencies:

```sh
pnpm install
pnpm install:agent:py
```

Create `agents/python/.env`:

```sh
OPENAI_API_KEY=...
TAVILY_API_KEY=...
```

Without `TAVILY_API_KEY` the agent still starts, but web search fails: the chat says so and the agent does not write a report without sources.

Start the UI and Python agent together:

```sh
pnpm dev
```

The Python agent requires Python 3.12 and [uv](https://docs.astral.sh/uv/).

## Run with the TypeScript agent

Install the TypeScript agent and create `agents/typescript/.env` with the same
OpenAI and Tavily keys. Add `LANGSMITH_API_KEY` only when your LangGraph setup
requires it.

```sh
pnpm install:agent:ts
cd agents/typescript
pnpm exec langgraphjs dev --host localhost --port 8123
```

In another terminal, start the UI from this example's directory and point the
runtime at that LangGraph server:

```sh
LGC_DEPLOYMENT_URL=http://localhost:8123 pnpm dev:ui
```

## Model providers

The agent uses OpenAI unless the page asks for another provider. To offer Anthropic or Google Gemini in the model picker, add `ANTHROPIC_API_KEY` or `GOOGLE_API_KEY` to the agent's `.env`, then list the providers in `NEXT_PUBLIC_RESEARCH_MODELS` in this example's `.env.local`:

```sh
NEXT_PUBLIC_RESEARCH_MODELS=openai,anthropic,google_genai
```

The page cannot see the agent's keys, so it offers only the providers that variable lists, and hides the picker when it lists one. Next.js reads the variable at build time; restart `pnpm dev` or rebuild after changing it.

## Usage

Navigate to [http://localhost:3000](http://localhost:3000).

The page loads Plus Jakarta Sans and Spline Sans Mono through `next/font/google`, which downloads them at build time, so `pnpm build` needs network access to Google Fonts.

## LangGraph Studio

Run LangGraph Studio, then load `agents/python` or `agents/typescript`.

# Troubleshooting

A few things to try if you are running into trouble:

1. Make sure there is no other local application server running on the 8000 port.
2. If your machine cannot bind to `0.0.0.0`, change the host in `agents/python/main.py` to `127.0.0.1`.
