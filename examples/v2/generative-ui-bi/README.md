# Generative UI BI example

A business intelligence assistant for Northwind Cloud, a fictional B2B software
company. You ask a business question in the chat. The agent queries the data
with its tools, then draws the answer with the components of `biUI`, the BI
catalog (`copilotkit/bi@1`):

| Question                          | Component      |
| --------------------------------- | -------------- |
| What's the number?                | `KpiCard`      |
| How is it changing?               | `TrendChart`   |
| Which is biggest?                 | `Ranking`      |
| Why did it change?                | `Drivers`      |
| Are we on track?                  | `GoalProgress` |
| How does a budget split?          | `Breakdown`    |
| Which deals, exactly?             | `DataTable`    |
| Chart or table, my choice         | `DataView`     |
| Let me narrow it down             | `FilterBar`    |
| Where does this number come from? | `SourceNote`   |

```tsx
<CopilotKitProvider runtimeUrl="/api/copilotkit" generativeUI={{ ui: biUI }}>
  <CopilotChat />
</CopilotKitProvider>
```

The agent is a TanStack AI agent (`BuiltInAgent` with `type: 'tanstack'`). The
runtime has `generativeUI: true`, so the agent gets the `render_ui` tool and the
catalog's instructions. The agent's own instructions are in
`app/prompts/system.ts`.

The data is sample data, made in memory from a fixed seed, so every run gives
the same figures. It holds the deals won from January 2025 to November 2026 by
region, product, segment and channel, plus pipeline, customers and churn, and
the marketing budget. Today is 1 December 2026 in the data. It has some
stories to find: APAC grows fast in 2026, EMEA drops in Q3 2026 when Outbound
SDR deals fall away, and SMB churn spikes in August 2026.

The agent's server tools (`app/tools/bi.ts`) read the data through a small
semantic layer (`app/data/metrics.server.ts`):

- `list_metrics`: the metrics, their definitions and dimensions, and today's date.
- `query_metric`: one metric over a date range, by period and by dimensions,
  with an optional comparison with the previous period or the previous year.
- `metric_drivers`: what moved a metric between two periods, by one dimension.
- `metric_target`: a quarter's or a year's target and the actual so far.
- `list_deals`: the individual deals of a date range.

Each result carries the query text and the source, which the agent shows in a
`SourceNote`.

## Setup

1. Install the dependencies. Run this command from the repo root:

   ```bash
   pnpm install
   ```

2. Build the CopilotKit packages. Run this command from the repo root:

   ```bash
   pnpm nx run-many -t build --projects=@copilotkit/react-core,@copilotkit/runtime
   ```

3. Copy `.env.example` to `.env`, then set `OPENAI_API_KEY` in `.env`. The
   model is `gpt-5.4-mini` unless you set `OPENAI_MODEL`.

4. Start the app. Run this command in this folder:

   ```bash
   pnpm example-dev
   ```

5. Open http://localhost:3014.

## Try it

- **Chat** (`/`): the suggestion pills ask one question for each component.
  For example, click **Why did EMEA bookings drop in Q3 2026 compared with
  Q2?** The agent compares the two quarters by channel and draws the drivers.
  In the budget answer, move the amounts of the `Breakdown`. In the churn
  answer, change the segment in the `FilterBar`: the agent queries again and
  updates the same answer.
- **Gallery** (`/gallery`): every BI component, and the standard `Chart`, with
  fixed figures. No model runs on this page. The samples are A2UI operations in
  `app/gallery/samples.ts`, rendered with `MarkdownSurfaces`.
