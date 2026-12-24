use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::stream::Stream;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio_stream::wrappers::BroadcastStream;

use crate::adapters::{discover_models, AdapterError};
use crate::api::{is_admin_locked, is_session_valid, require_admin};
use crate::config::{load_all_providers, parse_and_validate_yaml, resolve_provider_file};
use crate::router::{pool, route_chat};
use crate::state::{
    constant_time_eq_str, generate_token, mask_secret, now_ms, sha256_hex, AppState, ComboItem,
    ModelHealth, ProviderEntry, ProviderKeyRecord, ReloadEvent, VirtualKeyRecord,
};
use crate::tester::{start_batch_test, TestRunRequest};
use crate::tunnels::normalize_public_url;

pub async fn auth_status(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let (locked, env_managed) = is_admin_locked(&state).await;
    let authenticated = if locked {
        is_session_valid(&state, &headers)
    } else {
        true
    };
    let enforce_virtual_keys = state
        .db
        .get_setting("enforce_virtual_keys")
        .await
        .map(|v| v == "true" || v == "1")
        .unwrap_or(false);

    Json(json!({
        "locked": locked,
        "env_managed": env_managed,
        "authenticated": authenticated,
        "enforce_virtual_keys": enforce_virtual_keys
    }))
}

#[derive(Deserialize)]
pub struct PasswordPayload {
    pub password: String,
}

pub async fn auth_login(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PasswordPayload>,
) -> Response {
    let expected_hash = if let Some(env_pw) = &state.env_admin_password {
        Some(sha256_hex(env_pw))
    } else {
        state.db.get_setting("admin_password_hash").await
    };

    let Some(expected) = expected_hash else {
        return AdapterError::new(400, "invalid_request_error", "not_locked", "Admin lock is not enabled")
            .into_openai_response();
    };

    let provided_hash = sha256_hex(&body.password);
    if !constant_time_eq_str(&expected, &provided_hash) {
        return AdapterError::new(401, "authentication_error", "invalid_password", "Invalid admin password")
            .into_openai_response();
    }

    let token = generate_token("adm_", 24);
    state
        .admin_sessions
        .insert(token.clone(), now_ms() + 12 * 3600 * 1000);
    Json(json!({ "token": token })).into_response()
}

pub async fn auth_logout(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    if let Some(tok) = crate::api::extract_bearer(&headers) {
        state.admin_sessions.remove(&tok);
    }
    Json(json!({ "ok": true }))
}

pub async fn auth_setup(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<PasswordPayload>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    if state.env_admin_password.is_some() {
        return AdapterError::new(
            400,
            "invalid_request_error",
            "env_managed",
            "ADMIN_PASSWORD is managed via environment variable",
        )
        .into_openai_response();
    }
    if body.password.trim().len() < 6 {
        return AdapterError::new(
            400,
            "invalid_request_error",
            "weak_password",
            "Password must be at least 6 characters",
        )
        .into_openai_response();
    }
    let hash = sha256_hex(&body.password);
    if let Err(e) = state.db.set_setting("admin_password_hash", &hash).await {
        return AdapterError::new(500, "api_error", "db_error", e).into_openai_response();
    }
    let token = generate_token("adm_", 24);
    state
        .admin_sessions
        .insert(token.clone(), now_ms() + 12 * 3600 * 1000);
    Json(json!({ "token": token })).into_response()
}

pub async fn auth_disable(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    if state.env_admin_password.is_some() {
        return AdapterError::new(
            400,
            "invalid_request_error",
            "env_managed",
            "Unset ADMIN_PASSWORD env var to disable admin lock",
        )
        .into_openai_response();
    }
    let _ = state.db.delete_setting("admin_password_hash").await;
    state.admin_sessions.clear();
    Json(json!({ "ok": true })).into_response()
}

