# Stage 1: Build the Spring Boot agent backend
# Temurin 21 (tracks the starter Dockerfile). The AG-UI Java SDK
# (com.ag-ui.community:ag-ui-spring-server-core, java-core) comes from Maven
# Central, so there is no from-source SDK build here any more.
FROM maven:3-eclipse-temurin-21 AS java-builder

WORKDIR /build
COPY pom.xml ./
RUN mvn dependency:go-offline -B

COPY src/main/java/ src/main/java/
COPY src/main/resources/ src/main/resources/
RUN mvn package -DskipTests -B

# Stage 2: Build Next.js frontend
FROM node:22.23.4-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d AS frontend
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps
COPY next.config.ts tsconfig.json postcss.config.mjs manifest.yaml ./
COPY src/app/ src/app/
COPY src/components/ src/components/
COPY src/lib/ src/lib/
COPY public/ public/
# The root layout inlines the shared theme bootstrap (_shared -> ../_shared,
# dereferenced into the build context by stage_shared / showcase_build).
COPY _shared/ts/theme.ts ./_shared/ts/theme.ts
RUN npm run build

# Stage 3: Production runtime (JRE + Node, no JDK, no Maven)
FROM eclipse-temurin:21-jre AS runner

# Install Node.js 22 runtime (for Next.js). No build tools.
RUN apt-get update && apt-get install -y --no-install-recommends curl && \
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && \
    apt-get install -y nodejs=22.23.4-1nodesource1 && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Create unprivileged runtime user BEFORE any COPY so --chown resolves
# by name and so recursive chown over /app is never needed (fast builds).
RUN (groupadd --system --gid 1001 app 2>/dev/null || true) \
 && (useradd --system --uid 1001 --gid 1001 --no-create-home app 2>/dev/null || true) \
 && mkdir -p /home/app && chown app:app /home/app

# Spring Boot fat JAR (from java-builder, not the full Maven workspace)
COPY --chown=app:app --from=java-builder /build/target/agent.jar ./agent.jar

# Next.js build artifacts (from frontend stage — no npm install at runtime)
COPY --chown=app:app --from=frontend /app/.next ./.next
COPY --chown=app:app --from=frontend /app/node_modules ./node_modules
COPY --chown=app:app --from=frontend /app/package.json ./
COPY --chown=app:app --from=frontend /app/public ./public

# Entrypoint
COPY --chown=app:app entrypoint.sh ./
RUN chmod +x entrypoint.sh

# Ensure WORKDIR itself is owned by `app` — `WORKDIR /app` at the top of the
# stage creates /app as root, and `COPY --chown=app:app` only reassigns the
# copied files, NOT the parent dir. Without this, any subprocess that tries
# to mkdir under /app at runtime (Next.js build caches, JVM tmp, etc.) hits
# EACCES under the unprivileged user and crashes the container.
RUN chown app:app /app
USER app

EXPOSE 10000
# Intentionally NOT setting `ENV NODE_ENV=production` at the image level.
# NODE_ENV=production at the image level would leak into the Java agent and
# any shell subprocesses. entrypoint.sh scopes NODE_ENV=production to the
# Next.js invocation only (see `env NODE_ENV=production npx next start`).
ENV PORT=10000
CMD ["./entrypoint.sh"]

# Fail the build if any base or install path regresses the accepted Node runtime.
RUN test "$(node --version)" = "v22.23.4"
