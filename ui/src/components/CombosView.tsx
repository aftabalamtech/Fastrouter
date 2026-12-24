import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Play, Plus, Save, Trash2 } from "lucide-react";
import { apiFetch } from "../lib/api";
import type { CatalogModel, ComboItem, ComboTarget } from "../types";

interface CombosViewProps {
  onNotify: (msg: string, tone?: "ok" | "warn" | "error") => void;
}

const STRATEGIES = [
  { id: "fallback", label: "Fallback Chain", desc: "Tries targets in order, failing over seamlessly on error or 429." },
  { id: "fastest", label: "Fastest Race", desc: "Races targets in parallel and returns the first healthy response." },
  { id: "round_robin", label: "Round Robin", desc: "Distributes incoming traffic evenly across healthy targets." },
  { id: "cost_aware", label: "Cost Aware", desc: "Automatically prefers targets with the lowest combined token price." },
] as const;

export function CombosView({ onNotify }: CombosViewProps) {
  const [combos, setCombos] = useState<ComboItem[]>([]);
  const [models, setModels] = useState<CatalogModel[]>([]);
  const [active, setActive] = useState<ComboItem | null>(null);
  const [newTargetKey, setNewTargetKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    text?: string;
    error?: string;
    hops?: Array<{ target: string; status: number; latency_ms: number; error?: string }>;
  } | null>(null);

  const load = async () => {
    try {
      const [cRes, mRes] = await Promise.all([
        apiFetch<{ combos: ComboItem[] }>("/admin/combos"),
        apiFetch<{ models: CatalogModel[] }>("/admin/models"),
      ]);
      setCombos(cRes.combos);
      setModels(mRes.models);
      if (!newTargetKey && mRes.models.length > 0) {
        setNewTargetKey(mRes.models[0]!.model_key);
      }
      if (!active && cRes.combos.length > 0) {
        setActive(structuredClone(cRes.combos[0]!));
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to load combos", "error");
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const createNew = () => {
    const first = models[0];
    setActive({
      id: `combo-${Math.floor(Math.random() * 900 + 100)}`,
      name: "New Virtual Combo",
      description: "",
      strategy: "fallback",
      targets: first ? [{ provider_id: first.provider_id, model_id: first.id }] : [],
      max_retries: 2,
      circuit_threshold: 3,
      circuit_cooldown_sec: 30,
      auto_exclude_dead: true,
      updated_at: Date.now(),
    });
    setTestResult(null);
  };

  const moveTarget = (idx: number, dir: -1 | 1) => {
    if (!active) return;
    const nextIdx = idx + dir;
    if (nextIdx < 0 || nextIdx >= active.targets.length) return;
    const copy = [...active.targets];
    const [item] = copy.splice(idx, 1);
    copy.splice(nextIdx, 0, item!);
    setActive({ ...active, targets: copy });
  };

  const addTarget = () => {
    if (!active || !newTargetKey.includes("/")) return;
    const slash = newTargetKey.indexOf("/");
    const target: ComboTarget = {
      provider_id: newTargetKey.slice(0, slash),
      model_id: newTargetKey.slice(slash + 1),
    };
    setActive({ ...active, targets: [...active.targets, target] });
  };

  const removeTarget = (idx: number) => {
    if (!active) return;
    setActive({ ...active, targets: active.targets.filter((_, i) => i !== idx) });
  };

  const toggleExcluded = (idx: number) => {
    if (!active) return;
    const copy = active.targets.map((t, i) => (i === idx ? { ...t, excluded: !t.excluded } : t));
    setActive({ ...active, targets: copy });
  };

  const handleSave = async () => {
    if (!active) return;
    setSaving(true);
    try {
      await apiFetch("/admin/combos", {
        method: "POST",
        body: JSON.stringify(active),
      });
      onNotify(`Saved combo '${active.id}'`, "ok");
      await load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to save combo", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await apiFetch(`/admin/combos/${encodeURIComponent(id)}`, { method: "DELETE" });
      onNotify(`Deleted combo '${id}'`, "warn");
      setActive(null);
      await load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to delete combo", "error");
    }
  };

  const handleTest = async () => {
    if (!active) return;
    setTesting(true);
    setTestResult(null);
    try {
      // Save first so changes are reflected in live probe
      await apiFetch("/admin/combos", { method: "POST", body: JSON.stringify(active) });
      const res = await apiFetch<{
        choices?: Array<{ message?: { content?: string } }>;
        _fastrouter_hops?: Array<{ target: string; status: number; latency_ms: number; error?: string }>;
      }>(`/admin/combos/${encodeURIComponent(active.id)}/test`, { method: "POST" });
      setTestResult({
        text: res.choices?.[0]?.message?.content ?? "(empty response)",
        hops: res._fastrouter_hops ?? [],
      });
      onNotify(`Combo '${active.id}' probe succeeded`, "ok");
    } catch (err) {
      setTestResult({ error: err instanceof Error ? err.message : "Probe failed" });
      onNotify("Combo probe failed — see hop trace below", "error");
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#27272A] pb-5">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#F4F4F5]">
            Combos Builder
          </h1>
          <p className="mt-1 text-xs text-[#A1A1AA]">
            Compose virtual model IDs with ordered fallback chains, latency racing, round robin, or cost-aware routing.
          </p>
        </div>
        <button
          onClick={createNew}
          className="inline-flex items-center gap-2 px-3.5 py-1.5 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          New Combo
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-4 bg-[#111114] border border-[#27272A] rounded-md overflow-hidden">
          <div className="px-4 py-3 border-b border-[#27272A] text-xs font-medium text-[#A1A1AA]">
            Virtual Combos ({combos.length})
          </div>
          <div className="divide-y divide-[#27272A]">
            {combos.map((c) => {
              const selected = active?.id === c.id;
              return (
                <button
                  key={c.id}
                  onClick={() => {
                    setActive(structuredClone(c));
                    setTestResult(null);
                  }}
                  className={`w-full text-left px-4 py-3.5 transition-colors cursor-pointer ${
                    selected ? "bg-[#18181B]" : "hover:bg-[#18181B]/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-medium text-[#F4F4F5] truncate">
                      {c.id}
                    </span>
                    <span className="text-xs text-[#10B981] font-mono">{c.strategy}</span>
                  </div>
                  <div className="mt-1 text-xs text-[#71717A] truncate">
                    {c.name} · {c.targets.length} target{c.targets.length === 1 ? "" : "s"}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="lg:col-span-8 bg-[#111114] border border-[#27272A] rounded-md p-5 space-y-5">
          {!active ? (
            <div className="py-12 text-center text-xs text-[#71717A]">
              Select a combo or create a new one to edit its routing chain.
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <label className="block">
                  <span className="text-xs text-[#A1A1AA]">Virtual Model ID</span>
                  <input
                    type="text"
                    value={active.id}
                    onChange={(e) => setActive({ ...active, id: e.target.value })}
                    className="mt-1.5 w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-xs font-mono text-[#F4F4F5] focus:outline-none focus:border-[#3F3F46]"
                  />
                </label>
                <label className="block">
                  <span className="text-xs text-[#A1A1AA]">Display Name</span>
                  <input
                    type="text"
                    value={active.name}
                    onChange={(e) => setActive({ ...active, name: e.target.value })}
                    className="mt-1.5 w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-xs text-[#F4F4F5] focus:outline-none focus:border-[#3F3F46]"
                  />
                </label>
              </div>

              <div>
                <span className="text-xs text-[#A1A1AA]">Routing Strategy</span>
                <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {STRATEGIES.map((st) => {
                    const selected = active.strategy === st.id;
                    return (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() => setActive({ ...active, strategy: st.id })}
                        className={`text-left p-3 rounded-md border transition-colors cursor-pointer ${
                          selected
                            ? "bg-[#18181B] border-[#10B981]/60"
                            : "bg-[#09090B] border-[#27272A] hover:border-[#3F3F46]"
                        }`}
                      >
                        <div className="text-xs font-medium text-[#F4F4F5]">{st.label}</div>
                        <div className="text-xs text-[#71717A] mt-0.5">{st.desc}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <span className="text-xs text-[#A1A1AA]">Target Chain ({active.targets.length})</span>
                  <div className="flex items-center gap-2">
                    <select
                      value={newTargetKey}
                      onChange={(e) => setNewTargetKey(e.target.value)}
                      className="bg-[#09090B] border border-[#27272A] rounded-md px-2.5 py-1 text-xs font-mono text-[#F4F4F5]"
                    >
                      {models.map((m) => (
                        <option key={m.model_key} value={m.model_key}>
                          {m.model_key}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={addTarget}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-[#F4F4F5] bg-[#18181B] border border-[#27272A] hover:border-[#3F3F46] rounded-md cursor-pointer"
                    >
                      <Plus className="w-3 h-3" />
                      Add
                    </button>
                  </div>
                </div>

                <div className="divide-y divide-[#27272A] border border-[#27272A] rounded-md bg-[#09090B]">
                  {active.targets.map((t, idx) => (
                    <div key={`${t.provider_id}/${t.model_id}-${idx}`} className="px-3.5 py-2.5 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="font-mono text-xs text-[#71717A] tabular-nums w-5">
                          {idx + 1}.
                        </span>
                        <span className={`font-mono text-xs truncate ${t.excluded ? "text-[#71717A] line-through" : "text-[#F4F4F5]"}`}>
                          {t.provider_id}/{t.model_id}
                        </span>
                        {t.excluded && (
                          <span className="text-xs text-[#F59E0B] font-mono">excluded</span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => toggleExcluded(idx)}
                          className="px-2 py-1 text-xs text-[#A1A1AA] hover:text-[#F4F4F5] cursor-pointer"
                        >
                          {t.excluded ? "Restore" : "Mute"}
                        </button>
                        <button
                          type="button"
                          onClick={() => moveTarget(idx, -1)}
                          disabled={idx === 0}
                          className="p-1 text-[#A1A1AA] hover:text-[#F4F4F5] disabled:opacity-30 cursor-pointer"
                          title="Move up"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveTarget(idx, 1)}
                          disabled={idx === active.targets.length - 1}
                          className="p-1 text-[#A1A1AA] hover:text-[#F4F4F5] disabled:opacity-30 cursor-pointer"
                          title="Move down"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeTarget(idx)}
                          className="p-1 text-[#71717A] hover:text-[#EF4444] cursor-pointer"
                          title="Remove target"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2">
                <label className="block">
                  <span className="text-xs text-[#A1A1AA]">Max Retries</span>
                  <input
                    type="number"
                    min={0}
                    max={10}
                    value={active.max_retries}
                    onChange={(e) => setActive({ ...active, max_retries: Number(e.target.value) })}
                    className="mt-1 w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-1.5 text-xs font-mono tabular-nums text-[#F4F4F5]"
                  />
                </label>
                <label className="block">
                  <span className="text-xs text-[#A1A1AA]">Circuit Threshold</span>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={active.circuit_threshold}
                    onChange={(e) => setActive({ ...active, circuit_threshold: Number(e.target.value) })}
                    className="mt-1 w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-1.5 text-xs font-mono tabular-nums text-[#F4F4F5]"
                  />
                </label>
                <label className="block">
                  <span className="text-xs text-[#A1A1AA]">Cooldown (sec)</span>
                  <input
                    type="number"
                    min={5}
                    max={3600}
                    value={active.circuit_cooldown_sec}
                    onChange={(e) => setActive({ ...active, circuit_cooldown_sec: Number(e.target.value) })}
                    className="mt-1 w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-1.5 text-xs font-mono tabular-nums text-[#F4F4F5]"
                  />
                </label>
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-[#A1A1AA] cursor-pointer">
                <input
                  type="checkbox"
                  checked={active.auto_exclude_dead}
                  onChange={(e) => setActive({ ...active, auto_exclude_dead: e.target.checked })}
                  className="accent-[#10B981]"
                />
                Automatically exclude models marked dead by the batch tester
              </label>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-[#27272A]">
                <button
                  type="button"
                  onClick={() => void handleDelete(active.id)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-[#EF4444] border border-[#27272A] hover:border-[#EF4444]/50 rounded-md cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Delete Combo
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleTest()}
                    disabled={testing || active.targets.length === 0}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-[#F4F4F5] bg-[#18181B] border border-[#3F3F46] hover:bg-[#27272A] rounded-md cursor-pointer disabled:opacity-50"
                  >
                    <Play className="w-3.5 h-3.5" />
                    {testing ? "Testing..." : "Test Combo"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSave()}
                    disabled={saving || active.targets.length === 0}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md cursor-pointer disabled:opacity-50"
                  >
                    <Save className="w-3.5 h-3.5" />
                    {saving ? "Saving..." : "Save Combo"}
                  </button>
                </div>
              </div>

              {testResult && (
                <div className="bg-[#09090B] border border-[#27272A] rounded-md p-4 space-y-2 text-xs">
                  {testResult.error ? (
                    <div className="text-[#EF4444] font-mono">{testResult.error}</div>
                  ) : (
                    <div className="text-[#10B981]">Response: {testResult.text}</div>
                  )}
                  {testResult.hops && testResult.hops.length > 0 && (
                    <div className="pt-2 border-t border-[#27272A] space-y-1 font-mono text-[#A1A1AA]">
                      {testResult.hops.map((h, i) => (
                        <div key={i}>
                          Hop {i + 1}: {h.target} · {h.status} · {h.latency_ms} ms
                          {h.error ? ` · ${h.error}` : ""}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
