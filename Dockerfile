# Production image (Render free web service: 512 MB RAM, 0.1 CPU).
# Prisma's engine on Alpine needs OpenSSL 3 (musl); install it in both stages.
FROM node:20-alpine AS builder
RUN apk add --no-cache openssl
WORKDIR /app
COPY package*.json ./
COPY prisma ./prisma/
RUN npm ci
RUN npx prisma generate
COPY . .
RUN npm run build

FROM node:20-alpine AS production
RUN apk add --no-cache openssl
WORKDIR /app
ENV NODE_ENV=production
# Keep the V8 heap well inside 512 MB (the rest is Prisma's engine, buffers
# and the migrate step). Override with NODE_OPTIONS on a bigger instance.
ENV NODE_OPTIONS=--max-old-space-size=320
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/prisma ./prisma
COPY package*.json ./
COPY scripts/start-prod.sh ./scripts/start-prod.sh
# Render sets PORT (default 10000); 3000 is the local default.
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=3 \
  CMD wget -q -O- "http://localhost:${PORT:-3000}/health" || exit 1
# Apply pending migrations, then exec the server (so it gets SIGTERM).
CMD ["sh", "scripts/start-prod.sh"]
