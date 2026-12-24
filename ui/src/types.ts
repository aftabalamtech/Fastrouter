export type NavSection =
  | "endpoint"
  | "dashboard"
  | "providers"
  | "models"
  | "combos"
  | "playground"
  | "logs"
  | "docs";

export interface AuthStatus {
  locked: boolean;
  env_managed: boolean;
  authenticated: boolean;
  enforce_virtual_keys: boolean;
}

export interface MetricsResponse {
  rps: number;
  avg_latency_ms: number;
  error_rate_pct: number;
  total_requests: number;
  active_combos: number;
  providers_count: number;
  total_models: number;
  model_counts: {
    healthy: number;
    degraded: number;
    dead: number;
    unknown: number;
  };
  rss_mb: number;
  heap_mb: number;
  uptime_sec: number;
  gemini_configured: boolean;
  last_reload: { id: string; action: string; at: number } | null;
  timeline: Array<{
    time: string;
    requests: number;
    errors: number;
    avg_latency: number;
  }>;
}

export interface ProviderModelSpec {
  id: string;
  modality: "chat" | "image" | "video" | "tts" | "stt" | "embeddings";
  context_window: number;
  input_cost_per_1m: number;
  output_cost_per_1m: number;
  capabilities?: {
    streaming: boolean;
    tools: boolean;
    vision: boolean;
    json_mode: boolean;
  };
}

export interface ProviderItem {
  config: {
    id: string;
    name: string;
    adapter: "openai_compat" | "anthropic" | "gemini" | "json_mapper";
    base_url: string;
    auth_header: string;
    env_key?: string;
    enabled: boolean;
    max_concurrency: number;
    timeout_ms: number;
    models: ProviderModelSpec[];
  };
  yaml: string;
  loaded_at: number;
  keys_count: number;
  env_configured: boolean;
}

export interface MaskedProviderKey {
  id: string;
  provider_id: string;
  label: string;
  masked_key: string;
  priority: number;
  status: "active" | "rate_limited" | "auth_error";
  cooldown_until: number | null;
  failovers: number;
  created_at: number;
}

export interface CatalogModel {
  model_key: string;
  provider_id: string;
  provider_name: string;
  adapter: string;
  enabled: boolean;
  id: string;
  modality: string;
  context_window: number;
  input_cost_per_1m: number;
  output_cost_per_1m: number;
  capabilities: {
    streaming: boolean;
    tools: boolean;
    vision: boolean;
    json_mode: boolean;
  };
  has_key: boolean;
  status: "healthy" | "degraded" | "dead" | "unknown";
  latency_ms: number | null;
  ttft_ms: number | null;
  circuit_state: "closed" | "open" | "half_open";
  consecutive_failures: number;
  last_error: string | null;
  last_checked_at: number | null;
}

export interface ComboTarget {
  provider_id: string;
  model_id: string;
  excluded?: boolean;
}

export interface ComboItem {
  id: string;
  name: string;
  description?: string;
  strategy: "fallback" | "fastest" | "round_robin" | "cost_aware";
  targets: ComboTarget[];
  max_retries: number;
  circuit_threshold: number;
  circuit_cooldown_sec: number;
  auto_exclude_dead: boolean;
  updated_at: number;
}

export interface RequestLogItem {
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

export interface VirtualKeyItem {
  id: string;
  name: string;
  key_prefix: string;
  rpm_limit: number;
  allowed_models: string[];
  enabled: boolean;
  usage_count: number;
  created_at: number;
  last_used_at: number | null;
}

export interface ExposureStatus {
  state: "off" | "starting" | "active" | "error";
  installed: boolean;
  logged_in?: boolean;
  url: string | null;
  error: string | null;
  install_hint: string;
}

export interface EndpointStatusResponse {
  port: number;
  local_url: string;
  env_public_url: string | null;
  manual_public_url: string | null;
  active_url: string;
  reachability: "local" | "public";
  tunnel: ExposureStatus;
  tailscale: ExposureStatus;
}
