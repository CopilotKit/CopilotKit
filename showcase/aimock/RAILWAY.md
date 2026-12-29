# showcase-aimock Railway service reference

Tagline: authoritative backup of the `showcase-aimock` Railway service config
(image, startCommand, baked-in fixtures, env vars) and the from-scratch recreate
recipe. Concrete IDs / domains live in the Notion plan (section 9), not in
this public repo.

This document persists the Railway service configuration for `showcase-aimock`
in the repo so the service can be reconstructed from scratch if Railway state
is ever lost. All runtime config (image, startCommand, env vars) lives only in
Railway — this file is the authoritative backup.

> **Where the concrete IDs live.** Because this repo is public, concrete
> Railway service/project/environment IDs and the current public domain are
> **not** stored here. They live in the internal Notion plan (see section 9)
> and can be queried live from the Railway GraphQL API with a valid account
> token. Everywhere below you see `<service-id>`, `<project-id>`,
> `<environment-id>`, or `<public-domain>`, substitute the current value from
> one of those sources.

## 1. What this service is

`showcase-aimock` is a shared mock LLM server that 14+ CopilotKit showcase
services route to via `OPENAI_BASE_URL`. Railway runs the fixture-baked
`showcase-aimock` wrapper (see section 3) in proxy-only mode. Matched
requests use the baked fixtures. Unmatched requests go to real upstream
providers (OpenAI, Anthropic, Gemini).

## 2. Railway identity

| Field          | Value                                                     |
| -------------- | --------------------------------------------------------- |
| Service name   | `showcase-aimock`                                         |
| Service ID     | `<service-id>` (see Notion plan, section 9)               |
| Project name   | `showcase`                                                |
| Project ID     | `<project-id>` (see Notion plan, section 9)               |
| Environment    | `production`                                              |
| Environment ID | `<environment-id>` (see Notion plan, section 9)           |
| Public domain  | `<public-domain>` (see Notion plan, or Railway dashboard) |

> **Auth for `showcase`-project mutations.** Use an account-scoped
> `RAILWAY_TOKEN` (stored in the DevOps `showcase` 1Password item) against the
> Railway GraphQL API with an `Authorization: Bearer <token>` header. The
> Railway CLI session token is **not** authorized for mutations on the
> `showcase` project — the account-scoped token is the working path.

To look these up live from Railway GraphQL with a valid account token:

```graphql
query {
  # List services under the `showcase` project to find the ID.
  projects {
    edges {
      node {
        id
        name
        services {
          edges {
            node {
              id
              name
            }
          }
        }
      }
    }
  }
}
```

Then drill into the specific service:

```graphql
query {
  service(id: "<service-id>") {
    id
    name
    projectId
    serviceInstances {
      edges {
        node {
          environmentId
          startCommand
          source {
            image
            repo
          }
          domains {
            serviceDomains {
              domain
            }
            customDomains {
              domain
            }
          }
        }
      }
    }
  }
}
```

## 3. Runtime image

[showcase_build.yml](../../.github/workflows/showcase_build.yml) builds
`showcase-aimock` from the [Dockerfile](./Dockerfile) with `showcase/aimock`
as the build context. Railway runs this wrapper with the fixtures in section 4.