pub async fn get_endpoint(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let local_url = format!("http://127.0.0.1:{}/v1", state.port);
    let env_public_url = std::env::var("PUBLIC_BASE_URL")
        .ok()
        .and_then(|s| normalize_public_url(&s).ok())
        .filter(|s| !s.is_empty());
    let manual_public_url = state
        .db
        .get_setting("manual_public_url")
        .await
        .filter(|s| !s.is_empty());

    let (tunnel, tailscale) = state.tunnels.snapshot().await;
    let active_url = tunnel
        .url
        .clone()
        .or_else(|| tailscale.url.clone())
        .or_else(|| manual_public_url.clone())
        .or_else(|| env_public_url.clone())
        .unwrap_or_else(|| local_url.clone());

    let reachability = if active_url == local_url {
        "local"
    } else {
        "public"
    };

    Json(json!({
        "port": state.port,
        "local_url": local_url,
        "env_public_url": env_public_url,
        "manual_public_url": manual_public_url,
        "active_url": active_url,
        "reachability": reachability,
        "tunnel": tunnel,
        "tailscale": tailscale
    }))
    .into_response()
}

pub async fn tunnel_enable(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    match state.tunnels.enable_tunnel().await {
        Ok(status) => Json(json!({ "tunnel": status })).into_response(),
        Err(msg) => AdapterError::new(400, "invalid_request_error", "tunnel_unavailable", msg)
            .into_openai_response(),
    }
}

pub async fn tunnel_disable(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let _ = state.tunnels.disable_tunnel().await;
    Json(json!({ "ok": true })).into_response()
}

pub async fn tailscale_enable(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    match state.tunnels.enable_tailscale().await {
        Ok(status) => Json(json!({ "tailscale": status })).into_response(),
        Err(msg) => AdapterError::new(400, "invalid_request_error", "tailscale_unavailable", msg)
            .into_openai_response(),
    }
}

pub async fn tailscale_disable(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let _ = state.tunnels.disable_tailscale().await;
    Json(json!({ "ok": true })).into_response()
}

#[derive(Deserialize)]
pub struct ManualUrlPayload {
    pub url: String,
}

pub async fn set_manual_url(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<ManualUrlPayload>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    match normalize_public_url(&body.url) {
        Ok(normalized) if normalized.is_empty() => {
            let _ = state.db.delete_setting("manual_public_url").await;
            Json(json!({ "manual_public_url": Value::Null })).into_response()
        }
        Ok(normalized) => {
            let _ = state.db.set_setting("manual_public_url", &normalized).await;
            Json(json!({ "manual_public_url": normalized })).into_response()
        }
        Err(msg) => AdapterError::new(400, "invalid_request_error", "invalid_url", msg)
            .into_openai_response(),
    }
}

pub async fn get_metrics(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }

    let logs = state
        .recent_logs
        .lock()
        .map(|g| g.iter().cloned().collect::<Vec<_>>())
        .unwrap_or_default();

    let total_req = state.total_requests.load(Ordering::Relaxed);
    let now = now_ms();
    let window_60s: Vec<_> = logs.iter().filter(|l| now - l.timestamp <= 60_000).collect();
    let rps = (window_60s.len() as f64) / 60.0;
    let avg_latency = if logs.is_empty() {
        0.0
    } else {
        logs.iter().map(|l| l.latency_ms as f64).sum::<f64>() / (logs.len() as f64)
    };
    let err_count = logs.iter().filter(|l| l.status_code >= 400).count();
    let error_rate_pct = if logs.is_empty() {
        0.0
    } else {
        (err_count as f64 / logs.len() as f64) * 100.0
    };

    let mut healthy = 0usize;
    let mut degraded = 0usize;
    let mut dead = 0usize;
    let mut unknown = 0usize;
    let mut total_models = 0usize;
    for entry in state.providers.iter() {
        for m in &entry.config.models {
            total_models += 1;
            let mk = format!("{}/{}", entry.config.id, m.id);
            match state.health.get(&mk).map(|h| h.status.as_str()) {
                Some("healthy") => healthy += 1,
                Some("degraded") => degraded += 1,
                Some("dead") => dead += 1,
                _ => unknown += 1,
            }
        }
    }

    let combos_count = state.db.list_combos().await.map(|c| c.len()).unwrap_or(0);
    let rss_mb = state.rss_mb();
    let gemini_configured = std::env::var("GEMINI_API_KEY")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);

    let timeline = vec![json!({
        "time": "now",
        "requests": window_60s.len(),
        "errors": window_60s.iter().filter(|l| l.status_code >= 400).count(),
        "avg_latency": avg_latency.round()
    })];

    Json(json!({
        "rps": (rps * 100.0).round() / 100.0,
        "avg_latency_ms": avg_latency.round(),
        "error_rate_pct": (error_rate_pct * 10.0).round() / 10.0,
        "total_requests": total_req,
        "active_combos": combos_count,
        "providers_count": state.providers.len(),
        "total_models": total_models,
        "model_counts": {
            "healthy": healthy,
            "degraded": degraded,
            "dead": dead,
            "unknown": unknown
        },
        "rss_mb": (rss_mb * 10.0).round() / 10.0,
        "heap_mb": (rss_mb * 0.4 * 10.0).round() / 10.0,
        "uptime_sec": state.uptime_sec(),
        "gemini_configured": gemini_configured,
        "last_reload": state.get_last_reload(),
        "timeline": timeline
    }))
    .into_response()
}

