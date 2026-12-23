import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { createServer as createViteServer } from "vite";
import { z } from "zod";
import { providerRegistry } from "./server/configLoader.ts";
import { store } from "./server/store.ts";
import { ComboSchema } from "./server/types.ts";
import { sendOpenAiError, normalizeUpstreamErrorPayload } from "./server/errors.ts";
import {
  checkRateLimit,
  createSessionToken,
  generateVirtualKey,
  hashPassword,
  hashVirtualKey,
  maskSecret,
  revokeSessionToken,
  validateExternalUrl,
  verifyEnvPassword,
  verifyPassword,
  verifySessionToken,
} from "./server/security.ts";
import {
  invokeGeminiEmbeddings,
  invokeGeminiStt,
  invokeGeminiTts,
} from "./server/adapters.ts";
import { getCandidateApiKeys, resetCircuit, routeChatCompletion } from "./server/router.ts";
import { cancelBatchJob, getBatchJob, startBatchTest } from "./server/tester.ts";
import {
  disableTailscaleFunnel,
  disposeExposureProcesses,
  enableTailscaleFunnel,
  getTailscaleStatus,
  getTunnelStatus,
  normalizePublicUrl,
  startCloudflareTunnel,
  stopCloudflareTunnel,
} from "./server/exposure.ts";

const startedAt = Date.now();
const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

app.set("trust proxy", true);
app.use(express.json({ limit: "15mb" }));

providerRegistry.init();

function isAdminLockActive(): boolean {
  const envPass = process.env.ADMIN_PASSWORD?.trim();
  return Boolean(envPass || store.data.admin_password_hash);
}

function extractBearer(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (!auth || !auth.toLowerCase().startsWith("bearer ")) return undefined;
  return auth.slice(7).trim();
}

function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  if (!isAdminLockActive()) {
    next();
    return;
  }
  const token = extractBearer(req);
  if (!verifySessionToken(token)) {
    sendOpenAiError(res, 401, "Admin authentication required.", "authentication_error", "admin_auth_required");
    return;
  }
  next();
}

interface AuthedV1Request extends Request {
  virtualKeyLabel?: string;
}

function requireVirtualKeyIfEnabled(req: AuthedV1Request, res: Response, next: NextFunction): void {
  const bearer = extractBearer(req);
  if (bearer && bearer.startsWith("fr-")) {
    const hash = hashVirtualKey(bearer);
    const vk = store.data.virtual_keys.find((k) => k.key_hash === hash);
    if (!vk || !vk.enabled) {
      sendOpenAiError(res, 401, "Invalid or disabled virtual API key.", "authentication_error", "invalid_virtual_key");
      return;
    }
    if (!checkRateLimit(`vk:${vk.id}`, vk.rpm_limit)) {
      sendOpenAiError(res, 429, `Rate limit exceeded (${vk.rpm_limit} RPM).`, "rate_limit_error", "rate_limit_exceeded");
      return;
    }
    vk.usage_count += 1;
    vk.last_used_at = Date.now();
    req.virtualKeyLabel = vk.name;
    next();
    return;
  }

  if (store.data.enforce_virtual_keys) {
    sendOpenAiError(res, 401, "Virtual API key required (Authorization: Bearer fr-...).", "authentication_error", "missing_virtual_key");
    return;
  }

  req.virtualKeyLabel = "dashboard";
  next();
}

app.get("/health", (_req, res) => {
  res.json({ status: "ok", uptime_sec: Math.floor((Date.now() - startedAt) / 1000) });
});

// ─────────────────────────── OpenAI-Compatible /v1/* ───────────────────────────

app.get("/v1/models", requireVirtualKeyIfEnabled, (_req, res) => {
  const models = providerRegistry
    .getAllModels()
    .filter((m) => m.enabled)
    .map((m) => ({
      id: m.model_key,
      object: "model",
      created: Math.floor(startedAt / 1000),
      owned_by: m.provider_id,
      modality: m.modality,
      context_window: m.context_window,
      capabilities: m.capabilities,
    }));

  const comboModels = store.data.combos.map((c) => ({
    id: c.id,
    object: "model",
    created: Math.floor(c.updated_at / 1000),
    owned_by: "fastrouter-combo",
    modality: "chat",
    strategy: c.strategy,
  }));

  res.json({ object: "list", data: [...comboModels, ...models] });
});

app.post("/v1/chat/completions", requireVirtualKeyIfEnabled, async (req: AuthedV1Request, res) => {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body.model !== "string" || !Array.isArray(body.messages)) {
    sendOpenAiError(res, 400, "Request body must include string 'model' and array 'messages'.", "invalid_request_error", "invalid_payload");
    return;
  }

  await routeChatCompletion({
    payload: {
      model: body.model,
      messages: body.messages as never,
      stream: Boolean(body.stream),
      temperature: typeof body.temperature === "number" ? body.temperature : undefined,
      max_tokens: typeof body.max_tokens === "number" ? body.max_tokens : undefined,
      response_format: body.response_format as never,
      tools: Array.isArray(body.tools) ? (body.tools as never) : undefined,
    },
    res,
    endpoint: "/v1/chat/completions",
    virtualKeyLabel: req.virtualKeyLabel ?? "anonymous",
  });
});

