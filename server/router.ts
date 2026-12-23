import crypto from "node:crypto";
import type { Response } from "express";
import { providerRegistry } from "./configLoader.ts";
import { store } from "./store.ts";
import { invokeChatAdapter, type ChatRequestPayload } from "./adapters.ts";
import type { ComboRecord, ComboTarget, ProviderConfig, ProviderKeyRecord, RequestLogRecord } from "./types.ts";

interface CircuitState {
  failures: number;
  openedAt: number | null;
}

const circuits = new Map<string, CircuitState>();
const roundRobinCounters = new Map<string, number>();

export function getCircuitStatus(modelKey: string, cooldownSec = 30): "closed" | "open" | "half_open" {
  const entry = circuits.get(modelKey);
  if (!entry || entry.openedAt === null) return "closed";
  if (Date.now() - entry.openedAt >= cooldownSec * 1000) return "half_open";
  return "open";
}

export function resetCircuit(modelKey: string): void {
  circuits.delete(modelKey);
  const existing = store.data.model_health[modelKey];
  if (existing) {
    existing.circuit_state = "closed";
    existing.consecutive_failures = 0;
    existing.opened_at = null;
  }
}

function recordCircuitOutcome(
  modelKey: string,
  providerId: string,
  modelId: string,
  ok: boolean,
  latencyMs: number,
  ttftMs: number | null,
  errorMessage: string | null,
  threshold = 3,
  cooldownSec = 30
): void {
  const now = Date.now();
  const c = circuits.get(modelKey) ?? { failures: 0, openedAt: null };
  if (ok) {
    c.failures = 0;
    c.openedAt = null;
  } else {
    c.failures += 1;
    if (c.failures >= threshold) {
      c.openedAt = now;
    }
  }
  circuits.set(modelKey, c);

  const prev = store.data.model_health[modelKey];
  const circuitLabel = getCircuitStatus(modelKey, cooldownSec);
  store.setModelHealth({
    model_key: modelKey,
    provider_id: providerId,
    model_id: modelId,
    status: ok ? "healthy" : c.failures >= threshold ? "dead" : "degraded",
    latency_ms: latencyMs,
    ttft_ms: ttftMs ?? prev?.ttft_ms ?? null,
    circuit_state: circuitLabel,
    consecutive_failures: c.failures,
    opened_at: c.openedAt,
    capabilities: prev?.capabilities ?? {},
    last_error: ok ? null : errorMessage,
    last_checked_at: now,
  });
}

export function getCandidateApiKeys(provider: ProviderConfig): Array<{ key: string; poolRecord?: ProviderKeyRecord }> {
  const now = Date.now();
  const poolKeys = store.data.provider_keys
    .filter((k) => k.provider_id === provider.id)
    .sort((a, b) => a.priority - b.priority);

  const candidates: Array<{ key: string; poolRecord?: ProviderKeyRecord }> = [];
  for (const pk of poolKeys) {
    if (pk.cooldown_until && pk.cooldown_until > now) continue;
    candidates.push({ key: pk.secret_value, poolRecord: pk });
  }

  if (provider.env_key) {
    const envVal = process.env[provider.env_key]?.trim();
    if (envVal && !candidates.some((c) => c.key === envVal)) {
      candidates.push({ key: envVal });
    }
  }

  return candidates;
}

export function orderComboTargets(combo: ComboRecord): ComboTarget[] {
  const active = combo.targets.filter((t) => !(combo.auto_exclude_dead && t.excluded));
  const pool = active.length > 0 ? [...active] : [...combo.targets];

  if (combo.strategy === "round_robin" && pool.length > 1) {
    const cur = roundRobinCounters.get(combo.id) ?? 0;
    roundRobinCounters.set(combo.id, (cur + 1) % pool.length);
    return [...pool.slice(cur % pool.length), ...pool.slice(0, cur % pool.length)];
  }

  if (combo.strategy === "cost_aware") {
    return pool.sort((a, b) => {
      const specA = providerRegistry.getModelSpec(a.provider_id, a.model_id);
      const specB = providerRegistry.getModelSpec(b.provider_id, b.model_id);
      const costA = (specA?.input_cost_per_1m ?? 99) + (specA?.output_cost_per_1m ?? 99);
      const costB = (specB?.input_cost_per_1m ?? 99) + (specB?.output_cost_per_1m ?? 99);
      return costA - costB;
    });
  }

  return pool;
}