pub async fn list_providers(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let all_keys = state.db.list_provider_keys().await.unwrap_or_default();
    let mut items: Vec<Value> = state
        .providers
        .iter()
        .map(|e| {
            let pid = &e.config.id;
            let keys_count = all_keys.iter().filter(|k| &k.provider_id == pid).count();
            let env_configured = e
                .config
                .env_key
                .as_deref()
                .and_then(|name| std::env::var(name).ok())
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false);
            json!({
                "config": e.config,
                "yaml": e.yaml,
                "loaded_at": e.loaded_at,
                "keys_count": keys_count,
                "env_configured": env_configured
            })
        })
        .collect();
    items.sort_by(|a, b| {
        let ia = a.pointer("/config/id").and_then(|v| v.as_str()).unwrap_or("");
        let ib = b.pointer("/config/id").and_then(|v| v.as_str()).unwrap_or("");
        ia.cmp(ib)
    });
    Json(json!({ "providers": items })).into_response()
}

#[derive(Deserialize)]
pub struct SaveProviderPayload {
    pub yaml: String,
}

pub async fn save_provider(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<SaveProviderPayload>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let config = match parse_and_validate_yaml(&body.yaml) {
        Ok(c) => c,
        Err(msg) => {
            return AdapterError::new(400, "invalid_request_error", "invalid_yaml", msg)
                .into_openai_response();
        }
    };
    let path = match resolve_provider_file(&state.providers_dir, &config.id) {
        Ok(p) => p,
        Err(msg) => {
            return AdapterError::new(400, "invalid_request_error", "invalid_path", msg)
                .into_openai_response();
        }
    };
    if let Err(e) = tokio::fs::write(&path, &body.yaml).await {
        return AdapterError::new(500, "api_error", "write_failed", e.to_string())
            .into_openai_response();
    }
    let id = config.id.clone();
    state.providers.insert(
        id.clone(),
        ProviderEntry {
            config: config.clone(),
            yaml: body.yaml,
            loaded_at: now_ms(),
        },
    );
    state.set_last_reload(ReloadEvent {
        id: id.clone(),
        action: "save".to_string(),
        at: now_ms(),
    });
    Json(json!({ "provider": config })).into_response()
}

pub async fn delete_provider(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let path = match resolve_provider_file(&state.providers_dir, &id) {
        Ok(p) => p,
        Err(msg) => {
            return AdapterError::new(400, "invalid_request_error", "invalid_id", msg)
                .into_openai_response();
        }
    };
    let _ = tokio::fs::remove_file(&path).await;
    state.providers.remove(&id);
    load_all_providers(&state);
    Json(json!({ "ok": true })).into_response()
}

pub async fn discover_provider_models(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let Some(cfg) = state.providers.get(&id).map(|e| e.config.clone()) else {
        return AdapterError::new(404, "not_found_error", "provider_not_found", "Provider not found")
            .into_openai_response();
    };
    let api_key = pool::pick_provider_key(&state, &cfg)
        .await
        .map(|k| k.secret_key)
        .unwrap_or_default();

    match discover_models(&state.http_client, &cfg, &api_key).await {
        Ok(models) => Json(json!({ "count": models.len(), "models": models })).into_response(),
        Err(err) => err.into_openai_response(),
    }
}

pub async fn list_provider_keys(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let keys: Vec<_> = state
        .db
        .list_provider_keys()
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|k| k.to_masked())
        .collect();
    Json(json!({ "keys": keys })).into_response()
}