app.post("/v1/embeddings", requireVirtualKeyIfEnabled, async (req: AuthedV1Request, res) => {
  const start = Date.now();
  const body = req.body as { model?: string; input?: string | string[] };
  if (!body?.input) {
    sendOpenAiError(res, 400, "Field 'input' is required.", "invalid_request_error", "missing_input");
    return;
  }
  const requested = body.model || "gemini/gemini-embedding-2";
  const [providerId, ...rest] = requested.includes("/") ? requested.split("/") : ["gemini", requested];
  const modelId = rest.join("/") || "gemini-embedding-2";

  try {
    if (providerId === "gemini") {
      const result = await invokeGeminiEmbeddings(modelId, body.input);
      store.enqueueLog({
        id: `req_${crypto.randomUUID().slice(0, 12)}`,
        timestamp: Date.now(),
        endpoint: "/v1/embeddings",
        virtual_key_label: req.virtualKeyLabel ?? "dashboard",
        requested_model: requested,
        resolved_provider: "gemini",
        resolved_model: modelId,
        strategy: "direct",
        hops: [{ target: `gemini/${modelId}`, status: 200, latency_ms: Date.now() - start }],
        status_code: 200,
        ttft_ms: Date.now() - start,
        latency_ms: Date.now() - start,
        prompt_tokens: result.usage.prompt_tokens,
        completion_tokens: 0,
        error_message: null,
        tool_calls_count: 0,
      });
      res.json(result);
      return;
    }

    const loaded = providerRegistry.providers.get(providerId);
    if (!loaded) {
      sendOpenAiError(res, 404, `Provider '${providerId}' not found.`, "invalid_request_error", "provider_not_found");
      return;
    }
    const keys = getCandidateApiKeys(loaded.config);
    if (keys.length === 0) {
      sendOpenAiError(res, 401, `No API key configured for provider '${providerId}'.`, "authentication_error", "missing_api_key");
      return;
    }
    const url = validateExternalUrl(`${loaded.config.base_url.replace(/\/+$/, "")}/embeddings`).toString();
    const upstream = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${keys[0]!.key}`, ...loaded.config.headers },
      body: JSON.stringify({ model: modelId, input: body.input }),
    });
    const text = await upstream.text();
    if (!upstream.ok) {
      res.status(upstream.status).json(normalizeUpstreamErrorPayload(upstream.status, text));
      return;
    }
    res.type("json").send(text);
  } catch (err) {
    sendOpenAiError(res, 502, err instanceof Error ? err.message : String(err));
  }
});

app.post("/v1/images/generations", requireVirtualKeyIfEnabled, async (req, res) => {
  const body = req.body as { model?: string; prompt?: string; size?: string; n?: number };
  if (!body?.prompt) {
    sendOpenAiError(res, 400, "Field 'prompt' is required.", "invalid_request_error", "missing_prompt");
    return;
  }
  const requested = body.model || "openrouter/openai/gpt-image-1";
  const slashIdx = requested.indexOf("/");
  const providerId = slashIdx > 0 ? requested.slice(0, slashIdx) : "openrouter";
  const modelId = slashIdx > 0 ? requested.slice(slashIdx + 1) : requested;

  const loaded = providerRegistry.providers.get(providerId);
  if (!loaded || loaded.config.adapter !== "openai_compat") {
    sendOpenAiError(
      res,
      400,
      `Image generation requires an OpenAI-compatible provider key (e.g. openrouter or custom endpoint). Provider '${providerId}' is not configured for image proxying.`,
      "invalid_request_error",
      "image_provider_unconfigured"
    );
    return;
  }
  const keys = getCandidateApiKeys(loaded.config);
  if (keys.length === 0) {
    sendOpenAiError(res, 401, `No API key configured for provider '${providerId}'. Add a key in Providers & Keys.`, "authentication_error", "missing_api_key");
    return;
  }

  try {
    const url = validateExternalUrl(`${loaded.config.base_url.replace(/\/+$/, "")}/images/generations`).toString();
    const upstream = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${keys[0]!.key}`, ...loaded.config.headers },
      body: JSON.stringify({ model: modelId, prompt: body.prompt, size: body.size || "1024x1024", n: body.n || 1 }),
    });
    const text = await upstream.text();
    if (!upstream.ok) {
      res.status(upstream.status).json(normalizeUpstreamErrorPayload(upstream.status, text));
      return;
    }
    res.type("json").send(text);
  } catch (err) {
    sendOpenAiError(res, 502, err instanceof Error ? err.message : String(err));
  }
});

