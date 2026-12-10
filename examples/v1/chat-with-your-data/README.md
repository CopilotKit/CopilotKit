# Chat with your data

Transform your data visualization experience with an AI-powered dashboard assistant. Ask questions about your data in natural language, get insights, and interact with your metrics—all through a conversational interface powered by CopilotKit.

This example uses CopilotKit v2. If you are upgrading an existing app, follow the [v2 migration guide](https://docs.copilotkit.ai/migrate/v2).

[Click here for a running example](https://copilotkit.ai/examples/chat-with-your-data)

<div align="center">
  <img src="./preview.gif" alt="Chat with your data"/>
  
  <a href="https://copilotkit.ai" target="_blank">
    <img src="https://img.shields.io/badge/Built%20with-CopilotKit-6963ff" alt="Built with CopilotKit"/>
  </a>
  <a href="https://nextjs.org" target="_blank">
    <img src="https://img.shields.io/badge/Built%20with-Next.js%2016-black" alt="Built with Next.js"/>
  </a>
  <a href="https://ui.shadcn.com/" target="_blank">
    <img src="https://img.shields.io/badge/Styled%20with-shadcn%2Fui-black" alt="Styled with shadcn/ui"/>
  </a>
</div>

## 🛠️ Getting Started

### Prerequisites

- Node.js 20.9.0+
- pnpm

### Installation

1. Clone the repository:

   ```bash
   git clone https://github.com/CopilotKit/CopilotKit.git
   cd CopilotKit/examples/v1/chat-with-your-data
   ```

2. Install dependencies:

   ```bash
   pnpm install
   ```

3. Create a `.env` file in the project root and add your [OpenAI API Key](https://platform.openai.com/api-keys) and [Tavily API Key](https://tavily.com/api-key):

   ```
   OPENAI_API_KEY=your_openai_api_key
   TAVILY_API_KEY=your_tavily_api_key
   ```

4. Start the development server:

   ```bash
   pnpm dev
   ```

5. Open [http://localhost:3000](http://localhost:3000) in your browser to see the application.

## 🧩 How It Works

This demo showcases several powerful CopilotKit features:

### CopilotKit Provider

This provides the chat context to all of the children components.

<em>[app/layout.tsx](./app/layout.tsx)</em>

```tsx
export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${jakarta.variable} ${splineMono.variable}`}>
      <body>
        <CopilotKit runtimeUrl="/api/copilotkit" useSingleEndpoint={false}>
          {children}
        </CopilotKit>
      </body>
    </html>
  );
}
```

### Agent Context

This makes your dashboard data available to the AI, allowing it to understand and analyze your metrics in real-time.

<em>[components/Dashboard.tsx](./components/Dashboard.tsx)</em>

```tsx
useAgentContext({
  description:
    "Dashboard data including sales trends, product performance, and category distribution",
  value: {
    salesData,
    productData,
    categoryData,
    regionalData,
    demographicsData,
    metrics: {
      totalRevenue,
      totalProfit,
      totalCustomers,
      conversionRate,
      averageOrderValue,
      profitMargin,
    },
  },
});
```

### Server Tools

Backend actions are used to handle operations that require secure server-side processing. This allows you to
still let the LLM talk to your data, even when it needs to be secured.

<em>[app/api/copilotkit/[[...slug]]/route.ts](./app/api/copilotkit/[[...slug]]/route.ts)</em>

A thrown error reaches both the chat and the model as the tool's result. A missing key won't appear
mid-conversation, so the error also tells the model not to call the tool again
([lib/search-tool.ts](./lib/search-tool.ts)); without that it may retry on each of its remaining steps.

```ts
// lib/search-tool.ts
export const SEARCH_NO_RETRY =
  "Do not call searchInternet again in this conversation; answer from the dashboard data instead.";

const searchInternet = defineTool({
  name: "searchInternet",
  description: "Searches the internet for information.",
  parameters: z.object({ query: z.string() }),
  execute: async ({ query }) => {
    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) {
      throw new Error(
        `Web search isn't set up on this server: TAVILY_API_KEY is missing. ${SEARCH_NO_RETRY}`,
      );
    }
    const client = tavily({ apiKey });
    return client.search(query, { maxResults: 5 });
  },
});

