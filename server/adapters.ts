import crypto from "node:crypto";
import type { Response } from "express";
import type { ProviderConfig } from "./types.ts";
import { createScopedGeminiClients, getGeminiClients } from "./geminiClient.ts";
import { normalizeUpstreamErrorPayload } from "./errors.ts";
import { validateExternalUrl } from "./security.ts";

export interface OpenAiMessage {
  role: string;
  content?: string | Array<{ type: string; text?: string; image_url?: { url?: string } }> | null;
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  name?: string;
}

export interface ChatRequestPayload {
  model: string;
  messages: OpenAiMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  response_format?: { type?: string; json_schema?: { schema?: Record<string, unknown> } };
  tools?: Array<{ type: string; function?: { name: string; description?: string; parameters?: Record<string, unknown> } }>;
}

export interface AdapterResult {
  ok: true;
  status: number;
  ttft_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  tool_calls_count: number;
  tool_calls_preview?: string | null;
  json?: Record<string, unknown>;
}

export interface AdapterError {
  ok: false;
  status: number;
  message: string;
  retryableKey: boolean;
  retryableTarget: boolean;
}

function getByPath(obj: unknown, dotPath: string): unknown {
  let curr: unknown = obj;
  for (const segment of dotPath.split(".")) {
    if (!segment) continue;
    if (curr === null || curr === undefined) return undefined;
    if (Array.isArray(curr) && /^\d+$/.test(segment)) {
      curr = curr[Number(segment)];
    } else if (typeof curr === "object") {
      curr = (curr as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return curr;
}

function renderTemplate(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === "string") {
    return value.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? "");
  }
  if (Array.isArray(value)) {
    return value.map((item) => renderTemplate(item, vars));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = renderTemplate(v, vars);
    }
    return out;
  }
  return value;
}