app.post("/v1/videos/generations", requireVirtualKeyIfEnabled, async (req, res) => {
  const body = req.body as { model?: string; prompt?: string };
  if (!body?.prompt) {
    sendOpenAiError(res, 400, "Field 'prompt' is required.", "invalid_request_error", "missing_prompt");
    return;
  }
  const requested = body.model || "custom/video-gen";
  const slashIdx = requested.indexOf("/");
  const providerId = slashIdx > 0 ? requested.slice(0, slashIdx) : "custom";
  const modelId = slashIdx > 0 ? requested.slice(slashIdx + 1) : requested;
  const loaded = providerRegistry.providers.get(providerId);
  if (!loaded || getCandidateApiKeys(loaded.config).length === 0) {
    sendOpenAiError(
      res,
      400,
      `No video generation provider key configured for '${providerId}'. Add a compatible provider in Providers & Keys to submit async video jobs.`,
      "invalid_request_error",
      "video_provider_unconfigured"
    );
    return;
  }

  const jobId = `vid_${crypto.randomUUID().slice(0, 12)}`;
  const job = {
    id: jobId,
    provider_id: providerId,
    model_id: modelId,
    status: "queued" as const,
    created_at: Date.now(),
    updated_at: Date.now(),
  };
  store.setVideoJob(job);
  res.status(202).json(job);
});

app.get("/v1/videos/:job_id", requireVirtualKeyIfEnabled, (req, res) => {
  const job = store.data.video_jobs[String(req.params.job_id)];
  if (!job) {
    sendOpenAiError(res, 404, "Video generation job not found.", "invalid_request_error", "job_not_found");
    return;
  }
  res.json(job);
});

app.post("/v1/audio/speech", requireVirtualKeyIfEnabled, async (req: AuthedV1Request, res) => {
  const start = Date.now();
  const body = req.body as { model?: string; input?: string; voice?: string };
  if (!body?.input || typeof body.input !== "string") {
    sendOpenAiError(res, 400, "Field 'input' is required.", "invalid_request_error", "missing_input");
    return;
  }
  const requested = body.model || "gemini/gemini-3.8-flash-lite-tts";
  const [providerId, ...rest] = requested.includes("/") ? requested.split("/") : ["gemini", requested];
  const modelId = rest.join("/") || "gemini-3.8-flash-lite-tts";

  try {
    if (providerId === "gemini") {
      const wav = await invokeGeminiTts({ modelId, text: body.input, voice: body.voice || "Kore" });
      store.enqueueLog({
        id: `req_${crypto.randomUUID().slice(0, 12)}`,
        timestamp: Date.now(),
        endpoint: "/v1/audio/speech",
        virtual_key_label: req.virtualKeyLabel ?? "dashboard",
        requested_model: requested,
        resolved_provider: "gemini",
        resolved_model: modelId,
        strategy: "direct",
        hops: [{ target: `gemini/${modelId}`, status: 200, latency_ms: Date.now() - start }],
        status_code: 200,
        ttft_ms: Date.now() - start,
        latency_ms: Date.now() - start,
        prompt_tokens: Math.ceil(body.input.length / 4),
        completion_tokens: 0,
        error_message: null,
        tool_calls_count: 0,
      });
      res.setHeader("Content-Type", "audio/wav");
      res.setHeader("Content-Length", String(wav.length));
      res.send(wav);
      return;
    }

    const loaded = providerRegistry.providers.get(providerId);
    if (!loaded) {
      sendOpenAiError(res, 404, `Provider '${providerId}' not found.`, "invalid_request_error", "provider_not_found");
      return;
    }
    const keys = getCandidateApiKeys(loaded.config);
    if (keys.length === 0) {
      sendOpenAiError(res, 401, `No API key configured for provider '${providerId}'.`, "authentication_error", "missing_api_key");
      return;
    }
    const url = validateExternalUrl(`${loaded.config.base_url.replace(/\/+$/, "")}/audio/speech`).toString();
    const upstream = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${keys[0]!.key}`, ...loaded.config.headers },
      body: JSON.stringify({ model: modelId, input: body.input, voice: body.voice || "alloy" }),
    });
    if (!upstream.ok) {
      const errText = await upstream.text();
      res.status(upstream.status).json(normalizeUpstreamErrorPayload(upstream.status, errText));
      return;
    }
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "audio/mpeg");
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch (err) {
    sendOpenAiError(res, 502, err instanceof Error ? err.message : String(err));
  }
});

app.post("/v1/audio/transcriptions", requireVirtualKeyIfEnabled, upload.single("file"), async (req: AuthedV1Request, res) => {
  const start = Date.now();
  const file = req.file;
  if (!file) {
    sendOpenAiError(res, 400, "Multipart audio 'file' is required.", "invalid_request_error", "missing_file");
    return;
  }
  const requested = String(req.body?.model || "gemini/gemini-3.5-transcribe");
  const [providerId, ...rest] = requested.includes("/") ? requested.split("/") : ["gemini", requested];
  const modelId = rest.join("/") || "gemini-3.5-transcribe";

  try {
    if (providerId === "gemini") {
      const text = await invokeGeminiStt({
        base64Audio: file.buffer.toString("base64"),
        mimeType: file.mimetype || "audio/mp3",
      });
      store.enqueueLog({
        id: `req_${crypto.randomUUID().slice(0, 12)}`,
        timestamp: Date.now(),
        endpoint: "/v1/audio/transcriptions",
        virtual_key_label: req.virtualKeyLabel ?? "dashboard",
        requested_model: requested,
        resolved_provider: "gemini",
        resolved_model: modelId,
        strategy: "direct",
        hops: [{ target: `gemini/${modelId}`, status: 200, latency_ms: Date.now() - start }],
        status_code: 200,
        ttft_ms: Date.now() - start,
        latency_ms: Date.now() - start,
        prompt_tokens: 0,
        completion_tokens: Math.ceil(text.length / 4),
        error_message: null,
        tool_calls_count: 0,
      });
      res.json({ text });
      return;
    }

    const loaded = providerRegistry.providers.get(providerId);
    if (!loaded) {
      sendOpenAiError(res, 404, `Provider '${providerId}' not found.`, "invalid_request_error", "provider_not_found");
      return;
    }
    const keys = getCandidateApiKeys(loaded.config);
    if (keys.length === 0) {
      sendOpenAiError(res, 401, `No API key configured for provider '${providerId}'.`, "authentication_error", "missing_api_key");
      return;
    }
    const url = validateExternalUrl(`${loaded.config.base_url.replace(/\/+$/, "")}/audio/transcriptions`).toString();
    const form = new FormData();
    form.append("model", modelId);
    form.append("file", new Blob([new Uint8Array(file.buffer)], { type: file.mimetype }), file.originalname);
    const upstream = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${keys[0]!.key}`, ...loaded.config.headers },
      body: form,
    });
    const text = await upstream.text();
    if (!upstream.ok) {
      res.status(upstream.status).json(normalizeUpstreamErrorPayload(upstream.status, text));
      return;
    }
    res.type("json").send(text);
  } catch (err) {
    sendOpenAiError(res, 502, err instanceof Error ? err.message : String(err));
  }
});

