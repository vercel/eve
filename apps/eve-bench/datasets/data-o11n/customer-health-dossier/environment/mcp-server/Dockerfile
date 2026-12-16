FROM node:22-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json fixture-world.ts tool-contracts.ts server.ts ./
RUN npm run build

FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY --from=build /app/dist ./dist
COPY fixture.json ./

RUN mkdir -p /logs && touch /logs/calls.jsonl

EXPOSE 8000

CMD ["node", "dist/server.js"]