function extractTextFromContent(content: OpenAiMessage["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

function extractDataUri(url: string): { mime_type: string; data: string } | null {
  const m = url.match(/^data:([^;]+);base64,(.+)$/);
  if (!m) return null;
  return { mime_type: m[1] || "image/png", data: m[2] || "" };
}

function writeSseChunk(res: Response, payload: Record<string, unknown>): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function isThinkingGeminiModel(modelId: string): boolean {
  return (
    modelId.startsWith("gemini-helium") ||
    modelId.startsWith("gemini-4-") ||
    modelId.startsWith("gemini-3")
  );
}

function classifyError(status: number, message: string): AdapterError {
  return {
    ok: false,
    status,
    message: message.slice(0, 500),
    retryableKey: status === 401 || status === 403 || status === 429,
    retryableTarget: status === 404 || status === 408 || status === 429 || status >= 500,
  };
}

export async function invokeChatAdapter(params: {
  provider: ProviderConfig;
  modelId: string;
  apiKey: string;
  payload: ChatRequestPayload;
  res?: Response;
  signal: AbortSignal;
}): Promise<AdapterResult | AdapterError> {
  const { provider, modelId, apiKey, payload, res, signal } = params;
  const start = Date.now();

  if (provider.adapter === "gemini") {
    return invokeGeminiChat({ modelId, apiKey, payload, res, signal, start });
  }
  if (provider.adapter === "anthropic") {
    return invokeAnthropicChat({ provider, modelId, apiKey, payload, res, signal, start });
  }
  if (provider.adapter === "json_mapper") {
    return invokeJsonMapperChat({ provider, modelId, apiKey, payload, res, signal, start });
  }
  return invokeOpenAiCompatChat({ provider, modelId, apiKey, payload, res, signal, start });
}

async function invokeGeminiChat(params: {
  modelId: string;
  apiKey: string;
  payload: ChatRequestPayload;
  res?: Response;
  signal: AbortSignal;
  start: number;
}): Promise<AdapterResult | AdapterError> {
  const { modelId, apiKey, payload, res, signal, start } = params;
  const clients =
    apiKey && apiKey !== process.env.GEMINI_API_KEY?.trim()
      ? createScopedGeminiClients(apiKey)
      : getGeminiClients();

  if (!clients) {
    return classifyError(401, "GEMINI_API_KEY is not configured on the server. Add it in Settings > Secrets or add a provider key.");
  }

  const systemParts: string[] = [];
  const inputSteps: Array<Record<string, unknown>> = [];
  const lastContentBlocks: Array<Record<string, unknown>> = [];

  for (const msg of payload.messages ?? []) {
    if (msg.role === "system") {
      systemParts.push(extractTextFromContent(msg.content));
      continue;
    }
    const text = extractTextFromContent(msg.content);
    const contentBlocks: Array<Record<string, unknown>> = [];
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === "text" && block.text) {
          contentBlocks.push({ type: "text", text: block.text });
        } else if (block.type === "image_url" && block.image_url?.url) {
          const parsed = extractDataUri(block.image_url.url);
          if (parsed) {
            contentBlocks.push({ type: "image", mime_type: parsed.mime_type, data: parsed.data });
          }
        }
      }
    } else if (text) {
      contentBlocks.push({ type: "text", text });
    }

    if (msg.role === "tool" && msg.tool_call_id) {
      inputSteps.push({
        type: "function_result",
        call_id: msg.tool_call_id,
        name: msg.name ?? "tool",
        result: text || "{}",
      });
    } else if (msg.role === "assistant") {
      const assistantContent: Array<Record<string, unknown>> = [];
      if (text) assistantContent.push({ type: "text", text });
      inputSteps.push({ type: "model_output", content: assistantContent });
    } else {
      inputSteps.push({ type: "user_input", content: contentBlocks.length ? contentBlocks : [{ type: "text", text: "" }] });
      if (contentBlocks.length) {
        lastContentBlocks.length = 0;
        lastContentBlocks.push(...contentBlocks);
      }
    }
  }

  const singleTurnSimple = payload.messages.filter((m) => m.role !== "system").length === 1;
  const interactionInput = singleTurnSimple
    ? lastContentBlocks.length === 1 && lastContentBlocks[0]?.type === "text"
      ? String(lastContentBlocks[0].text)
      : lastContentBlocks
    : inputSteps;

  const requestBody: Record<string, unknown> = {
    model: modelId,
    input: interactionInput,
    store: false,
  };

  if (systemParts.length > 0) {
    requestBody.system_instruction = systemParts.join("\n\n");
  }

  if (payload.tools && payload.tools.length > 0) {
    const mappedTools = payload.tools
      .filter((t) => t.type === "function" && t.function?.name)
      .map((t) => ({
        type: "function",
        name: t.function!.name,
        description: t.function!.description ?? "",
        parameters: t.function!.parameters ?? { type: "object", properties: {} },
      }));
    if (mappedTools.length > 0) {
      requestBody.tools = mappedTools;
    }
  }

  if (payload.response_format?.type === "json_object") {
    requestBody.response_format = { type: "text", mime_type: "application/json" };
  } else if (payload.response_format?.type === "json_schema" && payload.response_format.json_schema?.schema) {
    requestBody.response_format = {
      type: "text",
      mime_type: "application/json",
      schema: payload.response_format.json_schema.schema,
    };
  }

  // Only pass non-deprecated generation_config parameters for Gemini 3/4/Helium.
  const genConfig: Record<string, unknown> = {};
  if (!isThinkingGeminiModel(modelId) && typeof payload.temperature === "number") {
    genConfig.temperature = payload.temperature;
  }
  if (typeof payload.max_tokens === "number" && payload.max_tokens > 0 && !isThinkingGeminiModel(modelId)) {
    genConfig.max_output_tokens = payload.max_tokens;
  }
  if (Object.keys(genConfig).length > 0) {
    requestBody.generation_config = genConfig;
  }

  try {
    if (payload.stream && res) {
      requestBody.stream = true;
      const stream = await clients.ai.interactions.create(requestBody as never);

      const id = `chatcmpl-${crypto.randomUUID().slice(0, 12)}`;
      const created = Math.floor(Date.now() / 1000);
      let ttftMs: number | null = null;
      let totalChars = 0;
      let toolCallsCount = 0;

      if (!res.headersSent) {
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-FastRouter-Provider", "gemini");
        res.setHeader("X-FastRouter-Model", modelId);
        res.flushHeaders?.();
      }

      for await (const event of stream as unknown as AsyncIterable<Record<string, unknown>>) {
        if (signal.aborted) break;
        const evType = event.event_type;
        if (evType === "step.delta") {
          const delta = event.delta as Record<string, unknown> | undefined;
          if (delta?.type === "text" && typeof delta.text === "string" && delta.text.length > 0) {
            if (ttftMs === null) ttftMs = Date.now() - start;
            totalChars += delta.text.length;
            writeSseChunk(res, {
              id,
              object: "chat.completion.chunk",
              created,
              model: payload.model,
              choices: [
                {
                  index: 0,
                  delta: { content: delta.text },
                  finish_reason: null,
                },
              ],
            });
          } else if (delta?.type === "function_call") {
            toolCallsCount += 1;
          }
        }
      }

      writeSseChunk(res, {
        id,
        object: "chat.completion.chunk",
        created,
        model: payload.model,
        choices: [{ index: 0, delta: {}, finish_reason: toolCallsCount > 0 ? "tool_calls" : "stop" }],
      });
      res.write("data: [DONE]\n\n");
      res.end();

      return {
        ok: true,
        status: 200,
        ttft_ms: ttftMs ?? Date.now() - start,
        prompt_tokens: Math.ceil(JSON.stringify(interactionInput).length / 4),
        completion_tokens: Math.ceil(totalChars / 4),
        tool_calls_count: toolCallsCount,
      };
    }

    const interaction = (await clients.ai.interactions.create(requestBody as never)) as unknown as {
      id?: string;
      output_text?: string;
      steps?: Array<Record<string, unknown>>;
      usage?: { total_input_tokens?: number; total_output_tokens?: number; total_tokens?: number };
    };

    const toolCalls = (interaction.steps ?? [])
      .filter((s) => s.type === "function_call")
      .map((s) => ({
        id: String(s.id ?? `call_${crypto.randomUUID().slice(0, 8)}`),
        type: "function",
        function: {
          name: String(s.name ?? ""),
          arguments: typeof s.arguments === "string" ? s.arguments : JSON.stringify(s.arguments ?? {}),
        },
      }));

    const text = interaction.output_text ?? "";
    const promptTokens = interaction.usage?.total_input_tokens ?? Math.ceil(JSON.stringify(interactionInput).length / 4);
    const completionTokens = interaction.usage?.total_output_tokens ?? Math.ceil(text.length / 4);

    const openAiJson: Record<string, unknown> = {
      id: `chatcmpl-${interaction.id ?? crypto.randomUUID().slice(0, 12)}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: payload.model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: toolCalls.length > 0 && !text ? null : text,
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
      _fastrouter: {
        provider: "gemini",
        model: modelId,
      },
    };

    return {
      ok: true,
      status: 200,
      ttft_ms: Date.now() - start,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      tool_calls_count: toolCalls.length,
      tool_calls_preview: toolCalls.length > 0 ? JSON.stringify(toolCalls).slice(0, 1000) : null,
      json: openAiJson,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const status = rawMsg.includes("429") || rawMsg.includes("RESOURCE_EXHAUSTED")
      ? 429
      : rawMsg.includes("401") || rawMsg.includes("403") || rawMsg.includes("API_KEY_INVALID") || rawMsg.includes("PERMISSION_DENIED")
        ? 401
        : rawMsg.includes("404") || rawMsg.includes("NOT_FOUND")
          ? 404
          : 502;
    return classifyError(status, rawMsg);
  }
}

async function invokeOpenAiCompatChat(params: {
  provider: ProviderConfig;
  modelId: string;
  apiKey: string;
  payload: ChatRequestPayload;
  res?: Response;
  signal: AbortSignal;
  start: number;
}): Promise<AdapterResult | AdapterError> {
  const { provider, modelId, apiKey, payload, res, signal, start } = params;
  if (!apiKey) {
    return classifyError(401, `No API key configured for provider '${provider.id}'. Add a key in Providers & Keys or set ${provider.env_key ?? "its environment variable"}.`);
  }

  let endpoint: string;
  try {
    const base = provider.base_url.replace(/\/+$/, "");
    endpoint = validateExternalUrl(`${base}/chat/completions`).toString();
  } catch (err) {
    return classifyError(400, err instanceof Error ? err.message : "Invalid provider base URL");
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...provider.headers,
  };
  if (provider.auth_header.toLowerCase() === "authorization") {
    headers.Authorization = `Bearer ${apiKey}`;
  } else {
    headers[provider.auth_header] = apiKey;
  }

  const upstreamBody = { ...payload, model: modelId };

  try {
    const upstream = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(upstreamBody),
      signal,
    });

    if (!upstream.ok) {
      const raw = await upstream.text();
      const norm = normalizeUpstreamErrorPayload(upstream.status, raw);
      return classifyError(upstream.status, norm.error.message);
    }

    if (payload.stream && res && upstream.body) {
      if (!res.headersSent) {
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-FastRouter-Provider", provider.id);
        res.setHeader("X-FastRouter-Model", modelId);
        res.flushHeaders?.();
      }
      const reader = upstream.body.getReader();
      let ttftMs: number | null = null;
      let totalBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        if (value && value.length > 0) {
          if (ttftMs === null) ttftMs = Date.now() - start;
          totalBytes += value.length;
          res.write(value);
        }
      }
      res.end();
      return {
        ok: true,
        status: 200,
        ttft_ms: ttftMs ?? Date.now() - start,
        prompt_tokens: 0,
        completion_tokens: Math.ceil(totalBytes / 16),
        tool_calls_count: 0,
      };
    }

    const json = (await upstream.json()) as Record<string, unknown>;
    const usage = (json.usage as Record<string, number> | undefined) ?? {};
    const choices = Array.isArray(json.choices) ? (json.choices as Array<Record<string, unknown>>) : [];
    const firstMsg = (choices[0]?.message as Record<string, unknown> | undefined) ?? {};
    const toolCalls = Array.isArray(firstMsg.tool_calls) ? firstMsg.tool_calls : [];

    return {
      ok: true,
      status: 200,
      ttft_ms: Date.now() - start,
      prompt_tokens: usage.prompt_tokens ?? 0,
      completion_tokens: usage.completion_tokens ?? 0,
      tool_calls_count: toolCalls.length,
      tool_calls_preview: toolCalls.length > 0 ? JSON.stringify(toolCalls).slice(0, 1000) : null,
      json: {
        ...json,
        _fastrouter: { provider: provider.id, model: modelId },
      },
    };
  } catch (err) {
    if (signal.aborted) {
      return classifyError(504, "Request timed out or cancelled");
    }
    return classifyError(502, err instanceof Error ? err.message : String(err));
  }
}

async function invokeAnthropicChat(params: {
  provider: ProviderConfig;
  modelId: string;
  apiKey: string;
  payload: ChatRequestPayload;
  res?: Response;
  signal: AbortSignal;
  start: number;
}): Promise<AdapterResult | AdapterError> {
  const { provider, modelId, apiKey, payload, res, signal, start } = params;
  if (!apiKey) {
    return classifyError(401, `No API key configured for provider '${provider.id}'.`);
  }

  let endpoint: string;
  try {
    endpoint = validateExternalUrl(`${provider.base_url.replace(/\/+$/, "")}/v1/messages`).toString();
  } catch (err) {
    return classifyError(400, err instanceof Error ? err.message : "Invalid provider URL");
  }

  const systemParts: string[] = [];
  const messages: Array<Record<string, unknown>> = [];

  for (const m of payload.messages ?? []) {
    if (m.role === "system") {
      systemParts.push(extractTextFromContent(m.content));
    } else {
      messages.push({
        role: m.role === "assistant" ? "assistant" : "user",
        content: extractTextFromContent(m.content),
      });
    }
  }

  const body: Record<string, unknown> = {
    model: modelId,
    max_tokens: payload.max_tokens ?? 1024,
    stream: Boolean(payload.stream),
    messages,
  };
  if (systemParts.length) body.system = systemParts.join("\n\n");
  if (typeof payload.temperature === "number") body.temperature = payload.temperature;
  if (payload.tools && payload.tools.length > 0) {
    body.tools = payload.tools
      .filter((t) => t.function?.name)
      .map((t) => ({
        name: t.function!.name,
        description: t.function!.description ?? "",
        input_schema: t.function!.parameters ?? { type: "object", properties: {} },
      }));
  }

  try {
    const upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": provider.headers["anthropic-version"] ?? "2023-06-01",
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!upstream.ok) {
      const raw = await upstream.text();
      return classifyError(upstream.status, normalizeUpstreamErrorPayload(upstream.status, raw).error.message);
    }

    if (payload.stream && res && upstream.body) {
      if (!res.headersSent) {
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders?.();
      }
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let ttftMs: number | null = null;
      let chars = 0;
      const id = `chatcmpl-${crypto.randomUUID().slice(0, 12)}`;
      const created = Math.floor(Date.now() / 1000);

      while (true) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === "[DONE]") continue;
          try {
            const ev = JSON.parse(dataStr) as Record<string, unknown>;
            const delta = ev.delta as Record<string, unknown> | undefined;
            if (ev.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string") {
              if (ttftMs === null) ttftMs = Date.now() - start;
              chars += delta.text.length;
              writeSseChunk(res, {
                id,
                object: "chat.completion.chunk",
                created,
                model: payload.model,
                choices: [{ index: 0, delta: { content: delta.text }, finish_reason: null }],
              });
            }
          } catch {
            // ignore non-JSON SSE keepalives
          }
        }
      }
      writeSseChunk(res, {
        id,
        object: "chat.completion.chunk",
        created,
        model: payload.model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      });
      res.write("data: [DONE]\n\n");
      res.end();

      return {
        ok: true,
        status: 200,
        ttft_ms: ttftMs ?? Date.now() - start,
        prompt_tokens: 0,
        completion_tokens: Math.ceil(chars / 4),
        tool_calls_count: 0,
      };
    }

    const respJson = (await upstream.json()) as Record<string, unknown>;
    const blocks = Array.isArray(respJson.content) ? (respJson.content as Array<Record<string, unknown>>) : [];
    const text = blocks.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("");
    const toolCalls = blocks
      .filter((b) => b.type === "tool_use")
      .map((b) => ({
        id: String(b.id ?? `call_${crypto.randomUUID().slice(0, 8)}`),
        type: "function",
        function: {
          name: String(b.name ?? ""),
          arguments: JSON.stringify(b.input ?? {}),
        },
      }));
    const usage = (respJson.usage as Record<string, number> | undefined) ?? {};

    return {
      ok: true,
      status: 200,
      ttft_ms: Date.now() - start,
      prompt_tokens: usage.input_tokens ?? 0,
      completion_tokens: usage.output_tokens ?? 0,
      tool_calls_count: toolCalls.length,
      tool_calls_preview: toolCalls.length > 0 ? JSON.stringify(toolCalls).slice(0, 1000) : null,
      json: {
        id: String(respJson.id ?? `chatcmpl-${crypto.randomUUID().slice(0, 12)}`),
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: payload.model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: toolCalls.length > 0 && !text ? null : text,
              ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
          },
        ],
        usage: {
          prompt_tokens: usage.input_tokens ?? 0,
          completion_tokens: usage.output_tokens ?? 0,
          total_tokens: (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
        },
        _fastrouter: { provider: provider.id, model: modelId },
      },
    };
  } catch (err) {
    return classifyError(502, err instanceof Error ? err.message : String(err));
  }
}

async function invokeJsonMapperChat(params: {
  provider: ProviderConfig;
  modelId: string;
  apiKey: string;
  payload: ChatRequestPayload;
  res?: Response;
  signal: AbortSignal;
  start: number;
}): Promise<AdapterResult | AdapterError> {
  const { provider, modelId, apiKey, payload, signal, start } = params;
  const spec = provider.json_mapper;
  if (!spec) {
    return classifyError(400, `Provider '${provider.id}' uses json_mapper adapter without json_mapper spec.`);
  }

  let endpoint: string;
  try {
    endpoint = validateExternalUrl(`${provider.base_url.replace(/\/+$/, "")}${spec.endpoint}`).toString();
  } catch (err) {
    return classifyError(400, err instanceof Error ? err.message : "Invalid mapped endpoint");
  }

  const lastUserMsg = [...(payload.messages ?? [])].reverse().find((m) => m.role === "user");
  const prompt = lastUserMsg ? extractTextFromContent(lastUserMsg.content) : "";
  const body = renderTemplate(spec.request_template, { model: modelId, prompt });

  const headers: Record<string, string> = { "Content-Type": "application/json", ...provider.headers };
  if (apiKey) {
    headers[provider.auth_header] = provider.auth_header.toLowerCase() === "authorization" ? `Bearer ${apiKey}` : apiKey;
  }

  try {
    const upstream = await fetch(endpoint, {
      method: spec.method,
      headers,
      body: spec.method === "GET" ? undefined : JSON.stringify(body),
      signal,
    });
    const raw = await upstream.json();
    if (!upstream.ok) {
      const errMsg = spec.response_error_path ? String(getByPath(raw, spec.response_error_path) ?? "") : "";
      return classifyError(upstream.status, errMsg || normalizeUpstreamErrorPayload(upstream.status, raw).error.message);
    }

    const mappedText = String(getByPath(raw, spec.response_text_path) ?? "");
    return {
      ok: true,
      status: 200,
      ttft_ms: Date.now() - start,
      prompt_tokens: Math.ceil(prompt.length / 4),
      completion_tokens: Math.ceil(mappedText.length / 4),
      tool_calls_count: 0,
      json: {
        id: `chatcmpl-${crypto.randomUUID().slice(0, 12)}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: payload.model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: mappedText },
            finish_reason: "stop",
          },
        ],
        _fastrouter: { provider: provider.id, model: modelId },
      },
    };
  } catch (err) {
    return classifyError(502, err instanceof Error ? err.message : String(err));
  }
}

