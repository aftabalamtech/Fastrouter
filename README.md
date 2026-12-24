# FastRouter

Ultra-fast, lightweight, single-binary **Rust** multi-modal AI provider router with an embedded React/Vite/Tailwind console (`rust-embed`).

Route OpenAI-compatible requests (`/v1/chat/completions`, `/v1/embeddings`, `/v1/images/generations`, `/v1/videos/generations`, `/v1/audio/speech`, `/v1/audio/transcriptions`) across Google Gemini, Anthropic, Groq, OpenRouter, or any custom provider declared in `./providers/*.yaml` — with live hot-reload, smart combos, multi-key rotation, circuit breakers, and a parallel batch model tester.

## Architecture

- **Backend:** Pure Rust (`axum` 0.8, `tokio`, `reqwest` 0.13 with keep-alive pooling & zero-copy `bytes_stream()`, `dashmap`, `notify`, `sqlx` 0.9 with SQLite WAL default + optional PostgreSQL)
- **Embedded Console:** React + Vite + TypeScript + Tailwind CSS built to `ui/dist/` and compiled directly into the Rust binary via `rust-embed`
- **Declarative Providers:** Add or edit YAML files in `./providers/` with zero restarts (`openai_compat`, `anthropic`, `gemini`, `json_mapper`)
- **Single-Binary Runtime:** No Node.js, Express, or Python in production — only the compiled Rust executable

## Directory Structure

```text
.
├── Cargo.toml
├── Dockerfile
├── .dockerignore
├── render.yaml
├── .env.example
├── providers/          # Live hot-reloaded YAML provider configs
│   ├── anthropic.yaml
│   ├── gemini.yaml
│   ├── groq.yaml
│   └── openrouter.yaml
├── src/                # Pure Rust gateway & embedded asset server
│   ├── main.rs
│   ├── config.rs
│   ├── state.rs
│   ├── db.rs
│   ├── tunnels.rs
│   ├── tester.rs
│   ├── adapters/       # openai_compat, anthropic, gemini, multipart, json_mapper
│   ├── router/         # combo strategies, key pool rotation, circuit breakers
│   └── api/            # /v1/* and /admin/* REST + SSE routes
└── ui/                 # React + Vite + Tailwind web dashboard (built to ui/dist/)
```

## Quick Start (Local Build)

Prerequisites: **Rust (stable)** and **Node.js 20+** (only to build `ui/dist/`).

```bash
# 1. Build the web console into ui/dist/
cd ui && npm install && npm run build && cd ..

# 2. Configure environment variables
cp .env.example .env

# 3. Build and run the single Rust binary
cargo build --release
./target/release/fastrouter
```

Open `http://127.0.0.1:8080` for the dashboard, or point any OpenAI SDK / coding agent at `http://127.0.0.1:8080/v1`.

## Run Tests

```bash
cargo test
```

Includes unit tests for YAML parsing & validation, combo fallback filtering, circuit breaker transitions, secret masking & SHA-256 virtual key hashing, and OpenAI-format upstream error normalization.

## Deploy with Docker / Render

```bash
docker build -t fastrouter:latest .
docker run -p 8080:8080 \
  -e GEMINI_API_KEY="your-key" \
  -e ADMIN_PASSWORD="strong-password" \
  -v $(pwd)/data:/app/data \
  fastrouter:latest
```

To deploy on **Render**, connect your repository — Render detects `render.yaml` and builds the multi-stage `Dockerfile` automatically with `/health` checks on port `8080`.

## Security Notes

- Provider keys added in the UI are always masked (`sk-1...abcd`) and never returned in plaintext.
- Virtual API keys (`fr-...`) are stored strictly as SHA-256 hashes with constant-time verification and per-key RPM rate limiting.
- YAML provider filenames are validated against path traversal, and upstream URLs block loopback/private hosts unless `ALLOW_PRIVATE_UPSTREAMS=true`.
- Cloudflare Tunnel (`cloudflared`) and Tailscale Funnel (`tailscale`) run via fixed-argument `tokio::process::Command` without shell interpolation.
- Localhost dashboard opens directly by default; set `ADMIN_PASSWORD` to require Bearer session authentication for `/admin/*`.

## License

MIT
