# A2UI Playground by CopilotKit

Watch an agent write UI. Ask for anything ("Q3 sales by region as a dashboard", "compare three noise-cancelling headphones", "a signup form with a plan choice") and the answer arrives in the chat as real, interactive UI: an **A2UI 1.0** surface rendered by **CopilotKit Gen UI 2.0**. Beside the chat you see the **A2UI Express** the model writes, one line per component, and hovering a line lights up the component it made.

This playground uses published `@copilotkit/*` 1.85.0 packages with canonical `"1.0"` wire operations and `@a2ui/agent` 0.1.0 native streaming. These include the canonical protocol changes first released in CopilotKit 1.84.0 from [#8155](https://github.com/CopilotKit/CopilotKit/pull/8155).

The hosted playground runs at https://open.bot/a2ui. Its earlier addresses, `a2ui-playground.copilotkit.ai` and `a2ui.open.bot`, redirect there.

## What it shows

- **A2UI 1.0 on CopilotKit Gen UI 2.0.** Every operation is `{ "version": "1.0", ... }`, streamed over AG-UI as `generative-ui-surface` activities and rendered with `@copilotkit/react-core` 1.85.
- **A2UI Express by default.** The model writes one line per component and Google's `@a2ui/agent` SDK compiles it, usually about half the size of the same UI in JSON. JSON is the alternative. Express that still fails to compile after a retry is rewritten as JSON on the same surface.
- **Any model.** Gemini Flash (`gemini-flash-latest`) is the default; Gemma 4 runs locally through Ollama (or any OpenAI-compatible server); GPT is in the picker too.
- **A real catalog.** The 69 Gen UI 2.0 standard components, 52 of the playground's own (shadcn/ui, TanStack Charts, MapLibre) and 3 macros, `FlightCard`, `ProductCard` and `WeatherReport`, that the server expands into standard components.
- **Any design system.** The first picker in the prompt box's "+" menu chooses what draws each surface: CopilotKit's standard catalog, shadcn/ui, Material (Material 3 Expressive), or a hand-written in-house set standing in for your own components. The agent's A2UI never changes; switching repaints every surface on the page, which is the point of a catalog: a contract, not a look. `src/design-systems/` swaps leaf components (Button, Badge, Stat, Heading and the like) and themes the rest; `?ds=shadcn`, `?ds=material` or `?ds=byoc` picks one in a link. Material's stylesheet and typeface load the first time it is picked.
- **Chat first, with the code beside it.** Each prompt shows its UI inline as it paints. The side pane shows the selected surface's Express (or JSON) lines as they are written, the JSON with an editor (live preview, no model; then "Ask the model to change this"), and the run's timings.
- **Light or dark, and embeddable.** Light by default, dark from the header or `?theme=dark`; `?embed=1` is a compact version for an iframe (see Embed it).
- **Take it home.** `/start` is one Copy prompt for a coding agent (Claude Code, Codex, Cursor, Antigravity CLI, OpenCode, Hermes) that adds A2UI to an existing app for the design system you pick, plus the two lines it comes down to by hand. `/components` documents every component, `/catalog.json` and the agent skill download (`/api/skills?format=express&download=1`) carry the catalog to other renderers and agents, `/evals` shows per-model scores (`pnpm evals`), and `examples/adk` is a Google ADK agent on the same catalog.

## Run it

Requires Node 22+, pnpm 10, and a key for at least one model: `GEMINI_API_KEY` (Gemini Flash, the default), `OPENAI_API_KEY` (GPT), or Gemma 4 through a local Ollama (`ollama pull gemma4:e4b`, no key).

```bash
pnpm install
cp .env.example .env.local      # then set GEMINI_API_KEY (and/or OPENAI_API_KEY)
pnpm dev                        # http://localhost:3100/a2ui
```

Production: `pnpm build && pnpm start` (`PORT`, default 3100).

```bash
pnpm catalog:export      # src/a2ui/export/{catalog,inference-catalog}.json (runs before dev and build)
pnpm skills:export       # skills/generated/{express,json}: the agent skills /api/skills serves
pnpm evals               # per-model scores -> src/data/evals.json, shown at /evals
pnpm evals --models gemini --formats express --tasks sales-dashboard,flights --out /tmp/evals.json
pnpm evals --skill path/to/skill.zip --formats json   # score an agent skill (the /start download, or your own)
node scripts/record-replay.mjs dynamic "<prompt>"     # re-record the /watch run (dev server running)
```

## How it works

1. **The browser sends its catalog.** `src/a2ui/catalog/catalog.ts` builds it with `createGenerativeUI({ id, extends: [standardUI], components })`, and every run carries it in the generative UI envelope.
2. **The agent picks a path** (`src/agent/agent.ts`): a pre-built template filled with real data (Open-Meteo, OpenStreetMap, OSRM, Frankfurter), or `generate_a2ui`, which hands a brief to a composer sub-agent.
3. **The composer writes the surface** in Express (`src/agent/compose-express.ts`) or JSON (`src/agent/composer.ts`). Each finished line is compiled and sent at once, so the UI paints while the model is still writing; components it has named but not finished show as dotted frames. Express compiles as it streams with `@a2ui/agent`'s `openStream()`.
4. **Macros expand on the server** (`src/a2ui/macros/`), and map markers are geocoded by name.
5. **CopilotKit validates and renders** every operation in the browser with your components. A click on a surface goes back to the agent as an A2UI action, and a follow-up updates the surface in place.

## Hosting it safely

The public site is one Railway service running `pnpm start` behind Railway's proxy. open.bot serves it at open.bot/a2ui: a rewrite in the openbot.co repo passes `/a2ui` and everything under it to the service's Railway address, which is why every page, route and file here sits under `/a2ui` (`src/lib/site.ts`). The addresses it moved from answer a 301 to the same page on open.bot, and a path from before `/a2ui` moves under it on any other host.

Every prompt spends the server's model keys, so a production build carries limits, a daily ceiling and a kill switch.

Set on Railway (keys come from the team's secret store; never commit one):

| Variable                             |                                                                                                                                                                                                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GEMINI_API_KEY`                     | Required. Gemini Flash, the default model. Use a key made for this deploy, so it can be revoked alone.                                                                                                                                                                                            |
| `DISABLED_MODELS`                    | Comma-separated model ids (`gpt`, `gemma`) to show as unavailable without removing their keys. Set `gemma,gpt` on the public deploy unless you mean to offer them.                                                                                                                                |
| `COPILOTKIT_TELEMETRY_DISABLED=true` | Optional. Turns off the CopilotKit runtime's usage telemetry.                                                                                                                                                                                                                                     |
| `OPENAI_API_KEY`                     | Optional. Turns on GPT in the model picker.                                                                                                                                                                                                                                                       |
| `AGENT_RUNS_PAUSED=1`                | The kill switch. Every agent route refuses runs, and the model picker says why.                                                                                                                                                                                                                   |
| `AGENT_RUNS_PER_DAY`                 | Optional. Runs across every visitor per UTC day (default 3,000): the spend ceiling.                                                                                                                                                                                                               |
| `AGENT_RUNS_PER_10_MIN`              | Optional. The per-visitor run limit (default 12).                                                                                                                                                                                                                                                 |
| `A2UI_PROXY_SECRET`                  | Required behind open.bot. The secret open.bot's proxy sends with each request, the same value as on open.bot's Vercel project, at least 32 characters. With it the rate limits count each open.bot visitor on their own; without it every open.bot visitor shares the limits of Vercel's address. |
| `FRAME_ANCESTORS`                    | Optional. More https origins that may show the playground in an iframe, space-separated, applied on the next deploy. `copilotkit.ai` and its subdomains always may.                                                                                                                               |

Leave every `GEMMA_*` unset: Gemma on the shared Gemini key runs into its per-minute token limit, and without `GEMMA_BASE_URL` the picker tells visitors to run Gemma locally. Leave `ENABLE_MINIMAL`, `ENABLE_JEV`, `ENABLE_ADK` and `ENABLE_SNAPSHOT` unset too: in production `/minimal`, `/jev*`, `/adk`, `/snapshot` and their API routes answer 404 unless the matching one is `1` (`src/proxy.ts`). `/minimal` in particular is a stock agent on GPT-5.5 with no output cap that reads the visitor's whole chat (up to the 1 MB body cap).

The limits are constants in `src/lib/limits.ts`:

| What                                                                                       | Limit                                                                                            |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Agent runs per IP (`/api/copilotkit` run and suggest requests, and the opt-in demo routes) | a burst of 6, then 12 per 10 minutes (`AGENT_RUNS_PER_10_MIN`)                                   |
| Agent runs, all visitors together                                                          | a burst of 60, then 300 per hour; 3,000 per UTC day (`AGENT_RUNS_PER_DAY`)                       |
| Every request to an agent route per IP (`info`, `connect`, `stop` and runs)                | a burst of 60, then 120 per minute                                                               |
| `/api/express`, `/api/skills` per IP                                                       | a burst of 30, then 60 per minute                                                                |
| `/api/models` per IP                                                                       | a burst of 10, then 30 per minute                                                                |
| Request body                                                                               | agent 1 MB, express 512 KB, skills 64 KB                                                         |
| What the agent reads of a chat                                                             | the newest 40 messages, 4,000 characters per user message or tool call, 60,000 characters in all |
| Lookups one prompt starts                                                                  | 4 data calls per run; 12 geocoded map pins and 6 macros per surface                              |
| Nominatim lookups waiting, all visitors together                                           | 20; past that a lookup uses its fallback (Photon, Open-Meteo)                                    |
| `/api/express`                                                                             | 1,000 components per request                                                                     |
| The catalog the browser sends                                                              | 80,000 characters once it is a prompt (the real one is about 26,000)                             |
| Model output per call                                                                      | router 4,096 tokens, composer 16,384 tokens                                                      |

A refused request gets a 429 (with `Retry-After`) or a 413, with a short message the chat shows, such as "You're sending a lot of requests. Try again in a minute." The page's startup calls (`info`, `connect`) and requests that can't start a run are not counted as runs. A run must be sent as `application/json`, so a page on another site can't start runs from its visitors' browsers (415 otherwise). The IP is the one open.bot's proxy names in `x-a2ui-visitor-ip` when the request also carries `A2UI_PROXY_SECRET` in `x-a2ui-proxy-secret`, else the first `X-Forwarded-For` address (Railway's proxy replaces any a visitor sends), else `X-Real-IP`; an IPv6 address counts by its /64. The counts are kept in memory: right for one instance, but each extra replica counts on its own, and a redeploy resets them. Listing and clearing threads answers 403, since the runtime has no `identifyUser`.

**Turning live runs off.** `AGENT_RUNS_PAUSED=1` makes every agent route refuse runs with "Live runs are paused on this server for now." `/watch` keeps playing, since it never runs the agent. Railway applies a variable change by redeploying the service, so time one before launch. To stop spending at once without a deploy, disable the key at the provider: runs then fail with a short error. After `AGENT_RUNS_PER_DAY` runs in a UTC day, runs are refused the same way until midnight UTC.

**Spend.** A run makes at most 4 model calls (router, composer, one Express retry, a JSON fallback), each under the output caps above, so `AGENT_RUNS_PER_DAY` bounds a day's spend. It is not a budget: set one, with alerts, on the Google Cloud billing account behind the Gemini key (and on the OpenAI project, if GPT is on).

## Embed it

The website and docs show the playground in an iframe. `?embed=1` drops the site's navigation for a compact header with an "Open full playground" link, starts with the code pane closed, and fits frames down to 400 px square:

```html
<iframe
  src="https://open.bot/a2ui?embed=1&ds=material"
  width="600"
  height="600"
  title="A2UI Playground by CopilotKit"
  allow="clipboard-write"
  loading="lazy"
  style="border: 0; border-radius: 16px"
></iframe>
```

The page is light unless it is opened with `?theme=dark` (for a dark page) or the visitor picks dark in the header. `?ds=` picks the design system (`copilotkit`, `shadcn`, `material`, `byoc`; the older `chatcn` still means shadcn). Only `copilotkit.ai`, its subdomains and the origins in `FRAME_ANCESTORS` may frame it (`Content-Security-Policy: frame-ancestors`). Runs from an embed spend the same key under the same limits as the site, so a busy launch page brings the day's ceiling closer.

## Use it in your app

The same setup in your own app, in three files (`/start` copies it as one prompt for a coding agent). Install the versions this repo runs:

```bash
npm i @copilotkit/react-core@1.85.0 @copilotkit/runtime@1.85.0 zod@3.25.76
```

1. **Catalog** (`app/genui.tsx`): `createGenerativeUI({ id, extends: [standardUI], components: { WeatherCard: { component: WeatherCard, description, props: z.object({ ... }) } } })` from `@copilotkit/react-core/v2/generative-ui`. The agent can use only what the catalog defines.
2. **Provider** (`app/page.tsx`): `<CopilotKitProvider runtimeUrl="/api/copilotkit" generativeUI={{ ui }}><CopilotChat /></CopilotKitProvider>` from `@copilotkit/react-core/v2`. The catalog goes out with every run.
3. **Runtime route** (`app/api/copilotkit/[[...slug]]/route.ts`): a `CopilotRuntime` with any agent (`new BuiltInAgent({ model: "google/gemini-3.8-flash" })` with `GOOGLE_API_KEY` is the shortest), served by `createCopilotRuntimeHandler`. Because the browser sends a catalog, the runtime adds the `render_ui` tool and the catalog guide to the agent's run and validates every A2UI operation it sends back. `/minimal` is this setup.

**Bring your own agent: Google ADK.** `examples/adk` is a plain ADK `LlmAgent` on Gemini Flash (`ADK_MODEL`, default `gemini-3.5-flash`), served over AG-UI with `ag-ui-adk`, with no A2UI code. `src/app/api/adk/[[...slug]]/route.ts` fronts it with `HttpAgent` from `@ag-ui/client` (`ADK_AGENT_URL`, default `http://localhost:8000/`), and `/adk` is the chat page. The runtime's generative UI middleware applies to any AG-UI agent it fronts, not only `BuiltInAgent`; `AGUIToolset()` exposes `render_ui` to the model and the agent's instruction provider appends the catalog guide (AG-UI context) to its prompt.

```bash
cd examples/adk && uv sync
export GOOGLE_API_KEY=your-key
uv run server.py                 # http://localhost:8000/
pnpm dev                         # from the repo root, then open http://localhost:3100/a2ui/adk
```

**Any renderer, any agent.** `/catalog.json` serves the catalog as an A2UI 1.0 catalog document (from `exportA2UICatalog`), for renderers outside React and for validators; `/api/skills` serves agent skills generated from the same catalog (`/skills` now redirects to `/start`).

## Layout

| Path                         | What it holds                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------------- |
| `src/agent/`                 | The agent: router, composers (Express and JSON), models, surfaces, templates, tools    |
| `src/a2ui/catalog/`          | Definitions (Zod), renderers and samples of the playground's components                |
| `src/a2ui/macros/`           | The three macros and their samples                                                     |
| `src/components/playground/` | The chat, composer, lines pane and the JSON editor                                     |
| `src/design-systems/`        | CopilotKit, shadcn/ui, Material and Bring-your-own implementations of the same catalog |
| `src/app/`                   | Pages (`/`, `/components`, `/evals`, `/start`, `/watch`) and API routes                |
| `skills/`                    | The catalog skill and the generated agent skills                                       |
| `examples/adk/`              | A Google ADK agent served over AG-UI                                                   |
| `scripts/`                   | Catalog and skill export, evals, the replay recorder, browser checks                   |

## Known limitations

- Express does not always compile on the first try; the composer retries, then rewrites the surface as JSON, which can make a run slower.
- External APIs dominate template latency and vary run to run; the in-memory cache resets with the server.
- Map geocoding follows Nominatim's 1 request per second policy; a marker still unresolved 10 s after the stream ends keeps the model's coordinates.
- The rate limits are counted in memory, so each replica counts on its own.

## Credits

Motion recipes from transitions.dev by Jakub Antalik (https://github.com/Jakubantalik/transitions.dev). Used under its license: free to use, copy and modify in commercial and personal projects; the library itself may not be redistributed as a competing product. The recipes and their notice live in `src/styles/motion.css`.
