ARG BROWSER_IMAGE
FROM ${BROWSER_IMAGE}
WORKDIR /suite
COPY package.json package-lock.json ./
RUN timeout 180s npm ci --ignore-scripts --no-audit --no-fund --fetch-retries=0 --registry=https://registry.npmjs.org/
COPY showcase/harness ./showcase/harness
COPY guest.mjs ./
USER 1000:1000
ENV HOME=/tmp CI=true
ENTRYPOINT ["timeout", "--kill-after=10s", "150s", "node", "guest.mjs"]