const runtime = new CopilotRuntime({
  agents: {
    default: new BuiltInAgent({
      model: "openai/gpt-6-luna",
      prompt,
      tools: [searchInternet],
      maxSteps: 5,
    }),
  },
  runner: new InMemoryAgentRunner(),
});
```

You can even render these backend actions safely in the frontend.

<em>[components/Dashboard.tsx](./components/Dashboard.tsx)</em>

```tsx
useRenderTool({
  name: "searchInternet",
  parameters: z.object({ query: z.string() }),
  render: ({ parameters, result }) => (
    <SearchResults query={parameters.query || undefined} result={result} />
  ),
});
```

[SearchResults](./components/generative-ui/SearchResults.tsx) reads how the call ended from its result: a search
that finished, failed, or was stopped. A call with no result spins only while the agent is still running, so a
broken connection leaves "did not finish" instead of a spinner.

### CopilotSidebar

The CopilotSidebar component provides a chat interface for users to interact with the AI assistant. The server-side agent prompt gives it data-focused instructions.
It opens on its own only on screens wide enough to keep the dashboard readable beside it; elsewhere it waits behind its
button.

<em>[app/page.tsx](./app/page.tsx)</em>

```tsx
const [chatOpen, setChatOpen] = useState(false);
useEffect(() => {
  if (window.matchMedia("(min-width: 1280px)").matches) setChatOpen(true);
}, []);

<CopilotSidebar
  open={chatOpen}
  onOpenChange={setChatOpen}
  messageView={{ assistantMessage: CustomAssistantMessage }}
  labels={{
    modalHeaderTitle: "Data Assistant",
    welcomeMessageText: "Ask me anything about this dashboard.",
    chatInputPlaceholder: "Ask about sales, trends, or metrics...",
  }}
/>;
```

Suggestion chips give a first-time visitor something to ask:

```tsx
useConfigureSuggestions({
  available: "before-first-message",
  suggestions: [
    {
      title: "Which month had the highest revenue?",
      message: "Which month had the highest revenue?",
    },
    // ...
  ],
});
```

### Custom Assistant Message

The dashboard uses a custom assistant message component to style the AI responses to match the dashboard's design system.

<em>[components/AssistantMessage.tsx](./components/AssistantMessage.tsx)</em>

```tsx
function CustomAssistantMessageComponent(
  props: CopilotChatAssistantMessageProps,
) {
  return (
    <CopilotChatAssistantMessage
      {...props}
      className="rounded-lg bg-[var(--ck-grey-100)] px-4 py-3 text-[var(--ck-text-primary)]"
      markdownRenderer="[&>:first-child]:mt-0"
    />
  );
}

export const CustomAssistantMessage =
  CustomAssistantMessageComponent as typeof CopilotChatAssistantMessage;
```

### CSS Customization

The dashboard uses CSS variables to customize the appearance of the CopilotKit components to match the dashboard's design system.

<em>[app/globals.css](./app/globals.css)</em>

```css
[data-copilotkit] {
  --cpk-default-font-family: var(--ck-font-sans);
  --cpk-font-sans: var(--ck-font-sans);
  --cpk-default-mono-font-family: var(--ck-font-mono);
  --cpk-font-mono: var(--ck-font-mono);
  --foreground: #141021;
  --primary: #5057cc;
  --primary-foreground: #ffffff;
  --secondary: #f4f4f8;
  --secondary-foreground: #141021;
  --muted: #f4f4f8;
  --muted-foreground: #57575b;
  --accent: #f0f0f4;
  --accent-foreground: #141021;
  --destructive: #c8323b;
  --border: #e9e9ef;
  --input: #e2e2ea;
  --ring: #757cf2;
}
```

## 📚 Learn More

Ready to build your own AI-powered dashboard? Check out these resources:

[CopilotKit Documentation](https://docs.copilotkit.ai) - Comprehensive guides and API references to help you build your own copilots.

[CopilotKit Cloud](https://dashboard.operations.copilotkit.ai/) - Deploy your copilots with our managed cloud solution for production-ready AI assistants.
