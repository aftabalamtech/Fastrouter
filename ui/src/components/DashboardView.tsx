import { useEffect, useState } from "react";
import {
  Activity,
  ArrowUpRight,
  Clock,
  Layers,
  Play,
  RefreshCw,
} from "lucide-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { apiFetch, formatTimeAgo, formatUptime } from "../lib/api";
import type { ComboItem, MetricsResponse, NavSection, RequestLogItem } from "../types";

interface DashboardViewProps {
  onNavigate: (section: NavSection) => void;
  onNotify: (msg: string, tone?: "ok" | "warn" | "error") => void;
}

export function DashboardView({ onNavigate, onNotify }: DashboardViewProps) {
  const [metrics, setMetrics] = useState<MetricsResponse | null>(null);
  const [combos, setCombos] = useState<ComboItem[]>([]);
  const [recentLogs, setRecentLogs] = useState<RequestLogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [probingId, setProbingId] = useState<string | null>(null);

  const refresh = async () => {
    try {
      const [m, c, l] = await Promise.all([
        apiFetch<MetricsResponse>("/admin/metrics"),
        apiFetch<{ combos: ComboItem[] }>("/admin/combos"),
        apiFetch<{ logs: RequestLogItem[] }>("/admin/logs?limit=8"),
      ]);
      setMetrics(m);
      setCombos(c.combos);
      setRecentLogs(l.logs);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to load metrics", "error");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, []);

  const probeCombo = async (comboId: string) => {
    setProbingId(comboId);
    try {
      const res = await apiFetch<{
        _fastrouter?: { provider: string; model: string };
        _fastrouter_hops?: Array<{ target: string; status: number; latency_ms: number }>;
      }>(`/admin/combos/${encodeURIComponent(comboId)}/test`, { method: "POST" });
      const hops = res._fastrouter_hops?.length ?? 1;
      onNotify(
        `Combo ${comboId} responded via ${res._fastrouter?.provider}/${res._fastrouter?.model} (${hops} hop${hops > 1 ? "s" : ""})`,
        "ok"
      );
      void refresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Combo probe failed", "error");
    } finally {
      setProbingId(null);
    }
  };

  if (loading && !metrics) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-24 rounded-md bg-[#111114] border border-[#27272A] animate-pulse" />
          ))}
        </div>
        <div className="h-72 rounded-md bg-[#111114] border border-[#27272A] animate-pulse" />
      </div>
    );
  }

  const m = metrics;
  const totalHealthy = m?.model_counts.healthy ?? 0;
  const totalDegraded = m?.model_counts.degraded ?? 0;
  const totalDead = m?.model_counts.dead ?? 0;
  const totalModels = m?.total_models ?? 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#27272A] pb-5">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#F4F4F5] text-balance">
            Gateway Overview
          </h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[#A1A1AA]">
            <span>{m?.providers_count ?? 0} providers loaded</span>
            <span aria-hidden="true">·</span>
            <span>{totalModels} models catalogued</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              {m?.rss_mb ?? 0} MB RSS
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              Uptime {formatUptime(m?.uptime_sec ?? 0)}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => void refresh()}
            className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-[#A1A1AA] hover:text-[#F4F4F5] bg-[#111114] border border-[#27272A] hover:border-[#3F3F46] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
          <button
            onClick={() => onNavigate("playground")}
            className="inline-flex items-center gap-2 px-3.5 py-1.5 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Play className="w-3.5 h-3.5" />
            Open Playground
          </button>
        </div>
      </div>

      {/* Primary KPI strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 border border-[#27272A] rounded-md divide-y lg:divide-y-0 lg:divide-x divide-[#27272A] bg-[#111114]">
        <div className="p-5">
          <div className="text-xs text-[#A1A1AA]">Requests / Sec</div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-[#F4F4F5]">
            {(m?.rps ?? 0).toFixed(2)}
          </div>
          <div className="mt-1 text-xs text-[#71717A] tabular-nums">
            {m?.total_requests ?? 0} total recorded
          </div>
        </div>
        <div className="p-5">
          <div className="text-xs text-[#A1A1AA]">Average Latency</div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-[#F4F4F5]">
            {m?.avg_latency_ms ?? 0}
            <span className="ml-1 text-sm font-normal text-[#71717A]">ms</span>
          </div>
          <div className="mt-1 text-xs text-[#71717A]">
            Last 100 routed calls
          </div>
        </div>
        <div className="p-5">
          <div className="text-xs text-[#A1A1AA]">Error Rate</div>
          <div
            className={`mt-2 font-mono text-2xl font-semibold tabular-nums ${
              (m?.error_rate_pct ?? 0) > 10
                ? "text-[#EF4444]"
                : (m?.error_rate_pct ?? 0) > 0
                  ? "text-[#F59E0B]"
                  : "text-[#10B981]"
            }`}
          >
            {(m?.error_rate_pct ?? 0).toFixed(1)}%
          </div>
          <div className="mt-1 text-xs text-[#71717A]">
            Normalized OpenAI errors
          </div>
        </div>
        <div className="p-5">
          <div className="text-xs text-[#A1A1AA]">Model Health</div>
          <div className="mt-2 flex items-baseline gap-3 font-mono tabular-nums">
            <span className="text-2xl font-semibold text-[#10B981]">{totalHealthy}</span>
            <span className="text-xs text-[#A1A1AA]">healthy</span>
            <span className="text-sm text-[#F59E0B]">{totalDegraded} warn</span>
            <span className="text-sm text-[#EF4444]">{totalDead} dead</span>
          </div>
          <div className="mt-1 text-xs text-[#71717A]">
            {m?.model_counts.unknown ?? 0} untested · {m?.active_combos ?? 0} combos
          </div>
        </div>
      </div>

      {/* Traffic Timeline + Active Combos */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <section className="lg:col-span-2 bg-[#111114] border border-[#27272A] rounded-md p-5">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-sm font-semibold text-[#F4F4F5]">Request Throughput</h2>
              <p className="text-xs text-[#71717A] mt-0.5">
                Completed and errored calls across the last 12 minutes
              </p>
            </div>
            <div className="flex items-center gap-4 text-xs text-[#A1A1AA]">
              <span>Emerald · Requests</span>
              <span>Amber · Errors</span>
            </div>
          </div>
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={m?.timeline ?? []} margin={{ top: 8, right: 8, left: -24, bottom: 0 }}>
                <defs>
                  <linearGradient id="frEmerald" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#10B981" stopOpacity={0.28} />
                    <stop offset="95%" stopColor="#10B981" stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="frAmber" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#F59E0B" stopOpacity={0.25} />
                    <stop offset="95%" stopColor="#F59E0B" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke="#27272A" strokeDasharray="3 3" vertical={false} />
                <XAxis
                  dataKey="time"
                  tick={{ fill: "#71717A", fontSize: 11, fontFamily: "JetBrains Mono" }}
                  axisLine={{ stroke: "#27272A" }}
                  tickLine={false}
                />
                <YAxis
                  allowDecimals={false}
                  tick={{ fill: "#71717A", fontSize: 11, fontFamily: "JetBrains Mono" }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "#18181B",
                    border: "1px solid #27272A",
                    borderRadius: "6px",
                    fontSize: "12px",
                    fontFamily: "JetBrains Mono",
                    color: "#F4F4F5",
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="requests"
                  name="Requests"
                  stroke="#10B981"
                  strokeWidth={2}
                  fill="url(#frEmerald)"
                />
                <Area
                  type="monotone"
                  dataKey="errors"
                  name="Errors"
                  stroke="#F59E0B"
                  strokeWidth={1.5}
                  fill="url(#frAmber)"
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </section>

        <section className="bg-[#111114] border border-[#27272A] rounded-md flex flex-col">
          <div className="flex items-center justify-between px-5 py-4 border-b border-[#27272A]">
            <h2 className="text-sm font-semibold text-[#F4F4F5]">Active Combos</h2>
            <button
              onClick={() => onNavigate("combos")}
              className="inline-flex items-center gap-1 text-xs text-[#A1A1AA] hover:text-[#10B981] transition-colors cursor-pointer"
            >
              Manage
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="divide-y divide-[#27272A] flex-1">
            {combos.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#71717A]">
                No combos configured yet.
              </div>
            ) : (
              combos.slice(0, 5).map((combo) => (
                <div key={combo.id} className="px-5 py-3.5 flex items-center justify-between gap-3 hover:bg-[#18181B]/70 transition-colors">
                  <div className="min-w-0">
                    <div className="font-mono text-xs font-medium text-[#F4F4F5] truncate">
                      {combo.id}
                    </div>
                    <div className="mt-0.5 text-xs text-[#71717A] truncate">
                      {combo.strategy} · {combo.targets.length} target{combo.targets.length === 1 ? "" : "s"}
                    </div>
                  </div>
                  <button
                    onClick={() => void probeCombo(combo.id)}
                    disabled={probingId === combo.id}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs text-[#F4F4F5] border border-[#27272A] hover:border-[#3F3F46] hover:bg-[#18181B] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <Layers className="w-3 h-3" />
                    {probingId === combo.id ? "Probing" : "Probe"}
                  </button>
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      {/* Recent Requests Table */}
      <section className="bg-[#111114] border border-[#27272A] rounded-md overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-[#27272A]">
          <div>
            <h2 className="text-sm font-semibold text-[#F4F4F5]">Recent Requests</h2>
            <p className="text-xs text-[#71717A] mt-0.5">
              Latest routed traffic with resolved targets and fallback hops
            </p>
          </div>
          <button
            onClick={() => onNavigate("logs")}
            className="inline-flex items-center gap-1 text-xs text-[#A1A1AA] hover:text-[#10B981] transition-colors cursor-pointer"
          >
            View all logs
            <ArrowUpRight className="w-3.5 h-3.5" />
          </button>
        </div>

        {recentLogs.length === 0 ? (
          <div className="px-5 py-12 text-center">
            <Activity className="w-5 h-5 mx-auto text-[#52525B] mb-2" />
            <p className="text-sm text-[#A1A1AA]">No routed requests recorded yet</p>
            <p className="text-xs text-[#71717A] mt-1">
              Probe an active combo above or send a message from the Playground to populate live telemetry.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#27272A] text-xs font-medium text-[#71717A]">
                  <th className="py-2.5 px-5">Time</th>
                  <th className="py-2.5 px-4">Requested</th>
                  <th className="py-2.5 px-4">Resolved Target</th>
                  <th className="py-2.5 px-4">Hops</th>
                  <th className="py-2.5 px-4 text-right">Status</th>
                  <th className="py-2.5 px-5 text-right">Latency</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#27272A] text-xs">
                {recentLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-[#18181B]/60 transition-colors">
                    <td className="py-2.5 px-5 font-mono text-[#71717A] whitespace-nowrap">
                      <span className="inline-flex items-center gap-1.5">
                        <Clock className="w-3 h-3" />
                        {formatTimeAgo(log.timestamp)}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[#F4F4F5] truncate max-w-[200px]">
                      {log.requested_model}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[#A1A1AA] truncate max-w-[220px]">
                      {log.resolved_provider}/{log.resolved_model}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-[#A1A1AA]">
                      {log.hops.length}
                      {log.hops.length > 1 ? " (fallback)" : ""}
                    </td>
                    <td
                      className={`py-2.5 px-4 text-right font-mono tabular-nums ${
                        log.status_code >= 400 ? "text-[#EF4444]" : "text-[#10B981]"
                      }`}
                    >
                      {log.status_code}
                    </td>
                    <td className="py-2.5 px-5 text-right font-mono tabular-nums text-[#F4F4F5]">
                      {log.latency_ms} ms
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
