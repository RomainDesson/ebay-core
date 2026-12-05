# Production image of ebay-core. Build: docker build -t ebay-core .
# Runtime: only environment variables (see .env.example); runs the migrations, then the server.

# Node is pinned to an exact version: bump it on purpose (security releases), not by a rebuild.
# --- Build: TypeScript compilation (generates the Prisma client on npm ci) ---
FROM node:20.20.2-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
# tsconfig.json first: the Prisma generator reads it to choose the import extensions.
COPY package.json package-lock.json prisma.config.ts tsconfig.json tsconfig.build.json ./
COPY prisma ./prisma
RUN npm ci
COPY src ./src
RUN npm run build

# --- Runtime: dist, production dependencies and the migrations only ---
FROM node:20.20.2-slim
ENV NODE_ENV=production
WORKDIR /app
# tini: PID 1 that forwards SIGTERM, so `docker stop` ends the server at once.
RUN apt-get update && apt-get install -y --no-install-recommends tini openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
# postinstall (prisma generate) leaves an unused src/generated: removed.
RUN npm ci --omit=dev && npm cache clean --force && rm -rf src
COPY --from=build /app/dist ./dist
RUN chown -R node:node /app
USER node

EXPOSE 3000
# /health needs neither the API key nor the database; PORT defaults to 3000.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["tini", "--"]
# Same as `npm run start:prod`, with exec so that node receives the signals.
CMD ["sh", "-c", "node_modules/.bin/prisma migrate deploy && exec node dist/index.js"]
