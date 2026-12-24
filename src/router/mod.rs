pub mod combo;
pub mod pool;
pub mod retry;

use std::sync::Arc;
use std::time::Instant;
use serde_json::Value;

use crate::adapters::{dispatch_chat, AdapterError, ChatOutput};
use crate::state::{AppState, ComboItem, ComboTarget, HopRecord};

pub struct RoutedChatSuccess {
    pub output: ChatOutput,
    pub provider_id: String,
    pub model_id: String,
    pub strategy: String,
    pub hops: Vec<HopRecord>,
}

pub async fn resolve_target(
    state: &Arc<AppState>,
    requested_model: &str,
) -> Option<(String, Vec<ComboTarget>, Option<ComboItem>)> {
    if let Some(combo) = state.db.get_combo(requested_model).await {
        let targets = combo::order_targets(state, &combo);
        return Some((combo.strategy.clone(), targets, Some(combo)));
    }
    if let Some((provider_id, model_id)) = requested_model.split_once('/') {
        if state.providers.contains_key(provider_id) {
            return Some((
                "direct".to_string(),
                vec![ComboTarget {
                    provider_id: provider_id.to_string(),
                    model_id: model_id.to_string(),
                    excluded: false,
                }],
                None,
            ));
        }
    }
    for entry in state.providers.iter() {
        if entry.config.models.iter().any(|m| m.id == requested_model) {
            return Some((
                "direct".to_string(),
                vec![ComboTarget {
                    provider_id: entry.config.id.clone(),
                    model_id: requested_model.to_string(),
                    excluded: false,
                }],
                None,
            ));
        }
    }
    None
}

pub async fn route_chat(
    state: Arc<AppState>,
    requested_model: &str,
    payload: &Value,
    stream: bool,
) -> Result<RoutedChatSuccess, (AdapterError, Vec<HopRecord>, String)> {
    let (strategy, targets, combo_opt) = resolve_target(&state, requested_model)
        .await
        .ok_or_else(|| {
            (
                AdapterError::new(
                    404,
                    "not_found_error",
                    "model_not_found",
                    format!("Model or combo '{requested_model}' was not found"),
                ),
                Vec::new(),
                "none".to_string(),
            )
        })?;

    let threshold = combo_opt.as_ref().map(|c| c.circuit_threshold).unwrap_or(3);
    let cooldown_sec = combo_opt.as_ref().map(|c| c.circuit_cooldown_sec).unwrap_or(30);

    if strategy == "fastest" && !stream && targets.len() > 1 {
        return combo::race_fastest(state, targets, payload, threshold, cooldown_sec).await;
    }

    let mut hops = Vec::new();
    let mut last_err = AdapterError::new(
        503,
        "api_error",
        "no_healthy_targets",
        "No healthy targets available for this model or combo",
    );

    for target in targets {
        let model_key = format!("{}/{}", target.provider_id, target.model_id);
        if !retry::is_circuit_allowing(&state, &model_key) {
            hops.push(HopRecord {
                target: model_key,
                status: 503,
                latency_ms: 0,
                error: Some("Circuit open".to_string()),
            });
            continue;
        }

        let Some(entry) = state.providers.get(&target.provider_id).map(|e| e.config.clone()) else {
            continue;
        };
        if !entry.enabled {
            continue;
        }

        let key_opt = pool::pick_provider_key(&state, &entry).await;
        let api_key = key_opt
            .as_ref()
            .map(|k| k.secret_key.as_str())
            .unwrap_or("");

        let started = Instant::now();
        let res = dispatch_chat(&state.http_client, &entry, api_key, &target.model_id, payload, stream).await;
        let elapsed = started.elapsed().as_millis() as i64;

        match res {
            Ok(output) => {
                retry::record_success(&state, &model_key, elapsed).await;
                hops.push(HopRecord {
                    target: model_key,
                    status: 200,
                    latency_ms: elapsed,
                    error: None,
                });
                return Ok(RoutedChatSuccess {
                    output,
                    provider_id: target.provider_id,
                    model_id: target.model_id,
                    strategy,
                    hops,
                });
            }
            Err(err) => {
                if let Some(ref key_rec) = key_opt {
                    if !key_rec.id.is_empty() && matches!(err.status, 401 | 403 | 429) {
                        pool::penalize_key(&state.db, &key_rec.id, err.status).await;
                    }
                }
                retry::record_failure(&state, &model_key, err.status, &err.message, threshold, cooldown_sec).await;
                hops.push(HopRecord {
                    target: model_key,
                    status: err.status,
                    latency_ms: elapsed,
                    error: Some(err.message.clone()),
                });
                last_err = err;
            }
        }
    }

    Err((last_err, hops, strategy))
}
