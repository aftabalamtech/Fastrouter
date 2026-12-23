import { useEffect, useMemo, useRef, useState } from "react";
import { Play, RefreshCw, Search, Square } from "lucide-react";
import { apiFetch, getAdminToken } from "../lib/api";
import type { CatalogModel } from "../types";

interface ModelsViewProps {
  onNotify: (msg: string, tone?: "ok" | "warn" | "error") => void;
}

const MODALITIES = ["all", "chat", "image", "video", "tts", "stt", "embeddings"] as const;

export function ModelsView({ onNotify }: ModelsViewProps) {
  const [models, setModels] = useState<CatalogModel[]>([]);
  const [search, setSearch] = useState("");
  const [modality, setModality] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [providerFilter, setProviderFilter] = useState<string>("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const [testMode, setTestMode] = useState<"quick_ping" | "capability_test">("quick_ping");
  const [concurrency, setConcurrency] = useState(8);
  const [timeoutMs, setTimeoutMs] = useState(10000);
  const [autoExclude, setAutoExclude] = useState(true);

  const [runningJobId, setRunningJobId] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ completed: number; total: number } | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);

  const loadModels = async () => {
    try {
      const res = await apiFetch<{ models: CatalogModel[] }>("/admin/models");
      setModels(res.models);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to load models", "error");
    }
  };

  useEffect(() => {
    void loadModels();
    return () => {
      streamAbortRef.current?.abort();
    };
  }, []);

  const providersList = useMemo(
    () => Array.from(new Set(models.map((m) => m.provider_id))).sort(),
    [models]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return models
      .filter((m) => {
        if (modality !== "all" && m.modality !== modality) return false;
        if (statusFilter !== "all" && m.status !== statusFilter) return false;
        if (providerFilter !== "all" && m.provider_id !== providerFilter) return false;
        if (q && !m.model_key.toLowerCase().includes(q) && !m.provider_name.toLowerCase().includes(q)) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (a.status === "healthy" && b.status !== "healthy") return -1;
        if (a.status !== "healthy" && b.status === "healthy") return 1;
        const la = a.latency_ms ?? Number.MAX_SAFE_INTEGER;
        const lb = b.latency_ms ?? Number.MAX_SAFE_INTEGER;
        return la - lb;
      });
  }, [models, search, modality, statusFilter, providerFilter]);

  const toggleSelect = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAllFiltered = () => {
    if (selected.size === filtered.length && filtered.length > 0) {
      setSelected(new Set());
    } else {
      setSelected(new Set(filtered.map((m) => m.model_key)));
    }
  };

  const startTest = async (targets: string[]) => {
    if (targets.length === 0) {
      onNotify("Select at least one model to test", "warn");
      return;
    }
    try {
      const res = await apiFetch<{ job_id: string; total: number }>("/admin/tests/run", {
        method: "POST",
        body: JSON.stringify({
          models: targets,
          mode: testMode,
          global_concurrency: concurrency,
          timeout_ms: timeoutMs,
          auto_exclude_dead: autoExclude,
        }),
      });
      setRunningJobId(res.job_id);
      setProgress({ completed: 0, total: res.total });
      onNotify(`Started ${testMode === "quick_ping" ? "Quick Ping" : "Capability Test"} on ${res.total} models`, "ok");

      // Stream SSE progress via fetch so Bearer admin token works seamlessly if locked.
      streamAbortRef.current?.abort();
      const ctrl = new AbortController();
      streamAbortRef.current = ctrl;
      const token = getAdminToken();
      const sseRes = await fetch(`/admin/tests/${encodeURIComponent(res.job_id)}/stream`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        signal: ctrl.signal,
      });
      if (!sseRes.ok || !sseRes.body) {
        throw new Error("Could not subscribe to batch test progress stream");
      }

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const payloadStr = line.slice(5).trim();
          if (!payloadStr) continue;
          try {
            const ev = JSON.parse(payloadStr) as {
              model_key?: string;
              status?: "healthy" | "degraded" | "dead";
              latency_ms?: number;
              completed: number;
              total: number;
              error?: string | null;
              done?: boolean;
              cancelled?: boolean;
            };
            setProgress({ completed: ev.completed, total: ev.total });
            if (ev.model_key && ev.status) {
              setModels((prev) =>
                prev.map((m) =>
                  m.model_key === ev.model_key
                    ? {
                        ...m,
                        status: ev.status!,
                        latency_ms: ev.latency_ms ?? m.latency_ms,
                        last_error: ev.error ?? null,
                        last_checked_at: Date.now(),
                      }
                    : m
                )
              );
            }
            if (ev.done) {
              setRunningJobId(null);
              onNotify(
                ev.cancelled ? "Batch test cancelled" : `Completed testing ${ev.completed}/${ev.total} models`,
                ev.cancelled ? "warn" : "ok"
              );
              void loadModels();
            }
          } catch {
            // ignore malformed frame
          }
        }
      }
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        onNotify(err instanceof Error ? err.message : "Batch test failed", "error");
      }
      setRunningJobId(null);
    }
  };

  const cancelTest = async () => {
    if (!runningJobId) return;
    try {
      await apiFetch(`/admin/tests/${encodeURIComponent(runningJobId)}/cancel`, { method: "POST" });
      streamAbortRef.current?.abort();
      setRunningJobId(null);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Cancel failed", "error");
    }
  };

  const resetModelCircuit = async (modelKey: string) => {
    try {
      await apiFetch("/admin/models/reset-circuit", {
        method: "POST",
        body: JSON.stringify({ model_key: modelKey }),
      });
      onNotify(`Circuit reset for ${modelKey}`, "ok");
      void loadModels();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Reset failed", "error");
    }
  };

  const pct = progress && progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#27272A] pb-5">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#F4F4F5]">
            Model Explorer & Batch Tester
          </h1>
          <p className="mt-1 text-xs text-[#A1A1AA]">
            Two-level concurrency probing across all providers with live progress streaming and latency sorting.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {runningJobId ? (
            <button
              onClick={() => void cancelTest()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#F4F4F5] bg-[#EF4444]/90 hover:bg-[#EF4444] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Square className="w-3.5 h-3.5" />
              Cancel Test
            </button>
          ) : (
            <>
              <button
                onClick={() => void startTest(Array.from(selected))}
                disabled={selected.size === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#F4F4F5] bg-[#18181B] border border-[#27272A] hover:border-[#3F3F46] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40"
              >
                <Play className="w-3.5 h-3.5" />
                Test Selected ({selected.size})
              </button>
              <button
                onClick={() => void startTest(filtered.map((m) => m.model_key))}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                Test All ({filtered.length})
              </button>
            </>
          )}
        </div>
      </div>

      {/* Tester configuration toolbar */}
      <div className="bg-[#111114] border border-[#27272A] rounded-md p-4 space-y-4">
        <div className="flex flex-wrap items-center gap-4">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search provider or model id..."
              className="w-full pl-9 pr-3 py-1.5 text-xs bg-[#09090B] border border-[#27272A] rounded-md text-[#F4F4F5] placeholder-[#71717A] focus:outline-none focus:border-[#3F3F46]"
            />
          </div>

          <select
            value={providerFilter}
            onChange={(e) => setProviderFilter(e.target.value)}
            className="bg-[#09090B] border border-[#27272A] rounded-md px-3 py-1.5 text-xs text-[#F4F4F5] focus:outline-none"
          >
            <option value="all">All providers</option>
            {providersList.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="bg-[#09090B] border border-[#27272A] rounded-md px-3 py-1.5 text-xs text-[#F4F4F5] focus:outline-none"
          >
            <option value="all">All statuses</option>
            <option value="healthy">Healthy</option>
            <option value="degraded">Degraded</option>
            <option value="dead">Dead</option>
            <option value="unknown">Untested</option>
          </select>

          <div className="flex items-center gap-1 p-0.5 bg-[#09090B] border border-[#27272A] rounded-md">
            <button
              onClick={() => setTestMode("quick_ping")}
              className={`px-2.5 py-1 text-xs rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                testMode === "quick_ping" ? "bg-[#18181B] text-[#F4F4F5]" : "text-[#71717A] hover:text-[#A1A1AA]"
              }`}
            >
              Quick Ping
            </button>
            <button
              onClick={() => setTestMode("capability_test")}
              className={`px-2.5 py-1 text-xs rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                testMode === "capability_test" ? "bg-[#18181B] text-[#F4F4F5]" : "text-[#71717A] hover:text-[#A1A1AA]"
              }`}
            >
              Capability Test
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 pt-3 border-t border-[#27272A]">
          <div className="flex flex-wrap items-center gap-1">
            {MODALITIES.map((mod) => (
              <button
                key={mod}
                onClick={() => setModality(mod)}
                className={`px-2.5 py-1 text-xs rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  modality === mod
                    ? "bg-[#18181B] text-[#F4F4F5] border border-[#3F3F46]"
                    : "text-[#71717A] hover:text-[#A1A1AA] border border-transparent"
                }`}
              >
                {mod}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-4 text-xs text-[#A1A1AA]">
            <label className="inline-flex items-center gap-2">
              Concurrency
              <input
                type="number"
                min={1}
                max={128}
                value={concurrency}
                onChange={(e) => setConcurrency(Number(e.target.value))}
                className="w-16 bg-[#09090B] border border-[#27272A] rounded px-2 py-1 text-xs font-mono tabular-nums text-[#F4F4F5]"
              />
            </label>
            <label className="inline-flex items-center gap-2">
              Timeout ms
              <input
                type="number"
                min={2000}
                max={30000}
                step={1000}
                value={timeoutMs}
                onChange={(e) => setTimeoutMs(Number(e.target.value))}
                className="w-20 bg-[#09090B] border border-[#27272A] rounded px-2 py-1 text-xs font-mono tabular-nums text-[#F4F4F5]"
              />
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={autoExclude}
                onChange={(e) => setAutoExclude(e.target.checked)}
                className="accent-[#10B981]"
              />
              Auto-exclude dead from combos
            </label>
          </div>
        </div>

        {progress && (
          <div className="pt-2">
            <div className="flex items-center justify-between text-xs mb-1.5">
              <span className="text-[#A1A1AA]">
                {runningJobId ? "Live batch probe running" : "Last batch run complete"}
              </span>
              <span className="font-mono tabular-nums text-[#F4F4F5]">
                {progress.completed} / {progress.total} ({pct}%)
              </span>
            </div>
            <div className="w-full h-1.5 bg-[#09090B] rounded-full overflow-hidden">
              <div
                className="h-full bg-[#10B981] transition-all duration-150"
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Latency Leaderboard & Model Table */}
      <section className="bg-[#111114] border border-[#27272A] rounded-md overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#27272A] text-[#71717A]">
                <th className="py-2.5 px-4 w-10">
                  <input
                    type="checkbox"
                    checked={filtered.length > 0 && selected.size === filtered.length}
                    onChange={toggleSelectAllFiltered}
                    className="accent-[#10B981] cursor-pointer"
                  />
                </th>
                <th className="py-2.5 px-3 font-medium">Model</th>
                <th className="py-2.5 px-3 font-medium">Modality</th>
                <th className="py-2.5 px-3 font-medium">Capabilities</th>
                <th className="py-2.5 px-3 font-medium">Status</th>
                <th className="py-2.5 px-3 font-medium">Circuit</th>
                <th className="py-2.5 px-3 font-medium text-right">Latency</th>
                <th className="py-2.5 px-4 font-medium text-right">Price / 1M</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#27272A]">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-[#71717A]">
                    No models match your current filter.
                  </td>
                </tr>
              ) : (
                filtered.map((m) => {
                  const caps = [
                    m.capabilities.streaming && "stream",
                    m.capabilities.tools && "tools",
                    m.capabilities.vision && "vision",
                    m.capabilities.json_mode && "json",
                  ].filter(Boolean);
                  return (
                    <tr key={m.model_key} className="hover:bg-[#18181B]/60 transition-colors">
                      <td className="py-2.5 px-4">
                        <input
                          type="checkbox"
                          checked={selected.has(m.model_key)}
                          onChange={() => toggleSelect(m.model_key)}
                          className="accent-[#10B981] cursor-pointer"
                        />
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-mono text-[#F4F4F5]">{m.model_key}</div>
                        <div className="text-[#71717A] mt-0.5">
                          {m.provider_name} · {m.has_key ? "Key ready" : "Key missing"}
                          {m.last_error ? ` · ${m.last_error.slice(0, 72)}` : ""}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[#A1A1AA]">{m.modality}</td>
                      <td className="py-2.5 px-3 font-mono text-[#71717A]">
                        {caps.length > 0 ? caps.join(" · ") : "—"}
                      </td>
                      <td
                        className={`py-2.5 px-3 font-mono ${
                          m.status === "healthy"
                            ? "text-[#10B981]"
                            : m.status === "degraded"
                              ? "text-[#F59E0B]"
                              : m.status === "dead"
                                ? "text-[#EF4444]"
                                : "text-[#71717A]"
                        }`}
                      >
                        {m.status}
                      </td>
                      <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                        {m.circuit_state !== "closed" ? (
                          <button
                            onClick={() => void resetModelCircuit(m.model_key)}
                            className="inline-flex items-center gap-1 text-[#F59E0B] hover:text-[#F4F4F5] cursor-pointer"
                          >
                            <RefreshCw className="w-3 h-3" />
                            {m.circuit_state} (reset)
                          </button>
                        ) : (
                          <span className="text-[#71717A]">closed</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#F4F4F5] whitespace-nowrap">
                        {m.latency_ms !== null ? `${m.latency_ms} ms` : "—"}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#A1A1AA] whitespace-nowrap">
                        ${m.input_cost_per_1m.toFixed(2)} / ${m.output_cost_per_1m.toFixed(2)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