#[derive(Deserialize)]
pub struct AddProviderKeyPayload {
    pub provider_id: String,
    pub label: String,
    pub secret_key: String,
    #[serde(default)]
    pub priority: i64,
}

pub async fn add_provider_key(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<AddProviderKeyPayload>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    if body.secret_key.trim().is_empty() {
        return AdapterError::new(400, "invalid_request_error", "empty_key", "API key cannot be empty")
            .into_openai_response();
    }
    let rec = ProviderKeyRecord {
        id: format!("pk-{}", uuid::Uuid::new_v4().simple()),
        provider_id: body.provider_id.trim().to_string(),
        label: if body.label.trim().is_empty() {
            "Key".to_string()
        } else {
            body.label.trim().to_string()
        },
        masked_key: mask_secret(&body.secret_key),
        secret_key: body.secret_key.trim().to_string(),
        priority: body.priority,
        status: "active".to_string(),
        cooldown_until: None,
        failovers: 0,
        created_at: now_ms(),
    };
    if let Err(e) = state.db.insert_provider_key(&rec).await {
        return AdapterError::new(500, "api_error", "db_error", e).into_openai_response();
    }
    Json(json!({ "key": rec.to_masked() })).into_response()
}

pub async fn delete_provider_key(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let _ = state.db.delete_provider_key(&id).await;
    Json(json!({ "ok": true })).into_response()
}

pub async fn reset_provider_key(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let _ = state.db.update_provider_key_status(&id, "active", None, false).await;
    Json(json!({ "ok": true })).into_response()
}

pub async fn list_models_admin(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let all_keys = state.db.list_provider_keys().await.unwrap_or_default();
    let mut models = Vec::new();
    for entry in state.providers.iter() {
        let cfg = &entry.config;
        let has_pool = all_keys.iter().any(|k| k.provider_id == cfg.id);
        let has_env = cfg
            .env_key
            .as_deref()
            .and_then(|n| std::env::var(n).ok())
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false);
        let has_key = has_pool || has_env;

        for m in &cfg.models {
            let model_key = format!("{}/{}", cfg.id, m.id);
            let h = state
                .health
                .get(&model_key)
                .map(|r| r.clone())
                .unwrap_or_else(|| ModelHealth::new(model_key.clone()));
            models.push(json!({
                "model_key": model_key,
                "provider_id": cfg.id,
                "provider_name": cfg.name,
                "adapter": cfg.adapter,
                "enabled": cfg.enabled,
                "id": m.id,
                "modality": m.modality,
                "context_window": m.context_window,
                "input_cost_per_1m": m.input_cost_per_1m,
                "output_cost_per_1m": m.output_cost_per_1m,
                "capabilities": m.capabilities,
                "has_key": has_key,
                "status": h.status.as_str(),
                "latency_ms": h.latency_ms,
                "ttft_ms": h.ttft_ms,
                "circuit_state": h.circuit_state.as_str(),
                "consecutive_failures": h.consecutive_failures,
                "last_error": h.last_error,
                "last_checked_at": h.last_checked_at
            }));
        }
    }
    Json(json!({ "models": models })).into_response()
}

#[derive(Deserialize)]
pub struct ResetCircuitPayload {
    pub model_key: String,
}

pub async fn reset_model_circuit(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<ResetCircuitPayload>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let fresh = ModelHealth::new(body.model_key.clone());
    state.health.insert(body.model_key, fresh.clone());
    state.db.upsert_model_health(&fresh).await;
    Json(json!({ "ok": true })).into_response()
}

pub async fn list_combos(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let combos = state.db.list_combos().await.unwrap_or_default();
    Json(json!({ "combos": combos })).into_response()
}

pub async fn save_combo(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(mut combo): Json<ComboItem>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    if combo.id.trim().is_empty() {
        return AdapterError::new(400, "invalid_request_error", "empty_id", "Combo id is required")
            .into_openai_response();
    }
    combo.updated_at = now_ms();
    if let Err(e) = state.db.upsert_combo(&combo).await {
        return AdapterError::new(500, "api_error", "db_error", e).into_openai_response();
    }
    Json(json!({ "combo": combo })).into_response()
}

