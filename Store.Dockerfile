FROM node:24.19.0-bookworm-slim AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install -g pnpm@10.34.9 && pnpm install --frozen-lockfile --ignore-scripts
COPY apps ./apps
COPY packages ./packages
RUN RAYON_NUM_THREADS=2 pnpm run build && pnpm prune --prod --ignore-scripts

FROM node:24.19.0-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY package.json ./
COPY apps/jobs ./apps/jobs
COPY apps/api ./apps/api
COPY packages ./packages
COPY scripts/pg-migrate.mjs scripts/reconcile.ts scripts/keys.ts scripts/key-custody.mjs ./scripts/
USER node
ENV NODE_ENV=production HOST=0.0.0.0
CMD ["node","apps/api/main.ts"]
