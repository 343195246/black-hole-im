FROM node:24-bookworm-slim AS build-api
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm ci
COPY backend/tsconfig.json ./
COPY backend/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim AS api
WORKDIR /app/backend
ENV NODE_ENV=production
COPY --from=build-api /app/backend/package*.json ./
COPY --from=build-api /app/backend/node_modules ./node_modules
COPY --from=build-api /app/backend/dist ./dist
COPY backend/migrations ./migrations
COPY backend/scripts ./scripts
COPY backend/swagger ./swagger
COPY contracts /app/contracts
RUN mkdir -p build/local-media && chown -R node:node build
USER node
CMD ["node", "dist/main.js", "--production"]

FROM node:24-bookworm-slim AS build-admin
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/vite.config.js frontend/index.html ./
COPY frontend/src ./src
RUN npm run build

FROM caddy:2-alpine AS ingress
COPY --from=build-admin /app/frontend/dist /srv/admin
COPY infrastructure/self-hosted/Caddyfile /etc/caddy/Caddyfile
