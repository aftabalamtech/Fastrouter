# FastRouter

FastRouter is an open-source, OpenAI-compatible multi-modal AI provider router with live YAML hot-reload, smart failover combos, concurrent batch model testing, Cloudflare Tunnel / Tailscale Funnel controls, and a clean dark-mode console.

## Key Features
- **Endpoint & Public Exposure:** View and copy your live `/v1` base URL, toggle Cloudflare Quick Tunnel or Tailscale Funnel (with graceful CLI detection and manual URL override), and generate/rotate/revoke scoped `fr-...` virtual API keys.
- **Hot-Reload YAML Providers:** Drop or edit `providers/*.yaml` definitions (`gemini`, `groq`, `openrouter`, `anthropic`, or custom `json_mapper` REST APIs) with zero server restarts.
- **Smart Combos & Reliability:** Route via `fallback`, `fastest` (parallel race), `round_robin`, or `cost_aware` strategies with circuit breakers and multi-key pool rotation on `429` or auth failures.
- **Model Explorer & Batch Tester:** Filter models by modality, provider, health, and latency; run concurrent `Quick Ping` or `Capability Test` batches with live SSE progress and automatic dead-model exclusion.
- **Multi-Modal Playground:** Streaming SSE chat with TTFT and tokens/sec, side-by-side comparison, TTS audio synthesis, STT file upload transcription, embeddings vectors, and image proxy testing.
- **Built-In Agent Docs:** Copy-pasteable, dynamic endpoint snippets for Claude Code, OpenCode, Codex CLI, Cursor/Cline/Continue, n8n, LangChain, and OpenAI Node/Python SDKs.

## Local Setup
```bash
npm install
cp .env.example .env
# Add your provider keys in .env (e.g. GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY)
npm run dev
```
Open `http://localhost:3000`.

### Smoke Test
```bash
npx tsx scripts/smoke-test.ts
```

## Docker Deployment
```bash
docker build -t fastrouter .
docker run -p 3000:3000 \
  -e ADMIN_PASSWORD="change-me" \
  -e GEMINI_API_KEY="your-key" \
  -v $(pwd)/providers:/app/providers \
  -v $(pwd)/data:/app/data \
  fastrouter
```

## One-Click Render Deployment
FastRouter includes a `render.yaml` Blueprint and production multi-stage `Dockerfile`:
1. Push this repo to GitHub.
2. In Render, click **New → Blueprint** and select the repository.
3. Supply your desired environment variables (`ADMIN_PASSWORD`, provider keys) and deploy.
   Render automatically sets `PORT`, binds `0.0.0.0`, and probes `GET /health`.

## Connecting Coding Agents
Open the **Endpoint** tab to copy your active `/v1` base URL and generate a virtual key (`fr-...`), then open **Docs** for ready-made commands for Claude Code, OpenCode, Codex CLI, Cursor, n8n, and OpenAI SDKs.

## Self-Hosted Tunnel / Tailscale
When running locally (outside a container platform like Render):
- **Cloudflare Quick Tunnel:** Install `cloudflared`, then click **Enable** on the **Endpoint → Tunnel** row.
- **Tailscale Funnel:** Install and log in with `tailscale up`, then click **Enable** on the **Endpoint → Tailscale** row.
