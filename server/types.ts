import { z } from "zod";

export const ModalitySchema = z.enum(["chat", "image", "video", "tts", "stt", "embeddings"]);
export type Modality = z.infer<typeof ModalitySchema>;

export const AdapterTypeSchema = z.enum(["openai_compat", "anthropic", "gemini", "json_mapper"]);
export type AdapterType = z.infer<typeof AdapterTypeSchema>;

export const RoutingStrategySchema = z.enum(["fallback", "fastest", "round_robin", "cost_aware"]);
export type RoutingStrategy = z.infer<typeof RoutingStrategySchema>;

export const ModelCapabilitiesSchema = z.object({
  streaming: z.boolean().default(false),
  tools: z.boolean().default(false),
  vision: z.boolean().default(false),
  json_mode: z.boolean().default(false),
});

export const ModelSpecSchema = z.object({
  id: z.string().min(1).max(200),
  modality: ModalitySchema.default("chat"),
  context_window: z.number().nonnegative().default(0),
  input_cost_per_1m: z.number().nonnegative().default(0),
  output_cost_per_1m: z.number().nonnegative().default(0),
  capabilities: ModelCapabilitiesSchema.optional(),
});

export const JsonMapperSpecSchema = z.object({
  endpoint: z.string().min(1),
  method: z.enum(["POST", "GET", "PUT"]).default("POST"),
  request_template: z.record(z.string(), z.unknown()),
  response_text_path: z.string().min(1),
  response_error_path: z.string().optional(),
});

export const ProviderConfigSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/, "Provider id must be alphanumeric, '-' or '_'"),
  name: z.string().min(1).max(120),
  adapter: AdapterTypeSchema,
  base_url: z.string().url().refine((u) => u.startsWith("http://") || u.startsWith("https://"), {
    message: "base_url must use http:// or https://",
  }),
  auth_header: z.string().min(1).max(80).default("Authorization"),
  env_key: z.string().max(80).optional(),
  enabled: z.boolean().default(true),
  max_concurrency: z.number().int().min(1).max(128).default(8),
  timeout_ms: z.number().int().min(1000).max(300000).default(45000),
  models_endpoint: z.string().optional(),
  headers: z.record(z.string(), z.string()).default({}),
  models: z.array(ModelSpecSchema).default([]),
  json_mapper: JsonMapperSpecSchema.optional(),
});

export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;
export type ModelSpec = z.infer<typeof ModelSpecSchema>;

export interface ProviderKeyRecord {
  id: string;
  provider_id: string;
  label: string;
  masked_key: string;
  secret_value: string;
  priority: number;
  status: "active" | "rate_limited" | "auth_error";
  cooldown_until: number | null;
  failovers: number;
  created_at: number;
}

export interface ComboTarget {
  provider_id: string;
  model_id: string;
  excluded?: boolean;
}

export const ComboSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/, "Combo id may only contain letters, numbers, '.', '-', '_'"),
  name: z.string().min(1).max(120),
  description: z.string().max(300).optional(),
  strategy: RoutingStrategySchema,
  targets: z.array(
    z.object({
      provider_id: z.string().min(1),
      model_id: z.string().min(1),
      excluded: z.boolean().optional(),
    })
  ).min(1),
  max_retries: z.number().int().min(0).max(10).default(2),
  circuit_threshold: z.number().int().min(1).max(20).default(3),
  circuit_cooldown_sec: z.number().int().min(5).max(3600).default(30),
  auto_exclude_dead: z.boolean().default(true),
});

export interface ComboRecord {
  id: string;
  name: string;
  description?: string;
  strategy: RoutingStrategy;
  targets: ComboTarget[];
  max_retries: number;
  circuit_threshold: number;
  circuit_cooldown_sec: number;
  auto_exclude_dead: boolean;
  updated_at: number;
}

export interface ModelHealthRecord {
  model_key: string;
  provider_id: string;
  model_id: string;
  status: "healthy" | "degraded" | "dead" | "unknown";
  latency_ms: number | null;
  ttft_ms: number | null;
  circuit_state: "closed" | "open" | "half_open";
  consecutive_failures: number;
  opened_at: number | null;
  capabilities: {
    streaming?: boolean;
    tools?: boolean;
    vision?: boolean;
    json_mode?: boolean;
  };
  last_error: string | null;
  last_checked_at: number | null;
}

export interface VirtualKeyRecord {
  id: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  rpm_limit: number;
  allowed_models: string[];
  enabled: boolean;
  usage_count: number;
  created_at: number;
  last_used_at: number | null;
}

export interface RequestLogRecord {
  id: string;
  timestamp: number;
  endpoint: string;
  virtual_key_label: string;
  requested_model: string;
  resolved_provider: string;
  resolved_model: string;
  strategy: string;
  hops: Array<{ target: string; status: number; latency_ms: number; error?: string }>;
  status_code: number;
  ttft_ms: number | null;
  latency_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  error_message: string | null;
  tool_calls_count: number;
  tool_calls_preview?: string | null;
}

export interface VideoJobRecord {
  id: string;
  provider_id: string;
  model_id: string;
  upstream_job_id?: string;
  status: "queued" | "processing" | "completed" | "failed";
  output_url?: string;
  error?: string;
  created_at: number;
  updated_at: number;
}

export interface StoreData {
  admin_password_hash: string | null;
  provider_keys: ProviderKeyRecord[];
  combos: ComboRecord[];
  virtual_keys: VirtualKeyRecord[];
  model_health: Record<string, ModelHealthRecord>;
  request_logs: RequestLogRecord[];
  video_jobs: Record<string, VideoJobRecord>;
  enforce_virtual_keys: boolean;
  manual_public_url: string | null;
}
