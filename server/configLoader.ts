import fs from "node:fs";
import path from "node:path";
import chokidar from "chokidar";
import YAML from "yaml";
import { ProviderConfigSchema, type ProviderConfig } from "./types.ts";
import { safeProviderYamlPath } from "./security.ts";

export const PROVIDERS_DIR = path.resolve(process.cwd(), "providers");

export interface LoadedProvider {
  config: ProviderConfig;
  yaml: string;
  filePath: string;
  loadedAt: number;
}

class ProviderRegistry {
  public providers = new Map<string, LoadedProvider>();
  public lastReloadEvent: { id: string; action: "loaded" | "reloaded" | "removed"; at: number } | null = null;
  private watcher: ReturnType<typeof chokidar.watch> | null = null;
  private listeners = new Set<() => void>();

  public init(): void {
    fs.mkdirSync(PROVIDERS_DIR, { recursive: true });
    this.loadAllSync();
    this.startWatcher();
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // ignore listener errors
      }
    }
  }

  public loadAllSync(): void {
    const files = fs.readdirSync(PROVIDERS_DIR).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"));
    for (const file of files) {
      this.loadFile(path.join(PROVIDERS_DIR, file));
    }
  }

  public parseAndValidate(rawYaml: string): ProviderConfig {
    const parsed = YAML.parse(rawYaml);
    const result = ProviderConfigSchema.safeParse(parsed);
    if (!result.success) {
      const msg = result.error.issues.map((i) => `${i.path.join(".") || "root"}: ${i.message}`).join("; ");
      throw new Error(`Invalid provider YAML — ${msg}`);
    }
    return result.data;
  }

  private loadFile(filePath: string): void {
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      const config = this.parseAndValidate(raw);
      const isReload = this.providers.has(config.id);
      this.providers.set(config.id, { config, yaml: raw, filePath, loadedAt: Date.now() });
      this.lastReloadEvent = { id: config.id, action: isReload ? "reloaded" : "loaded", at: Date.now() };
      this.notify();
    } catch (err) {
      console.warn(`[FastRouter] Skipping invalid YAML ${path.basename(filePath)}:`, err instanceof Error ? err.message : err);
    }
  }

  private startWatcher(): void {
    this.watcher = chokidar.watch(PROVIDERS_DIR, {
      ignoreInitial: true,
      depth: 0,
      awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 40 },
    });

    this.watcher.on("add", (filePath) => {
      if (filePath.endsWith(".yaml") || filePath.endsWith(".yml")) {
        this.loadFile(filePath);
      }
    });
    this.watcher.on("change", (filePath) => {
      if (filePath.endsWith(".yaml") || filePath.endsWith(".yml")) {
        this.loadFile(filePath);
      }
    });
    this.watcher.on("unlink", (filePath) => {
      if (filePath.endsWith(".yaml") || filePath.endsWith(".yml")) {
        const stem = path.basename(filePath).replace(/\.ya?ml$/, "");
        for (const [id, entry] of this.providers.entries()) {
          if (entry.filePath === filePath || id === stem) {
            this.providers.delete(id);
            this.lastReloadEvent = { id, action: "removed", at: Date.now() };
            this.notify();
          }
        }
      }
    });
  }

  public saveProviderYaml(rawYaml: string): ProviderConfig {
    const config = this.parseAndValidate(rawYaml);
    const targetPath = safeProviderYamlPath(PROVIDERS_DIR, config.id);
    const tmp = `${targetPath}.tmp`;
    fs.writeFileSync(tmp, rawYaml, "utf-8");
    fs.renameSync(tmp, targetPath);
    const isReload = this.providers.has(config.id);
    this.providers.set(config.id, { config, yaml: rawYaml, filePath: targetPath, loadedAt: Date.now() });
    this.lastReloadEvent = { id: config.id, action: isReload ? "reloaded" : "loaded", at: Date.now() };
    this.notify();
    return config;
  }

  public deleteProvider(id: string): boolean {
    const targetPath = safeProviderYamlPath(PROVIDERS_DIR, id);
    const existed = this.providers.delete(id);
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
    if (existed) {
      this.lastReloadEvent = { id, action: "removed", at: Date.now() };
      this.notify();
    }
    return existed;
  }

  public getAllModels(): Array<{
    model_key: string;
    provider_id: string;
    provider_name: string;
    adapter: string;
    enabled: boolean;
    id: string;
    modality: string;
    context_window: number;
    input_cost_per_1m: number;
    output_cost_per_1m: number;
    capabilities: { streaming: boolean; tools: boolean; vision: boolean; json_mode: boolean };
  }> {
    const list: Array<{
      model_key: string;
      provider_id: string;
      provider_name: string;
      adapter: string;
      enabled: boolean;
      id: string;
      modality: string;
      context_window: number;
      input_cost_per_1m: number;
      output_cost_per_1m: number;
      capabilities: { streaming: boolean; tools: boolean; vision: boolean; json_mode: boolean };
    }> = [];

    for (const entry of this.providers.values()) {
      const p = entry.config;
      for (const m of p.models) {
        list.push({
          model_key: `${p.id}/${m.id}`,
          provider_id: p.id,
          provider_name: p.name,
          adapter: p.adapter,
          enabled: p.enabled,
          id: m.id,
          modality: m.modality,
          context_window: m.context_window,
          input_cost_per_1m: m.input_cost_per_1m,
          output_cost_per_1m: m.output_cost_per_1m,
          capabilities: {
            streaming: m.capabilities?.streaming ?? false,
            tools: m.capabilities?.tools ?? false,
            vision: m.capabilities?.vision ?? false,
            json_mode: m.capabilities?.json_mode ?? false,
          },
        });
      }
    }
    return list;
  }

  public getModelSpec(providerId: string, modelId: string) {
    const p = this.providers.get(providerId)?.config;
    if (!p) return null;
    return p.models.find((m) => m.id === modelId) ?? null;
  }

  public dispose(): void {
    void this.watcher?.close();
  }
}

export const providerRegistry = new ProviderRegistry();
