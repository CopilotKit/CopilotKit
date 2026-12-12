# Keep the inherited Alpine app fixed; use its musl-compatible Node executable.
FROM node:22.23.4-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914 AS node-runtime
# aimock 1.57.2
FROM ghcr.io/copilotkit/aimock@sha256:e551e2167529120f3417d6aa6c2a92454d734e16d2ab550a8855db9dcca847b1
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node

# Depth-organized fixture directories
COPY shared/ /fixtures/shared/
COPY d4/ /fixtures/d4/
COPY d6/ /fixtures/d6/

# Fail the build if any base or install path regresses the accepted Node runtime.
RUN test "$(node --version)" = "v22.23.4"