// ─────────────────────────── Admin Auth Routes ───────────────────────────

app.get("/admin/auth/status", (req, res) => {
  const locked = isAdminLockActive();
  const envManaged = Boolean(process.env.ADMIN_PASSWORD?.trim());
  const token = extractBearer(req);
  res.json({
    locked,
    env_managed: envManaged,
    authenticated: !locked || verifySessionToken(token),
    enforce_virtual_keys: store.data.enforce_virtual_keys,
  });
});

app.post("/admin/auth/login", (req, res) => {
  const password = String(req.body?.password ?? "");
  const envPass = process.env.ADMIN_PASSWORD?.trim();
  const ok = envPass
    ? verifyEnvPassword(password, envPass)
    : store.data.admin_password_hash
      ? verifyPassword(password, store.data.admin_password_hash)
      : false;
  if (!ok) {
    sendOpenAiError(res, 401, "Invalid admin password.", "authentication_error", "invalid_credentials");
    return;
  }
  const token = createSessionToken();
  res.json({ token });
});

app.post("/admin/auth/setup", (req, res) => {
  const envPass = process.env.ADMIN_PASSWORD?.trim();
  if (envPass) {
    sendOpenAiError(res, 409, "Admin password is managed by ADMIN_PASSWORD environment variable.", "invalid_request_error", "env_managed");
    return;
  }
  if (store.data.admin_password_hash) {
    const token = extractBearer(req);
    if (!verifySessionToken(token)) {
      sendOpenAiError(res, 401, "Authenticate first to update the admin password.", "authentication_error", "admin_auth_required");
      return;
    }
  }
  const password = String(req.body?.password ?? "");
  if (password.length < 8) {
    sendOpenAiError(res, 400, "Admin password must be at least 8 characters.", "invalid_request_error", "weak_password");
    return;
  }
  store.data.admin_password_hash = hashPassword(password);
  store.save();
  const token = createSessionToken();
  res.json({ locked: true, token });
});

app.post("/admin/auth/disable", requireAdminAuth, (_req, res) => {
  if (process.env.ADMIN_PASSWORD?.trim()) {
    sendOpenAiError(res, 409, "Cannot disable lock while ADMIN_PASSWORD env variable is set.", "invalid_request_error", "env_managed");
    return;
  }
  store.data.admin_password_hash = null;
  store.save();
  res.json({ locked: false });
});

app.post("/admin/auth/logout", (req, res) => {
  revokeSessionToken(extractBearer(req));
  res.json({ status: "signed_out" });
});

// ─────────────────────────── Protected /admin/* APIs ───────────────────────────

app.use("/admin", requireAdminAuth);

app.get("/admin/metrics", (_req, res) => {
  const allModels = providerRegistry.getAllModels();
  let healthy = 0;
  let degraded = 0;
  let dead = 0;
  let unknown = 0;
  for (const m of allModels) {
    const h = store.data.model_health[m.model_key];
    if (!h) unknown += 1;
    else if (h.status === "healthy") healthy += 1;
    else if (h.status === "degraded") degraded += 1;
    else if (h.status === "dead") dead += 1;
    else unknown += 1;
  }

  const logs = store.data.request_logs;
  const recentLogs = logs.slice(0, 100);
  const avgLatency =
    recentLogs.length > 0
      ? Math.round(recentLogs.reduce((acc, l) => acc + l.latency_ms, 0) / recentLogs.length)
      : 0;
  const errorCount = recentLogs.filter((l) => l.status_code >= 400).length;
  const errorRate = recentLogs.length > 0 ? Number(((errorCount / recentLogs.length) * 100).toFixed(1)) : 0;

  // Build 12-bucket timeline from real request logs (last 12 minutes)
  const now = Date.now();
  const buckets = Array.from({ length: 12 }, (_, idx) => {
    const bucketStart = now - (11 - idx) * 60_000 - 60_000;
    const bucketEnd = bucketStart + 60_000;
    const inBucket = logs.filter((l) => l.timestamp >= bucketStart && l.timestamp < bucketEnd);
    const label = new Date(bucketEnd).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return {
      time: label,
      requests: inBucket.length,
      errors: inBucket.filter((l) => l.status_code >= 400).length,
      avg_latency: inBucket.length ? Math.round(inBucket.reduce((s, l) => s + l.latency_ms, 0) / inBucket.length) : 0,
    };
  });

  const mem = process.memoryUsage();
  res.json({
    rps: store.getRecentRps(),
    avg_latency_ms: avgLatency,
    error_rate_pct: errorRate,
    total_requests: logs.length,
    active_combos: store.data.combos.length,
    providers_count: providerRegistry.providers.size,
    total_models: allModels.length,
    model_counts: { healthy, degraded, dead, unknown },
    rss_mb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
    heap_mb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
    uptime_sec: Math.floor((Date.now() - startedAt) / 1000),
    gemini_configured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    last_reload: providerRegistry.lastReloadEvent,
    timeline: buckets,
  });
});

