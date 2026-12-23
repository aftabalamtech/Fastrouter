import { useEffect, useState } from "react";
import { Plus, RefreshCw, Save, Search, Trash2, KeyRound } from "lucide-react";
import { apiFetch } from "../lib/api";
import type { MaskedProviderKey, ProviderItem } from "../types";

interface ProvidersViewProps {
  onNotify: (msg: string, tone?: "ok" | "warn" | "error") => void;
}

const CUSTOM_YAML_TEMPLATE = `id: custom-rest
name: Custom JSON Provider
adapter: json_mapper
base_url: https://api.example.com
auth_header: Authorization
env_key: CUSTOM_API_KEY
enabled: true
max_concurrency: 6
timeout_ms: 30000
models:
  - id: custom-model-v1
    modality: chat
    context_window: 32768
    input_cost_per_1m: 0.20
    output_cost_per_1m: 0.60
    capabilities:
      streaming: false
      tools: false
      vision: false
      json_mode: false
json_mapper:
  endpoint: /v1/generate
  method: POST
  request_template:
    model: "{{model}}"
    prompt: "{{prompt}}"
  response_text_path: data.text
  response_error_path: error.message
`;

export function ProvidersView({ onNotify }: ProvidersViewProps) {
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [keys, setKeys] = useState<MaskedProviderKey[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [yamlDraft, setYamlDraft] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);

  // External provider key pool form (never shown for platform Gemini env key).
  const [keyProviderId, setKeyProviderId] = useState("groq");
  const [keyLabel, setKeyLabel] = useState("");
  const [keySecret, setKeySecret] = useState("");
  const [keyPriority, setKeyPriority] = useState(0);

  const loadData = async () => {
    try {
      const [pRes, kRes] = await Promise.all([
        apiFetch<{ providers: ProviderItem[] }>("/admin/providers"),
        apiFetch<{ keys: MaskedProviderKey[] }>("/admin/keys"),
      ]);
      setProviders(pRes.providers);
      setKeys(kRes.keys);
      if (!selectedId && pRes.providers.length > 0) {
        setSelectedId(pRes.providers[0]!.config.id);
        setYamlDraft(pRes.providers[0]!.yaml);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to load providers", "error");
    }
  };

  useEffect(() => {
    void loadData();
  }, []);

  const selectProvider = (p: ProviderItem) => {
    setSelectedId(p.config.id);
    setYamlDraft(p.yaml);
    setDiscoveredModels([]);
  };

  const handleSaveYaml = async () => {
    setSaving(true);
    try {
      const res = await apiFetch<{ provider: { id: string } }>("/admin/providers", {
        method: "POST",
        body: JSON.stringify({ yaml: yamlDraft }),
      });
      onNotify(`Saved and hot-reloaded provider '${res.provider.id}'`, "ok");
      setSelectedId(res.provider.id);
      await loadData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "YAML validation failed", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteProvider = async (id: string) => {
    try {
      await apiFetch(`/admin/providers/${encodeURIComponent(id)}`, { method: "DELETE" });
      onNotify(`Deleted provider '${id}'`, "warn");
      setSelectedId("");
      setYamlDraft("");
      await loadData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to delete provider", "error");
    }
  };

  const handleDiscover = async () => {
    if (!selectedId) return;
    setDiscovering(true);
    setDiscoveredModels([]);
    try {
      const res = await apiFetch<{ count: number; models: string[] }>(
        `/admin/providers/${encodeURIComponent(selectedId)}/discover`,
        { method: "POST" }
      );
      setDiscoveredModels(res.models);
      onNotify(`Discovered ${res.count} models from ${selectedId}`, "ok");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Discovery failed", "error");
    } finally {
      setDiscovering(false);
    }
  };

  const handleAddKey = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch("/admin/keys", {
        method: "POST",
        body: JSON.stringify({
          provider_id: keyProviderId,
          label: keyLabel.trim(),
          secret_key: keySecret.trim(),
          priority: keyPriority,
        }),
      });
      setKeyLabel("");
      setKeySecret("");
      onNotify(`Added masked key to ${keyProviderId} pool`, "ok");
      await loadData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to add key", "error");
    }
  };

  const handleDeleteKey = async (id: string) => {
    try {
      await apiFetch(`/admin/keys/${encodeURIComponent(id)}`, { method: "DELETE" });
      onNotify("Key removed from pool", "warn");
      await loadData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to delete key", "error");
    }
  };

  const handleResetKey = async (id: string) => {
    try {
      await apiFetch(`/admin/keys/${encodeURIComponent(id)}/reset`, { method: "POST" });
      onNotify("Key cooldown cleared", "ok");
      await loadData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to reset key", "error");
    }
  };

  const nonGeminiProviders = providers.filter((p) => p.config.id !== "gemini");

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#27272A] pb-5">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#F4F4F5]">
            Providers & Keys
          </h1>
          <p className="mt-1 text-xs text-[#A1A1AA]">
            Declarative YAML definitions hot-reload live with zero server restarts. Stored secrets are always masked.
          </p>
        </div>
        <button
          onClick={() => {
            setSelectedId("new");
            setYamlDraft(CUSTOM_YAML_TEMPLATE);
            setDiscoveredModels([]);
          }}
          className="inline-flex items-center gap-2 px-3.5 py-1.5 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          New Provider YAML
        </button>
      </div>

      {/* Provider Sidebar + YAML Editor */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-4 bg-[#111114] border border-[#27272A] rounded-md overflow-hidden">
          <div className="px-4 py-3 border-b border-[#27272A] text-xs font-medium text-[#A1A1AA]">
            Loaded Definitions ({providers.length})
          </div>
          <div className="divide-y divide-[#27272A]">
            {providers.map((p) => {
              const active = selectedId === p.config.id;
              return (
                <button
                  key={p.config.id}
                  onClick={() => selectProvider(p)}
                  className={`w-full text-left px-4 py-3.5 transition-colors cursor-pointer ${
                    active ? "bg-[#18181B]" : "hover:bg-[#18181B]/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-[#F4F4F5] truncate">
                      {p.config.name}
                    </span>
                    <span
                      className={`text-xs font-mono ${
                        p.env_configured || p.keys_count > 0 ? "text-[#10B981]" : "text-[#F59E0B]"
                      }`}
                    >
                      {p.env_configured || p.keys_count > 0 ? "Ready" : "No key"}
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-[#71717A] font-mono">
                    {p.config.id} · {p.config.adapter} · {p.config.models.length} models
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="lg:col-span-8 bg-[#111114] border border-[#27272A] rounded-md flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-[#27272A]">
            <div className="font-mono text-xs text-[#A1A1AA]">
              providers/{selectedId === "new" ? "custom-rest" : selectedId || "select"}.yaml
            </div>
            <div className="flex items-center gap-2">
              {selectedId && selectedId !== "new" && (
                <>
                  <button
                    onClick={() => void handleDiscover()}
                    disabled={discovering}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-[#A1A1AA] hover:text-[#F4F4F5] border border-[#27272A] hover:border-[#3F3F46] rounded-md transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <Search className="w-3.5 h-3.5" />
                    {discovering ? "Discovering" : "Discover Models"}
                  </button>
                  <button
                    onClick={() => void handleDeleteProvider(selectedId)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-[#EF4444] border border-[#27272A] hover:border-[#EF4444]/50 rounded-md transition-colors cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Delete
                  </button>
                </>
              )}
              <button
                onClick={() => void handleSaveYaml()}
                disabled={saving || !yamlDraft.trim()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md transition-colors cursor-pointer disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                {saving ? "Saving" : "Save & Reload"}
              </button>
            </div>
          </div>

          <textarea
            value={yamlDraft}
            onChange={(e) => setYamlDraft(e.target.value)}
            spellCheck={false}
            rows={18}
            className="w-full flex-1 bg-[#09090B] text-[#F4F4F5] font-mono text-xs leading-relaxed p-4 focus:outline-none resize-y"
            placeholder="Paste or edit declarative provider YAML..."
          />

          {discoveredModels.length > 0 && (
            <div className="border-t border-[#27272A] px-4 py-3 bg-[#18181B]/40">
              <div className="text-xs font-medium text-[#10B981] mb-2">
                Discovered {discoveredModels.length} upstream models
              </div>
              <div className="font-mono text-xs text-[#A1A1AA] max-h-24 overflow-y-auto leading-relaxed">
                {discoveredModels.join("  ·  ")}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Multi-Key Pool Manager for External Providers */}
      <section className="bg-[#111114] border border-[#27272A] rounded-md overflow-hidden">
        <div className="px-5 py-4 border-b border-[#27272A] flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-[#F4F4F5]">External Provider Key Pool</h2>
            <p className="text-xs text-[#71717A] mt-0.5">
              Rotate multiple keys per external provider with automatic cooldown failover on 429 or auth errors. Gemini uses the pre-configured platform server secret automatically.
            </p>
          </div>
          <span className="text-xs font-mono text-[#71717A]">
            {keys.length} pooled key{keys.length === 1 ? "" : "s"}
          </span>
        </div>

        <form onSubmit={handleAddKey} className="grid grid-cols-1 md:grid-cols-12 gap-3 p-5 border-b border-[#27272A] bg-[#09090B]/40">
          <select
            value={keyProviderId}
            onChange={(e) => setKeyProviderId(e.target.value)}
            className="md:col-span-3 bg-[#111114] border border-[#27272A] rounded-md px-3 py-2 text-xs text-[#F4F4F5] focus:outline-none focus:border-[#3F3F46]"
          >
            {nonGeminiProviders.map((p) => (
              <option key={p.config.id} value={p.config.id}>
                {p.config.name} ({p.config.id})
              </option>
            ))}
          </select>
          <input
            type="text"
            value={keyLabel}
            onChange={(e) => setKeyLabel(e.target.value)}
            placeholder="Label (e.g. Primary Production)"
            required
            className="md:col-span-3 bg-[#111114] border border-[#27272A] rounded-md px-3 py-2 text-xs text-[#F4F4F5] placeholder-[#71717A] focus:outline-none focus:border-[#3F3F46]"
          />
          <input
            type="password"
            value={keySecret}
            onChange={(e) => setKeySecret(e.target.value)}
            placeholder="Upstream provider secret key"
            required
            className="md:col-span-3 bg-[#111114] border border-[#27272A] rounded-md px-3 py-2 text-xs text-[#F4F4F5] placeholder-[#71717A] font-mono focus:outline-none focus:border-[#3F3F46]"
          />
          <input
            type="number"
            min={0}
            max={100}
            value={keyPriority}
            onChange={(e) => setKeyPriority(Number(e.target.value))}
            title="Priority (0 = highest)"
            className="md:col-span-1 bg-[#111114] border border-[#27272A] rounded-md px-3 py-2 text-xs text-[#F4F4F5] font-mono tabular-nums focus:outline-none focus:border-[#3F3F46]"
          />
          <button
            type="submit"
            className="md:col-span-2 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-[#F4F4F5] bg-[#18181B] hover:bg-[#27272A] border border-[#3F3F46] rounded-md transition-colors cursor-pointer"
          >
            <KeyRound className="w-3.5 h-3.5" />
            Add Key
          </button>
        </form>

        {keys.length === 0 ? (
          <div className="px-5 py-8 text-center text-xs text-[#71717A]">
            No external pooled keys added yet. Add Groq, OpenRouter, Anthropic, or custom provider keys above to enable live multi-provider routing.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#27272A] text-[#71717A]">
                  <th className="py-2.5 px-5 font-medium">Provider</th>
                  <th className="py-2.5 px-4 font-medium">Label</th>
                  <th className="py-2.5 px-4 font-medium">Masked Key</th>
                  <th className="py-2.5 px-4 font-medium text-right">Priority</th>
                  <th className="py-2.5 px-4 font-medium text-right">Failovers</th>
                  <th className="py-2.5 px-4 font-medium">Status</th>
                  <th className="py-2.5 px-5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#27272A]">
                {keys.map((k) => (
                  <tr key={k.id} className="hover:bg-[#18181B]/60">
                    <td className="py-2.5 px-5 font-mono text-[#F4F4F5]">{k.provider_id}</td>
                    <td className="py-2.5 px-4 text-[#A1A1AA]">{k.label}</td>
                    <td className="py-2.5 px-4 font-mono text-[#A1A1AA]">{k.masked_key}</td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#A1A1AA]">{k.priority}</td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#A1A1AA]">{k.failovers}</td>
                    <td
                      className={`py-2.5 px-4 font-mono ${
                        k.status === "active"
                          ? "text-[#10B981]"
                          : k.status === "rate_limited"
                            ? "text-[#F59E0B]"
                            : "text-[#EF4444]"
                      }`}
                    >
                      {k.status}
                    </td>
                    <td className="py-2.5 px-5 text-right whitespace-nowrap">
                      {k.status !== "active" && (
                        <button
                          onClick={() => void handleResetKey(k.id)}
                          className="mr-3 inline-flex items-center gap-1 text-[#A1A1AA] hover:text-[#10B981] cursor-pointer"
                        >
                          <RefreshCw className="w-3 h-3" />
                          Reset
                        </button>
                      )}
                      <button
                        onClick={() => void handleDeleteKey(k.id)}
                        className="inline-flex items-center gap-1 text-[#71717A] hover:text-[#EF4444] cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                        Remove
                      </button>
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
