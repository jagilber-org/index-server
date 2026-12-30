###############################################################################
# Stage 1: Build — compile TypeScript and install production dependencies
#
# Build arg: BASE_IMAGE controls musl vs glibc.
#   Default: node:24.24.0-alpine3.25 (smaller image, no sqlite-vec support)
#   For sqlite-vec: docker build --build-arg BASE_IMAGE=node:24.24.0-bookworm-slim ...
#
# sqlite-vec ships pre-built glibc binaries that do not load under musl/Alpine.
# Use node:24.24.0-bookworm-slim (Debian/glibc) when INDEX_SERVER_SQLITE_VEC_ENABLED=1.
#
# Tags pinned to the most recent Node 24 LTS patch (24.24.0, a security release
# of 2026-12-07; Node 22 reaches end of life on 2027-04-30)
# to give scanners a deterministic SBOM. See CODE_SECURITY_REVIEW.md §7 for the
# bundled-npm CVE tracking note (alerts #26/#27/#28/#56 on issue #352).
###############################################################################
ARG BASE_IMAGE=node:24.24.0-alpine3.25
FROM ${BASE_IMAGE} AS build

ARG NPM_CONFIG_REGISTRY
WORKDIR /app

# Copy dependency manifests first (layer caching)
COPY package.json package-lock.json ./

# Install ALL dependencies (dev included for tsc)
RUN npm ci --ignore-scripts

# Copy source
COPY tsconfig.json ./
COPY src/ ./src/
COPY schemas/ ./schemas/
COPY constitution.json ./

# Build TypeScript
RUN npx tsc -p tsconfig.json

# Copy dashboard assets (if present)
COPY scripts/build/copy-dashboard-assets.mjs ./scripts/build/
RUN node scripts/build/copy-dashboard-assets.mjs 2>/dev/null || true

# Prune to production-only dependencies, then remove native binaries built for
# another OS (#745). onnxruntime-node installs every platform's libraries,
# including the proprietary, Windows-only DirectML.dll; the runtime stage copies
# node_modules whole. The script fails the build if any PE or Mach-O image is
# left, wherever it sits.
COPY scripts/build/prune-foreign-native-binaries.mjs ./scripts/build/
RUN npm prune --omit=dev && \
    node scripts/build/prune-foreign-native-binaries.mjs && \
    rm -rf scripts/ src/ tsconfig.json

###############################################################################
# Stage 2: Runtime — minimal, hardened production image
###############################################################################
ARG BASE_IMAGE=node:24.24.0-alpine3.25
FROM ${BASE_IMAGE} AS runtime

