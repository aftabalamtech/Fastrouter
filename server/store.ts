import fs from "node:fs";
import path from "node:path";
import type {
  ComboRecord,
  ModelHealthRecord,
  ProviderKeyRecord,
  RequestLogRecord,
  StoreData,
  VideoJobRecord,
  VirtualKeyRecord,
} from "./types.ts";

const DATA_DIR = path.resolve(process.cwd(), "data");
const STORE_PATH = path.resolve(DATA_DIR, "fastrouter-store.json");
const MAX_LOGS = 500;

function defaultStore(): StoreData {
  const now = Date.now();
  return {
    admin_password_hash: null,
    provider_keys: [],
    enforce_virtual_keys: false,
    combos: [
      {
        id: "fast-chat",
        name: "Fast Chat",
        description: "Ultra-low latency routing across Gemini Flash Lite and Helium with automatic failover.",
        strategy: "fallback",
        targets: [
          { provider_id: "gemini", model_id: "gemini-3.5-flash-lite" },
          { provider_id: "gemini", model_id: "gemini-helium" },
          { provider_id: "groq", model_id: "llama-3.1-8b-instant" },
        ],
        max_retries: 2,
        circuit_threshold: 3,
        circuit_cooldown_sec: 30,
        auto_exclude_dead: true,
        updated_at: now,
      },
      {
        id: "coding-agent",
        name: "Coding Agent",
        description: "Balanced reasoning and strict tool-calling combo for coding agents.",
        strategy: "fallback",
        targets: [
          { provider_id: "gemini", model_id: "gemini-4-hydrogen" },
          { provider_id: "gemini", model_id: "gemini-helium" },
          { provider_id: "anthropic", model_id: "claude-sonnet-4-20250514" },
          { provider_id: "openrouter", model_id: "deepseek/deepseek-chat-v3-0324" },
        ],
        max_retries: 2,
        circuit_threshold: 3,
        circuit_cooldown_sec: 45,
        auto_exclude_dead: true,
        updated_at: now,
      },
      {
        id: "lowest-cost",
        name: "Cost Optimized",
        description: "Orders configured targets by lowest combined token pricing.",
        strategy: "cost_aware",
        targets: [
          { provider_id: "gemini", model_id: "gemini-3.5-flash-lite" },
          { provider_id: "groq", model_id: "llama-3.1-8b-instant" },
          { provider_id: "openrouter", model_id: "openai/gpt-4o-mini" },
        ],
        max_retries: 2,
        circuit_threshold: 3,
        circuit_cooldown_sec: 30,
        auto_exclude_dead: true,
        updated_at: now,
      },
    ],
    virtual_keys: [],
    model_health: {},
    request_logs: [],
    video_jobs: {},
    manual_public_url: null,
  };
}

class GatewayStore {
  public data: StoreData;
  private logQueue: RequestLogRecord[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private logListeners = new Set<(log: RequestLogRecord) => void>();
  private metricTimestamps: number[] = [];

  constructor() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    this.data = this.load();
    this.flushTimer = setInterval(() => this.flushPending(), 250);
    this.flushTimer.unref?.();
  }

  private load(): StoreData {
    try {
      if (fs.existsSync(STORE_PATH)) {
        const raw = fs.readFileSync(STORE_PATH, "utf-8");
        const parsed = JSON.parse(raw) as Partial<StoreData>;
        const base = defaultStore();
        return {
          admin_password_hash: parsed.admin_password_hash ?? null,
          provider_keys: Array.isArray(parsed.provider_keys) ? parsed.provider_keys : [],
          combos: Array.isArray(parsed.combos) && parsed.combos.length > 0 ? parsed.combos : base.combos,
          virtual_keys: Array.isArray(parsed.virtual_keys) ? parsed.virtual_keys : [],
          model_health: parsed.model_health && typeof parsed.model_health === "object" ? parsed.model_health : {},
          request_logs: Array.isArray(parsed.request_logs) ? parsed.request_logs.slice(0, MAX_LOGS) : [],
          video_jobs: parsed.video_jobs && typeof parsed.video_jobs === "object" ? parsed.video_jobs : {},
          enforce_virtual_keys: Boolean(parsed.enforce_virtual_keys),
          manual_public_url: typeof parsed.manual_public_url === "string" ? parsed.manual_public_url : null,
        };
      }
    } catch (err) {
      console.warn("[FastRouter] Failed to load store, starting clean:", err instanceof Error ? err.message : err);
    }
    const fresh = defaultStore();
    this.persistSync(fresh);
    return fresh;
  }

  private persistSync(snapshot: StoreData): void {
    const tmp = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), "utf-8");
    fs.renameSync(tmp, STORE_PATH);
  }

  public save(): void {
    this.persistSync(this.data);
  }

  public enqueueLog(entry: RequestLogRecord): void {
    this.metricTimestamps.push(Date.now());
    const cutoff = Date.now() - 60_000;
    if (this.metricTimestamps.length > 2000) {
      this.metricTimestamps = this.metricTimestamps.filter((t) => t >= cutoff);
    }
    this.logQueue.push(entry);
    for (const listener of this.logListeners) {
      try {
        listener(entry);
      } catch {
        // Ignore dropped SSE listeners
      }
    }
  }

  public subscribeLogs(listener: (log: RequestLogRecord) => void): () => void {
    this.logListeners.add(listener);
    return () => this.logListeners.delete(listener);
  }

  public flushPending(): void {
    if (this.logQueue.length === 0) return;
    const batch = this.logQueue.splice(0, this.logQueue.length);
    this.data.request_logs = [...batch.reverse(), ...this.data.request_logs].slice(0, MAX_LOGS);
    this.persistSync(this.data);
  }

  public getRecentRps(): number {
    const cutoff = Date.now() - 10_000;
    this.metricTimestamps = this.metricTimestamps.filter((t) => t >= Date.now() - 60_000);
    const hits = this.metricTimestamps.filter((t) => t >= cutoff).length;
    return Number((hits / 10).toFixed(2));
  }

  public upsertCombo(combo: ComboRecord): void {
    const idx = this.data.combos.findIndex((c) => c.id === combo.id);
    if (idx >= 0) {
      this.data.combos[idx] = combo;
    } else {
      this.data.combos.push(combo);
    }
    this.save();
  }

  public deleteCombo(id: string): boolean {
    const before = this.data.combos.length;
    this.data.combos = this.data.combos.filter((c) => c.id !== id);
    if (this.data.combos.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  public addProviderKey(record: ProviderKeyRecord): void {
    this.data.provider_keys.push(record);
    this.save();
  }

  public deleteProviderKey(id: string): boolean {
    const before = this.data.provider_keys.length;
    this.data.provider_keys = this.data.provider_keys.filter((k) => k.id !== id);
    if (this.data.provider_keys.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  public addVirtualKey(record: VirtualKeyRecord): void {
    this.data.virtual_keys.push(record);
    this.save();
  }

  public deleteVirtualKey(id: string): boolean {
    const before = this.data.virtual_keys.length;
    this.data.virtual_keys = this.data.virtual_keys.filter((k) => k.id !== id);
    if (this.data.virtual_keys.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  public setModelHealth(record: ModelHealthRecord): void {
    this.data.model_health[record.model_key] = record;
  }

  public setVideoJob(job: VideoJobRecord): void {
    this.data.video_jobs[job.id] = job;
    this.save();
  }

  public dispose(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushPending();
  }
}

export const store = new GatewayStore();
