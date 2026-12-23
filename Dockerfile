# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json bun.lock* package-lock.json* ./
RUN npm install --no-audit --no-fund

COPY index.html tsconfig.json vite.config.ts ./
COPY public/ ./public/
COPY src/ ./src/
RUN npm run build

FROM node:22-alpine AS runtime
RUN addgroup -S fastrouter && adduser -S fastrouter -G fastrouter
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000

COPY package.json bun.lock* package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY server.ts ./
COPY server/ ./server/
COPY providers/ ./providers/

RUN mkdir -p /app/data && chown -R fastrouter:fastrouter /app
USER fastrouter

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const p=process.env.PORT||3000;fetch('http://127.0.0.1:'+p+'/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "server.ts"]
