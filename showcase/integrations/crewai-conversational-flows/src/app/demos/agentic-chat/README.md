# Agentic Chat

## What This Demo Shows

The simplest CopilotKit surface: a plain agentic chat backed by this integration's agent.

- **Natural Conversation**: Chat with your Copilot in a familiar chat interface
- **Streaming Responses**: Assistant messages stream in token-by-token via AG-UI
- **Suggestion Chips**: Three starter suggestions are rendered as quick-action chips

## How to Interact

Click a suggestion chip, or type your own prompt. The chips send:

- "Write a short sonnet about AI."
- "Tell me a one-line joke."
- "Walk me through whether 17 is prime."

## Technical Details

**Provider** — `CopilotKit` wires the page to the runtime:

- `runtimeUrl="/api/copilotkit"` points at the Next.js route that proxies to the agent
- `agent="agentic_chat"` selects the agent that the runtime route registers as `agentic_chat`

**Chat surface** — `CopilotChat` renders the full chat UI with input, message list, and streaming.

**Suggestions** — `useAgenticChatSuggestions` (in `suggestions.ts`) calls `useConfigureSuggestions` to register three static suggestions that appear as clickable chips below the chat input.