app.get("/admin/providers", (_req, res) => {
  const list = Array.from(providerRegistry.providers.values()).map((entry) => {
    const keysCount = store.data.provider_keys.filter((k) => k.provider_id === entry.config.id).length;
    const envConfigured = Boolean(entry.config.env_key && process.env[entry.config.env_key]?.trim());
    return {
      config: entry.config,
      yaml: entry.yaml,
      loaded_at: entry.loadedAt,
      keys_count: keysCount,
      env_configured: envConfigured,
    };
  });
  res.json({ providers: list, last_reload: providerRegistry.lastReloadEvent });
});

app.post("/admin/providers", (req, res) => {
  const schema = z.object({ yaml: z.string().min(10).max(200_000) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    sendOpenAiError(res, 400, "Provide a valid YAML string.", "invalid_request_error", "invalid_yaml");
    return;
  }
  try {
    const saved = providerRegistry.saveProviderYaml(parsed.data.yaml);
    res.json({ status: "saved", provider: saved });
  } catch (err) {
    sendOpenAiError(res, 400, err instanceof Error ? err.message : String(err), "invalid_request_error", "yaml_validation_failed");
  }
});

app.delete("/admin/providers/:id", (req, res) => {
  try {
    const ok = providerRegistry.deleteProvider(String(req.params.id));
    if (!ok) {
      sendOpenAiError(res, 404, "Provider not found.", "invalid_request_error", "provider_not_found");
      return;
    }
    res.json({ status: "deleted" });
  } catch (err) {
    sendOpenAiError(res, 400, err instanceof Error ? err.message : String(err));
  }
});

app.post("/admin/providers/:id/discover", async (req, res) => {
  const loaded = providerRegistry.providers.get(String(req.params.id));
  if (!loaded) {
    sendOpenAiError(res, 404, "Provider not found.", "invalid_request_error", "provider_not_found");
    return;
  }
  const keys = getCandidateApiKeys(loaded.config);
  if (keys.length === 0) {
    sendOpenAiError(res, 401, `No API key configured for '${loaded.config.id}' to query upstream models.`, "authentication_error", "missing_api_key");
    return;
  }

  try {
    const endpoint = loaded.config.models_endpoint || "/models";
    const base = loaded.config.base_url.replace(/\/+$/, "");
    let fullUrl = `${base}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;
    const headers: Record<string, string> = { ...loaded.config.headers };

    if (loaded.config.adapter === "gemini") {
      headers["x-goog-api-key"] = keys[0]!.key;
    } else if (loaded.config.auth_header.toLowerCase() === "authorization") {
      headers.Authorization = `Bearer ${keys[0]!.key}`;
    } else {
      headers[loaded.config.auth_header] = keys[0]!.key;
    }

    const validUrl = validateExternalUrl(fullUrl).toString();
    const upstream = await fetch(validUrl, { headers });
    const raw = (await upstream.json()) as Record<string, unknown>;
    if (!upstream.ok) {
      res.status(upstream.status).json(normalizeUpstreamErrorPayload(upstream.status, raw));
      return;
    }

    const discovered: string[] = Array.isArray(raw.data)
      ? (raw.data as Array<{ id?: string }>).map((m) => String(m.id ?? "")).filter(Boolean)
      : Array.isArray(raw.models)
        ? (raw.models as Array<{ name?: string }>).map((m) => String(m.name ?? "").replace(/^models\//, "")).filter(Boolean)
        : [];

    res.json({ provider_id: loaded.config.id, count: discovered.length, models: discovered.slice(0, 200) });
  } catch (err) {
    sendOpenAiError(res, 502, err instanceof Error ? err.message : String(err));
  }
});

app.get("/admin/keys", (_req, res) => {
  // Never expose raw secret_value to admin API callers!
  const keys = store.data.provider_keys.map((k) => ({
    id: k.id,
    provider_id: k.provider_id,
    label: k.label,
    masked_key: k.masked_key,
    priority: k.priority,
    status: k.cooldown_until && k.cooldown_until > Date.now() ? k.status : "active",
    cooldown_until: k.cooldown_until,
    failovers: k.failovers,
    created_at: k.created_at,
  }));
  res.json({ keys });
});

app.post("/admin/keys", (req, res) => {
  const schema = z.object({
    provider_id: z.string().min(1).max(64),
    label: z.string().min(1).max(80),
    secret_key: z.string().min(6).max(512),
    priority: z.number().int().min(0).max(100).default(0),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    sendOpenAiError(res, 400, "Provide valid provider_id, label, and secret_key.");
    return;
  }
  const rec = {
    id: `pkey_${crypto.randomUUID().slice(0, 10)}`,
    provider_id: parsed.data.provider_id,
    label: parsed.data.label,
    masked_key: maskSecret(parsed.data.secret_key),
    secret_value: parsed.data.secret_key.trim(),
    priority: parsed.data.priority,
    status: "active" as const,
    cooldown_until: null,
    failovers: 0,
    created_at: Date.now(),
  };
  store.addProviderKey(rec);
  res.status(201).json({
    id: rec.id,
    provider_id: rec.provider_id,
    label: rec.label,
    masked_key: rec.masked_key,
    priority: rec.priority,
    status: rec.status,
    failovers: rec.failovers,
    created_at: rec.created_at,
  });
});

app.post("/admin/keys/:id/reset", (req, res) => {
  const k = store.data.provider_keys.find((item) => item.id === req.params.id);
  if (!k) {
    sendOpenAiError(res, 404, "Provider key not found.");
    return;
  }
  k.status = "active";
  k.cooldown_until = null;
  store.save();
  res.json({ status: "reset" });
});

app.delete("/admin/keys/:id", (req, res) => {
  const ok = store.deleteProviderKey(String(req.params.id));
  if (!ok) {
    sendOpenAiError(res, 404, "Provider key not found.");
    return;
  }
  res.json({ status: "deleted" });
});

app.get("/admin/models", (_req, res) => {
  const catalog = providerRegistry.getAllModels().map((m) => {
    const h = store.data.model_health[m.model_key];
    const hasKey = getCandidateApiKeys(providerRegistry.providers.get(m.provider_id)!.config).length > 0;
    return {
      ...m,
      has_key: hasKey,
      status: h?.status ?? "unknown",
      latency_ms: h?.latency_ms ?? null,
      ttft_ms: h?.ttft_ms ?? null,
      circuit_state: h?.circuit_state ?? "closed",
      consecutive_failures: h?.consecutive_failures ?? 0,
      last_error: h?.last_error ?? null,
      last_checked_at: h?.last_checked_at ?? null,
    };
  });
  res.json({ models: catalog });
});

app.post("/admin/models/reset-circuit", (req, res) => {
  const modelKey = String(req.body?.model_key ?? "");
  if (!modelKey) {
    sendOpenAiError(res, 400, "model_key is required.");
    return;
  }
  resetCircuit(modelKey);
  store.save();
  res.json({ status: "reset", model_key: modelKey });
});

app.get("/admin/combos", (_req, res) => {
  res.json({ combos: store.data.combos });
});

app.post("/admin/combos", (req, res) => {
  const parsed = ComboSchema.safeParse(req.body);
  if (!parsed.success) {
    sendOpenAiError(res, 400, parsed.error.issues.map((i) => i.message).join("; "));
    return;
  }
  const combo = { ...parsed.data, updated_at: Date.now() };
  store.upsertCombo(combo);
  res.status(201).json({ combo });
});

app.put("/admin/combos/:id", (req, res) => {
  const parsed = ComboSchema.safeParse({ ...req.body, id: req.params.id });
  if (!parsed.success) {
    sendOpenAiError(res, 400, parsed.error.issues.map((i) => i.message).join("; "));
    return;
  }
  const combo = { ...parsed.data, updated_at: Date.now() };
  store.upsertCombo(combo);
  res.json({ combo });
});

app.delete("/admin/combos/:id", (req, res) => {
  const ok = store.deleteCombo(String(req.params.id));
  if (!ok) {
    sendOpenAiError(res, 404, "Combo not found.");
    return;
  }
  res.json({ status: "deleted" });
});

app.post("/admin/combos/:id/test", async (req, res) => {
  const combo = store.data.combos.find((c) => c.id === req.params.id);
  if (!combo) {
    sendOpenAiError(res, 404, "Combo not found.");
    return;
  }
  await routeChatCompletion({
    payload: {
      model: combo.id,
      messages: [{ role: "user", content: "Reply in 5 words confirming routing is operational." }],
      stream: false,
      max_tokens: 32,
    },
    res,
    endpoint: `/admin/combos/${combo.id}/test`,
    virtualKeyLabel: "combo-probe",
  });
});

app.get("/admin/virtual-keys", (_req, res) => {
  const keys = store.data.virtual_keys.map((k) => ({
    id: k.id,
    name: k.name,
    key_prefix: k.key_prefix,
    rpm_limit: k.rpm_limit,
    allowed_models: k.allowed_models,
    enabled: k.enabled,
    usage_count: k.usage_count,
    created_at: k.created_at,
    last_used_at: k.last_used_at,
  }));
  res.json({ keys, enforce_virtual_keys: store.data.enforce_virtual_keys });
});

app.post("/admin/virtual-keys", (req, res) => {
  const schema = z.object({
    name: z.string().min(1).max(80),
    rpm_limit: z.number().int().min(1).max(10000).default(60),
    allowed_models: z.array(z.string()).default([]),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    sendOpenAiError(res, 400, "Provide valid virtual key name and RPM limit.");
    return;
  }
  const generated = generateVirtualKey();
  const record = {
    id: `vk_${crypto.randomUUID().slice(0, 10)}`,
    name: parsed.data.name,
    key_prefix: generated.prefix,
    key_hash: generated.hash,
    rpm_limit: parsed.data.rpm_limit,
    allowed_models: parsed.data.allowed_models,
    enabled: true,
    usage_count: 0,
    created_at: Date.now(),
    last_used_at: null,
  };
  store.addVirtualKey(record);
  res.status(201).json({
    key: {
      id: record.id,
      name: record.name,
      key_prefix: record.key_prefix,
      rpm_limit: record.rpm_limit,
      allowed_models: record.allowed_models,
      enabled: record.enabled,
      usage_count: record.usage_count,
      created_at: record.created_at,
    },
    plaintext_key: generated.plaintext,
  });
});

app.patch("/admin/virtual-keys/:id", (req, res) => {
  const vk = store.data.virtual_keys.find((k) => k.id === req.params.id);
  if (!vk) {
    sendOpenAiError(res, 404, "Virtual key not found.");
    return;
  }
  if (typeof req.body?.enabled === "boolean") vk.enabled = req.body.enabled;
  if (typeof req.body?.rpm_limit === "number") vk.rpm_limit = Math.max(1, Math.min(10000, Math.floor(req.body.rpm_limit)));
  store.save();
  res.json({ status: "updated" });
});

app.delete("/admin/virtual-keys/:id", (req, res) => {
  const ok = store.deleteVirtualKey(String(req.params.id));
  if (!ok) {
    sendOpenAiError(res, 404, "Virtual key not found.");
    return;
  }
  res.json({ status: "deleted" });
});

app.post("/admin/virtual-keys/:id/regenerate", (req, res) => {
  const vk = store.data.virtual_keys.find((k) => k.id === req.params.id);
  if (!vk) {
    sendOpenAiError(res, 404, "Virtual key not found.");
    return;
  }
  const generated = generateVirtualKey();
  vk.key_prefix = generated.prefix;
  vk.key_hash = generated.hash;
  store.save();
  res.json({
    key: {
      id: vk.id,
      name: vk.name,
      key_prefix: vk.key_prefix,
      rpm_limit: vk.rpm_limit,
      allowed_models: vk.allowed_models,
      enabled: vk.enabled,
      usage_count: vk.usage_count,
      created_at: vk.created_at,
      last_used_at: vk.last_used_at,
    },
    plaintext_key: generated.plaintext,
  });
});

app.post("/admin/settings/virtual-key-enforcement", (req, res) => {
  store.data.enforce_virtual_keys = Boolean(req.body?.enforce);
  store.save();
  res.json({ enforce_virtual_keys: store.data.enforce_virtual_keys });
});

app.post("/admin/tests/run", (req, res) => {
  const schema = z.object({
    models: z.array(z.string()).min(1).max(2000),
    mode: z.enum(["quick_ping", "capability_test"]).default("quick_ping"),
    global_concurrency: z.number().int().min(1).max(128).default(16),
    timeout_ms: z.number().int().min(2000).max(30000).default(10000),
    auto_exclude_dead: z.boolean().default(false),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    sendOpenAiError(res, 400, "Provide at least one model to test.");
    return;
  }
  const job = startBatchTest({
    models: parsed.data.models,
    mode: parsed.data.mode,
    globalConcurrency: parsed.data.global_concurrency,
    timeoutMs: parsed.data.timeout_ms,
    autoExcludeDead: parsed.data.auto_exclude_dead,
  });
  res.status(202).json({ job_id: job.id, total: job.total, status: job.status });
});

app.post("/admin/tests/:jobId/cancel", (req, res) => {
  const ok = cancelBatchJob(String(req.params.jobId));
  res.json({ cancelled: ok });
});

app.get("/admin/tests/:jobId/stream", (req, res) => {
  const job = getBatchJob(String(req.params.jobId));
  if (!job) {
    sendOpenAiError(res, 404, "Test job not found.");
    return;
  }
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  for (const prev of job.results) {
    res.write(`data: ${JSON.stringify(prev)}\n\n`);
  }
  if (job.status !== "running") {
    res.write(
      `data: ${JSON.stringify({
        job_id: job.id,
        completed: job.completed,
        total: job.total,
        done: true,
        cancelled: job.cancelled,
      })}\n\n`
    );
    res.end();
    return;
  }

  const listener = (ev: unknown) => {
    res.write(`data: ${JSON.stringify(ev)}\n\n`);
    if ((ev as { done?: boolean }).done) {
      res.end();
    }
  };
  job.listeners.add(listener);
  req.on("close", () => {
    job.listeners.delete(listener);
  });
});

app.get("/admin/logs", (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const statusFilter = String(req.query.status || "all");
  const search = String(req.query.search || "").toLowerCase().trim();

  store.flushPending();
  let items = store.data.request_logs;
  if (statusFilter === "errors") items = items.filter((l) => l.status_code >= 400);
  if (statusFilter === "ok") items = items.filter((l) => l.status_code < 400);
  if (search) {
    items = items.filter(
      (l) =>
        l.requested_model.toLowerCase().includes(search) ||
        l.resolved_model.toLowerCase().includes(search) ||
        l.resolved_provider.toLowerCase().includes(search) ||
        l.virtual_key_label.toLowerCase().includes(search) ||
        (l.error_message ?? "").toLowerCase().includes(search)
    );
  }

  res.json({
    logs: items.slice(offset, offset + limit),
    total: items.length,
    limit,
    offset,
  });
});

app.delete("/admin/logs", (_req, res) => {
  store.data.request_logs = [];
  store.save();
  res.json({ status: "cleared" });
});

app.get("/admin/logs/stream", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  res.write(`data: ${JSON.stringify({ type: "connected", ts: Date.now() })}\n\n`);
  const unsub = store.subscribeLogs((log) => {
    res.write(`data: ${JSON.stringify({ type: "log", log })}\n\n`);
  });
  const keepAlive = setInterval(() => res.write(": keepalive\n\n"), 15000);
  req.on("close", () => {
    clearInterval(keepAlive);
    unsub();
  });
});

app.get("/admin/endpoint", async (req, res) => {
  const port = Number(process.env.PORT) || 3000;
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "http").split(",")[0]!.trim();
  const host = String(req.headers["x-forwarded-host"] || req.get("host") || `localhost:${port}`).split(",")[0]!.trim();
  const detectedUrl = `${proto}://${host}/v1`;
  const envPublicRaw = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || "").trim();
  let envPublicUrl: string | null = null;
  if (envPublicRaw) {
    try {
      envPublicUrl = normalizePublicUrl(envPublicRaw);
    } catch {
      envPublicUrl = null;
    }
  }

  const [tunnel, tailscale] = await Promise.all([getTunnelStatus(), getTailscaleStatus()]);
  const activeUrl =
    tunnel.state === "active" && tunnel.url
      ? tunnel.url
      : tailscale.state === "active" && tailscale.url
        ? tailscale.url
        : store.data.manual_public_url || envPublicUrl || detectedUrl;

  const isLocalHost = /\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:|\/|$)/i.test(activeUrl);
  res.json({
    port,
    local_url: detectedUrl,
    env_public_url: envPublicUrl,
    manual_public_url: store.data.manual_public_url,
    active_url: activeUrl,
    reachability: isLocalHost ? "local" : "public",
    tunnel,
    tailscale,
  });
});

