use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use tokio::sync::mpsc;
use tracing::{error, info, warn};

use crate::state::{AppState, ProviderEntry, ReloadEvent};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelCapabilities {
    #[serde(default = "default_true")]
    pub streaming: bool,
    #[serde(default)]
    pub tools: bool,
    #[serde(default)]
    pub vision: bool,
    #[serde(default)]
    pub json_mode: bool,
}

impl Default for ModelCapabilities {
    fn default() -> Self {
        Self {
            streaming: true,
            tools: false,
            vision: false,
            json_mode: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderModelSpec {
    pub id: String,
    #[serde(default = "default_modality")]
    pub modality: String,
    #[serde(default)]
    pub context_window: u64,
    #[serde(default)]
    pub input_cost_per_1m: f64,
    #[serde(default)]
    pub output_cost_per_1m: f64,
    #[serde(default)]
    pub capabilities: ModelCapabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonMapperSpec {
    #[serde(default)]
    pub endpoint: String,
    #[serde(default = "default_post")]
    pub method: String,
    #[serde(default)]
    pub body_template: serde_json::Value,
    #[serde(default)]
    pub response_text_path: String,
    #[serde(default)]
    pub response_image_path: Option<String>,
    #[serde(default)]
    pub response_error_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderConfig {
    pub id: String,
    pub name: String,
    pub adapter: String,
    pub base_url: String,
    #[serde(default = "default_auth_header")]
    pub auth_header: String,
    #[serde(default)]
    pub env_key: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_concurrency")]
    pub max_concurrency: usize,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default)]
    pub models_endpoint: Option<String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub json_mapper: Option<JsonMapperSpec>,
    #[serde(default)]
    pub models: Vec<ProviderModelSpec>,
}

fn default_true() -> bool {
    true
}

fn default_modality() -> String {
    "chat".to_string()
}

fn default_post() -> String {
    "POST".to_string()
}

fn default_auth_header() -> String {
    "Authorization".to_string()
}

fn default_concurrency() -> usize {
    8
}

fn default_timeout_ms() -> u64 {
    60_000
}

pub fn validate_provider_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 64 {
        return Err("Provider id must be 1–64 characters".to_string());
    }
    let valid = id
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_');
    if !valid {
        return Err("Provider id may only contain lowercase letters, digits, '-', and '_'".to_string());
    }
    Ok(())
}

pub fn validate_upstream_url(raw: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("Upstream base_url must start with http:// or https://".to_string());
    }
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or("");
    let host_port = rest.split('/').next().unwrap_or("");
    let host = host_port.split(':').next().unwrap_or("").to_lowercase();
    if host.is_empty() {
        return Err("Upstream base_url must contain a valid hostname".to_string());
    }
    let allow_private = std::env::var("ALLOW_PRIVATE_UPSTREAMS")
        .map(|v| v == "true" || v == "1")
        .unwrap_or(false);
    if !allow_private && is_private_host(&host) {
        return Err(
            "Private or loopback upstream URLs are blocked unless ALLOW_PRIVATE_UPSTREAMS=true"
                .to_string(),
        );
    }
    Ok(())
}

fn is_private_host(host: &str) -> bool {
    if host == "localhost"
        || host == "0.0.0.0"
        || host == "::1"
        || host.ends_with(".local")
        || host == "metadata.google.internal"
    {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
            }
            std::net::IpAddr::V6(v6) => v6.is_loopback() || v6.is_unspecified(),
        };
    }
    false
}

pub fn resolve_provider_file(dir: &Path, id: &str) -> Result<PathBuf, String> {
    validate_provider_id(id)?;
    let filename = format!("{id}.yaml");
    let candidate = Path::new(&filename);
    if candidate.components().count() != 1
        || !matches!(candidate.components().next(), Some(Component::Normal(_)))
    {
        return Err("Invalid provider filename".to_string());
    }
    let resolved = dir.join(candidate);
    if let (Ok(base_canon), Some(parent)) = (dir.canonicalize(), resolved.parent()) {
        if let Ok(parent_canon) = parent.canonicalize() {
            if parent_canon != base_canon {
                return Err("Path traversal blocked".to_string());
            }
        }
    }
    Ok(resolved)
}

pub fn parse_and_validate_yaml(raw_yaml: &str) -> Result<ProviderConfig, String> {
    let config: ProviderConfig = serde_yaml_ng::from_str(raw_yaml)
        .map_err(|e| format!("Invalid YAML syntax: {e}"))?;
    validate_provider_id(&config.id)?;
    validate_upstream_url(&config.base_url)?;
    match config.adapter.as_str() {
        "openai_compat" | "anthropic" | "gemini" | "json_mapper" => {}
        other => return Err(format!("Unsupported adapter '{other}'")),
    }
    if config.name.trim().is_empty() {
        return Err("Provider name must not be empty".to_string());
    }
    if config.max_concurrency == 0 || config.max_concurrency > 512 {
        return Err("max_concurrency must be between 1 and 512".to_string());
    }
    if config.timeout_ms < 500 || config.timeout_ms > 300_000 {
        return Err("timeout_ms must be between 500 and 300000".to_string());
    }
    Ok(config)
}

