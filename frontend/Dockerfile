# ---------------------------------------------------------------------------
# AirFlex Frontend (Next.js) — Multi-stage Dockerfile
# ---------------------------------------------------------------------------
# Build context: repository root (pnpm workspace), e.g.
#   docker build -f frontend/Dockerfile -t airflex-frontend .
# Stage 1 : Build — installs workspace deps and runs `next build`
# Stage 2 : Production — production deps + build output only
# ---------------------------------------------------------------------------

# ── Stage 1: Build ──────────────────────────────────────────────────────────
FROM node:20-alpine AS builder

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.28.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/ ./packages/
COPY frontend/package.json ./frontend/

RUN pnpm --filter airflex-frontend... install --frozen-lockfile

COPY frontend/ ./frontend/
# The frontend type-imports the shared trade contract from the server
# (`import type { TradeOffer } from "../../server/src/types/trade"`), so
# `next build` type-checks against it. Types only: nothing ships at runtime.
COPY server/src/types/trade.ts ./server/src/types/trade.ts

ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter airflex-frontend build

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
COPY frontend/package.json ./frontend/

# Drop the package managers baked into node:20-alpine (npm, corepack and the
# pnpm it downloaded) once dependencies are installed: nothing runs them at
# runtime, and their bundled dependencies (tar, cross-spawn, minimatch, ...)
# carried most of the HIGH/CRITICAL findings in the Trivy image scan.
RUN pnpm --filter airflex-frontend... install --prod --frozen-lockfile \
 && rm -rf /root/.cache/node/corepack /root/.local/share/pnpm \
      /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*

COPY --from=builder /app/frontend/.next ./frontend/.next
COPY --from=builder /app/frontend/public ./frontend/public
COPY --from=builder /app/frontend/next.config.js ./frontend/next.config.js
COPY --from=builder /app/frontend/lib ./frontend/lib
COPY --from=builder /app/frontend/i18n ./frontend/i18n
COPY --from=builder /app/frontend/locales ./frontend/locales

WORKDIR /app/frontend

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000

USER airflex

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://localhost:3000/ >/dev/null || exit 1

CMD ["node_modules/.bin/next", "start", "-p", "3000"]
