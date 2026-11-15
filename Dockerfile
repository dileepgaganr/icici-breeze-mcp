FROM node:20-bookworm-slim

# No browser here: auto-login connects to the shared-browser service
# (see ../../shared-browser). The playwright npm package is kept as the client.

WORKDIR /app

COPY package*.json ./

RUN npm ci

COPY src/ ./src/
COPY cert/ ./cert/

RUN npm run build \
 && mkdir -p /app/logs \
 && chown -R node:node /app/logs /app/dist

ENV NODE_TLS_REJECT_UNAUTHORIZED=0
ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=2048"

# Non-root. Bind-mounted ./logs and ./.env must be writable by uid 1000
# (Docker Desktop for Mac maps ownership transparently).
USER node

CMD ["node", "dist/container-main.js"]