pub fn load_all_providers(state: &AppState) -> usize {
    let dir = &state.providers_dir;
    if let Err(err) = std::fs::create_dir_all(dir) {
        error!("Failed to ensure providers directory {:?}: {err}", dir);
        return 0;
    }

    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(err) => {
            error!("Failed to read providers directory {:?}: {err}", dir);
            return 0;
        }
    };

    let mut loaded_ids = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
        if ext != "yaml" && ext != "yml" {
            continue;
        }
        if let Ok(raw) = std::fs::read_to_string(&path) {
            match parse_and_validate_yaml(&raw) {
                Ok(config) => {
                    let id = config.id.clone();
                    state.providers.insert(
                        id.clone(),
                        ProviderEntry {
                            config,
                            yaml: raw,
                            loaded_at: crate::state::now_ms(),
                        },
                    );
                    loaded_ids.push(id);
                }
                Err(err) => {
                    warn!("Skipping invalid provider YAML {:?}: {err}", path);
                }
            }
        }
    }

    state.providers.retain(|id, _| loaded_ids.contains(id));
    state.set_last_reload(ReloadEvent {
        id: "all".to_string(),
        action: "reload".to_string(),
        at: crate::state::now_ms(),
    });
    info!("Loaded {} provider definitions from {:?}", loaded_ids.len(), dir);
    loaded_ids.len()
}

pub fn start_provider_watcher(state: Arc<AppState>) -> Option<RecommendedWatcher> {
    let dir = state.providers_dir.clone();
    let (tx, mut rx) = mpsc::channel::<PathBuf>(64);

    let mut watcher = match RecommendedWatcher::new(
        move |res: notify::Result<Event>| {
            if let Ok(event) = res {
                match event.kind {
                    EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_) => {
                        for path in event.paths {
                            let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
                            if ext == "yaml" || ext == "yml" {
                                let _ = tx.blocking_send(path);
                            }
                        }
                    }
                    _ => {}
                }
            }
        },
        notify::Config::default(),
    ) {
        Ok(w) => w,
        Err(err) => {
            warn!("Could not initialize YAML hot-reload watcher: {err}");
            return None;
        }
    };

    if let Err(err) = watcher.watch(&dir, RecursiveMode::NonRecursive) {
        warn!("Could not watch {:?}: {err}", dir);
        return None;
    }

    tokio::spawn(async move {
        while let Some(path) = rx.recv().await {
            if path.exists() {
                if let Ok(raw) = tokio::fs::read_to_string(&path).await {
                    match parse_and_validate_yaml(&raw) {
                        Ok(config) => {
                            let id = config.id.clone();
                            state.providers.insert(
                                id.clone(),
                                ProviderEntry {
                                    config,
                                    yaml: raw,
                                    loaded_at: crate::state::now_ms(),
                                },
                            );
                            state.set_last_reload(ReloadEvent {
                                id: id.clone(),
                                action: "reload".to_string(),
                                at: crate::state::now_ms(),
                            });
                            info!("Hot-reloaded provider '{id}'");
                        }
                        Err(err) => {
                            warn!("Hot-reload rejected invalid YAML {:?}: {err}", path);
                        }
                    }
                }
            } else {
                load_all_providers(&state);
            }
        }
    });

    Some(watcher)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_provider_yaml() {
        let yaml = r#"
id: sample-ai
name: Sample AI
adapter: openai_compat
base_url: https://api.example.com/v1
auth_header: Authorization
env_key: SAMPLE_API_KEY
enabled: true
max_concurrency: 10
timeout_ms: 30000
models:
  - id: sample-chat
    modality: chat
    context_window: 128000
    input_cost_per_1m: 0.1
    output_cost_per_1m: 0.2
"#;
        let parsed = parse_and_validate_yaml(yaml).expect("valid yaml should parse");
        assert_eq!(parsed.id, "sample-ai");
        assert_eq!(parsed.adapter, "openai_compat");
        assert_eq!(parsed.models.len(), 1);
    }

    #[test]
    fn rejects_invalid_provider_ids_and_urls() {
        assert!(validate_provider_id("../evil").is_err());
        assert!(validate_provider_id("BadCaps").is_err());
        assert!(validate_provider_id("ok_provider-1").is_ok());
        assert!(validate_upstream_url("file:///etc/passwd").is_err());
        assert!(validate_upstream_url("https://api.openai.com/v1").is_ok());
    }
}
