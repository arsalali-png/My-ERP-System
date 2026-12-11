# ---------------------------------------------------------------------------
# Arsal ERP - API + front-end
#
# Multi-stage build: the first stage installs production-only dependencies, the
# second stage copies the already-installed node_modules plus the source. This
# keeps compilers, dev dependencies and build caches out of the final image.
# ---------------------------------------------------------------------------

# ---------- Stage 1: install production dependencies -----------------------
FROM node:22-alpine AS deps

WORKDIR /app

# Only the manifests first, so `npm ci` is cached until dependencies change.
COPY package.json package-lock.json ./

RUN npm ci --omit=dev --no-audit --no-fund


# ---------- Stage 2: runtime ------------------------------------------------
FROM node:22-alpine AS runtime

# tini reaps zombies and forwards SIGTERM, so the graceful shutdown in
# server.js actually runs when Docker stops the container.
RUN apk add --no-cache tini

ENV NODE_ENV=production \
    PORT=4000 \
    MONGODB_URI="mongodb://mongo:27017/arsal_erp?replicaSet=rs0"

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules

# Application source.
COPY package.json package-lock.json ./
COPY server.js ./
COPY config/ ./config/
COPY db/ ./db/
COPY middleware/ ./middleware/
COPY models/ ./models/
COPY routes/ ./routes/
COPY utils/ ./utils/
COPY scripts/ ./scripts/
COPY public/ ./public/

# Run as the unprivileged user that the base image already provides.
USER node

EXPOSE 4000

# Uses the app's own health endpoint, which also reports database connectivity.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/v1/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]