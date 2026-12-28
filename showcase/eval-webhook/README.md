# showcase eval-webhook

A Hono service (`src/server.ts`) that receives GitHub webhooks at
`POST /webhooks/github` and starts the showcase eval workflow. It also serves
the signed trigger link at `/trigger/eval`. Health: `GET /health` and
`GET /api/health`. It runs on Railway as the `webhooks` service, at the
`hooks.showcase` hosts (production and staging).

## Run locally

```sh
pnpm install
pnpm --filter showcase-eval-webhook dev     # tsx watch src/server.ts
pnpm --filter showcase-eval-webhook build   # tsc into dist/
pnpm --filter showcase-eval-webhook start   # node dist/server.js
pnpm --filter showcase-eval-webhook test    # starts the real server and probes it
```

## Environment

| Variable                     | Purpose                                                       |
| ---------------------------- | ------------------------------------------------------------- |
| `PORT`                       | Listen port (default 3000)                                    |
| `GITHUB_WEBHOOK_SECRET`      | Verifies `X-Hub-Signature-256`, and signs the trigger links   |
| `GITHUB_APP_ID`              | GitHub App ID                                                 |
| `GITHUB_APP_PRIVATE_KEY`     | GitHub App private key (`\n` escapes are accepted)            |
| `GITHUB_APP_INSTALLATION_ID` | GitHub App installation ID                                    |
| `SHOWCASE_CLOUDFLARE`        | The origin lock: unset or `0` (off), `log` or `1` (see below) |
| `SHOWCASE_CLOUDFLARE_SECRET` | The `X-Origin-Auth` value Cloudflare sends                    |

## Request body cap

A request body larger than 25 MiB gets `413 {"error":"payload too large"}`.
GitHub caps webhook payloads at 25 MB, so no delivery from GitHub is refused.
With `Content-Length`, the service answers before it reads the body. A chunked
body is refused as soon as it passes the cap.

## Behind Cloudflare (`SHOWCASE_CLOUDFLARE`)

Railway also answers anyone who connects to the service directly. With the
origin lock on, the service refuses every request that did not come through
Cloudflare. Cloudflare adds the header `X-Origin-Auth: <secret>` to each
request it forwards (a request header transform rule). The service compares
it in constant time (`src/cloudflare.ts`).

| `SHOWCASE_CLOUDFLARE` | What the service does                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| unset, empty or `0`   | Nothing: exactly as without it                                                                                                       |
| `1`                   | A request without the right `X-Origin-Auth` gets `403 forbidden`                                                                     |
| `log`                 | Watch only: the request is served as usual and logged as `origin_refused` with `would_block: true`. Use it to check Cloudflare first |

- `SHOWCASE_CLOUDFLARE_SECRET` holds the secret. Generate it with
  `openssl rand -hex 32`. With `1` or `log` and no secret, or with any other
  value of the flag, the service refuses to start. It never runs unprotected
  by mistake.
- `/health` and `/api/health` need no header: Railway's health checks and the
  verify-deploy probe do not pass through Cloudflare. The match is on the raw
  path, so `/%68ealth` or `/HEALTH` is not exempt.
- Each refused request is logged as one JSON line: `event: "origin_refused"`,
  `mode` (`enforce` or `log`), `would_block`, `reason` (`no_header` or
  `wrong_header`), `method`, `path` and `user_agent`. The secret and the
  header sent are never logged.
- **Cloudflare config, not code:** GitHub sends the webhooks through
  Cloudflare, and GitHub cannot answer a bot challenge. Keep Cloudflare's bot
  checks off `/webhooks/*`, or deliveries fail. On a Pro or higher zone, add a
  WAF custom rule with the Skip action that skips Super Bot Fight Mode for
  `starts_with(http.request.uri.path, "/webhooks/")`. On a Free zone, no WAF
  rule can skip Bot Fight Mode: turn Bot Fight Mode off.

Rollout: set the transform rule and `SHOWCASE_CLOUDFLARE_SECRET`, then
`SHOWCASE_CLOUDFLARE=log`. Requests through Cloudflare must log no
`origin_refused` lines. Then set `SHOWCASE_CLOUDFLARE=1`.
