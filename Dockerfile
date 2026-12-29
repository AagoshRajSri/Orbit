FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/relay/package.json apps/relay/
COPY apps/cli/package.json apps/cli/
COPY apps/web/package.json apps/web/
COPY packages/core/package.json packages/core/
COPY packages/client-sdk/package.json packages/client-sdk/
COPY packages/relay-protocol/package.json packages/relay-protocol/
RUN pnpm install --frozen-lockfile
COPY tsconfig*.json ./
COPY apps apps
COPY packages packages
RUN pnpm build && pnpm --filter @orbit/relay --prod deploy --legacy /relay

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /relay/ ./
USER node
EXPOSE 8443
CMD ["node", "dist/main.js"]
