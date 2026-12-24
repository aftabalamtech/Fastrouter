FROM node:22-alpine AS ui-builder
WORKDIR /app/ui
COPY ui/package.json ./
RUN npm install --no-audit --no-fund
COPY ui/ ./
RUN npm run build

FROM rust:1-slim-bookworm AS rust-builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev ca-certificates && rm -rf /var/lib/apt/lists/*
COPY Cargo.toml ./
COPY src ./src
COPY --from=ui-builder /app/ui/dist ./ui/dist
RUN cargo build --release --locked 2>/dev/null || cargo build --release

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home --home-dir /app --shell /usr/sbin/nologin fastrouter

WORKDIR /app
COPY --from=rust-builder /app/target/release/fastrouter /usr/local/bin/fastrouter
COPY --chown=fastrouter:fastrouter providers ./providers
RUN mkdir -p /app/data && chown -R fastrouter:fastrouter /app/data

USER fastrouter
ENV PORT=8080
ENV PROVIDERS_DIR=/app/providers
ENV DATABASE_URL=sqlite:///app/data/fastrouter.db?mode=rwc
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/health" || exit 1

ENTRYPOINT ["/usr/local/bin/fastrouter"]
