import { useEffect, useState } from "react";
import {
  Check,
  CloudUpload,
  Copy,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Link2,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
} from "lucide-react";
import { apiFetch } from "../lib/api";
import type { EndpointStatusResponse, VirtualKeyItem } from "../types";

interface EndpointViewProps {
  onNotify: (msg: string, tone?: "ok" | "warn" | "error") => void;
  onActiveUrlChange?: (url: string) => void;
}

const QUICK_LABELS = ["claude-code", "opencode", "cursor", "n8n"];

export function EndpointView({ onNotify, onActiveUrlChange }: EndpointViewProps) {
  const [status, setStatus] = useState<EndpointStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [manualInput, setManualInput] = useState("");
  const [savingManual, setSavingManual] = useState(false);
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [tailscaleBusy, setTailscaleBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Virtual keys right on the Endpoint page (plaintext only cached in memory for freshly created/regenerated keys)
  const [vKeys, setVKeys] = useState<VirtualKeyItem[]>([]);
  const [enforceVKeys, setEnforceVKeys] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyRpm, setNewKeyRpm] = useState(120);
  const [creatingKey, setCreatingKey] = useState(false);
  const [sessionSecrets, setSessionSecrets] = useState<Record<string, string>>({});
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});

  const copyText = (text: string, label: string, key: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedId(key);
    onNotify(`Copied ${label}`, "ok");
    window.setTimeout(() => setCopiedId((prev) => (prev === key ? null : prev)), 1800);
  };

  const loadAll = async () => {
    try {
      const [ep, vk] = await Promise.all([
        apiFetch<EndpointStatusResponse>("/admin/endpoint"),
        apiFetch<{ keys: VirtualKeyItem[]; enforce_virtual_keys: boolean }>("/admin/virtual-keys"),
      ]);
      setStatus(ep);
      setManualInput(ep.manual_public_url ?? "");
      onActiveUrlChange?.(ep.active_url);
      setVKeys(vk.keys);
      setEnforceVKeys(vk.enforce_virtual_keys);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to load endpoint configuration", "error");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const handleToggleTunnel = async () => {
    if (!status) return;
    setTunnelBusy(true);
    try {
      if (status.tunnel.state === "active") {
        await apiFetch("/admin/endpoint/tunnel/disable", { method: "POST" });
        onNotify("Cloudflare Tunnel disabled", "warn");
      } else {
        await apiFetch("/admin/endpoint/tunnel/enable", { method: "POST" });
        onNotify("Cloudflare Quick Tunnel active", "ok");
      }
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Cloudflare Tunnel unavailable", "error");
      await loadAll();
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleToggleTailscale = async () => {
    if (!status) return;
    setTailscaleBusy(true);
    try {
      if (status.tailscale.state === "active") {
        await apiFetch("/admin/endpoint/tailscale/disable", { method: "POST" });
        onNotify("Tailscale Funnel disabled", "warn");
      } else {
        await apiFetch("/admin/endpoint/tailscale/enable", { method: "POST" });
        onNotify("Tailscale Funnel active", "ok");
      }
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Tailscale Funnel unavailable", "error");
      await loadAll();
    } finally {
      setTailscaleBusy(false);
    }
  };

  const handleSaveManualUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingManual(true);
    try {
      const res = await apiFetch<{ manual_public_url: string | null }>("/admin/endpoint/manual-url", {
        method: "POST",
        body: JSON.stringify({ url: manualInput.trim() }),
      });
      onNotify(res.manual_public_url ? "Public endpoint URL updated" : "Cleared manual endpoint URL", "ok");
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Invalid URL", "error");
    } finally {
      setSavingManual(false);
    }
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newKeyName.trim()) return;
    setCreatingKey(true);
    try {
      const res = await apiFetch<{ key: VirtualKeyItem; plaintext_key: string }>("/admin/virtual-keys", {
        method: "POST",
        body: JSON.stringify({ name: newKeyName.trim(), rpm_limit: newKeyRpm, allowed_models: [] }),
      });
      setSessionSecrets((prev) => ({ ...prev, [res.key.id]: res.plaintext_key }));
      setRevealedIds((prev) => ({ ...prev, [res.key.id]: true }));
      setNewKeyName("");
      onNotify(`Generated key for ${res.key.name}`, "ok");
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to create API key", "error");
    } finally {
      setCreatingKey(false);
    }
  };

  const handleRegenerateKey = async (vk: VirtualKeyItem) => {
    try {
      const res = await apiFetch<{ key: VirtualKeyItem; plaintext_key: string }>(
        `/admin/virtual-keys/${encodeURIComponent(vk.id)}/regenerate`,
        { method: "POST" }
      );
      setSessionSecrets((prev) => ({ ...prev, [vk.id]: res.plaintext_key }));
      setRevealedIds((prev) => ({ ...prev, [vk.id]: true }));
      onNotify(`Rotated key for ${vk.name}`, "ok");
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to regenerate key", "error");
    }
  };

  const handleRevokeKey = async (id: string) => {
    try {
      await apiFetch(`/admin/virtual-keys/${encodeURIComponent(id)}`, { method: "DELETE" });
      setSessionSecrets((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      onNotify("API key revoked", "warn");
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to revoke key", "error");
    }
  };

  const handleToggleEnforcement = async () => {
    try {
      const res = await apiFetch<{ enforce_virtual_keys: boolean }>("/admin/settings/virtual-key-enforcement", {
        method: "POST",
        body: JSON.stringify({ enforce: !enforceVKeys }),
      });
      setEnforceVKeys(res.enforce_virtual_keys);
      onNotify(res.enforce_virtual_keys ? "Virtual keys required on /v1/*" : "Virtual key enforcement disabled", "ok");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to update enforcement", "error");
    }
  };

  const activeUrl = status?.active_url || `${window.location.origin}/v1`;

  if (loading && !status) {
    return (
      <div className="space-y-6">
        <div className="h-48 rounded-lg bg-[#111114] border border-[#27272A] animate-pulse" />
        <div className="h-64 rounded-lg bg-[#111114] border border-[#27272A] animate-pulse" />
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-4xl">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#27272A] pb-5">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#F4F4F5] flex items-center gap-2.5">
            <Link2 className="w-5 h-5 text-[#F97316]" />
            Endpoint
          </h1>
          <p className="mt-1 text-xs text-[#A1A1AA]">
            API endpoint configuration, public exposure, and virtual API keys for coding agents.
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs font-mono">
          <span
            className={
              status?.reachability === "public" ? "text-[#10B981]" : "text-[#F59E0B]"
            }
          >
            {status?.reachability === "public" ? "Publicly reachable" : "Localhost only"}
          </span>
          <span aria-hidden="true" className="text-[#3F3F46]">·</span>
          <span className="text-[#71717A] tabular-nums">Port {status?.port ?? 3000}</span>
        </div>
      </div>

      {/* API Endpoint Card */}
      <section className="bg-[#111114] border border-[#27272A] rounded-lg p-6 space-y-5">
        <div className="flex items-center gap-2.5">
          <Link2 className="w-4 h-4 text-[#F97316]" />
          <h2 className="text-sm font-semibold text-[#F4F4F5]">API Endpoint</h2>
        </div>

        {/* Active / Local URL Row */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-3">
          <span className="w-24 shrink-0 text-center px-2.5 py-1.5 text-xs font-mono text-[#A1A1AA] bg-[#18181B] border border-[#27272A] rounded-md">
            {status?.reachability === "public" ? "Active" : "Local"}
          </span>
          <div className="flex-1 flex items-center gap-2 min-w-0">
            <input
              type="text"
              readOnly
              value={activeUrl}
              className="flex-1 min-w-0 bg-[#18181B] border border-[#27272A] rounded-md px-3.5 py-2 text-sm font-mono text-[#F4F4F5] focus:outline-none"
            />
            <button
              onClick={() => copyText(activeUrl, "endpoint URL", "active-url")}
              className="p-2.5 text-[#A1A1AA] hover:text-[#F4F4F5] bg-[#18181B] border border-[#27272A] hover:border-[#3F3F46] rounded-md transition-colors shrink-0 cursor-pointer"
              title="Copy endpoint URL"
            >
              {copiedId === "active-url" ? (
                <Check className="w-4 h-4 text-[#10B981]" />
              ) : (
                <Copy className="w-4 h-4" />
              )}
            </button>
          </div>
        </div>

        {/* Cloudflare Tunnel Row */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <span className="w-24 shrink-0 text-center px-2.5 py-1.5 text-xs font-mono text-[#A1A1AA] bg-[#18181B] border border-[#27272A] rounded-md">
              Tunnel
            </span>
            <button
              onClick={() => void handleToggleTunnel()}
              disabled={tunnelBusy}
              className={`inline-flex items-center gap-2 px-4 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer disabled:opacity-50 ${
                status?.tunnel.state === "active"
                  ? "bg-[#18181B] text-[#F97316] border border-[#F97316]/60 hover:bg-[#1F1F24]"
                  : "bg-[#E06C43] hover:bg-[#EC7B52] text-white"
              }`}
            >
              <CloudUpload className="w-3.5 h-3.5" />
              {tunnelBusy
                ? "Starting..."
                : status?.tunnel.state === "active"
                  ? "Disable"
                  : "Enable"}
            </button>
            <span
              className={`text-xs font-mono ${
                status?.tunnel.state === "active"
                  ? "text-[#10B981]"
                  : status?.tunnel.state === "error"
                    ? "text-[#EF4444]"
                    : "text-[#71717A]"
              }`}
            >
              {status?.tunnel.state === "active"
                ? "Active"
                : status?.tunnel.state === "starting"
                  ? "Starting"
                  : status?.tunnel.state === "error"
                    ? "Error"
                    : status?.tunnel.installed
                      ? "Off"
                      : "CLI not detected"}
            </span>
            {status?.tunnel.url && (
              <button
                onClick={() => copyText(status.tunnel.url!, "tunnel URL", "tunnel-url")}
                className="inline-flex items-center gap-1.5 font-mono text-xs text-[#10B981] hover:underline cursor-pointer"
              >
                {status.tunnel.url}
                <Copy className="w-3 h-3" />
              </button>
            )}
          </div>
          {status && (!status.tunnel.installed || status.tunnel.error) && (
            <div className="sm:ml-[108px] bg-[#09090B] border border-[#27272A] rounded-md px-3.5 py-2.5 text-xs text-[#A1A1AA] space-y-1">
              {status.tunnel.error && (
                <div className="text-[#F59E0B] font-mono">{status.tunnel.error}</div>
              )}
              <div className="font-mono text-[11px] text-[#71717A] leading-relaxed break-words">
                {status.tunnel.install_hint}
              </div>
            </div>
          )}
        </div>

        {/* Tailscale Funnel Row */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <span className="w-24 shrink-0 text-center px-2.5 py-1.5 text-xs font-mono text-[#A1A1AA] bg-[#18181B] border border-[#27272A] rounded-md">
              Tailscale
            </span>
            <button
              onClick={() => void handleToggleTailscale()}
              disabled={tailscaleBusy}
              className={`inline-flex items-center gap-2 px-4 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer disabled:opacity-50 ${
                status?.tailscale.state === "active"
                  ? "bg-[#18181B] text-[#A855F7] border border-[#A855F7]/60 hover:bg-[#1F1F24]"
                  : "bg-[#8B5CF6] hover:bg-[#9D75F8] text-white"
              }`}
            >
              <Globe className="w-3.5 h-3.5" />
              {tailscaleBusy
                ? "Checking..."
                : status?.tailscale.state === "active"
                  ? "Disable"
                  : "Enable"}
            </button>
            <span
              className={`text-xs font-mono ${
                status?.tailscale.state === "active"
                  ? "text-[#10B981]"
                  : status?.tailscale.state === "error"
                    ? "text-[#EF4444]"
                    : "text-[#71717A]"
              }`}
            >
              {status?.tailscale.state === "active"
                ? "Active"
                : !status?.tailscale.installed
                  ? "CLI not detected"
                  : !status?.tailscale.logged_in
                    ? "Logged out"
                    : status?.tailscale.state === "error"
                      ? "Error"
                      : "Off"}
            </span>
            {status?.tailscale.url && (
              <button
                onClick={() => copyText(status.tailscale.url!, "Tailscale URL", "ts-url")}
                className="inline-flex items-center gap-1.5 font-mono text-xs text-[#10B981] hover:underline cursor-pointer"
              >
                {status.tailscale.url}
                <Copy className="w-3 h-3" />
              </button>
            )}
          </div>
          {status && (!status.tailscale.installed || !status.tailscale.logged_in || status.tailscale.error) && (
            <div className="sm:ml-[108px] bg-[#09090B] border border-[#27272A] rounded-md px-3.5 py-2.5 text-xs text-[#A1A1AA] space-y-1">
              {status.tailscale.error && (
                <div className="text-[#F59E0B] font-mono">{status.tailscale.error}</div>
              )}
              <div className="font-mono text-[11px] text-[#71717A] leading-relaxed">
                {status.tailscale.install_hint}
              </div>
            </div>
          )}
        </div>

        {/* Manual Public URL Override */}
        <form onSubmit={handleSaveManualUrl} className="pt-4 border-t border-[#27272A] flex flex-col sm:flex-row sm:items-center gap-3">
          <span className="w-24 shrink-0 text-xs text-[#71717A]">Manual URL</span>
          <input
            type="text"
            value={manualInput}
            onChange={(e) => setManualInput(e.target.value)}
            placeholder="https://your-tunnel-or-render-url.com/v1"
            className="flex-1 bg-[#09090B] border border-[#27272A] rounded-md px-3 py-1.5 text-xs font-mono text-[#F4F4F5] placeholder-[#52525B] focus:outline-none focus:border-[#3F3F46]"
          />
          <button
            type="submit"
            disabled={savingManual}
            className="px-3.5 py-1.5 text-xs font-medium text-[#F4F4F5] bg-[#18181B] border border-[#27272A] hover:border-[#3F3F46] rounded-md cursor-pointer whitespace-nowrap shrink-0"
          >
            {savingManual ? "Saving..." : manualInput.trim() ? "Save URL" : "Clear Override"}
          </button>
        </form>
      </section>

      {/* Virtual API Key Generator & Management Card */}
      <section className="bg-[#111114] border border-[#27272A] rounded-lg overflow-hidden">
        <div className="px-6 py-5 border-b border-[#27272A] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <KeyRound className="w-4 h-4 text-[#10B981]" />
            <div>
              <h2 className="text-sm font-semibold text-[#F4F4F5]">API Keys</h2>
              <p className="text-xs text-[#71717A] mt-0.5">
                Generate scoped <span className="font-mono">fr-...</span> keys for coding agents. Only SHA-256 hashes are saved to disk.
              </p>
            </div>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-[#A1A1AA] cursor-pointer">
            <input
              type="checkbox"
              checked={enforceVKeys}
              onChange={() => void handleToggleEnforcement()}
              className="accent-[#10B981]"
            />
            Enforce on /v1/*
          </label>
        </div>

        <form onSubmit={handleCreateKey} className="p-5 border-b border-[#27272A] bg-[#09090B]/40 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              required
              value={newKeyName}
              onChange={(e) => setNewKeyName(e.target.value)}
              placeholder="Key name (e.g. claude-code, opencode, cursor, n8n)"
              className="flex-1 min-w-[220px] bg-[#111114] border border-[#27272A] rounded-md px-3 py-2 text-xs text-[#F4F4F5] placeholder-[#71717A] focus:outline-none focus:border-[#3F3F46]"
            />
            <input
              type="number"
              min={1}
              max={10000}
              value={newKeyRpm}
              onChange={(e) => setNewKeyRpm(Number(e.target.value))}
              title="Requests per minute limit"
              className="w-24 bg-[#111114] border border-[#27272A] rounded-md px-3 py-2 text-xs font-mono tabular-nums text-[#F4F4F5]"
            />
            <button
              type="submit"
              disabled={creatingKey}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              Generate Key
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-[#71717A]">
            <span>Quick presets:</span>
            {QUICK_LABELS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setNewKeyName(preset)}
                className="font-mono text-[#A1A1AA] hover:text-[#10B981] transition-colors cursor-pointer"
              >
                {preset}
              </button>
            ))}
          </div>
        </form>

        <div className="divide-y divide-[#27272A]">
          {vKeys.length === 0 ? (
            <div className="px-6 py-10 text-center text-xs text-[#71717A]">
              No virtual API keys created yet. Generate one above to copy ready-made env snippets for your agents.
            </div>
          ) : (
            vKeys.map((vk) => {
              const secret = sessionSecrets[vk.id];
              const isRevealed = Boolean(revealedIds[vk.id] && secret);
              const displayedKey = isRevealed ? secret! : vk.key_prefix;
              const envSnippet = `export OPENAI_BASE_URL="${activeUrl}"\nexport OPENAI_API_KEY="${secret || vk.key_prefix}"`;
              return (
                <div key={vk.id} className="px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-[#18181B]/40">
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-[#F4F4F5]">{vk.name}</span>
                      <span className="text-xs font-mono text-[#71717A] tabular-nums">
                        {vk.rpm_limit} RPM · {vk.usage_count} calls
                      </span>
                    </div>
                    <div className="font-mono text-xs text-[#A1A1AA] break-all">
                      {displayedKey}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {secret && (
                      <>
                        <button
                          onClick={() =>
                            setRevealedIds((prev) => ({ ...prev, [vk.id]: !prev[vk.id] }))
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs text-[#A1A1AA] hover:text-[#F4F4F5] border border-[#27272A] rounded-md cursor-pointer"
                          title={isRevealed ? "Mask key" : "Reveal key"}
                        >
                          {isRevealed ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                          {isRevealed ? "Mask" : "Reveal"}
                        </button>
                        <button
                          onClick={() => copyText(secret, `key ${vk.name}`, `key-${vk.id}`)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs text-[#F4F4F5] border border-[#27272A] hover:border-[#3F3F46] rounded-md cursor-pointer"
                        >
                          <Copy className="w-3.5 h-3.5" />
                          Copy
                        </button>
                      </>
                    )}
                    <button
                      onClick={() => copyText(envSnippet, `env snippet for ${vk.name}`, `env-${vk.id}`)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs text-[#A1A1AA] hover:text-[#10B981] border border-[#27272A] hover:border-[#3F3F46] rounded-md cursor-pointer"
                      title="Copy OPENAI_BASE_URL + OPENAI_API_KEY"
                    >
                      <Terminal className="w-3.5 h-3.5" />
                      Copy Env
                    </button>
                    <button
                      onClick={() => void handleRegenerateKey(vk)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs text-[#A1A1AA] hover:text-[#F59E0B] border border-[#27272A] rounded-md cursor-pointer"
                      title="Rotate key secret"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Rotate
                    </button>
                    <button
                      onClick={() => void handleRevokeKey(vk.id)}
                      className="p-1.5 text-[#71717A] hover:text-[#EF4444] cursor-pointer"
                      title="Revoke key"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
