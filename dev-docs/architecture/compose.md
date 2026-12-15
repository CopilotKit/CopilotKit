# Compose

Your agent can show UI in the chat with generative UI. Each UI starts from zero. Nothing keeps the UI that the agent built, and nothing learns from what your users liked.

Compose builds the UI for your agent. It stores each UI with the chat that asked for it, and Intelligence learns from those chats to make later UI better.

---

## Turn On Compose

You need:

- An Intelligence runtime: `intelligence` and `identifyUser`. See the [Intelligence Setup Guide](setup-intelligence.md).
- Generative UI on the runtime: `generativeUI`.
- The URL of a Compose server.

### 1. Install the packages

```bash
npm install @copilotkit/runtime express @tanstack/ai-openai
```

### 2. Add `compose` to the runtime

```typescript
// server.ts
import express from "express";
import { CopilotKitIntelligence, CopilotKitRuntime } from "@copilotkit/runtime";
import { BuiltInAgent } from "@copilotkit/runtime/agent";
import { createCopilotEndpointExpress } from "@copilotkit/runtime/express";
import { openaiText } from "@tanstack/ai-openai";

const runtime = new CopilotKitRuntime({
  agents: {
    default: new BuiltInAgent({ model: openaiText("gpt-6-luna") }),
  },
  intelligence: new CopilotKitIntelligence({
    apiKey: process.env.CPK_INTELLIGENCE_API_KEY!,
  }),
  // Replace this with the auth of your app. It returns { id, name }.
  identifyUser: (request) => ({
    id: request.headers.get("x-user-id") ?? "demo-user",
    name: "Demo User",
  }),
  generativeUI: true,
  compose: { url: process.env.COMPOSE_URL! },
});

const app = express();
app.use("/api/copilotkit", createCopilotEndpointExpress({ runtime }));
app.listen(3000);
```

- `url` is the base URL of the Compose server. The runtime calls `<url>/mcp`.
- Compose uses the API key of `intelligence`. You do not need a second key.
- Only the Intelligence runtime has the `compose` option. The SSE runtime does not.

### 3. Start the server

```bash
npx tsx server.ts
```

### 4. Ask for UI

Open your chat and ask the agent: "Show my monthly revenue as a card." The chat shows a card that Compose built.

---

## What the Agent Gets

On each run where the client sends a catalog of components, the agent gets one more tool: `compose_ui`.

| Argument | Type               | What it holds                                                        |
| -------- | ------------------ | -------------------------------------------------------------------- |
| `intent` | string, required   | What to show, in plain words. For example: "a KPI card for revenue". |
| `data`   | any JSON, optional | The values to show. For example: `{ "revenue": 120000 }`.            |

When the model calls `compose_ui`, the runtime does these steps:

1. It sends the intent, the data and the catalog of the client to the `compose` tool of the Compose server.
2. It returns the UI as a Standard UI tool result. The chat shows it as a surface.
3. It runs the agent again, so the model can answer with the UI in view.

If Compose fails, the model gets a short error that starts with `compose_ui failed:`. The run continues. The error text never holds the API key.

If the client sends no catalog of components, the agent does not get the tool.

Each Compose call carries these headers, so Intelligence can link the UI to the chat:

| Header                   | Value                                 |
| ------------------------ | ------------------------------------- |
| `Authorization`          | `Bearer <Intelligence API key>`       |
| `x-compose-session-id`   | The thread id.                        |
| `x-compose-thread-id`    | The thread id.                        |
| `x-compose-run-id`       | The run id.                           |
| `x-compose-tool-call-id` | The id of the `compose_ui` tool call. |
| `x-compose-user-id`      | The user id that `identifyUser` gave. |

To find these tool calls in your own code, compare the tool name with `COMPOSE_UI_TOOL` from `@copilotkit/runtime`.

---

## What the Client Sends

You add no client code. The React chat that you already have does the work:

```tsx
import { CopilotKitProvider, CopilotChat } from "@copilotkit/react-core/v2";

export function App() {
  return (
    <CopilotKitProvider runtimeUrl="/api/copilotkit">
      <CopilotChat />
    </CopilotKitProvider>
  );
}
```

- **The catalog.** The provider sends the catalog of its components on each run. This is `standardUI`, or your own `generativeUI={{ ui }}`.
- **One render report.** After a Compose surface is drawn, the chat sends its `outerHTML`, width and height to Compose. It sends one report for each generation. It does not send HTML that is larger than 3 MB.
- **Thumbs.** When Learning is on for the chat, the thumbs on an assistant message rate the UI of that turn.

---

## What to Expect in Intelligence

1. Intelligence stores each UI that Compose builds as a generation. The generation is linked to its chat thread and run.
2. The generation goes into the Learning evidence of that thread, with its render report and the thumbs.
3. Learning suggests a Compose skill from that evidence. A person approves the skill.
4. Later generations use the approved skill.

Ask your agent for a UI and rate the answer. Intelligence now has a stored generation for that thread. When Learning is on, your rating is part of its evidence.
