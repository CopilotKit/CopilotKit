# State Streaming

## What This Demo Shows

The agent writes a document into shared agent state with a `write_document` tool. In this Spring AI showcase the final document is committed when the tool call completes; **live in-progress previews are not supported**.

- **Document panel**: `state.document` is shown in a document view with a "LIVE" badge while the agent runs.
- **Final commit**: the complete `write_document` result replaces the document once, in one state snapshot.
- **Char counter**: shows the length of the committed document.

## How to Interact

Click a suggestion chip, or try:

- "Write a short poem about autumn leaves."
- "Draft a polite email declining a meeting next Tuesday afternoon."
- "Write a 2-paragraph explanation of quantum computing for a curious teenager."

The document appears when the agent finishes writing it.

## Technical Details

The runtime route (`/api/copilotkit`) sends the `shared-state-streaming` agent to the Java `SharedStateStreamingController` at `/shared-state-streaming/run`. It streams the model call with `ChatClient.stream()` and does not let Spring AI run the tool.

When the merged `write_document` call arrives with valid complete arguments (JSON with a string `content`, including an empty or blank value), the controller sends one full `STATE_SNAPSHOT` with that document. Invalid or missing arguments change nothing, and the tool result says the document was not written. A run that fails or times out also changes nothing.

Spring AI 2 exposes each raw tool-call argument delta (a partial `ToolCallPart`), so the controller could stream a draft. It does not: this demo's frontend is shared across integrations and renders only the committed `document`, with no way to keep a separate draft or clear it after a lost connection. Live previews would need a shared frontend contract. The server also ignores a `documentDraft` key sent as input state.

On the frontend, `useAgent` subscribes to `UseAgentUpdate.OnStateChanged` and `UseAgentUpdate.OnRunStatusChanged`, which re-render the document panel and the run indicator.
