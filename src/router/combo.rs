use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Instant;
use serde_json::Value;
use tokio::task::JoinSet;

use crate::adapters::{dispatch_chat, AdapterError};
use crate::router::{pool, retry, RoutedChatSuccess};
use crate::state::{AppState, ComboItem, ComboTarget, HopRecord};

pub fn order_targets(state: &Arc<AppState>, combo: &ComboItem) -> Vec<ComboTarget> {
    let mut active: Vec<ComboTarget> = combo
        .targets
        .iter()
        .filter(|t| !t.excluded)
        .cloned()
        .collect();

    if active.is_empty() {
        return active;
    }

    match combo.strategy.as_str() {
        "round_robin" => {
            let counter = state
                .round_robin
                .entry(combo.id.clone())
                .or_insert_with(|| std::sync::atomic::AtomicUsize::new(0));
            let idx = counter.fetch_add(1, Ordering::Relaxed) % active.len();
            active.rotate_left(idx);
        }
        "cost_aware" => {
            active.sort_by(|a, b| {
                let ca = model_cost(state, a);
                let cb = model_cost(state, b);
                ca.partial_cmp(&cb).unwrap_or(std::cmp::Ordering::Equal)
            });
        }
        "fastest" => {
            active.sort_by_key(|t| {
                let mk = format!("{}/{}", t.provider_id, t.model_id);
                state
                    .health
                    .get(&mk)
                    .and_then(|h| h.latency_ms)
                    .unwrap_or(i64::MAX)
            });
        }
        _ => {}
    }

    active
}

fn model_cost(state: &Arc<AppState>, target: &ComboTarget) -> f64 {
    state
        .providers
        .get(&target.provider_id)
        .and_then(|p| {
            p.config
                .models
                .iter()
                .find(|m| m.id == target.model_id)
                .map(|m| m.input_cost_per_1m + m.output_cost_per_1m)
        })
        .unwrap_or(999.0)
}

pub async fn race_fastest(
    state: Arc<AppState>,
    targets: Vec<ComboTarget>,
    payload: &Value,
    threshold: u32,
    cooldown_sec: u64,
) -> Result<RoutedChatSuccess, (AdapterError, Vec<HopRecord>, String)> {
    let mut set = JoinSet::new();
    let payload_owned = payload.clone();

    for target in targets {
        let model_key = format!("{}/{}", target.provider_id, target.model_id);
        if !retry::is_circuit_allowing(&state, &model_key) {
            continue;
        }
        let Some(cfg) = state.providers.get(&target.provider_id).map(|e| e.config.clone()) else {
            continue;
        };
        if !cfg.enabled {
            continue;
        }

        let st = state.clone();
        let body = payload_owned.clone();
        set.spawn(async move {
            let key_opt = pool::pick_provider_key(&st, &cfg).await;
            let api_key = key_opt.as_ref().map(|k| k.secret_key.as_str()).unwrap_or("");
            let started = Instant::now();
            let res = dispatch_chat(&st.http_client, &cfg, api_key, &target.model_id, &body, false).await;
            let elapsed = started.elapsed().as_millis() as i64;
            (target, key_opt, res, elapsed)
        });
    }

    let mut hops = Vec::new();
    let mut last_err = AdapterError::new(
        503,
        "api_error",
        "no_healthy_targets",
        "All targets in fastest combo failed or had open circuits",
    );

    while let Some(joined) = set.join_next().await {
        if let Ok((target, key_opt, res, elapsed)) = joined {
            let mk = format!("{}/{}", target.provider_id, target.model_id);
            match res {
                Ok(output) => {
                    set.abort_all();
                    retry::record_success(&state, &mk, elapsed).await;
                    hops.push(HopRecord {
                        target: mk,
                        status: 200,
                        latency_ms: elapsed,
                        error: None,
                    });
                    return Ok(RoutedChatSuccess {
                        output,
                        provider_id: target.provider_id,
                        model_id: target.model_id,
                        strategy: "fastest".to_string(),
                        hops,
                    });
                }
                Err(err) => {
                    if let Some(ref k) = key_opt {
                        if !k.id.is_empty() && matches!(err.status, 401 | 403 | 429) {
                            pool::penalize_key(&state.db, &k.id, err.status).await;
                        }
                    }
                    retry::record_failure(&state, &mk, err.status, &err.message, threshold, cooldown_sec).await;
                    hops.push(HopRecord {
                        target: mk,
                        status: err.status,
                        latency_ms: elapsed,
                        error: Some(err.message.clone()),
                    });
                    last_err = err;
                }
            }
        }
    }

    Err((last_err, hops, "fastest".to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_excluded_targets_in_fallback_order() {
        let combo = ComboItem {
            id: "test".to_string(),
            name: "Test".to_string(),
            description: None,
            strategy: "fallback".to_string(),
            targets: vec![
                ComboTarget {
                    provider_id: "gemini".to_string(),
                    model_id: "gemini-helium".to_string(),
                    excluded: true,
                },
                ComboTarget {
                    provider_id: "groq".to_string(),
                    model_id: "llama-3.1-8b-instant".to_string(),
                    excluded: false,
                },
            ],
            max_retries: 1,
            circuit_threshold: 3,
            circuit_cooldown_sec: 30,
            auto_exclude_dead: true,
            updated_at: 0,
        };
        let filtered: Vec<_> = combo.targets.into_iter().filter(|t| !t.excluded).collect();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].provider_id, "groq");
    }
}
