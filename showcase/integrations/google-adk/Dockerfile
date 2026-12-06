# Stage 1: Build Next.js frontend
FROM node:22.23.4-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d AS frontend
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps
COPY . .
RUN npm run build
RUN npm run typecheck:json-render

# Stage 2: Build Python venv with agent deps
#
# True multi-stage split — the builder produces a self-contained ``/opt/venv``
# that the runner COPYs in as a single opaque tree. The runner never runs
# ``pip install`` itself, so no build tooling reaches the final image. The
# lock installs wheels only, so nothing is compiled here.
#
# Installs exactly the hashed lock (regenerate it with
# showcase/scripts/lock-python-deps.sh google-adk): `--require-hashes` rejects
# anything unpinned or altered, `--only-binary :all:` installs hashed wheels
# only, so no unhashed build dependency is ever fetched, `--no-deps` stops pip
# resolving beyond the lock, and `pip check` fails the build if an installed
# package's dependency is missing or conflicting. It does not see extras such
# as uvicorn[standard], so CI's lock check is what keeps the lock complete.
# pip itself stays at the base image's version so the installer is pinned too.
FROM python:3.12.13 AS agent-builder
WORKDIR /agent
RUN python -m venv /opt/venv
ENV PATH=/opt/venv/bin:$PATH
COPY requirements.lock ./requirements.lock
RUN pip install --no-cache-dir --require-hashes --only-binary :all: --no-deps -r requirements.lock \
 && pip check

# Stage 3: Production image with Node.js + Python (runtime only — no pip,
# no build tools). Node.js is installed via NodeSource because the package
# runs BOTH Next.js (frontend) and the Python agent inside this single image;
# entrypoint.sh orchestrates both processes.
FROM python:3.12.13-slim AS runner
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl && \
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && \
    apt-get install -y nodejs=22.23.4-1nodesource1 && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Create unprivileged runtime user BEFORE any COPY so --chown resolves
# by name and so recursive chown over /app is never needed (fast builds).
# Mirrors the starter Dockerfile pattern for parity — Railway / any
# platform that enforces non-root by policy needs this from the package
# image too, not just the generated starter.
RUN (groupadd --system --gid 1001 app 2>/dev/null || true) \
 && (useradd --system --uid 1001 --gid 1001 --no-create-home app 2>/dev/null || true) \
 && mkdir -p /home/app && chown app:app /home/app

# Python venv (prebuilt in agent-builder stage — no pip in the runner).
COPY --chown=app:app --from=agent-builder /opt/venv /opt/venv
ENV PATH=/opt/venv/bin:$PATH

# Next.js build artifacts
COPY --chown=app:app --from=frontend /app/.next ./.next
COPY --chown=app:app --from=frontend /app/node_modules ./node_modules
COPY --chown=app:app --from=frontend /app/package.json ./
COPY --chown=app:app --from=frontend /app/public ./public

# Agent code
COPY --chown=app:app src/agent_server.py ./
COPY --chown=app:app src/agents/ ./agents/
# Generated from the frontend catalog definitions, never a hand-maintained copy.
COPY --chown=app:app --from=frontend /app/src/agents/a2ui_schemas/flight_catalog.generated.json ./agents/a2ui_schemas/flight_catalog.generated.json

# Shared Python tools (symlinked at tools -> ../../shared/python/tools)
COPY --chown=app:app tools/ /app/tools/

# Shared CVDIAG bootstrap module (single source: showcase/integrations/_shared;
# symlinked in source, dereferenced into this build context by the harness
# stage_shared step). Lands at /app/_shared; /app is already on PYTHONPATH.
COPY --chown=app:app _shared/ ./_shared/
ENV PYTHONPATH=/app

# Entrypoint
COPY --chown=app:app entrypoint.sh ./
RUN chmod +x entrypoint.sh

USER app

EXPOSE 10000
# Intentionally NOT setting `ENV NODE_ENV=production` at the image level.
# NODE_ENV=production at the image level would leak into every child process
# (Python agent, shell scripts, healthchecks) — most of which don't use it
# the way Next.js does. entrypoint.sh scopes NODE_ENV=production to the
# Next.js invocation only so non-Next children see the host's environment.
CMD ["./entrypoint.sh"]

# Fail the build if any base or install path regresses the accepted Node runtime.
RUN test "$(node --version)" = "v22.23.4"