export function resolveTargets(requestedModel: string): {
  combo: ComboRecord | null;
  targets: ComboTarget[];
  strategy: string;
} {
  const combo = store.data.combos.find((c) => c.id === requestedModel);
  if (combo) {
    return { combo, targets: orderComboTargets(combo), strategy: combo.strategy };
  }
  const slashIdx = requestedModel.indexOf("/");
  if (slashIdx > 0) {
    const provider_id = requestedModel.slice(0, slashIdx);
    const model_id = requestedModel.slice(slashIdx + 1);
    return { combo: null, targets: [{ provider_id, model_id }], strategy: "direct" };
  }
  // Bare Gemini model shorthand support
  if (requestedModel.startsWith("gemini-")) {
    return { combo: null, targets: [{ provider_id: "gemini", model_id: requestedModel }], strategy: "direct" };
  }
  return { combo: null, targets: [], strategy: "direct" };
}

export async function routeChatCompletion(params: {
  payload: ChatRequestPayload;
  res: Response;
  endpoint: string;
  virtualKeyLabel: string;
}): Promise<void> {
  const { payload, res, endpoint, virtualKeyLabel } = params;
  const startedAt = Date.now();
  const requestId = `req_${crypto.randomUUID().slice(0, 12)}`;
  const { combo, targets, strategy } = resolveTargets(payload.model);

  if (targets.length === 0) {
    res.status(404).json({
      error: {
        message: `Unknown model or combo '${payload.model}'. Use provider/model or a configured combo id.`,
        type: "invalid_request_error",
        code: "model_not_found",
      },
    });
    return;
  }

  const threshold = combo?.circuit_threshold ?? 3;
  const cooldownSec = combo?.circuit_cooldown_sec ?? 30;
  const hops: RequestLogRecord["hops"] = [];
  let lastError = { status: 502, message: "All upstream targets failed" };

  // Handle "fastest" parallel latency racing for non-streaming calls.
  if (strategy === "fastest" && !payload.stream && targets.length > 1) {
    const controllers = targets.map(() => new AbortController());
    try {
      const winner = await Promise.any(
        targets.map(async (target, idx) => {
          const provider = providerRegistry.providers.get(target.provider_id)?.config;
          if (!provider || !provider.enabled) throw new Error(`Provider ${target.provider_id} unavailable`);
          const keys = getCandidateApiKeys(provider);
          if (keys.length === 0) throw new Error(`No API key for ${target.provider_id}`);
          const t0 = Date.now();
          const result = await invokeChatAdapter({
            provider,
            modelId: target.model_id,
            apiKey: keys[0]!.key,
            payload,
            signal: controllers[idx]!.signal,
          });
          const elapsed = Date.now() - t0;
          if (!result.ok) {
            throw new Error(`${target.provider_id}/${target.model_id}: ${result.message}`);
          }
          controllers.forEach((ctrl, j) => {
            if (j !== idx) ctrl.abort();
          });
          return { target, result, elapsed };
        })
      );

      const mKey = `${winner.target.provider_id}/${winner.target.model_id}`;
      recordCircuitOutcome(mKey, winner.target.provider_id, winner.target.model_id, true, winner.elapsed, winner.result.ttft_ms, null, threshold, cooldownSec);
      hops.push({ target: mKey, status: 200, latency_ms: winner.elapsed });

      store.enqueueLog({
        id: requestId,
        timestamp: Date.now(),
        endpoint,
        virtual_key_label: virtualKeyLabel,
        requested_model: payload.model,
        resolved_provider: winner.target.provider_id,
        resolved_model: winner.target.model_id,
        strategy,
        hops,
        status_code: 200,
        ttft_ms: winner.result.ttft_ms,
        latency_ms: Date.now() - startedAt,
        prompt_tokens: winner.result.prompt_tokens,
        completion_tokens: winner.result.completion_tokens,
        error_message: null,
        tool_calls_count: winner.result.tool_calls_count,
        tool_calls_preview: winner.result.tool_calls_preview,
      });

      res.status(200).json({ ...winner.result.json, _fastrouter_hops: hops });
      return;
    } catch {
      // Fall through to sequential fallback error reporting below.
    }
  }

  for (const target of targets) {
    const modelKey = `${target.provider_id}/${target.model_id}`;
    const loaded = providerRegistry.providers.get(target.provider_id);
    if (!loaded || !loaded.config.enabled) {
      hops.push({ target: modelKey, status: 503, latency_ms: 0, error: "Provider disabled or missing" });
      lastError = { status: 503, message: `Provider '${target.provider_id}' is disabled or not found.` };
      continue;
    }

    const circuit = getCircuitStatus(modelKey, cooldownSec);
    if (circuit === "open" && targets.length > 1) {
      hops.push({ target: modelKey, status: 503, latency_ms: 0, error: "Circuit breaker open (cooling down)" });
      continue;
    }

    const keyCandidates = getCandidateApiKeys(loaded.config);
    if (keyCandidates.length === 0) {
      const msg = `No API key configured for '${target.provider_id}' (env ${loaded.config.env_key ?? "N/A"})`;
      hops.push({ target: modelKey, status: 401, latency_ms: 0, error: msg });
      lastError = { status: 401, message: msg };
      continue;
    }

    for (const candidate of keyCandidates) {
      const hopStart = Date.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), loaded.config.timeout_ms);

      try {
        const result = await invokeChatAdapter({
          provider: loaded.config,
          modelId: target.model_id,
          apiKey: candidate.key,
          payload,
          res: payload.stream ? res : undefined,
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        const hopLatency = Date.now() - hopStart;

        if (result.ok) {
          if (candidate.poolRecord) {
            candidate.poolRecord.status = "active";
            candidate.poolRecord.cooldown_until = null;
          }
          recordCircuitOutcome(modelKey, target.provider_id, target.model_id, true, hopLatency, result.ttft_ms, null, threshold, cooldownSec);
          hops.push({ target: modelKey, status: 200, latency_ms: hopLatency });

          store.enqueueLog({
            id: requestId,
            timestamp: Date.now(),
            endpoint,
            virtual_key_label: virtualKeyLabel,
            requested_model: payload.model,
            resolved_provider: target.provider_id,
            resolved_model: target.model_id,
            strategy,
            hops,
            status_code: 200,
            ttft_ms: result.ttft_ms,
            latency_ms: Date.now() - startedAt,
            prompt_tokens: result.prompt_tokens,
            completion_tokens: result.completion_tokens,
            error_message: null,
            tool_calls_count: result.tool_calls_count,
            tool_calls_preview: result.tool_calls_preview,
          });

          if (!payload.stream) {
            res.setHeader("X-FastRouter-Provider", target.provider_id);
            res.setHeader("X-FastRouter-Model", target.model_id);
            res.status(200).json({ ...result.json, _fastrouter_hops: hops });
          }
          return;
        }

        hops.push({ target: modelKey, status: result.status, latency_ms: hopLatency, error: result.message });
        lastError = { status: result.status, message: result.message };
        if (candidate.poolRecord && result.retryableKey) {
          candidate.poolRecord.status = result.status === 429 ? "rate_limited" : "auth_error";
          candidate.poolRecord.cooldown_until = Date.now() + 60_000;
          candidate.poolRecord.failovers += 1;
          store.save();
          continue;
        }

        recordCircuitOutcome(modelKey, target.provider_id, target.model_id, false, hopLatency, null, result.message, threshold, cooldownSec);
        if (res.headersSent) {
          res.end();
          return;
        }
        break;
      } catch (err) {
        clearTimeout(timer);
        const hopLatency = Date.now() - hopStart;
        const msg = err instanceof Error ? err.message : String(err);
        hops.push({ target: modelKey, status: 502, latency_ms: hopLatency, error: msg });
        lastError = { status: 502, message: msg };
        recordCircuitOutcome(modelKey, target.provider_id, target.model_id, false, hopLatency, null, msg, threshold, cooldownSec);
      }
    }
  }

  store.enqueueLog({
    id: requestId,
    timestamp: Date.now(),
    endpoint,
    virtual_key_label: virtualKeyLabel,
    requested_model: payload.model,
    resolved_provider: targets[targets.length - 1]?.provider_id ?? "none",
    resolved_model: targets[targets.length - 1]?.model_id ?? "none",
    strategy,
    hops,
    status_code: lastError.status,
    ttft_ms: null,
    latency_ms: Date.now() - startedAt,
    prompt_tokens: 0,
    completion_tokens: 0,
    error_message: lastError.message,
    tool_calls_count: 0,
  });

  if (!res.headersSent) {
    res.status(lastError.status).json({
      error: {
        message: lastError.message,
        type: lastError.status === 429 ? "rate_limit_error" : lastError.status === 401 ? "authentication_error" : "server_error",
        code: lastError.status === 429 ? "rate_limit_exceeded" : lastError.status === 401 ? "invalid_api_key" : "all_targets_failed",
      },
      _fastrouter_hops: hops,
    });
  }
}
