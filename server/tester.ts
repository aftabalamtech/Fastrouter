import crypto from "node:crypto";
import { providerRegistry } from "./configLoader.ts";
import { store } from "./store.ts";
import { invokeChatAdapter } from "./adapters.ts";
import { getCandidateApiKeys } from "./router.ts";

class Semaphore {
  private permits: number;
  private queue: Array<() => void> = [];

  constructor(max: number) {
    this.permits = Math.max(1, max);
  }

  async acquire(): Promise<() => void> {
    if (this.permits > 0) {
      this.permits -= 1;
      return () => this.release();
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    return () => this.release();
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.permits += 1;
    }
  }
}

export interface BatchTestProgressEvent {
  job_id: string;
  model_key: string;
  provider_id: string;
  model_id: string;
  status: "healthy" | "degraded" | "dead";
  latency_ms: number;
  completed: number;
  total: number;
  error: string | null;
  done?: boolean;
  cancelled?: boolean;
}

export interface BatchTestJob {
  id: string;
  mode: "quick_ping" | "capability_test";
  status: "running" | "completed" | "cancelled";
  total: number;
  completed: number;
  healthy: number;
  dead: number;
  cancelled: boolean;
  started_at: number;
  finished_at: number | null;
  results: BatchTestProgressEvent[];
  listeners: Set<(event: BatchTestProgressEvent) => void>;
}

const activeJobs = new Map<string, BatchTestJob>();

export function getBatchJob(jobId: string): BatchTestJob | undefined {
  return activeJobs.get(jobId);
}

export function cancelBatchJob(jobId: string): boolean {
  const job = activeJobs.get(jobId);
  if (!job || job.status !== "running") return false;
  job.cancelled = true;
  job.status = "cancelled";
  job.finished_at = Date.now();
  return true;
}

export function startBatchTest(params: {
  models: string[];
  mode: "quick_ping" | "capability_test";
  globalConcurrency: number;
  timeoutMs: number;
  autoExcludeDead: boolean;
}): BatchTestJob {
  const jobId = `test_${crypto.randomUUID().slice(0, 10)}`;
  const uniqueModels = Array.from(new Set(params.models)).filter((m) => m.includes("/"));
  const job: BatchTestJob = {
    id: jobId,
    mode: params.mode,
    status: "running",
    total: uniqueModels.length,
    completed: 0,
    healthy: 0,
    dead: 0,
    cancelled: false,
    started_at: Date.now(),
    finished_at: null,
    results: [],
    listeners: new Set(),
  };
  activeJobs.set(jobId, job);

  const globalSem = new Semaphore(Math.min(Math.max(1, params.globalConcurrency || 16), 128));
  const providerSems = new Map<string, Semaphore>();

  const emit = (ev: BatchTestProgressEvent) => {
    for (const listener of job.listeners) {
      try {
        listener(ev);
      } catch {
        // ignore closed streams
      }
    }
  };

  void (async () => {
    await Promise.all(
      uniqueModels.map(async (modelKey) => {
        const slash = modelKey.indexOf("/");
        const providerId = modelKey.slice(0, slash);
        const modelId = modelKey.slice(slash + 1);
        const loaded = providerRegistry.providers.get(providerId);

        let pSem = providerSems.get(providerId);
        if (!pSem) {
          pSem = new Semaphore(loaded?.config.max_concurrency ?? 6);
          providerSems.set(providerId, pSem);
        }

        const relGlobal = await globalSem.acquire();
        const relProvider = await pSem.acquire();
        try {
          if (job.cancelled) return;
          const started = Date.now();
          let status: "healthy" | "degraded" | "dead" = "dead";
          let error: string | null = null;
          let latencyMs = 0;

          if (!loaded || !loaded.config.enabled) {
            status = "dead";
            error = "Provider disabled or not loaded";
          } else {
            const spec = loaded.config.models.find((m) => m.id === modelId);
            const keys = getCandidateApiKeys(loaded.config);
            if (keys.length === 0) {
              status = "degraded";
              error = `Missing API key (${loaded.config.env_key ?? "configure in Providers & Keys"})`;
            } else if (spec && spec.modality !== "chat") {
              // Non-chat models are validated for config + key availability to avoid expensive media runs during bulk pings.
              status = "healthy";
              latencyMs = Date.now() - started;
            } else {
              const ctrl = new AbortController();
              const timer = setTimeout(() => ctrl.abort(), Math.min(Math.max(2000, params.timeoutMs), 30000));
              try {
                const res = await invokeChatAdapter({
                  provider: loaded.config,
                  modelId,
                  apiKey: keys[0]!.key,
                  payload: {
                    model: modelKey,
                    messages: [
                      {
                        role: "user",
                        content:
                          params.mode === "capability_test"
                            ? 'Reply strictly with JSON: {"ok":true}'
                            : "Reply with OK.",
                      },
                    ],
                    max_tokens: params.mode === "capability_test" ? 32 : 8,
                    stream: false,
                    ...(params.mode === "capability_test"
                      ? { response_format: { type: "json_object" } }
                      : {}),
                  },
                  signal: ctrl.signal,
                });
                clearTimeout(timer);
                latencyMs = Date.now() - started;
                if (res.ok) {
                  status = "healthy";
                } else {
                  status = res.status === 429 || res.status === 401 ? "degraded" : "dead";
                  error = res.message;
                }
              } catch (err) {
                clearTimeout(timer);
                latencyMs = Date.now() - started;
                status = "dead";
                error = err instanceof Error ? err.message : String(err);
              }
            }
          }

          if (status === "healthy") job.healthy += 1;
          else if (status === "dead") job.dead += 1;
          job.completed += 1;

          store.setModelHealth({
            model_key: modelKey,
            provider_id: providerId,
            model_id: modelId,
            status,
            latency_ms: latencyMs,
            ttft_ms: status === "healthy" ? latencyMs : null,
            circuit_state: status === "dead" ? "open" : "closed",
            consecutive_failures: status === "healthy" ? 0 : 1,
            opened_at: status === "dead" ? Date.now() : null,
            capabilities: loaded?.config.models.find((m) => m.id === modelId)?.capabilities ?? {},
            last_error: error,
            last_checked_at: Date.now(),
          });

          if (params.autoExcludeDead && status === "dead") {
            for (const combo of store.data.combos) {
              if (!combo.auto_exclude_dead) continue;
              for (const t of combo.targets) {
                if (t.provider_id === providerId && t.model_id === modelId) {
                  t.excluded = true;
                }
              }
            }
          }

          const ev: BatchTestProgressEvent = {
            job_id: jobId,
            model_key: modelKey,
            provider_id: providerId,
            model_id: modelId,
            status,
            latency_ms: latencyMs,
            completed: job.completed,
            total: job.total,
            error,
          };
          job.results.push(ev);
          emit(ev);
        } finally {
          relProvider();
          relGlobal();
        }
      })
    );

    store.save();
    if (!job.cancelled) {
      job.status = "completed";
      job.finished_at = Date.now();
    }
    emit({
      job_id: jobId,
      model_key: "",
      provider_id: "",
      model_id: "",
      status: "healthy",
      latency_ms: 0,
      completed: job.completed,
      total: job.total,
      error: null,
      done: true,
      cancelled: job.cancelled,
    });
  })();

  return job;
}