pub async fn delete_combo(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let _ = state.db.delete_combo(&id).await;
    Json(json!({ "ok": true })).into_response()
}

pub async fn test_combo(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let probe = json!({
        "model": id,
        "max_tokens": 16,
        "messages": [{ "role": "user", "content": "Reply briefly with OK." }]
    });
    match route_chat(state, &id, &probe, false).await {
        Ok(success) => {
            if let crate::adapters::ChatOutput::Json(mut val) = success.output {
                if let Some(obj) = val.as_object_mut() {
                    obj.insert(
                        "_fastrouter".to_string(),
                        json!({
                            "provider": success.provider_id,
                            "model": success.model_id
                        }),
                    );
                    obj.insert("_fastrouter_hops".to_string(), json!(success.hops));
                }
                Json(val).into_response()
            } else {
                Json(json!({ "ok": true })).into_response()
            }
        }
        Err((err, _, _)) => err.into_openai_response(),
    }
}

#[derive(Deserialize)]
pub struct RunTestBody {
    pub models: Vec<String>,
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default = "default_global_conc")]
    pub global_concurrency: usize,
    #[serde(default = "default_test_timeout")]
    pub timeout_ms: u64,
    #[serde(default)]
    pub auto_exclude_dead: bool,
}

fn default_mode() -> String {
    "quick_ping".to_string()
}
fn default_global_conc() -> usize {
    24
}
fn default_test_timeout() -> u64 {
    12_000
}

pub async fn run_tests(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<RunTestBody>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let (job_id, total) = start_batch_test(
        state,
        TestRunRequest {
            models: body.models,
            mode: body.mode,
            global_concurrency: body.global_concurrency,
            timeout_ms: body.timeout_ms,
            auto_exclude_dead: body.auto_exclude_dead,
        },
    );
    Json(json!({ "job_id": job_id, "total": total })).into_response()
}

pub async fn stream_test(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(job_id): Path<String>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let Some(rx) = state.active_tests.get(&job_id).map(|j| j.tx.subscribe()) else {
        return AdapterError::new(404, "not_found_error", "job_not_found", "Test job not found or finished")
            .into_openai_response();
    };
    let stream: impl Stream<Item = Result<Event, Infallible>> = BroadcastStream::new(rx)
        .filter_map(|item| async move {
            item.ok().and_then(|ev| {
                serde_json::to_string(&ev)
                    .ok()
                    .map(|data| Ok(Event::default().data(data)))
            })
        });
    Sse::new(stream).keep_alive(KeepAlive::default()).into_response()
}

pub async fn cancel_test(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(job_id): Path<String>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    if let Some(job) = state.active_tests.get(&job_id) {
        job.cancelled.store(true, Ordering::Relaxed);
    }
    Json(json!({ "ok": true })).into_response()
}

#[derive(Deserialize)]
pub struct LogsQuery {
    #[serde(default = "default_logs_limit")]
    pub limit: i64,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub search: String,
}

fn default_logs_limit() -> i64 {
    100
}

pub async fn list_logs(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<LogsQuery>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let search_lc = q.search.trim().to_lowercase();
    let logs: Vec<_> = state
        .db
        .list_logs(q.limit)
        .await
        .into_iter()
        .filter(|l| match q.status.as_str() {
            "ok" | "2xx" => l.status_code < 400,
            "error" | "err" => l.status_code >= 400,
            _ => true,
        })
        .filter(|l| {
            search_lc.is_empty()
                || l.requested_model.to_lowercase().contains(&search_lc)
                || l.resolved_model.to_lowercase().contains(&search_lc)
                || l.resolved_provider.to_lowercase().contains(&search_lc)
        })
        .collect();
    Json(json!({ "logs": logs })).into_response()
}

pub async fn clear_logs(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let _ = state.db.clear_logs().await;
    if let Ok(mut g) = state.recent_logs.lock() {
        g.clear();
    }
    Json(json!({ "ok": true })).into_response()
}

pub async fn stream_logs(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let rx = state.log_broadcast.subscribe();
    let stream: impl Stream<Item = Result<Event, Infallible>> = BroadcastStream::new(rx)
        .filter_map(|item| async move {
            item.ok().and_then(|ev| {
                serde_json::to_string(&ev)
                    .ok()
                    .map(|data| Ok(Event::default().data(data)))
            })
        });
    Sse::new(stream).keep_alive(KeepAlive::default()).into_response()
}

