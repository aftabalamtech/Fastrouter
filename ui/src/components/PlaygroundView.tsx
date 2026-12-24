import { useEffect, useRef, useState } from "react";
import { Copy, Image as ImageIcon, Mic, Send, Square, Volume2 } from "lucide-react";
import { apiFetch } from "../lib/api";
import type { CatalogModel, ComboItem } from "../types";

interface PlaygroundViewProps {
  onNotify: (msg: string, tone?: "ok" | "warn" | "error") => void;
}

type PlaygroundTab = "chat" | "compare" | "image" | "tts" | "stt" | "embeddings";

interface StreamResult {
  text: string;
  ttftMs: number | null;
  totalMs: number | null;
  tps: number | null;
  streaming: boolean;
  error: string | null;
}

const emptyStream = (): StreamResult => ({
  text: "",
  ttftMs: null,
  totalMs: null,
  tps: null,
  streaming: false,
  error: null,
});

export function PlaygroundView({ onNotify }: PlaygroundViewProps) {
  const [tab, setTab] = useState<PlaygroundTab>("chat");
  const [options, setOptions] = useState<Array<{ id: string; label: string }>>([]);

  // Chat state
  const [modelA, setModelA] = useState("fast-chat");
  const [modelB, setModelB] = useState("gemini/gemini-helium");
  const [systemPrompt, setSystemPrompt] = useState("You are a concise, precise senior engineer.");
  const [prompt, setPrompt] = useState("Explain circuit breaker states (closed, open, half-open) in three crisp bullet points.");
  const [temperature, setTemperature] = useState(0.4);
  const [maxTokens, setMaxTokens] = useState(512);
  const [streamA, setStreamA] = useState<StreamResult>(emptyStream);
  const [streamB, setStreamB] = useState<StreamResult>(emptyStream);
  const abortARef = useRef<AbortController | null>(null);
  const abortBRef = useRef<AbortController | null>(null);

  // Media states
  const [imgModel, setImgModel] = useState("openrouter/openai/gpt-image-1");
  const [imgPrompt, setImgPrompt] = useState("Minimal dark obsidian hardware rack in a quiet server room");
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [imgError, setImgError] = useState<string | null>(null);
  const [imgBusy, setImgBusy] = useState(false);

  const [ttsText, setTtsText] = useState("FastRouter is live and streaming low-latency responses.");
  const [ttsVoice, setTtsVoice] = useState("Kore");
  const [ttsAudioUrl, setTtsAudioUrl] = useState<string | null>(null);
  const [ttsBusy, setTtsBusy] = useState(false);

  const [sttFile, setSttFile] = useState<File | null>(null);
  const [sttTranscript, setSttTranscript] = useState<string>("");
  const [sttBusy, setSttBusy] = useState(false);

  const [embedInput, setEmbedInput] = useState("OpenAI-compatible multi-modal routing with automatic failover");
  const [embedPreview, setEmbedPreview] = useState<{ dims: number; head: number[] } | null>(null);
  const [embedBusy, setEmbedBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const [cRes, mRes] = await Promise.all([
          apiFetch<{ combos: ComboItem[] }>("/admin/combos"),
          apiFetch<{ models: CatalogModel[] }>("/admin/models"),
        ]);
        const list = [
          ...cRes.combos.map((c) => ({ id: c.id, label: `Combo · ${c.id}` })),
          ...mRes.models
            .filter((m) => m.modality === "chat")
            .map((m) => ({ id: m.model_key, label: m.model_key })),
        ];
        setOptions(list);
      } catch {
        // leave defaults
      }
    })();
    return () => {
      abortARef.current?.abort();
      abortBRef.current?.abort();
    };
  }, []);

  const runChatStream = async (
    targetModel: string,
    setter: React.Dispatch<React.SetStateAction<StreamResult>>,
    abortRef: React.MutableRefObject<AbortController | null>
  ) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const started = performance.now();
    let firstTokenAt: number | null = null;
    let accumulated = "";

    setter({ text: "", ttftMs: null, totalMs: null, tps: null, streaming: true, error: null });

    try {
      const res = await fetch("/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: targetModel,
          messages: [
            ...(systemPrompt.trim() ? [{ role: "system", content: systemPrompt.trim() }] : []),
            { role: "user", content: prompt },
          ],
          stream: true,
          temperature,
          max_tokens: maxTokens,
        }),
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const raw = await res.text();
        let msg = raw;
        try {
          const parsed = JSON.parse(raw) as { error?: { message?: string } };
          msg = parsed.error?.message || raw;
        } catch {
          // keep text
        }
        setter({ text: "", ttftMs: null, totalMs: Math.round(performance.now() - started), tps: null, streaming: false, error: msg });
        return;
      }

      if (!res.body) throw new Error("Empty streaming response body");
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
          const chunk = line.slice(5).trim();
          if (!chunk || chunk === "[DONE]") continue;
          try {
            const parsed = JSON.parse(chunk) as {
              choices?: Array<{ delta?: { content?: string } }>;
            };
            const piece = parsed.choices?.[0]?.delta?.content;
            if (piece) {
              if (firstTokenAt === null) firstTokenAt = performance.now();
              accumulated += piece;
              const elapsedSec = Math.max(0.05, (performance.now() - firstTokenAt) / 1000);
              const estTokens = Math.max(1, Math.round(accumulated.length / 4));
              setter({
                text: accumulated,
                ttftMs: Math.round(firstTokenAt - started),
                totalMs: Math.round(performance.now() - started),
                tps: Number((estTokens / elapsedSec).toFixed(1)),
                streaming: true,
                error: null,
              });
            }
          } catch {
            // ignore keepalives
          }
        }
      }

      const finalTotal = Math.round(performance.now() - started);
      const finalSec = firstTokenAt ? Math.max(0.05, (performance.now() - firstTokenAt) / 1000) : Math.max(0.05, finalTotal / 1000);
      setter({
        text: accumulated,
        ttftMs: firstTokenAt ? Math.round(firstTokenAt - started) : finalTotal,
        totalMs: finalTotal,
        tps: Number((Math.max(1, Math.round(accumulated.length / 4)) / finalSec).toFixed(1)),
        streaming: false,
        error: null,
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        setter((prev) => ({ ...prev, streaming: false }));
      } else {
        setter((prev) => ({
          ...prev,
          streaming: false,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    }
  };

  const handleRunChat = () => {
    void runChatStream(modelA, setStreamA, abortARef);
    if (tab === "compare") {
      void runChatStream(modelB, setStreamB, abortBRef);
    }
  };

  const copyCurl = () => {
    const snippet = `curl ${window.location.origin}/v1/chat/completions \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${modelA}","stream":true,"messages":[{"role":"user","content":${JSON.stringify(prompt)}}]}'`;
    void navigator.clipboard.writeText(snippet);
    onNotify("Copied OpenAI-compatible curl snippet", "ok");
  };

  const handleGenerateImage = async (e: React.FormEvent) => {
    e.preventDefault();
    setImgBusy(true);
    setImgError(null);
    setImgUrl(null);
    try {
      const res = await fetch("/v1/images/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: imgModel, prompt: imgPrompt, size: "1024x1024", n: 1 }),
      });
      const data = (await res.json()) as {
        data?: Array<{ url?: string; b64_json?: string }>;
        error?: { message?: string };
      };
      if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`);
      const first = data.data?.[0];
      if (first?.url) setImgUrl(first.url);
      else if (first?.b64_json) setImgUrl(`data:image/png;base64,${first.b64_json}`);
      else throw new Error("Provider returned no image data");
    } catch (err) {
      setImgError(err instanceof Error ? err.message : String(err));
    } finally {
      setImgBusy(false);
    }
  };

  const handleTts = async (e: React.FormEvent) => {
    e.preventDefault();
    setTtsBusy(true);
    try {
      const res = await fetch("/v1/audio/speech", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gemini/gemini-3.8-flash-lite-tts", input: ttsText, voice: ttsVoice }),
      });
      if (!res.ok) {
        const err = (await res.json()) as { error?: { message?: string } };
        throw new Error(err.error?.message || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      if (ttsAudioUrl) URL.revokeObjectURL(ttsAudioUrl);
      setTtsAudioUrl(URL.createObjectURL(blob));
      onNotify("Synthesized WAV speech via gemini-3.8-flash-lite-tts", "ok");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "TTS failed", "error");
    } finally {
      setTtsBusy(false);
    }
  };

  const handleStt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sttFile) return;
    setSttBusy(true);
    setSttTranscript("");
    try {
      const form = new FormData();
      form.append("file", sttFile);
      form.append("model", "gemini/gemini-3.5-transcribe");
      const res = await fetch("/v1/audio/transcriptions", { method: "POST", body: form });
      const data = (await res.json()) as { text?: string; error?: { message?: string } };
      if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`);
      setSttTranscript(data.text ?? "");
      onNotify("Transcription complete", "ok");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "STT failed", "error");
    } finally {
      setSttBusy(false);
    }
  };

  const handleEmbeddings = async (e: React.FormEvent) => {
    e.preventDefault();
    setEmbedBusy(true);
    try {
      const res = await fetch("/v1/embeddings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gemini/gemini-embedding-2", input: embedInput }),
      });
      const data = (await res.json()) as {
        data?: Array<{ embedding?: number[] }>;
        error?: { message?: string };
      };
      if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`);
      const vec = data.data?.[0]?.embedding ?? [];
      setEmbedPreview({ dims: vec.length, head: vec.slice(0, 12) });
      onNotify(`Generated ${vec.length}-dimension embedding`, "ok");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Embedding failed", "error");
    } finally {
      setEmbedBusy(false);
    }
  };

  const renderOutputPane = (label: string, state: StreamResult) => (
    <div className="bg-[#09090B] border border-[#27272A] rounded-md flex flex-col min-h-[280px]">
      <div className="px-4 py-2.5 border-b border-[#27272A] flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-mono text-[#F4F4F5] truncate">{label}</span>
        <div className="flex items-center gap-3 font-mono tabular-nums text-[#A1A1AA]">
          <span>TTFT {state.ttftMs !== null ? `${state.ttftMs} ms` : "—"}</span>
          <span>{state.tps !== null ? `${state.tps} tok/s` : "—"}</span>
          <span>{state.totalMs !== null ? `${state.totalMs} ms` : "—"}</span>
        </div>
      </div>
      <div className="p-4 flex-1 text-sm leading-relaxed text-[#F4F4F5] whitespace-pre-wrap">
        {state.error ? (
          <div className="font-mono text-xs text-[#EF4444]">{state.error}</div>
        ) : state.text ? (
          state.text
        ) : state.streaming ? (
          <span className="text-[#71717A] text-xs">Waiting for first token...</span>
        ) : (
          <span className="text-[#52525B] text-xs">Output streams here in real time via SSE.</span>
        )}
      </div>
    </div>
  );

  const tabs: Array<{ id: PlaygroundTab; label: string }> = [
    { id: "chat", label: "Chat" },
    { id: "compare", label: "Side-by-Side" },
    { id: "tts", label: "TTS Audio" },
    { id: "stt", label: "STT Upload" },
    { id: "embeddings", label: "Embeddings" },
    { id: "image", label: "Images" },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#27272A] pb-5">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#F4F4F5]">
            Multi-Modal Playground
          </h1>
          <p className="mt-1 text-xs text-[#A1A1AA]">
            Test live SSE chat streaming, dual-model comparisons, TTS synthesis, STT transcription, embeddings, and image proxying.
          </p>
        </div>
        <button
          onClick={copyCurl}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-[#A1A1AA] hover:text-[#F4F4F5] bg-[#111114] border border-[#27272A] hover:border-[#3F3F46] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Copy className="w-3.5 h-3.5" />
          Copy curl
        </button>
      </div>

      <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-[#111114] border border-[#27272A] rounded-md">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              tab === t.id ? "bg-[#18181B] text-[#F4F4F5]" : "text-[#71717A] hover:text-[#A1A1AA]"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {(tab === "chat" || tab === "compare") && (
        <div className="bg-[#111114] border border-[#27272A] rounded-md p-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <label className="block">
              <span className="text-xs text-[#A1A1AA]">
                {tab === "compare" ? "Model / Combo A" : "Model / Combo"}
              </span>
              <select
                value={modelA}
                onChange={(e) => setModelA(e.target.value)}
                className="mt-1 w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-xs font-mono text-[#F4F4F5]"
              >
                {options.map((o) => (
                  <option key={o.id} value={o.id}>{o.label}</option>
                ))}
              </select>
            </label>
            {tab === "compare" && (
              <label className="block">
                <span className="text-xs text-[#A1A1AA]">Model / Combo B</span>
                <select
                  value={modelB}
                  onChange={(e) => setModelB(e.target.value)}
                  className="mt-1 w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-xs font-mono text-[#F4F4F5]"
                >
                  {options.map((o) => (
                    <option key={o.id} value={o.id}>{o.label}</option>
                  ))}
                </select>
              </label>
            )}
            <label className="block">
              <span className="text-xs text-[#A1A1AA]">Temperature</span>
              <input
                type="number"
                step={0.1}
                min={0}
                max={2}
                value={temperature}
                onChange={(e) => setTemperature(Number(e.target.value))}
                className="mt-1 w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-xs font-mono tabular-nums text-[#F4F4F5]"
              />
            </label>
            <label className="block">
              <span className="text-xs text-[#A1A1AA]">Max Tokens</span>
              <input
                type="number"
                min={16}
                max={8192}
                value={maxTokens}
                onChange={(e) => setMaxTokens(Number(e.target.value))}
                className="mt-1 w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-xs font-mono tabular-nums text-[#F4F4F5]"
              />
            </label>
          </div>

          <label className="block">
            <span className="text-xs text-[#A1A1AA]">System Instruction</span>
            <input
              type="text"
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              className="mt-1 w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-xs text-[#F4F4F5]"
            />
          </label>

          <label className="block">
            <span className="text-xs text-[#A1A1AA]">Prompt</span>
            <textarea
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              className="mt-1 w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-sm text-[#F4F4F5] focus:outline-none focus:border-[#3F3F46]"
            />
          </label>

          <div className="flex items-center justify-end gap-2">
            {(streamA.streaming || streamB.streaming) && (
              <button
                onClick={() => {
                  abortARef.current?.abort();
                  abortBRef.current?.abort();
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-[#F4F4F5] bg-[#18181B] border border-[#27272A] rounded-md cursor-pointer"
              >
                <Square className="w-3.5 h-3.5" />
                Stop
              </button>
            )}
            <button
              onClick={handleRunChat}
              disabled={!prompt.trim() || streamA.streaming || streamB.streaming}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md cursor-pointer disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" />
              {tab === "compare" ? "Compare Both" : "Send Stream"}
            </button>
          </div>

          <div className={`grid gap-4 ${tab === "compare" ? "grid-cols-1 lg:grid-cols-2" : "grid-cols-1"}`}>
            {renderOutputPane(modelA, streamA)}
            {tab === "compare" && renderOutputPane(modelB, streamB)}
          </div>
        </div>
      )}

      {tab === "tts" && (
        <form onSubmit={handleTts} className="bg-[#111114] border border-[#27272A] rounded-md p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-[#F4F4F5]">Text-to-Speech (/v1/audio/speech)</h2>
              <p className="text-xs text-[#71717A] mt-0.5">Live WAV synthesis powered by gemini-3.8-flash-lite-tts</p>
            </div>
            <select
              value={ttsVoice}
              onChange={(e) => setTtsVoice(e.target.value)}
              className="bg-[#09090B] border border-[#27272A] rounded-md px-3 py-1.5 text-xs text-[#F4F4F5]"
            >
              {["Kore", "Puck", "Charon", "Fenrir", "Zephyr"].map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>
          </div>
          <textarea
            rows={3}
            value={ttsText}
            onChange={(e) => setTtsText(e.target.value)}
            required
            className="w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-sm text-[#F4F4F5]"
          />
          <div className="flex items-center justify-between gap-4">
            {ttsAudioUrl ? (
              <audio controls src={ttsAudioUrl} className="h-9 flex-1 max-w-md" />
            ) : (
              <span className="text-xs text-[#71717A]">Audio player appears after generation.</span>
            )}
            <button
              type="submit"
              disabled={ttsBusy}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md cursor-pointer disabled:opacity-50"
            >
              <Volume2 className="w-3.5 h-3.5" />
              {ttsBusy ? "Synthesizing..." : "Generate Speech"}
            </button>
          </div>
        </form>
      )}

      {tab === "stt" && (
        <form onSubmit={handleStt} className="bg-[#111114] border border-[#27272A] rounded-md p-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-[#F4F4F5]">Audio Transcription (/v1/audio/transcriptions)</h2>
            <p className="text-xs text-[#71717A] mt-0.5">Multipart upload streamed to gemini-3.5-transcribe</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="file"
              accept="audio/*"
              onChange={(e) => setSttFile(e.target.files?.[0] ?? null)}
              className="text-xs text-[#A1A1AA] file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border file:border-[#27272A] file:bg-[#18181B] file:text-[#F4F4F5] file:text-xs"
            />
            <button
              type="submit"
              disabled={!sttFile || sttBusy}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md cursor-pointer disabled:opacity-50"
            >
              <Mic className="w-3.5 h-3.5" />
              {sttBusy ? "Transcribing..." : "Transcribe File"}
            </button>
          </div>
          {sttTranscript && (
            <div className="bg-[#09090B] border border-[#27272A] rounded-md p-4 text-sm text-[#F4F4F5] whitespace-pre-wrap">
              {sttTranscript}
            </div>
          )}
        </form>
      )}

      {tab === "embeddings" && (
        <form onSubmit={handleEmbeddings} className="bg-[#111114] border border-[#27272A] rounded-md p-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-[#F4F4F5]">Embeddings Tester (/v1/embeddings)</h2>
            <p className="text-xs text-[#71717A] mt-0.5">Powered by gemini-embedding-2</p>
          </div>
          <textarea
            rows={2}
            value={embedInput}
            onChange={(e) => setEmbedInput(e.target.value)}
            required
            className="w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-sm text-[#F4F4F5]"
          />
          <button
            type="submit"
            disabled={embedBusy}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md cursor-pointer disabled:opacity-50"
          >
            {embedBusy ? "Generating..." : "Generate Vector"}
          </button>
          {embedPreview && (
            <div className="bg-[#09090B] border border-[#27272A] rounded-md p-4 font-mono text-xs space-y-2">
              <div className="text-[#10B981]">{embedPreview.dims} dimensions returned</div>
              <div className="text-[#A1A1AA] break-all">
                [{embedPreview.head.map((n) => n.toFixed(5)).join(", ")}, ...]
              </div>
            </div>
          )}
        </form>
      )}

      {tab === "image" && (
        <form onSubmit={handleGenerateImage} className="bg-[#111114] border border-[#27272A] rounded-md p-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-[#F4F4F5]">Image Proxy (/v1/images/generations)</h2>
            <p className="text-xs text-[#71717A] mt-0.5">
              Proxies directly to any OpenAI-compatible provider configured with an API key in Providers & Keys.
            </p>
          </div>
          <input
            type="text"
            value={imgModel}
            onChange={(e) => setImgModel(e.target.value)}
            placeholder="provider/model"
            className="w-full max-w-sm bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-xs font-mono text-[#F4F4F5]"
          />
          <textarea
            rows={2}
            value={imgPrompt}
            onChange={(e) => setImgPrompt(e.target.value)}
            required
            className="w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-sm text-[#F4F4F5]"
          />
          <button
            type="submit"
            disabled={imgBusy}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md cursor-pointer disabled:opacity-50"
          >
            <ImageIcon className="w-3.5 h-3.5" />
            {imgBusy ? "Requesting..." : "Generate Image"}
          </button>
          {imgError && (
            <div className="bg-[#09090B] border border-[#EF4444]/40 rounded-md p-3 font-mono text-xs text-[#EF4444]">
              {imgError}
            </div>
          )}
          {imgUrl && (
            <img src={imgUrl} alt={imgPrompt} referrerPolicy="no-referrer" className="max-w-md rounded-md border border-[#27272A]" />
          )}
        </form>
      )}
    </div>
  );
}
