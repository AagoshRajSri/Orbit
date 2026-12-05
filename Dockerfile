FROM node:20-alpine AS base
WORKDIR /app

FROM base AS backend-deps
WORKDIR /app/legacy/backend-v1
COPY legacy/backend-v1/package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM base AS production
WORKDIR /app

COPY --from=backend-deps /app/legacy/backend-v1/node_modules ./node_modules
COPY legacy/backend-v1/src ./src
COPY legacy/backend-v1/package*.json ./

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3000/health || exit 1

CMD ["node", "src/index.js"]
