FROM node:24.19.0-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install -g pnpm@10.34.9 && pnpm install --prod --frozen-lockfile --ignore-scripts --child-concurrency=1 --network-concurrency=3

FROM node:24.19.0-bookworm-slim
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY apps ./apps
COPY packages ./packages
COPY scripts ./scripts
USER node
ENV NODE_ENV=production HOST=0.0.0.0
CMD ["node","apps/api/main.ts"]
