FROM node:20-bookworm-slim

WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml* tsconfig.json tsconfig.base.json vitest.config.ts eslint.config.js .prettierrc.json .env.example ./
COPY pnpm-workspace.yaml ./
COPY .npmrc ./
COPY apps ./apps
COPY packages ./packages
COPY bin ./bin

RUN pnpm install && pnpm run build

ENV NODE_ENV=production
CMD ["node", "apps/bot/dist/cli.js", "start"]
