# The web app has no native dependencies: it reads SQLite through node:sqlite, which is
# part of the runtime. Nothing to compile, nothing to keep out of the bundle.
FROM node:24-bookworm-slim AS build

ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@10.15.0 --activate
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/schema/package.json packages/schema/
COPY packages/config/package.json packages/config/
COPY packages/db/package.json packages/db/
COPY packages/stores/package.json packages/stores/
COPY packages/scrape/package.json packages/scrape/
COPY packages/match/package.json packages/match/
COPY packages/llm/package.json packages/llm/
COPY packages/agents/package.json packages/agents/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @hub/web...

COPY packages packages
COPY apps/web apps/web
COPY tsconfig.base.json ./
RUN pnpm --filter @hub/web build

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    DATABASE_URL=/data/hub.db
WORKDIR /app
COPY --from=build /app /app
EXPOSE 3000
WORKDIR /app/apps/web
CMD ["node_modules/.bin/next", "start", "-p", "3000", "-H", "0.0.0.0"]