- The Dockerfile pins [AIMock 1.61.0](https://github.com/CopilotKit/aimock/releases/tag/v1.61.0)
  by its GHCR image index digest,
  `ghcr.io/copilotkit/aimock@sha256:01313c8eba90073b0e0731c16f813a3a66deee2cc6a99c6243f2223146b67f1f`.
- The index contains `linux/amd64` and `linux/arm64` images. The workflow publishes
  only the `linux/amd64` wrapper for Railway.
- The wrapper copies Node from the pinned `node:22.23.4-alpine` stage and
  checks for `v22.23.4` at build time.

## 4. Fixture sources

Fixtures are **baked into the image at build time**, not fetched remotely. The
`showcase/aimock/Dockerfile` copies three fixture directories from this repo
into the image:

- `shared/` → `/fixtures/shared/` — `common.json` shared responses plus
  `smoke.json` (the minimal "OK" ping used for health verification).
- `d4/` → `/fixtures/d4/` — per-slug fixtures for the D4 demos.
- `d6/` → `/fixtures/d6/` — per-slug fixtures for the D6 demos. The
  `showcase/aimock/d6/<slug>/` tree is the source of truth for these.

The container loads these baked-in directories at boot (see the
`--fixtures /fixtures` flag in section 5). There are no remote fixture URLs and no boot-time fetch —
the old `d5-all.json` / `feature-parity.json` / remote-`smoke.json` bundles
no longer exist (`d5-all.json` was a one-time migration source that was split
into the per-slug `d6/` tree).

To update fixtures, edit the files under `showcase/aimock/{shared,d4,d6}/` and
rebuild the image (a push touching `showcase/aimock/**` triggers
`showcase_build.yml`). Changes land on the next Railway deploy of the rebuilt
image.

> **showcase-harness browser-pool budget.** The harness runs
> `BROWSER_POOL_BROWSERS=3` long-lived Chromium processes with a global
> `BROWSER_POOL_MAX_CONTEXTS=24` context cap (lowered from 40). The D6 peak is
> now 5×4=20 and the D5 e2e-deep peak is 16 (4 services × 4 features), so a
> d6+d5 overlap (20+16=36) exceeds the 24 cap and serializes against it — that
> back-pressure is intended. D5 e2e-deep alone runs up to 4 services × 4
> features = 16 concurrent contexts (~4.8 GB peak). The binding constraint is
> the PID ceiling of 1000, not memory, so contexts (not processes) are the
> scaling knob — tune `BROWSER_POOL_MAX_CONTEXTS` to bound contention, or reduce
> `FEATURE_CONCURRENCY_D6` in
> `showcase/harness/src/probes/drivers/d6-all-pills.ts` / `max_concurrency` in
> `e2e-deep.yml` if a single probe needs throttling.

## 5. Start command

> **Railway overrides Docker ENTRYPOINT.** When `startCommand` is set, Railway
> runs it as the container's command and the image's `ENTRYPOINT` is ignored.
> That means the full `node /app/dist/cli.js` bin invocation must appear
> explicitly in `startCommand` — flag-only invocations fail at boot with
> `The executable --proxy-only could not be found.` This was discovered during
> the Phase 2 deploy when an initial flag-only startCommand was rejected.

```sh
node /app/dist/cli.js \
  --proxy-only \
  --fixtures /fixtures \
  --provider-openai https://api.openai.com \
  --provider-anthropic https://api.anthropic.com \
  --provider-gemini https://generativelanguage.googleapis.com \
  --validate-on-load \
  --host 0.0.0.0 \
  --port 4010
```

> **A single `--fixtures /fixtures` loads the whole baked-in fixture tree.**
> The live prod and staging `showcase-aimock` instances both run exactly this
> startCommand — one `--fixtures /fixtures` flag that recurses into
> `/fixtures/shared`, `/fixtures/d4`, and `/fixtures/d6` — and serve fixtures
> correctly. (Confirmed via live Railway GraphQL on both environments.)

Flag-by-flag:

| Flag                    | Value                                       | Purpose                                                                                                                                                             |
| ----------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node /app/dist/cli.js` | —                                           | Explicit bin invocation — required because Railway's `startCommand` overrides ENTRYPOINT.                                                                           |
| `--proxy-only`          | —                                           | Forward unmatched requests to upstream providers instead of failing.                                                                                                |
| `--provider-openai`     | `https://api.openai.com`                    | Upstream URL for OpenAI passthrough.                                                                                                                                |
| `--provider-anthropic`  | `https://api.anthropic.com`                 | Upstream URL for Anthropic passthrough.                                                                                                                             |
| `--provider-gemini`     | `https://generativelanguage.googleapis.com` | Upstream URL for Gemini passthrough.                                                                                                                                |
| `--fixtures`            | `/fixtures`                                 | Loads the baked-in fixture tree at boot; recurses into `/fixtures/{shared,d4,d6}`. (The flag is repeatable if you ever need to point at individual subdirectories.) |
| `--validate-on-load`    | —                                           | Fail-loud on schema errors at boot.                                                                                                                                 |
| `--host`                | `0.0.0.0`                                   | Bind all interfaces so Railway can route to the container.                                                                                                          |
| `--port`                | `4010`                                      | Hardcoded listen port — matches the legacy wrapper container convention and the fixed                                                                               |
|                         |                                             | Railway domain routing. Railway injects `$PORT` but the image defaults align with 4010.                                                                             |

If adopting `$PORT` interpolation in the future, both startCommand and any
upstream `OPENAI_BASE_URL` env vars pointing at this service stay unchanged —
Railway routes the public domain to whatever port the container listens on.

## 6. Environment variables

Inbound auth is required in both environments, because the service runs
`--proxy-only` with real provider keys. Each caller has its own named key with
its own upstream policy. See
[Securing aimock](https://github.com/CopilotKit/aimock/blob/main/docs/securing/index.html).

| Variable                | Value                              | Purpose                                                                                                                          |
| ----------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `AIMOCK_KEYS_JSON`      | Contents of [keys.json](keys.json) | Names each key and sets its policy. Holds variable names, not secrets.                                                           |
| `AIMOCK_KEY_<CALLER>`   | Random secret, one per caller      | The aimock key for one caller, for example `AIMOCK_KEY_SHOWCASE_AGNO`. Startup fails if `keys.json` names one that is not set.   |
| `AIMOCK_ACCESS_LOG`     | `1`                                | Writes an `[aimock] access` line for each upstream or denied request, and an `[aimock] fixture` line for each fixture answer.    |
| `AIMOCK_TRUST_PROXY`    | `2`                                | Logs the client IP from `X-Forwarded-For`. Railway adds two hops; `1` logs a Railway address. Private callers show a private IP. |
| `AIMOCK_PROVIDER_*_KEY` | 1Password secret, sealed           | The upstream provider keys. aimock strips the caller's credential and sends these instead. Only aimock may use them.             |

Do not set `AIMOCK_API_KEYS`, except during the switch below. Its keys have no
policy, so they can reach any model on any provider.

Seal the provider keys in Railway. Railway does not copy sealed variables to PR
environments, so the aimock copy in `CopilotKit-pr-*` then has no provider key
to spend.

Callers:

- Each demo backend sets `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and
  `GOOGLE_API_KEY` to its own `${{aimock.AIMOCK_KEY_<CALLER>}}`. The SDKs send
  the key in `Authorization`, `x-api-key` or `x-goog-api-key`. aimock accepts
  all of these headers. When a request carries more than one of them, they must
  all hold the same key.
- `showcase-google-antigravity` uses `GEMINI_API_KEY` before `GOOGLE_API_KEY`.
  Leave `GEMINI_API_KEY` unset there, or set it to the same named key.
- `harness` and `harness-workers` set `AIMOCK_API_KEY` to their own key for the
  D6 journal read. They never need a provider, so their keys are fixtures-only.
- `shell` runs the Showcase help chat. It sets `OPENAI_API_KEY` to
  `${{aimock.AIMOCK_KEY_SHELL}}` and `OPENAI_BASE_URL` to
  `http://showcase-aimock.railway.internal:4010/v1`. Help questions have no
  fixtures, so the chat works only while aimock holds a valid OpenAI key.
- `omnara` is an external partner that calls the public domain. Its key is
  fixtures-only: a request with no fixture gets a 404 and nothing goes upstream.
- The three Gemini callers may use only `gemini-3.1-flash-lite`, at 5 requests
  a minute, because the Google project has the same limit for all of them
  together. Two callers default to other models, so set the model on each
  service:
  - `starter-adk`: `COPILOTKIT_AGENT_MODEL=google:gemini-3.1-flash-lite`
  - `showcase-google-antigravity`: `ANTIGRAVITY_MODEL` and
    `ANTIGRAVITY_REASONING_MODEL`, both `gemini-3.1-flash-lite`
- Google may shut down `gemini-3.1-flash-lite` from May 7, 2027. Move the
  Gemini callers and their `models` to a newer model before then.
- Railway callers use the private URL
  `http://showcase-aimock.railway.internal:4010`.
- Every key also opens the `/__aimock/*` control API. Keys have no roles there.

Switch an environment from the shared key to named keys, in this order, so that
no caller is locked out:

1. Keep `AIMOCK_API_KEYS` as it is. Add the other variables in the table and
   redeploy aimock. It now accepts the shared key and the named keys.
2. Set each caller to its own named key and redeploy it. Send one request from
   each caller, and check that its access or fixture line shows its own `keyId`.
3. When no new line shows `"keyId":"anonymous"`, remove `AIMOCK_API_KEYS` and
   `AIMOCK_CLIENT_KEY` and redeploy aimock. The shared key has no policy until
   you do this, so do not stop at step 2.

Change the policy:

- Edit `keys.json`, merge, then set `AIMOCK_KEYS_JSON` to the new contents and
  redeploy aimock. Nothing syncs the variable from the file.
- Add a new demo's key to `keys.json` before you deploy the demo.
  `showcase/scripts/__tests__/aimock-keys.test.ts` fails if one is missing.
- `models` lists exact names. An access line with
  `"reason":"model_not_allowed"` means a demo uses a model that is not listed.

Rotate one key: set a new `AIMOCK_KEY_<CALLER>`, then redeploy aimock and that
caller. The other callers are not affected.

Other notes:

- `AIMOCK_ALLOW_PRIVATE_URLS=1` would only be needed if fixtures were loaded
  from private URLs (RFC1918, loopback, etc.). Not applicable here — fixtures
  are baked into the image and loaded from local directories, not over the
  network.
- `PORT` is injected by Railway but not read by the current startCommand
  (port is hardcoded to `4010`). Harmless.

## 7. How to reconstruct

If the Railway service is ever lost, recreate with the following recipe.
Substitute `<service-id>`, `<environment-id>`, and `<public-domain>` with the
concrete values from the Notion plan (section 9) or by querying Railway
GraphQL directly.

1. Create a new service in the `showcase` project, `production` environment.
   Easiest path is the Railway UI (New Service → Docker Image), but the
   GraphQL `serviceCreate` mutation works too.
2. Set `source.image` to the `showcase-aimock` image published by
   `.github/workflows/showcase_build.yml` (the baked image from
   `showcase/aimock/Dockerfile`, which contains the fixture tree — see section 3) via `serviceInstanceUpdate`:

   ```graphql
   mutation {
     serviceInstanceUpdate(
       serviceId: "<service-id>"
       environmentId: "<environment-id>"
       input: { source: { image: "<showcase-aimock-image-ref>" } }
     ) {
       id
     }
   }
   ```

   Deploying the bare upstream `ghcr.io/copilotkit/aimock` instead will boot
   with no fixtures baked in — every request falls through to the proxy.

3. Set `startCommand` to the block in section 5 (join with spaces, escape as
   needed) via the same `serviceInstanceUpdate` mutation with
   `input: { startCommand: "..." }`. Remember Railway's startCommand overrides
   the image's Docker ENTRYPOINT, so the full `node /app/dist/cli.js` bin
   invocation must appear explicitly in the command string.
4. Set the section 6 variables before the first deploy.
5. Generate a public domain (`serviceDomainCreate` mutation, or the UI's
   "Generate Domain" button). The historical domain pattern is
   `showcase-aimock-production.<railway-edge>` — the current domain is in the
   Notion plan (section 9) and visible in the Railway dashboard.
6. Deploy with `serviceInstanceDeployV2` (do NOT use `serviceInstanceRedeploy`
   — it replays the last snapshot, which may predate the image/startCommand
   change):

   ```graphql
   mutation {
     serviceInstanceDeployV2(
       serviceId: "<service-id>"
       environmentId: "<environment-id>"
     )
   }
   ```

7. Check that `GET /health` returns 200. From an authenticated client on the
   private network (section 6), send `POST /v1/chat/completions` with this body.

   ```json
   {
     "model": "gpt-4",
     "messages": [{ "role": "user", "content": "Respond with exactly: OK" }]
   }
   ```

   Expect `OK` from `shared/smoke.json`. Confirm the fixture hit in the journal.
   If the request falls through to OpenAI, check the wrapper image and the
   `--fixtures /fixtures` flag before continuing.

8. Update any showcase services whose `OPENAI_BASE_URL` points at the old
   URL, if the domain changed during reconstruction.

## 8. Verify and promote the wrapper

1. Record the current staging and production `showcase-aimock` image digests
   and deployment IDs before rollout. Keep the known-good wrapper references
   for rollback.
2. After the staging build succeeds, verify the running wrapper digest against
   the build output. Check the section 5 command, fixture count and validation
   logs, then check `/health`, `/ready` and the section 7 smoke response.
   Run representative D4 and D6 probes, including streaming and a tool-result
   follow-up. Confirm authenticated journal entries show the expected fixture
   hits and no unexpected provider calls.
3. After approval, recheck the staging digest and run
   [showcase_promote.yml](../../.github/workflows/showcase_promote.yml) for
   `showcase-aimock` with the tested wrapper reference
   `ghcr.io/copilotkit/showcase-aimock@sha256:<digest>`. The upstream base
   digest in section 3 identifies a different image. Stop if the digest
   changed or the workflow would promote unapproved services.
4. Verify the running production digest and repeat the checks. If they fail,
   restore the affected environment's saved wrapper by exact digest, verify
   that digest is serving and repeat the same checks.

## 9. Related references

- **Notion plan (authoritative source for concrete IDs and current domain):**
  <https://www.notion.so/34a3aa38185281148ae1ff7e2926c9d6>
- aimock release process: `CopilotKit/aimock` repo CHANGELOG
- Fixture propagation: edit files under `showcase/aimock/{shared,d4,d6}/`,
  which triggers `showcase_build.yml` to rebuild the `showcase-aimock` image;
  changes take effect on the next Railway deploy of the rebuilt image.
- Railway docs (deploy mutations):
  <https://docs.railway.com/reference/public-api>
