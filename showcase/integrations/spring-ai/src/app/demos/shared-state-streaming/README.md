# State Streaming

## What This Demo Shows

Streaming of a tool argument straight into shared agent state: the document grows in the UI while the tool call is still in flight.

- **Live document panel**: `state.document` is shown in a document view with a blinking cursor and a "LIVE" badge.
- **Argument deltas into state**: each streamed chunk of the `write_document` tool's `content` argument updates the `document` state key.
- **Char counter**: a running character count shows the document growing.

## How to Interact

Click a suggestion chip, or try:

- "Write a short poem about autumn leaves."
- "Draft a polite email declining a meeting next Tuesday afternoon."
- "Write a 2-paragraph explanation of quantum computing for a curious teenager."

Watch the document panel fill in as the agent writes.

## Technical Details

The runtime route (`/api/copilotkit`) sends the `shared-state-streaming` agent to the Java `SharedStateStreamingController` at `/shared-state-streaming/run`. It streams the model call with `ChatClient.stream()` and does not let Spring AI run the tool.

Since Spring AI 2, each raw tool-call argument delta arrives as a partial `ToolCallPart` (attribute `partial=true`); the merged tool call only arrives in the final chunk. The controller appends the `write_document` deltas and parses the partial value of `content`. Drafts go out as a `STATE_DELTA` that patches only `/documentDraft` (never the committed `document`), after each 32 new characters, and never end on a cut-off escape sequence. The complete arguments of the merged call give the final document, sent once as a full `STATE_SNAPSHOT`. Drafts are never promoted: if the run fails, or ends without valid complete arguments, the prior state is restored. The page shows `documentDraft` only while a run is live; if the connection drops mid-stream it shows the committed `document` and removes the leftover draft from agent state, so the next turn does not send it back (the server also ignores it). (Spring AI 1.0.1 merged the deltas before the controller could see them, so this demo did not stream before the Spring AI 2 upgrade.)

On the frontend, `useAgent` subscribes to `UseAgentUpdate.OnStateChanged` and `UseAgentUpdate.OnRunStatusChanged`, which re-render the document panel and the run indicator.
