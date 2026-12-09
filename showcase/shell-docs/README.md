# Shell Docs

`showcase/shell-docs` serves the CopilotKit docs at `docs.copilotkit.ai`. It is
built on the latest [Fumadocs](https://fumadocs.dev) (Next.js +
`fumadocs-mdx`), as a standalone npm app outside the pnpm workspace.

Design work starts from [`PRODUCT.md`](./PRODUCT.md) (who the docs serve, the
binding brand source) and [`DESIGN.md`](./DESIGN.md) (the theme and how it maps
onto Fumadocs). Theming stays inside Fumadocs' supported surface.

## Run locally

```bash
cd showcase/shell-docs
npm install
npm run dev
```

The dev server runs on http://localhost:3003. The docs live at their
docs.copilotkit.ai URLs (`/quickstart`, `/mastra/frontend-tools`,
`/reference/v2/...`).

"Ask AI" needs an OpenAI key: copy `.env.example` to `.env.local` and set
`OPENAI_API_KEY`.

The early-access channel pages (`/imessage`, `/whatsapp`, `/sms`, `/rcs`)
book demos on Calendly through copilotkit.ai. To work on them without
booking anything, start the server with `CHANNEL_DEMO_FIXTURE=1 npm run dev`:
it serves made-up open times and fakes each booking (see
`src/lib/early-access/demo-fixture.ts` for the emails that simulate each
failure). Only the dev server fakes bookings. On a production build
(`npm start`) the same switch refuses every booking instead: the booker
shows no times and its fallback link, and nothing reaches the website. The channels are listed in `src/lib/early-access/channels.ts`, and
again in `src/lib/redirects/next-config-redirects.mjs`, which can't import
app code; a test in `showcase/scripts` fails when the two lists differ.

## Content

The docs pages live in `src/content`. Components resolve by name, so a page
imports only `.mdx` snippets, and a page with sub-pages is `X/index.mdx`.
Images, logos and videos are in `public/`: only icons, plus the images a page
shows, which go through Git LFS.

```bash
npm run check-live-mdx     # compile every page offline
npm run check-live-pages   # request every page at its live URL (dev server up)
npm run check-redirects    # legacy docs.copilotkit.ai redirects
```

## Docker

The [`Dockerfile`](./Dockerfile) builds from the repo root, because
showcase-data reads the sibling `showcase/` folders. A checkout without Git LFS
has pointer files for the images in `public/`, so the Dockerfile runs
`scripts/fetch-lfs.mjs` to download them.

```bash
docker build -f showcase/shell-docs/Dockerfile -t shell-docs .
docker run --rm -p 10000:10000 -e OPENAI_API_KEY shell-docs
```

The container listens on port 10000, as the Railway docs service expects, so
open http://localhost:10000. Before the image is tagged, the build starts the
server and fetches a few pages that render on request (the last step of the
Dockerfile).

## Release candidate docs

To build the docs of the next major release as a site of its own, set
`DOCS_CHANNEL=vnext` when you build. That build changes four things:

- Every page shows a banner that links to docs.copilotkit.ai.
- Every page has a `noindex` robots tag.
- `robots.txt` disallows every path.
- `/sitemap.xml` answers 404.

```bash
DOCS_CHANNEL=vnext npm run build
docker build -f showcase/shell-docs/Dockerfile --build-arg DOCS_CHANNEL=vnext -t shell-docs-vnext .
```

The build inlines the value, so set it for the build, not only for the server.
On Railway, set it as a service variable. Railway passes it to the Dockerfile
as a build arg. Without the variable, the build is docs.copilotkit.ai.

## Validate

```bash
npm run build
npm run typecheck
npm run lint
```

## Layout

| Path                                            | Purpose                                                     |
| ----------------------------------------------- | ----------------------------------------------------------- |
| `src/content`                                   | The docs pages                                              |
| `src/lib/live-source.ts`                        | Live docs and reference collections                         |
| `src/lib/live-docs.ts`                          | Live URL to page, with its framework and frontend scope     |
| `src/lib/live-nav.ts`                           | Live sidebars from shell-docs' `meta.json` files            |
| `src/proto/live-article.tsx`                    | Renders a live page in D's docs panel                       |
| `src/components/docs-mdx`                       | shell-docs' MDX components, by name                         |
| `src/components/standard-catalog`               | Standard catalog pages: a Fumadocs Story per component      |
| `src/lib/catalog-nav.ts`                        | The sidebar's Standard catalog folder, a page per component |
| `src/components/telemetry`, `src/lib/telemetry` | shell-docs' analytics, same events and env vars             |
| `src/lib/redirects`                             | shell-docs' legacy URL redirects                            |
| `source.config.ts`                              | MDX options for every page and snippet                      |
| `src/lib/shared.ts`                             | App name, routes, GitHub config                             |
| `src/lib/docs-channel.ts`                       | The build's release line (`DOCS_CHANNEL`)                   |
| `src/app/theme.css`                             | CopilotKit theme over Fumadocs' variables (see `DESIGN.md`) |
| `src/app/api/search`                            | Built-in Orama search endpoint                              |
| `src/app/og`                                    | Generated OG images per page                                |
| `src/app/llms*.txt`, `llms.mdx`                 | LLM-readable text and per-page markdown                     |
| `src/proxy.ts`                                  | Serves markdown for `*.md` URLs and `Accept: text/markdown` |
| `src/app/api/mcp`                               | MCP server (list, read, search pages) for outside agents    |
| `src/app/api/copilotkit`                        | "Ask AI" runtime: per-IP rate limit and request caps        |
| `src/lib/docs-agent.ts`                         | "Ask AI" agent: model, scope prompt, tools, hosted MCP      |
| `src/components/ai`                             | "Ask AI" chat in Spacious' `aiChat` slot, frontend tools    |
| `src/lib/early-access`                          | Early-access channels: the list, the pages' words, booking  |
| `src/app/api/channel-demo`                      | The channel pages' demo booking proxy to copilotkit.ai      |

Scaffolded with `create-fumadocs-app@16.2.26` (`+next+fuma-docs-mdx`, `--src`,
oxlint, Orama search, `next-og`).