app.post("/admin/endpoint/manual-url", (req, res) => {
  const raw = typeof req.body?.url === "string" ? req.body.url.trim() : "";
  if (!raw) {
    store.data.manual_public_url = null;
    store.save();
    res.json({ manual_public_url: null });
    return;
  }
  try {
    const normalized = normalizePublicUrl(raw);
    store.data.manual_public_url = normalized;
    store.save();
    res.json({ manual_public_url: normalized });
  } catch (err) {
    sendOpenAiError(res, 400, err instanceof Error ? err.message : "Invalid public URL");
  }
});

app.post("/admin/endpoint/tunnel/enable", async (_req, res) => {
  const port = Number(process.env.PORT) || 3000;
  try {
    const status = await startCloudflareTunnel(port);
    if (!status.installed) {
      res.status(400).json({ error: { message: status.error || "cloudflared is not installed", type: "invalid_request_error", code: "cli_missing" }, tunnel: status });
      return;
    }
    res.json({ tunnel: status });
  } catch (err) {
    sendOpenAiError(res, 500, err instanceof Error ? err.message : String(err));
  }
});

app.post("/admin/endpoint/tunnel/disable", (_req, res) => {
  res.json({ tunnel: stopCloudflareTunnel() });
});

app.post("/admin/endpoint/tailscale/enable", async (_req, res) => {
  const port = Number(process.env.PORT) || 3000;
  try {
    const status = await enableTailscaleFunnel(port);
    if (!status.installed || !status.logged_in || status.state === "error") {
      res.status(400).json({ error: { message: status.error || "Tailscale Funnel unavailable", type: "invalid_request_error", code: "tailscale_unavailable" }, tailscale: status });
      return;
    }
    res.json({ tailscale: status });
  } catch (err) {
    sendOpenAiError(res, 500, err instanceof Error ? err.message : String(err));
  }
});

app.post("/admin/endpoint/tailscale/disable", async (_req, res) => {
  res.json({ tailscale: await disableTailscaleFunnel() });
});

// ─────────────────────────── Frontend Serving ───────────────────────────

async function bootstrap() {
  const port = Number(process.env.PORT) || 3000;

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), "dist");
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get("*", (_req, res) => {
        res.sendFile(path.join(distDir, "index.html"));
      });
    }
  }

  const server = app.listen(port, "0.0.0.0", () => {
    console.log(`[FastRouter] Gateway + Console listening on http://localhost:${port}`);
  });

  const shutdown = () => {
    disposeExposureProcesses();
    providerRegistry.dispose();
    store.dispose();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void bootstrap();