pub async fn list_virtual_keys(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let keys: Vec<_> = state
        .db
        .list_virtual_keys()
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|k| k.to_public())
        .collect();
    let enforce = state
        .db
        .get_setting("enforce_virtual_keys")
        .await
        .map(|v| v == "true" || v == "1")
        .unwrap_or(false);
    Json(json!({ "keys": keys, "enforce_virtual_keys": enforce })).into_response()
}

#[derive(Deserialize)]
pub struct CreateVirtualKeyPayload {
    pub name: String,
    #[serde(default = "default_rpm")]
    pub rpm_limit: i64,
    #[serde(default)]
    pub allowed_models: Vec<String>,
}

fn default_rpm() -> i64 {
    60
}

pub async fn create_virtual_key(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<CreateVirtualKeyPayload>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let plaintext = generate_token("fr-", 20);
    let prefix: String = plaintext.chars().take(10).collect();
    let rec = VirtualKeyRecord {
        id: format!("vk-{}", uuid::Uuid::new_v4().simple()),
        name: if body.name.trim().is_empty() {
            "Agent Key".to_string()
        } else {
            body.name.trim().to_string()
        },
        key_prefix: format!("{prefix}..."),
        key_hash: sha256_hex(&plaintext),
        rpm_limit: body.rpm_limit.max(0),
        allowed_models: body.allowed_models,
        enabled: true,
        usage_count: 0,
        created_at: now_ms(),
        last_used_at: None,
    };
    if let Err(e) = state.db.upsert_virtual_key(&rec).await {
        return AdapterError::new(500, "api_error", "db_error", e).into_openai_response();
    }
    Json(json!({ "key": rec.to_public(), "plaintext_key": plaintext })).into_response()
}

#[derive(Deserialize)]
pub struct PatchVirtualKeyPayload {
    pub enabled: Option<bool>,
    pub name: Option<String>,
    pub rpm_limit: Option<i64>,
}

pub async fn patch_virtual_key(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<PatchVirtualKeyPayload>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let mut keys = state.db.list_virtual_keys().await.unwrap_or_default();
    let Some(mut rec) = keys.drain(..).find(|k| k.id == id) else {
        return AdapterError::new(404, "not_found_error", "key_not_found", "Virtual key not found")
            .into_openai_response();
    };
    if let Some(enabled) = body.enabled {
        rec.enabled = enabled;
    }
    if let Some(name) = body.name {
        rec.name = name;
    }
    if let Some(rpm) = body.rpm_limit {
        rec.rpm_limit = rpm.max(0);
    }
    let _ = state.db.upsert_virtual_key(&rec).await;
    Json(json!({ "key": rec.to_public() })).into_response()
}

pub async fn regenerate_virtual_key(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let mut keys = state.db.list_virtual_keys().await.unwrap_or_default();
    let Some(mut rec) = keys.drain(..).find(|k| k.id == id) else {
        return AdapterError::new(404, "not_found_error", "key_not_found", "Virtual key not found")
            .into_openai_response();
    };
    let plaintext = generate_token("fr-", 20);
    let prefix: String = plaintext.chars().take(10).collect();
    rec.key_prefix = format!("{prefix}...");
    rec.key_hash = sha256_hex(&plaintext);
    let _ = state.db.upsert_virtual_key(&rec).await;
    Json(json!({ "key": rec.to_public(), "plaintext_key": plaintext })).into_response()
}

pub async fn delete_virtual_key(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let _ = state.db.delete_virtual_key(&id).await;
    Json(json!({ "ok": true })).into_response()
}

#[derive(Deserialize)]
pub struct EnforcePayload {
    pub enforce: bool,
}

pub async fn set_virtual_key_enforcement(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<EnforcePayload>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers).await {
        return err.into_openai_response();
    }
    let val = if body.enforce { "true" } else { "false" };
    let _ = state.db.set_setting("enforce_virtual_keys", val).await;
    Json(json!({ "enforce_virtual_keys": body.enforce })).into_response()
}
