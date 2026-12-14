# Multi-stage build for OpenInbox IMAP Edition (Node 22 + built-in SQLite FTS5 + ImapFlow).
# Zero native C++ build dependencies — builds cleanly on both linux/amd64 and linux/arm64.

FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY index.html tsconfig*.json vite.config.ts vite.server.config.ts ./
COPY src ./src

RUN npm run build

FROM node:22-slim AS runtime
WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    SELF_HOSTED=1 \
    DATA_DIR=/data \
    STATIC_DIR=/app/dist/client \
    HOST=0.0.0.0 \
    PORT=3000

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist

RUN mkdir -p /data/blobs && chown -R node:node /data /app

USER node

EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1

CMD ["node", "dist/server/index.js"]
