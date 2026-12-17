# Runtime and dependency changes require reviewed lockfile and CI evidence.
FROM denoland/deno:2.9.8@sha256:a0d88a7fcbd44f062cba2748e19df67d30290ad12aa203c7c1e0b12462c483f0 AS deno
FROM node:25.9.0-bookworm-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370 AS tooling
COPY --from=deno /usr/bin/deno /usr/local/bin/deno
RUN apt-get update && apt-get install -y --no-install-recommends python3 git ca-certificates curl && rm -rf /var/lib/apt/lists/*
ENV DENO_DIR=/opt/deno-cache

FROM tooling AS dependencies
WORKDIR /workspace/diddaemon
COPY . ./
RUN npm ci --ignore-scripts && npm run build:web
# Materialize all runtime processes before the image becomes read-only.
# The lockfile supplies the exact published protocol dependency graph.
RUN deno cache src/runtime/main.ts src/runtime/worker.ts src/roles/process.ts

# Format, lint, types and layering: everything that needs no database.
FROM dependencies AS check
RUN deno task fmt:check && deno task lint && deno task check && deno task boundaries
RUN node ops/check-landing.mjs
RUN deno lint --no-config web/src tests/browser playwright.config.ts

# One share of the test suite; CI builds every share at the same time.
FROM dependencies AS tests
ARG DIDDAEMON_TEST_DATABASE_URL
ARG TEST_SHARE=1
ARG TEST_SHARES=1
ENV DIDDAEMON_TEST_DATABASE_URL=$DIDDAEMON_TEST_DATABASE_URL
RUN bash ops/test-shard.sh "$TEST_SHARE" "$TEST_SHARES"

FROM tooling AS runtime
ARG DIDDAEMON_REVISION
LABEL org.opencontainers.image.revision=$DIDDAEMON_REVISION org.opencontainers.image.source="https://github.com/diddaemon/diddaemon"
COPY --from=dependencies --chown=node:node /workspace /workspace
COPY --from=dependencies --chown=node:node /opt/deno-cache /opt/deno-cache
RUN mkdir -p /var/lib/diddaemon && chown node:node /var/lib/diddaemon
USER node
WORKDIR /workspace/diddaemon
ENV HOST=0.0.0.0 PORT=8000 DIDDAEMON_DATA_DIR=/var/lib/diddaemon
EXPOSE 8000
CMD ["deno", "task", "start"]