export async function invokeGeminiEmbeddings(modelId: string, input: string | string[]) {
  const clients = getGeminiClients();
  if (!clients) throw new Error("GEMINI_API_KEY is not configured on the server.");
  const contents = Array.isArray(input) ? input : [input];
  const result = await clients.ai.models.embedContent({
    model: modelId || "gemini-embedding-2",
    contents,
  });
  const embeddings = result.embeddings ?? [];
  return {
    object: "list",
    model: modelId || "gemini-embedding-2",
    data: embeddings.map((e, i) => ({
      object: "embedding",
      index: i,
      embedding: e.values ?? [],
    })),
    usage: {
      prompt_tokens: contents.reduce((sum, s) => sum + Math.ceil(String(s).length / 4), 0),
      total_tokens: contents.reduce((sum, s) => sum + Math.ceil(String(s).length / 4), 0),
    },
  };
}

export async function invokeGeminiTts(params: { modelId?: string; text: string; voice?: string }): Promise<Buffer> {
  const clients = getGeminiClients();
  if (!clients) throw new Error("GEMINI_API_KEY is not configured on the server.");
  const interaction = await clients.audioAi.interactions.create({
    model: params.modelId || "gemini-3.8-flash-lite-tts",
    input: [
      {
        type: "text",
        text: params.text,
        annotations: [{ type: "speech_metadata", style: "Clear, natural neutral delivery" }],
      },
    ],
    response_format: { type: "audio" },
    generation_config: {
      speech_config: [{ language: "en-US", voice: params.voice || "Kore" }],
    },
    store: false,
  } as never);
  const audio = (interaction as unknown as { output_audio?: { data?: string } }).output_audio;
  if (!audio?.data) throw new Error("No audio payload returned from TTS model.");
  return Buffer.from(audio.data, "base64");
}

export async function invokeGeminiStt(params: { base64Audio: string; mimeType: string }): Promise<string> {
  const clients = getGeminiClients();
  if (!clients) throw new Error("GEMINI_API_KEY is not configured on the server.");
  const interaction = await clients.audioAi.interactions.create({
    model: "gemini-3.5-transcribe",
    input: [
      {
        type: "audio",
        data: params.base64Audio,
        mime_type: params.mimeType || "audio/mp3",
      },
      { type: "text", text: "Transcribe this audio accurately." },
    ],
    store: false,
  } as never);
  return (interaction as unknown as { output_text?: string }).output_text ?? "";
}
