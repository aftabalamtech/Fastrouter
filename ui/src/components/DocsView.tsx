import { useState } from "react";
import { Check, Copy } from "lucide-react";

interface DocsViewProps {
  activeUrl: string;
  onNotify: (msg: string, tone?: "ok" | "warn" | "error") => void;
}

type AgentTab = "claude-code" | "opencode" | "codex" | "cursor" | "sdk-node" | "sdk-python" | "n8n";

export function DocsView({ activeUrl, onNotify }: DocsViewProps) {
  const [agentTab, setAgentTab] = useState<AgentTab>("claude-code");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const baseUrl = activeUrl.replace(/\/+$/, "");
  const rootUrl = baseUrl.replace(/\/v1$/, "");

  const copyBlock = (code: string, id: string, label: string) => {
    void navigator.clipboard.writeText(code);
    setCopiedId(id);
    onNotify(`Copied ${label}`, "ok");
    window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
  };

  const renderCode = (code: string, id: string, label: string) => (
    <div className="relative bg-[#09090B] border border-[#27272A] rounded-md overflow-hidden">
      <div className="flex items-center justify-between px-3.5 py-2 border-b border-[#27272A] text-[11px] font-mono text-[#71717A]">
        <span>{label}</span>
        <button
          onClick={() => copyBlock(code, id, label)}
          className="inline-flex items-center gap-1 text-[#A1A1AA] hover:text-[#10B981] transition-colors cursor-pointer"
        >
          {copiedId === id ? <Check className="w-3.5 h-3.5 text-[#10B981]" /> : <Copy className="w-3.5 h-3.5" />}
          {copiedId === id ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="p-4 text-xs font-mono leading-relaxed text-[#E4E4E7] overflow-x-auto">
        {code}
      </pre>
    </div>
  );

  const quickCurl = `curl ${baseUrl}/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer fr-YOUR_VIRTUAL_KEY" \\
  -d '{
    "model": "fast-chat",
    "stream": true,
    "messages": [
      { "role": "user", "content": "Confirm FastRouter is online." }
    ]
  }'`;

  const agentSnippets: Record<AgentTab, { title: string; note: string; code: string; label: string }> = {
    "claude-code": {
      title: "Claude Code",
      label: "shell",
      note: "Point Claude Code at FastRouter using any OpenAI-compatible bridge or Anthropic-compatible combo.",
      code: `export ANTHROPIC_BASE_URL="${rootUrl}"
export ANTHROPIC_AUTH_TOKEN="fr-YOUR_VIRTUAL_KEY"
export OPENAI_BASE_URL="${baseUrl}"
export OPENAI_API_KEY="fr-YOUR_VIRTUAL_KEY"

# Launch Claude Code
claude`,
    },
    opencode: {
      title: "OpenCode",
      label: "opencode.json",
      note: "Register FastRouter as a custom OpenAI-compatible provider inside OpenCode.",
      code: `{
  "provider": {
    "fastrouter": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "FastRouter",
      "options": {
        "baseURL": "${baseUrl}",
        "apiKey": "fr-YOUR_VIRTUAL_KEY"
      },
      "models": {
        "coding-agent": { "name": "FastRouter Coding Agent" },
        "fast-chat": { "name": "FastRouter Fast Chat" }
      }
    }
  }
}`,
    },
    codex: {
      title: "Codex CLI",
      label: "shell",
      note: "Set OPENAI_BASE_URL and OPENAI_API_KEY before invoking codex.",
      code: `export OPENAI_BASE_URL="${baseUrl}"
export OPENAI_API_KEY="fr-YOUR_VIRTUAL_KEY"

codex --model coding-agent "Refactor this module cleanly"`,
    },
    cursor: {
      title: "Cursor / Cline / Continue",
      label: "settings",
      note: "Open Settings → Models → Override OpenAI Base URL and paste the values below.",
      code: `Base URL: ${baseUrl}
API Key:  fr-YOUR_VIRTUAL_KEY
Model:    coding-agent  (or fast-chat / gemini/gemini-helium)`,
    },
    "sdk-node": {
      title: "OpenAI Node.js / TS SDK",
      label: "index.ts",
      note: "Drop-in replacement for the official openai npm package.",
      code: `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "${baseUrl}",
  apiKey: process.env.FASTROUTER_API_KEY ?? "fr-YOUR_VIRTUAL_KEY",
});

const stream = await client.chat.completions.create({
  model: "coding-agent",
  stream: true,
  messages: [{ role: "user", content: "Write a clean healthcheck endpoint." }],
});

for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
}`,
    },
    "sdk-python": {
      title: "OpenAI Python SDK / LangChain",
      label: "main.py",
      note: "Works identically with openai, LangChain ChatOpenAI, LiteLLM, and CrewAI.",
      code: `from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl}",
    api_key="fr-YOUR_VIRTUAL_KEY",
)

resp = client.chat.completions.create(
    model="fast-chat",
    messages=[{"role": "user", "content": "Hello from FastRouter"}],
)
print(resp.choices[0].message.content)`,
    },
    n8n: {
      title: "n8n OpenAI Node",
      label: "credential",
      note: "Create an OpenAI API credential in n8n and override the Base URL field.",
      code: `API Key:  fr-YOUR_VIRTUAL_KEY
Base URL: ${baseUrl}
Model:    fast-chat (or any provider/model listed by GET ${baseUrl}/models)`,
    },
  };

  const currentAgent = agentSnippets[agentTab];

  return (
    <div className="space-y-8 max-w-4xl">
      <div className="flex flex-wrap items-center gap-4 border-b border-[#27272A] pb-6">
        <img
          src="/logo.png"
          alt="FastRouter logo"
          className="w-12 h-12 rounded-xl object-contain bg-white p-1 border border-[#27272A] shrink-0"
        />
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#F4F4F5]">
            FastRouter Documentation
          </h1>
          <p className="mt-0.5 text-xs text-[#A1A1AA]">
            All snippets below dynamically use your active endpoint:{" "}
            <span className="font-mono text-[#10B981]">{baseUrl}</span>
          </p>
        </div>
      </div>

      {/* Quick Start */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold text-[#F4F4F5]">Quick Start</h2>
        <p className="text-xs text-[#A1A1AA] leading-relaxed">
          Create a virtual API key on the <span className="text-[#F4F4F5]">Endpoint</span> page, configure any external provider keys under{" "}
          <span className="text-[#F4F4F5]">Providers & Keys</span> (Gemini uses the server secret automatically), and send standard OpenAI-format requests.
        </p>
        {renderCode(quickCurl, "quick-curl", "bash · streaming chat completion")}
        {renderCode(
          `curl ${baseUrl}/models -H "Authorization: Bearer fr-YOUR_VIRTUAL_KEY"`,
          "list-models",
          "bash · list combos and models"
        )}
      </section>

      {/* AI Coding Agents */}
      <section className="space-y-4">
        <h2 className="text-base font-semibold text-[#F4F4F5]">
          Connecting AI Coding Agents & SDKs
        </h2>
        <div className="flex flex-wrap items-center gap-1 p-1 bg-[#111114] border border-[#27272A] rounded-md">
          {(Object.keys(agentSnippets) as AgentTab[]).map((key) => (
            <button
              key={key}
              onClick={() => setAgentTab(key)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                agentTab === key ? "bg-[#18181B] text-[#F4F4F5]" : "text-[#71717A] hover:text-[#A1A1AA]"
              }`}
            >
              {agentSnippets[key].title}
            </button>
          ))}
        </div>
        <div className="space-y-2.5">
          <p className="text-xs text-[#A1A1AA]">{currentAgent.note}</p>
          {renderCode(currentAgent.code, `agent-${agentTab}`, currentAgent.label)}
        </div>
      </section>

      {/* Supported Endpoints Table */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold text-[#F4F4F5]">Supported Endpoints</h2>
        <div className="bg-[#111114] border border-[#27272A] rounded-md overflow-hidden">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#27272A] text-[#71717A]">
                <th className="py-2.5 px-4 font-medium">Method</th>
                <th className="py-2.5 px-4 font-medium">Path</th>
                <th className="py-2.5 px-4 font-medium">Description</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#27272A]">
              {[
                ["GET", "/v1/models", "List all enabled YAML provider models and virtual combos."],
                ["POST", "/v1/chat/completions", "Chat, SSE streaming, tool calling, vision, JSON mode, and combo routing."],
                ["POST", "/v1/embeddings", "Generate vector embeddings via Gemini or OpenAI-compatible providers."],
                ["POST", "/v1/images/generations", "Proxy image generation to configured OpenAI-compatible providers."],
                ["POST", "/v1/videos/generations", "Submit asynchronous video generation jobs to compatible providers."],
                ["GET", "/v1/videos/:job_id", "Poll status and output metadata for a submitted video job."],
                ["POST", "/v1/audio/speech", "Text-to-speech audio synthesis (WAV via Gemini or zero-copy streamed MP3)."],
                ["POST", "/v1/audio/transcriptions", "Multipart audio file upload for speech-to-text transcription."],
                ["GET", "/health", "Lightweight container health check returning 200 OK JSON."],
              ].map(([method, path, desc]) => (
                <tr key={path} className="hover:bg-[#18181B]/60">
                  <td className="py-2.5 px-4 font-mono text-[#10B981]">{method}</td>
                  <td className="py-2.5 px-4 font-mono text-[#F4F4F5]">{path}</td>
                  <td className="py-2.5 px-4 text-[#A1A1AA]">{desc}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Environment Variables */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold text-[#F4F4F5]">Environment Variables</h2>
        <div className="bg-[#111114] border border-[#27272A] rounded-md overflow-hidden">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#27272A] text-[#71717A]">
                <th className="py-2.5 px-4 font-medium">Variable</th>
                <th className="py-2.5 px-4 font-medium">Default</th>
                <th className="py-2.5 px-4 font-medium">Purpose</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#27272A]">
              {[
                ["PORT", "8080", "Listening port on 0.0.0.0 (automatically provided by Render / Fly / Railway)."],
                ["DATABASE_URL", "sqlite://data/fastrouter.db?mode=rwc", "SQLite (WAL mode) default or PostgreSQL connection string."],
                ["PROVIDERS_DIR", "./providers", "Directory watched live for declarative provider *.yaml definitions."],
                ["ADMIN_PASSWORD", "unset", "Optional password protecting /admin/* routes via Bearer session tokens."],
                ["PUBLIC_BASE_URL", "auto", "Explicit public URL (e.g. https://fastrouter.onrender.com/v1) displayed on Endpoint & Docs."],
                ["GEMINI_API_KEY", "secret", "Server-side Gemini credential for chat, embeddings, TTS, and STT."],
                ["GROQ_API_KEY", "unset", "Optional env fallback key for Groq Cloud provider YAML."],
                ["OPENROUTER_API_KEY", "unset", "Optional env fallback key for OpenRouter provider YAML."],
                ["ANTHROPIC_API_KEY", "unset", "Optional env fallback key for Anthropic provider YAML."],
                ["ALLOW_PRIVATE_UPSTREAMS", "false", "Set true only on trusted self-hosted networks to proxy Ollama / vLLM."],
              ].map(([name, defVal, desc]) => (
                <tr key={name} className="hover:bg-[#18181B]/60">
                  <td className="py-2.5 px-4 font-mono text-[#F4F4F5]">{name}</td>
                  <td className="py-2.5 px-4 font-mono text-[#71717A]">{defVal}</td>
                  <td className="py-2.5 px-4 text-[#A1A1AA]">{desc}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Tunnel & Tailscale Guide */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold text-[#F4F4F5]">Tunnel & Tailscale Setup Guide</h2>
        <p className="text-xs text-[#A1A1AA] leading-relaxed">
          When running FastRouter locally, you can toggle Cloudflare Quick Tunnel or Tailscale Funnel directly from the Endpoint page—or run them manually from a terminal:
        </p>
        {renderCode(
          `# Cloudflare Quick Tunnel (no account required)
cloudflared tunnel --url http://127.0.0.1:8080

# Tailscale Funnel (private HTTPS with public ingress)
tailscale up
tailscale funnel 8080`,
          "tunnel-guide",
          "bash · expose local FastRouter publicly"
        )}
      </section>
    </div>
  );
}