# Security: tini for PID 1 signal handling, openssl for TLS cert generation
# Alpine uses apk; Debian-based uses apt-get.
RUN if command -v apk >/dev/null 2>&1; then \
      apk add --no-cache tini openssl && apk upgrade --no-cache; \
    else \
      apt-get update && apt-get install -y --no-install-recommends tini openssl wget && \
      rm -rf /var/lib/apt/lists/* && \
      # Debian installs tini to /usr/bin/tini; symlink to /sbin/tini for parity with Alpine so ENTRYPOINT path is portable.
      [ -e /sbin/tini ] || ln -s /usr/bin/tini /sbin/tini; \
    fi

# Remove the bundled npm/yarn CLIs from the RUNTIME image.
#
# Nothing here uses them: ENTRYPOINT is tini, CMD calls `node` directly, and the
# HEALTHCHECK uses wget. But the base image vendors npm, and npm vendors its own
# copies of pacote, sigstore, tar, ip-address, picomatch and brace-expansion —
# which is where ALL 11 of this image's CRITICAL/HIGH Trivy findings live. Every
# one sits under /usr/local/lib/node_modules/npm/; zero come from app/. They are
# NOT this project's dependencies and no lockfile change can reach them: our tar
# is 7.5.22 while npm's vendored copy is 7.5.11, and pacote/sigstore/picomatch/
# brace-expansion are absent from the runtime tree entirely. Deleting the unused
# CLI removes the entire class.
#
# Measured locally against this Dockerfile (trivy 0.6x, --severity CRITICAL,HIGH,
# the same args CI passes): before = exit 1 / 11 findings, after = exit 0 / 0.
# Runtime after removal: node v24.24.0, tini, wget and dist entrypoint all intact
# (re-checked on node:24.24.0-alpine3.25; the trivy counts above were measured on 22.22.3).
#
# Caveat: npm lives in a base-image layer, so this RUN only writes a whiteout —
# it hides the files from the scanner and the running container, but does not
# shrink the image (1.67GB either way). Runtime exposure is gone; image size is a
# separate, pre-existing concern (CI warns above 500MB).
#
# If a future runtime step needs npm, install it explicitly rather than
# reinstating this — silently shipping a package manager you do not call is how
# the findings came back.
RUN rm -rf /usr/local/lib/node_modules/npm \
           /usr/local/bin/npm /usr/local/bin/npx \
           /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg || true

# OCI labels
LABEL org.opencontainers.image.title="index-server" \
      org.opencontainers.image.description="MCP instruction indexing server for AI assistant governance" \
      org.opencontainers.image.source="https://github.com/jagilber-org/index-server" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app

# Copy built artifacts from build stage
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./
COPY --from=build /app/schemas ./schemas
COPY --from=build /app/constitution.json ./

# Licence notices (#745). The image redistributes node_modules, and the
# dashboard's third-party files point to THIRD-PARTY-LICENSES.md, so the
# notices ship with it. licenses/ holds the texts the npm packages omit.
COPY LICENSE THIRD-PARTY-LICENSES.md ./
COPY licenses/ ./licenses/

ENV INDEX_SERVER_HOME=/app

# Copy instruction bundle if present (can be overridden via volume mount)
# instructions/ is gitignored in source; may not exist in clean clones.
# Use a dummy Dockerfile trick: COPY with a known file + optional dir.
COPY package.json instructions* /tmp/staging/
RUN mkdir -p "$INDEX_SERVER_HOME/instructions" && \
    if [ -d /tmp/staging/instructions ]; then \
            cp -r /tmp/staging/instructions/* "$INDEX_SERVER_HOME/instructions/" 2>/dev/null || true; \
    fi && \
    rm -rf /tmp/staging

# Create data directories with correct permissions
RUN mkdir -p "$INDEX_SERVER_HOME/data" "$INDEX_SERVER_HOME/logs" "$INDEX_SERVER_HOME/metrics" "$INDEX_SERVER_HOME/feedback" "$INDEX_SERVER_HOME/governance" "$INDEX_SERVER_HOME/certs" && \
    chown -R node:node /app

# Volume mount points
VOLUME ["/app/certs", "/app/data"]

# Environment defaults.
# INDEX_SERVER_STATE_ROOT keeps logs, data/ (index.db and the storage-backend
# record) under /app, on the declared volume, rather than in the home directory.
# INDEX_SERVER_STORAGE_BACKEND is left unset: SQLite for a new, empty catalog,
# JSON for a mounted catalog that already holds entries.
# The dashboard binds to 0.0.0.0 inside the container so published ports work.
# Limit host exposure via compose or runtime port binding instead.
ENV NODE_ENV=production \
    INDEX_SERVER_STATE_ROOT=${INDEX_SERVER_HOME} \
    INDEX_SERVER_DIR=${INDEX_SERVER_HOME}/instructions \
    INDEX_SERVER_DASHBOARD=1 \
    INDEX_SERVER_DASHBOARD_PORT=8787 \
    INDEX_SERVER_LOG_LEVEL=info \
    INDEX_SERVER_METRICS_DIR=${INDEX_SERVER_HOME}/metrics \
    INDEX_SERVER_FEEDBACK_DIR=${INDEX_SERVER_HOME}/feedback \
    INDEX_SERVER_MUTATION=0

# nosemgrep: semgrep.tree-scan-dashboard-bind-all-interfaces -- intentional: container binds 0.0.0.0; host exposure controlled via Docker Compose port mapping
ENV INDEX_SERVER_DASHBOARD_HOST=0.0.0.0

# Expose dashboard port
EXPOSE 8787

# Health check — dashboard status endpoint
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
    CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:${INDEX_SERVER_DASHBOARD_PORT:-8787}/api/status || exit 1

# Drop to non-root
USER node

# Tini as PID 1 for proper signal propagation
ENTRYPOINT ["/sbin/tini", "--"]

CMD ["sh", "-c", "tail -f /dev/null | node dist/server/index-server.js --dashboard"]
