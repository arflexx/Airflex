# ---------------------------------------------------------------------------
# AirFlex API Server — Multi-stage Dockerfile
# ---------------------------------------------------------------------------
# Stage 1 : Build — compiles TypeScript to JavaScript
# Stage 2 : Production — minimal runtime image (no dev dependencies, no tsc)
# ---------------------------------------------------------------------------

# ── Stage 1: Build ──────────────────────────────────────────────────────────
FROM node:20-alpine AS builder

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.28.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/ ./packages/
COPY server/package.json ./server/

RUN pnpm --filter airflex-server install --frozen-lockfile

COPY server/ ./server/

RUN pnpm --filter airflex-server build

# ── Stage 2: Production ─────────────────────────────────────────────────────
FROM node:20-alpine AS production

# Pick up Alpine security fixes released after the base image was built
# (busybox, openssl, musl, zlib were flagged by the Trivy image scan).
RUN apk upgrade --no-cache

RUN addgroup -S airflex && adduser -S airflex -G airflex

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.28.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/ ./packages/
COPY server/package.json ./server/

# Drop the package managers baked into node:20-alpine (npm, corepack and the
# pnpm it downloaded) once dependencies are installed: nothing runs them at
# runtime, and their bundled dependencies (tar, cross-spawn, minimatch, ...)
# carried most of the HIGH/CRITICAL findings in the Trivy image scan.
RUN pnpm --filter airflex-server install --prod --frozen-lockfile \
 && rm -rf /root/.cache/node/corepack /root/.local/share/pnpm \
      /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*

COPY --from=builder /app/server/dist ./server/dist

WORKDIR /app/server

USER airflex

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:3001/health || exit 1

CMD ["node", "dist/index.js"]
