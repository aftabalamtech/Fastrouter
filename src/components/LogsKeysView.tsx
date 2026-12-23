import { useEffect, useRef, useState } from "react";
import { Copy, KeyRound, Lock, Plus, Search, Trash2, Unlock } from "lucide-react";
import { apiFetch, formatTimeAgo, getAdminToken, setAdminToken } from "../lib/api";
import type { AuthStatus, RequestLogItem, VirtualKeyItem } from "../types";

interface LogsKeysViewProps {
  authStatus: AuthStatus;
  onAuthChange: () => Promise<void>;
  onNotify: (msg: string, tone?: "ok" | "warn" | "error") => void;
}

export function LogsKeysView({ authStatus, onAuthChange, onNotify }: LogsKeysViewProps) {
  const [logs, setLogs] = useState<RequestLogItem[]>([]);
  const [statusFilter, setStatusFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [liveTail, setLiveTail] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [vKeys, setVKeys] = useState<VirtualKeyItem[]>([]);
  const [enforceVKeys, setEnforceVKeys] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyRpm, setNewKeyRpm] = useState(60);
  const [revealedKey, setRevealedKey] = useState<string | null>(null);

  const [adminPassInput, setAdminPassInput] = useState("");
  const tailAbortRef = useRef<AbortController | null>(null);

  const loadAll = async () => {
    try {
      const [lRes, vkRes] = await Promise.all([
        apiFetch<{ logs: RequestLogItem[] }>(
          `/admin/logs?limit=100&status=${encodeURIComponent(statusFilter)}&search=${encodeURIComponent(search)}`
        ),
        apiFetch<{ keys: VirtualKeyItem[]; enforce_virtual_keys: boolean }>("/admin/virtual-keys"),
      ]);
      setLogs(lRes.logs);
      setVKeys(vkRes.keys);
      setEnforceVKeys(vkRes.enforce_virtual_keys);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to load logs/keys", "error");
    }
  };

  useEffect(() => {
    void loadAll();
  }, [statusFilter]);

  useEffect(() => {
    if (!liveTail) {
      tailAbortRef.current?.abort();
      return;
    }
    const ctrl = new AbortController();
    tailAbortRef.current = ctrl;
    void (async () => {
      try {
        const token = getAdminToken();
        const res = await fetch("/admin/logs/stream", {
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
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
            try {
              const payload = JSON.parse(line.slice(5).trim()) as { type: string; log?: RequestLogItem };
              if (payload.type === "log" && payload.log) {
                setLogs((prev) => [payload.log!, ...prev].slice(0, 150));
              }
            } catch {
              // ignore keepalives
            }
          }
        }
      } catch {
        // stream closed
      }
    })();
    return () => ctrl.abort();
  }, [liveTail]);

  const handleCreateVKey = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch<{ plaintext_key: string }>("/admin/virtual-keys", {
        method: "POST",
        body: JSON.stringify({ name: newKeyName.trim(), rpm_limit: newKeyRpm, allowed_models: [] }),
      });
      setRevealedKey(res.plaintext_key);
      setNewKeyName("");
      onNotify("Created virtual key — copy it now, it is shown only once", "ok");
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to create virtual key", "error");
    }
  };

  const toggleVKey = async (vk: VirtualKeyItem) => {
    try {
      await apiFetch(`/admin/virtual-keys/${encodeURIComponent(vk.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !vk.enabled }),
      });
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to toggle key", "error");
    }
  };

  const deleteVKey = async (id: string) => {
    try {
      await apiFetch(`/admin/virtual-keys/${encodeURIComponent(id)}`, { method: "DELETE" });
      onNotify("Virtual key revoked", "warn");
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to delete key", "error");
    }
  };

  const toggleEnforcement = async () => {
    try {
      const res = await apiFetch<{ enforce_virtual_keys: boolean }>("/admin/settings/virtual-key-enforcement", {
        method: "POST",
        body: JSON.stringify({ enforce: !enforceVKeys }),
      });
      setEnforceVKeys(res.enforce_virtual_keys);
      onNotify(
        res.enforce_virtual_keys ? "Virtual keys enforced on /v1/*" : "Virtual key enforcement disabled",
        "ok"
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to update setting", "error");
    }
  };

  const handleEnableLock = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch<{ token: string }>("/admin/auth/setup", {
        method: "POST",
        body: JSON.stringify({ password: adminPassInput }),
      });
      setAdminToken(res.token);
      setAdminPassInput("");
      await onAuthChange();
      onNotify("Admin lock enabled (password hashed on server)", "ok");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to enable lock", "error");
    }
  };

  const handleDisableLock = async () => {
    try {
      await apiFetch("/admin/auth/disable", { method: "POST" });
      setAdminToken(null);
      await onAuthChange();
      onNotify("Admin lock disabled", "warn");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to disable lock", "error");
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#27272A] pb-5">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#F4F4F5]">
            Request Logs & Virtual Keys
          </h1>
          <p className="mt-1 text-xs text-[#A1A1AA]">
            Live SSE request tail, fallback hop inspection, per-agent virtual API keys, and optional admin lock.
          </p>
        </div>
        <button
          onClick={() => setLiveTail((v) => !v)}
          className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
            liveTail
              ? "bg-[#18181B] border-[#10B981]/60 text-[#10B981]"
              : "bg-[#111114] border-[#27272A] text-[#A1A1AA]"
          }`}
        >
          <span className={`w-2 h-2 rounded-full ${liveTail ? "bg-[#10B981]" : "bg-[#52525B]"}`} />
          {liveTail ? "Live Tail Connected" : "Live Tail Paused"}
        </button>
      </div>

      {/* Logs Section */}
      <section className="bg-[#111114] border border-[#27272A] rounded-md overflow-hidden">
        <div className="p-4 border-b border-[#27272A] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 flex-1 min-w-[220px]">
            <div className="relative flex-1 max-w-sm">
              <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void loadAll()}
                placeholder="Filter model, provider, or error..."
                className="w-full pl-9 pr-3 py-1.5 text-xs bg-[#09090B] border border-[#27272A] rounded-md text-[#F4F4F5] placeholder-[#71717A]"
              />
            </div>
            <div className="inline-flex items-center gap-1 p-0.5 bg-[#09090B] border border-[#27272A] rounded-md">
              {["all", "ok", "errors"].map((st) => (
                <button
                  key={st}
                  onClick={() => setStatusFilter(st)}
                  className={`px-2.5 py-1 text-xs rounded transition-colors cursor-pointer ${
                    statusFilter === st ? "bg-[#18181B] text-[#F4F4F5]" : "text-[#71717A]"
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          </div>
          <button
            onClick={async () => {
              await apiFetch("/admin/logs", { method: "DELETE" });
              setLogs([]);
              onNotify("Logs cleared", "warn");
            }}
            className="text-xs text-[#71717A] hover:text-[#EF4444] cursor-pointer"
          >
            Clear logs
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#27272A] text-[#71717A]">
                <th className="py-2.5 px-4 font-medium">Time</th>
                <th className="py-2.5 px-3 font-medium">Agent Key</th>
                <th className="py-2.5 px-3 font-medium">Requested</th>
                <th className="py-2.5 px-3 font-medium">Resolved</th>
                <th className="py-2.5 px-3 font-medium text-right">Status</th>
                <th className="py-2.5 px-3 font-medium text-right">TTFT</th>
                <th className="py-2.5 px-4 font-medium text-right">Latency</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#27272A]">
              {logs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-[#71717A]">
                    No logs recorded yet.
                  </td>
                </tr>
              ) : (
                logs.map((log) => (
                  <>
                    <tr
                      key={log.id}
                      onClick={() => setExpandedId(expandedId === log.id ? null : log.id)}
                      className="hover:bg-[#18181B]/70 cursor-pointer"
                    >
                      <td className="py-2.5 px-4 font-mono text-[#71717A] whitespace-nowrap">
                        {formatTimeAgo(log.timestamp)}
                      </td>
                      <td className="py-2.5 px-3 text-[#A1A1AA]">{log.virtual_key_label}</td>
                      <td className="py-2.5 px-3 font-mono text-[#F4F4F5] truncate max-w-[180px]">
                        {log.requested_model}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[#A1A1AA] truncate max-w-[200px]">
                        {log.resolved_provider}/{log.resolved_model}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-mono tabular-nums ${
                          log.status_code >= 400 ? "text-[#EF4444]" : "text-[#10B981]"
                        }`}
                      >
                        {log.status_code}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#A1A1AA]">
                        {log.ttft_ms !== null ? `${log.ttft_ms} ms` : "—"}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#F4F4F5]">
                        {log.latency_ms} ms
                      </td>
                    </tr>
                    {expandedId === log.id && (
                      <tr key={`${log.id}-detail`} className="bg-[#09090B]">
                        <td colSpan={7} className="px-4 py-3 text-xs font-mono space-y-1.5 text-[#A1A1AA]">
                          <div>
                            Endpoint: {log.endpoint} · Strategy: {log.strategy} · Tokens: {log.prompt_tokens} in / {log.completion_tokens} out
                          </div>
                          <div>
                            Hops: {log.hops.map((h, i) => `#${i + 1} ${h.target} (${h.status}, ${h.latency_ms}ms${h.error ? ` — ${h.error}` : ""})`).join(" → ")}
                          </div>
                          {log.error_message && (
                            <div className="text-[#EF4444]">Error: {log.error_message}</div>
                          )}
                          {log.tool_calls_preview && (
                            <div className="text-[#10B981] break-all">Tool Calls: {log.tool_calls_preview}</div>
                          )}
                        </td>
                      </tr>
                    )}
                  </>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Virtual Keys + Optional Admin Lock */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-8 bg-[#111114] border border-[#27272A] rounded-md overflow-hidden">
          <div className="px-5 py-4 border-b border-[#27272A] flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[#F4F4F5]">Virtual API Keys</h2>
              <p className="text-xs text-[#71717A] mt-0.5">
                Issue per-agent keys with RPM limits for coding agents hitting /v1/*.
              </p>
            </div>
            <label className="inline-flex items-center gap-2 text-xs text-[#A1A1AA] cursor-pointer">
              <input
                type="checkbox"
                checked={enforceVKeys}
                onChange={() => void toggleEnforcement()}
                className="accent-[#10B981]"
              />
              Enforce on /v1/*
            </label>
          </div>

          <form onSubmit={handleCreateVKey} className="p-4 border-b border-[#27272A] flex flex-wrap items-center gap-3 bg-[#09090B]/40">
            <input
              type="text"
              required
              value={newKeyName}
              onChange={(e) => setNewKeyName(e.target.value)}
              placeholder="Agent label (e.g. Cursor Desktop)"
              className="flex-1 min-w-[180px] bg-[#111114] border border-[#27272A] rounded-md px-3 py-1.5 text-xs text-[#F4F4F5]"
            />
            <input
              type="number"
              min={1}
              max={10000}
              value={newKeyRpm}
              onChange={(e) => setNewKeyRpm(Number(e.target.value))}
              className="w-24 bg-[#111114] border border-[#27272A] rounded-md px-3 py-1.5 text-xs font-mono tabular-nums text-[#F4F4F5]"
              title="Requests per minute"
            />
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              Issue Key
            </button>
          </form>

          {revealedKey && (
            <div className="mx-4 mt-4 p-3 bg-[#09090B] border border-[#10B981]/50 rounded-md flex items-center justify-between gap-3">
              <div className="font-mono text-xs text-[#10B981] break-all">{revealedKey}</div>
              <button
                onClick={() => {
                  void navigator.clipboard.writeText(revealedKey);
                  onNotify("Virtual key copied", "ok");
                }}
                className="inline-flex items-center gap-1 text-xs text-[#F4F4F5] shrink-0 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                Copy
              </button>
            </div>
          )}

          <div className="divide-y divide-[#27272A] mt-2">
            {vKeys.length === 0 ? (
              <div className="px-5 py-8 text-center text-xs text-[#71717A]">
                <KeyRound className="w-4 h-4 mx-auto mb-1.5 text-[#52525B]" />
                No virtual keys issued yet.
              </div>
            ) : (
              vKeys.map((vk) => (
                <div key={vk.id} className="px-5 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div>
                    <div className="text-[#F4F4F5] font-medium">{vk.name}</div>
                    <div className="font-mono text-[#71717A] mt-0.5">
                      {vk.key_prefix} · {vk.rpm_limit} RPM · {vk.usage_count} calls
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      onClick={() => void toggleVKey(vk)}
                      className={`font-mono cursor-pointer ${vk.enabled ? "text-[#10B981]" : "text-[#F59E0B]"}`}
                    >
                      {vk.enabled ? "enabled" : "disabled"}
                    </button>
                    <button
                      onClick={() => void deleteVKey(vk.id)}
                      className="text-[#71717A] hover:text-[#EF4444] cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        <section className="lg:col-span-4 bg-[#111114] border border-[#27272A] rounded-md p-5 space-y-4">
          <div className="flex items-center gap-2">
            {authStatus.locked ? (
              <Lock className="w-4 h-4 text-[#10B981]" />
            ) : (
              <Unlock className="w-4 h-4 text-[#F59E0B]" />
            )}
            <h2 className="text-sm font-semibold text-[#F4F4F5]">Optional Admin Lock</h2>
          </div>
          <p className="text-xs text-[#A1A1AA] leading-relaxed">
            {authStatus.env_managed
              ? "Admin lock is enforced by the ADMIN_PASSWORD environment variable."
              : authStatus.locked
                ? "Protected by a salted server-side password hash. Sessions stay in memory only."
                : "Dashboard opens directly. Set an admin password below to require sign-in for /admin/* routes."}
          </p>

          {!authStatus.env_managed && (
            <form onSubmit={handleEnableLock} className="space-y-3">
              <input
                type="password"
                minLength={8}
                required
                value={adminPassInput}
                onChange={(e) => setAdminPassInput(e.target.value)}
                placeholder={authStatus.locked ? "New admin password (8+ chars)" : "Set admin password (8+ chars)"}
                className="w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-xs text-[#F4F4F5]"
              />
              <button
                type="submit"
                className="w-full py-2 text-xs font-medium text-[#F4F4F5] bg-[#18181B] border border-[#3F3F46] hover:bg-[#27272A] rounded-md cursor-pointer"
              >
                {authStatus.locked ? "Update Admin Password" : "Enable Admin Lock"}
              </button>
            </form>
          )}

          {authStatus.locked && !authStatus.env_managed && (
            <button
              onClick={() => void handleDisableLock()}
              className="w-full py-2 text-xs text-[#F59E0B] border border-[#27272A] hover:border-[#F59E0B]/40 rounded-md cursor-pointer"
            >
              Disable Admin Lock
            </button>
          )}
        </section>
      </div>
    </div>
  );
}
