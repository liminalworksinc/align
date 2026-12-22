# Align hosted mode (HOSTED=1) on one machine with a persistent volume. See docs/HOSTING.md.
# Secrets come from the platform (fly secrets), never from this file or a file in the image.
# The build context is an allowlist (.dockerignore): only the app's own source goes in. Scripts, tests, docs, the
# local agent packages and any .env file never reach the image, except the operator script (scripts/align-admin.mjs)
# and the five modules it imports (lib/v2/core.mts, lib/v2/retention-core.mts, lib/v2/metrics-core.mts,
# lib/v2/excerpt-retention.mts, lib/v2/v3-relay-retention.mts), which the runtime gets so `fly ssh console` can run it.
# The trust documents (docs/trust, docs/RETENTION.md) enter the build stage only.
# Node 24 is the version CI, the release and the Homebrew formula use, so the image runs what was tested. Change the
# major version in all of them together (.github/dependabot.yml leaves it alone); the digest is Dependabot's to move.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /app
# No usage reports to the framework's maker, from the build or the server (docs/trust/subprocessors.md).
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci
COPY app ./app
COPY lib ./lib
COPY public ./public
COPY proxy.ts instrumentation.ts next.config.ts tsconfig.json ./
# The public /privacy and /trust pages are built from these (lib/trust/docs.ts); the runtime stage doesn't copy them.
COPY docs/trust ./docs/trust
COPY docs/RETENTION.md ./docs/RETENTION.md
RUN npx next build

# Runtime: production dependencies and the build output only, run as the unprivileged node user.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTED=1 ALIGN_DATA_DIR=/data PORT=8080
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/.next ./.next
COPY --from=build /app/public ./public
COPY next.config.ts ./
# The operator script and everything it imports, directly or through those modules (Node runs the .mts directly):
# fly ssh console -C "node scripts/align-admin.mjs …". scripts/test-admin.mjs checks this list against the import graph.
COPY scripts/align-admin.mjs ./scripts/align-admin.mjs
COPY lib/v2/core.mts lib/v2/retention-core.mts lib/v2/metrics-core.mts lib/v2/excerpt-retention.mts lib/v2/v3-relay-retention.mts ./lib/v2/
RUN mkdir -p /data && chown -R node:node /data /app/.next
# The commit the image was built from: /api/v2/health and every logged server error name it. UNKNOWN when the deploy
# doesn't pass --build-arg ALIGN_BUILD_COMMIT (docs/HOSTING.md). Last, so it never costs a cached layer.
ARG ALIGN_BUILD_COMMIT=UNKNOWN
ENV ALIGN_BUILD_COMMIT=$ALIGN_BUILD_COMMIT
LABEL org.opencontainers.image.revision=$ALIGN_BUILD_COMMIT
EXPOSE 8080
# Fly mounts the volume over /data owned by root on first boot, so the container starts as root only to hand /data to
# the node user when ownership is missing or mismatched (skipping a slow recursive chown on every restart); setpriv
# then execs the server in place as node, so it is PID 1 itself (no npx, shell or root parent).
# Fly's proxy terminates TLS and connects over the machine's private interface, so bind all interfaces here;
# proxy.ts answers only for ALIGN_HOSTS, forwarded https and requests that came through Fly's edge.
CMD ["sh", "-c", "if [ \"$(stat -c %U:%G /data)\" != \"node:node\" ] || [ -n \"$(find /data -maxdepth 2 \\( ! -user node -o ! -group node \\) -print -quit 2>/dev/null)\" ]; then chown -R node:node /data; fi && exec setpriv --reuid=node --regid=node --init-groups node node_modules/next/dist/bin/next start -H 0.0.0.0 -p 8080"]
