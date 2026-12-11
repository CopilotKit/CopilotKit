# genui-eval

Measures how well models write A2UI with our generative UI prompts, and searches for better prompts.

For each case it builds the client's envelope and markdown context entries, runs the runtime's `GenerativeUIMiddleware` and built-in agent in-process with the model, and mounts the resulting surfaces with the real surface manager and `SurfaceView` in jsdom.

This measures prompt performance on CopilotKit's built-in-agent and React-renderer path. Gemini is called through OpenRouter; Google ADK, `google-genai`, and the A2UI agent SDK's generation, compilation, and recovery paths are not exercised. The renderer does use `@a2ui/web_core`. The checks inspect the initial render; they do not click controls, verify subsequent interactions, or assess screenshots. The judge receives a textual outline. Map and Chart browser dependencies can fail in jsdom, so a passing result is not proof of browser visual quality. Separate integration and browser tests are needed for those claims.

## Quick start

No key is needed to try it: the `offline` preset uses scripted fake models.

```sh
pnpm -s --filter genui-eval eval run --preset offline
pnpm -s --filter genui-eval eval report latest
pnpm -s --filter genui-eval eval report latest --html
```

The last command writes a report page that you can open and send. See [Read a report](#read-a-report).

Real models go through [OpenRouter](https://openrouter.ai). Set the key, check the model ids and prices in `eval.config.ts`, and start with a cost estimate:

```sh
echo 'OPENROUTER_API_KEY=sk-or-...' > tools/genui-eval/.env   # git-ignored; wins over the shell
pnpm -s --filter genui-eval eval run --preset smoke --estimate
pnpm -s --filter genui-eval eval run --preset smoke
pnpm -s --filter genui-eval eval run --preset gpt                 # the first baseline: gpt only
pnpm -s --filter genui-eval eval run --preset full --budget 40     # all four models
```

## Backends

A model string picks the backend:

- `openai/gpt-6-luna`, `anthropic/claude-sonnet-5.5`, …: [OpenRouter](https://openrouter.ai), with `OPENROUTER_API_KEY` (or `tools/genui-eval/.env`).
- `codex:gpt-5.6-luna`, `codex:gpt-6-astra`, …: the local [Codex CLI](https://github.com/openai/codex), signed in with ChatGPT (`codex login`). No key and no per-call cost. `codexConcurrency` in the config (10) or `--codex-concurrency <n>` sets how many calls run at once.
- `fake:<script>`: the offline fake, for tests.

Pass a model string straight to `--models`, and pick the judge and the reasoning effort the same way:

```sh
pnpm -s --filter genui-eval eval run --preset smoke --models codex:gpt-5.6-luna --judge codex:gpt-6-astra --effort medium
```

The harness preserves the built-in agent's production tools and tool choice. Markdown mode omits `render_ui` but still offers the agent's two state tools. OpenRouter and fake backends receive those tools.

The Codex backend is a text-only approximation: it ignores the two state tools and rejects other tools. It makes `codex exec` as close to a plain model call as the CLI allows: the system prompt replaces Codex's own instructions (`model_instructions_file`), it runs in an empty directory with a Codex home that holds only your sign-in (no user config, skills, hooks or AGENTS.md), with no shell, web search or patch tools, in a read-only sandbox, and with a model catalog entry without code mode or multi-agent. About 2.5k tokens of Codex's own request overhead remain. Each call is captured under `results/codex/<date>/`: `instructions.md`, `prompt.md`, `command.json`, `events.jsonl`, `last-message.md` and `stderr.txt`; a sample's `log` field points at its call. The backend supports the markdown transport only. `GENUI_EVAL_CODEX_BIN` picks the binary; by default it is the first `codex` on the PATH that runs. Treat its results as backend-specific, not as an identical production model request.

A run stops, and scores nothing for it, when the provider of the model or of the judge is out of credit or the call is not signed in. A reply cut at the output token cap has its validity left ungraded (the report counts them), and a sample the judge could not grade has judgement and quality ungraded.

`--repair` (an experiment) runs each broken fence line through [jsonrepair](https://github.com/josdejong/jsonrepair) before the client parses it, and keeps the repair only when it is shaped like an A2UI operation. The client itself repairs a complete line that is off by one closing brace; `--repair` also fixes worse breaks. Either repair makes raw validity fail. Each sample records `repairedLines` and `recoveredValidity`; reports show the repair count and validity after recovery separately. Legacy runs used post-repair validity and are labelled accordingly; their validity is not compared with new raw-validity runs.

## How a sample is scored

| Tier      | Question                                                                         | Scored by    |
| --------- | -------------------------------------------------------------------------------- | ------------ |
| validity  | Does the unmodified model output parse, follow A2UI 1.0, and render from a root? | code         |
| fidelity  | No rejected operation, no invalid props, the expected components?                | code         |
| judgement | UI exactly where it helps, no surface that only holds text?                      | code + judge |
| quality   | How good is the UI, measured against the case's reference answer?                | judge        |

Each tier is reported on its own, with a 95% Wilson interval. Every case runs `samples` times per model and transport, because models are not deterministic.

A case can also check props and figures, in the fidelity tier:

- `"props": [{ "component": "KpiCard", "path": "format", "equals": "currency" }]` passes when some rendered `KpiCard` has that value at that dot path. `oneOf` takes several values (`null` for "not set"), and `exists` asks only that the value is set or not. A failure reads `prop check: KpiCard.format = "currency" (got "number")`.
- `"figuresFromData": true` fails every figure the reply drew that is not a number of the case's context data: KPI values and comparisons, targets, Drivers' start and end, Breakdown amounts, and every number in the rows of a chart or table. A figure the model added up, worked out or made up reads `invented figure: KpiCard.previous 24000000`. A fraction written as a percent (0.112 as 11.2) counts as the same figure.

Expected props such as `EntityCard.image` are checked on final reachable instances, with bindings resolved in their template scope. An earlier or unreachable component cannot supply a missing prop. Run records include generation parameters. Baseline reports skip aliases whose model, pinned provider, or parameters changed; legacy records without parameters are flagged and their differences are not marked clear.

Before trusting the judge, grade about 20 samples by hand:

```sh
pnpm -s --filter genui-eval eval label latest --n 20     # writes labels/<run>.jsonl
# set "human" to 0 or 1 for judgement and quality in that file
pnpm -s --filter genui-eval eval calibrate labels/<run>.jsonl
```

Aim for at least 80% agreement before relying on the judge's tiers.

## Commands

```
run        [--preset full] [--models a,b] [--cases all|tag:<t>] [--samples n]
           [--agent url] [--catalog standard|bi|file.json] [--cases-file file.jsonl]
           [--transports markdown,tool] [--split both|train|heldout]
           [--budget usd] [--spec file.json] [--estimate]
report     <run|latest> [--base <run>] [--html [--out dir]]
failures   <run|latest> [--model id] [--tier ...] [--case id] [--limit n]
prompt     [--transport markdown|tool] [--spec file.json] [--export-spec] [--catalog bi|file.json]
optimize   disabled for now (see below)
label      <run|latest> [--n 20]
calibrate  <labels.jsonl>
```

Every command takes `--json` (for agents) and `--config <file>`, and refuses a flag it does not read. Keep `-s` in `pnpm -s --filter genui-eval eval`: without it pnpm prints the script line on stdout, so `--json` output and `prompt --export-spec > spec.json` are no longer valid JSON.

## Read a report

```sh
pnpm -s --filter genui-eval eval report latest --html
```

The command writes two files to the folder of the run, `results/<run>/`, and prints their paths:

- `report.html`: one page with the results of the run and the evidence for each case. Open it in a browser.
- `report.json`: the same data, for tools. See [report.json](#reportjson).

Some details of the command:

- `--out <dir>` writes the files to another folder. The command makes the folder if it does not exist.
- With `--html`, the command prints only the two paths. It does not print the text report.
- `--html` reports one run, so it does not take `--base`.

The page loads nothing from the network. It needs no server and no login. You can send `report.html` as a file, and your teammate opens it in a browser.

### The summary

The summary has one row for each setup. A setup is one model with one transport, for example `claude/markdown`. Each row shows five measures:

1. Valid output: the reply parses as the model wrote it, follows A2UI 1.0 and uses only the components that it sent. A line the client had to repair fails it.
2. Render result: every surface rendered in jsdom from a root component, with no crash. A reply with no UI is not graded here.
3. Right component: the reply used the expected components and props, had no rejected operation, and showed no figure that is not in the test data. A reply with no UI fails it when the case expects UI, and is not graded when the case expects prose.
4. First and final render: the median, p95 and p99 time in ms after the request. First render is when the stream first held a surface with a root component. Final render is when a surface last changed.
5. Cost to your agent: what generative UI adds to your agent. That is its tools, the tokens of their definitions, the context it receives, and the UI it writes.

Each rate has a 95% interval. If the intervals of two setups overlap, the difference between them can be luck. To make the intervals narrower, run more samples.

### A case

Open a case to see why it passed or failed. A failed case is open when the page loads. Select "Show failed cases only" to hide the cases that passed.

Each case shows:

- Request: the user's message, and the earlier turns if the case has them.
- Expected: the test data, and what a good answer does (components, prop checks, figures from the data).
- Actual: for each setup and sample, pass or fail for each measure with the reasons. Then the timing, the cost to your agent, the reply that the user reads, the A2UI surfaces, and the DOM that jsdom rendered.

At its start, a run copies its training cases to `cases.jsonl` in the folder of the run. A later change to a cases file does not change the report of that run.

The cases list shows training cases only. Held-out samples count in the summary, but their requests and replies stay out of the report, so they stay a fair test.

### What a pass does not prove

- A pass in jsdom is not proof of the quality in a real browser. jsdom builds the DOM, but it has no layout, no styles and no paint.
- The times are stream timing: when the stream held a surface with a root component. They are not the time when a browser painted it.
- The token counts are estimates: the number of characters divided by 4.
- A `runtime:` endpoint runs the middleware itself. The report cannot see its tools and context, so they show as unknown.

### report.json

`report.json` holds the data of the page. Its `schema` is `genui-eval/report@1`. Read `schema` before you read the rest.

| Key           | What it holds                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------ |
| `schema`      | The version of the format: `"genui-eval/report@1"`.                                                                |
| `generatedAt` | When the report was built, as an ISO time.                                                                         |
| `run`         | The run: its id, start and end time, git commit, preset, catalog, cases file, judge, skipped cases and totals.     |
| `environment` | Where the surfaces rendered (`"jsdom"`), with a note on what that means for the results.                           |
| `setups`      | One entry for each model and transport: the five measures in `measures`, the model tokens and the model cost.      |
| `cases`       | One entry for each case: the request, the earlier turns, the test data, what it expects, `passed` and each sample. |

A sample in `cases` has `timing`, `agentCost`, `visibleText`, `surfaceContent` and `renders`. A run that did not record them gets `null` for each. Its valid output and render result come from the validity reasons of the sample.

## Any agent and any catalog

By default a run tests the built-in agent with the standard catalog. A run can test your own agent with your own catalog instead.

```sh
pnpm -s --filter genui-eval eval run --preset smoke \
  --agent http://localhost:8000/agent \
  --catalog fixtures/catalogs/demo.json \
  --cases-file fixtures/catalogs/demo.cases.jsonl
pnpm -s --filter genui-eval eval report latest
pnpm -s --filter genui-eval eval failures latest --limit 1
```

- `--agent` is the agent endpoint. It replaces the models of the preset, and the report names it `agent`.
  - A bare URL or `agui:<url>` is any AG-UI agent. The harness sends it `RunAgentInput` (the client's envelope, the catalog and the case context) and runs `GenerativeUIMiddleware` in front of it, as a CopilotKit runtime would.
  - `runtime:<url>` is the agent run route of a CopilotKit runtime (`.../agent/<id>/run`). The runtime runs the middleware itself.
  - Headers for the endpoint, like an authorization header, go in the `headers` of a model entry in the config: `{ id: "mine", model: "agui:https://...", headers: { authorization: "Bearer ..." } }`, then `--models mine`.
- `--catalog bi` is the business-intelligence catalog, `biUI`: the standard components plus `KpiCard`, `TrendChart`, `Ranking`, `Drivers`, `GoalProgress`, `Breakdown`, `DataTable`, `DataView`, `FilterBar` and `SourceNote`. The render check renders its real components, so their props are type-checked. Its cases are `fixtures/catalogs/bi.cases.jsonl`: 21 questions about sales, finance, churn, marketing and HR, each with the query results an analytics agent would have, prop checks and `figuresFromData`.

  ```sh
  pnpm -s --filter genui-eval eval run --preset smoke --catalog bi \
    --cases-file fixtures/catalogs/bi.cases.jsonl --cases all --transports markdown
  ```

- Any other `--catalog` is a catalog manifest JSON file: what `buildCatalogManifest(ui)` returns, or `{ manifest }` as Compose's `toComposeCatalog(ui)` returns it. The client sends that catalog, and the render check renders it with a stand-in for each component, which shows the component's children.
- `--cases-file` is a JSONL file of cases for that catalog, in the format of `cases/train.jsonl`, without `"catalog": "standard"`. A run with another catalog refuses standard cases, because their expected components are standard ones.

`fixtures/catalogs/` has a small example: the catalog of the Compose demo (`demo.json`) and 4 cases for it (`demo.cases.jsonl`).

What is different from a run of the built-in agent:

- The endpoint runs and pays for its own model. The eval does not see its prompt or its token counts, so the model cost is 0 and the budget covers only the judge. The judge still needs `OPENROUTER_API_KEY`.
- With a catalog other than the standard one, the quality tier has no reference answer, because the reference answers are written for the standard catalog. This holds for the built-in agent too; an endpoint run with the standard catalog still gets them.
- Props of a manifest catalog are not type-checked when the surface renders. The checks against the manifest still run: unknown components and props, required props, child references, events and slots.
- `--spec` changes the prompt only where the harness builds it: the markdown guide, and the tool guide of an `agui:` endpoint. A `runtime:` endpoint builds its own tool guide.

### Through Compose

`compose:<url>` sends the same cases to the `compose` tool of a Compose MCP server instead of an agent. The report names it `compose`.

```sh
COMPOSE_API_KEY=cmp_... pnpm -s --filter genui-eval eval run --preset smoke \
  --agent compose:https://compose.example.com/mcp \
  --catalog fixtures/catalogs/demo.json \
  --cases-file fixtures/catalogs/demo.cases.jsonl
```

- Each case becomes one `compose` call. The request of the case is the intent. The case context is the data: one entry as its value, several as an object by description. The catalog goes inline as `{ manifest }`. Earlier turns of a case are not sent.
- The operations that Compose returns go through the client's markdown path, so they are parsed, validated and rendered like an agent's. Compose gives no prose.
- When both Compose attempts fail, the tool error is the run error of the sample, with the reason of each attempt. `eval failures` shows it.
- Compose has no transports. It runs once per case and sample, as markdown, so the transports of the run must include markdown.
- Compose always builds UI, so it skips the cases with `"ui": false`. The run and the report list the skipped cases.
- A server that takes invited projects only needs the project's key. Set `COMPOSE_API_KEY`, or put an `authorization` header in a model entry of the config. A refused key (401) stops the run, as a provider that is out of credit does.

## Improving the prompt

The prompts are rendered from a **prompt spec** (`GenerativeUIPromptSpec` in `@copilotkit/shared`): the instruction text of both transports, the conditional rule blocks, how the component schema is written, and replacement component and prop descriptions. Without a spec, the builders render the prompts that ship, byte for byte.

- For now the prompt is improved by hand: run, read the failures, change the wording, run again. See `AGENTS.md`.
- `optimize` (a GEPA-style search: reflect on failures, keep candidates that are best on some case, merge, exam on held-out cases) is kept in the code but disabled until the prompt is in good shape.

A winning spec is never written to the repo by the tool. Copy its wording into the builders (`packages/shared/src/generative-ui/prompt-spec.ts`) and the descriptions into the standard catalog, then confirm with a plain `run` that the scores match.

A candidate is accepted only if no model gets worse at validity on the held-out cases, it is clearly better on them (intervals apart), and its guide is at most 10% longer. Between near ties, the shorter prompt wins.

## Files

- `eval.config.ts`: models, presets, judge, reflection model, prices, budget.
- `cases/train.jsonl`: training cases. `cases/heldout.jsonl`: the held-out exam, never used to change the prompt. A case can carry `context`: what the app or its tools would hand the agent (places, a forecast, the product's plans), sent as agent context entries and shown to the judge. Facts the model cannot know from the request belong there, and a case expects a component like `Image` only when its context provides what it needs. An expected entry can require a prop (`EntityCard.image`) or allow alternatives (`Image|EntityCard.image`: a photo either way).
- `fixtures/offline/`: replies of the offline fake model.
- `fixtures/catalogs/`: example inputs for `--catalog` and `--cases-file`.
- `fixtures/reference/`: one great answer per case (`<id>.markdown.txt`, and the same operations as a tool call in `<id>.tool.txt`). The judge gets it as the bar for quality. `eval run --config reference.config.ts --preset reference` checks that every reference passes the code tiers.
- `results/` (git-ignored): one folder for each run, with these files:
  - `run.json`: the plan and the totals of the run.
  - `samples.jsonl`: one line for each sample.
  - `cases.jsonl`: a copy of the cases of the run.
  - `report.json` and `report.html`: the report, after `eval report <run> --html`.

  Query `run.json` and `samples.jsonl` with DuckDB if the CLI does not answer a question:

  ```sql
  SELECT model, avg(CASE WHEN tiers.validity.pass THEN 1 ELSE 0 END)
  FROM 'results/*/samples.jsonl' GROUP BY model;
  ```

## Tests

```sh
pnpm nx run genui-eval:test
```

The tests run offline: the whole pipeline, the optimizer and every command, with fake models.
The `test / genui-eval` workflow runs the tests and typecheck on relevant pull requests and main pushes without model credentials.
