use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::config::ProviderConfig;
use crate::db::Database;
use crate::state::{now_ms, AppState, ProviderKeyRecord};

pub async fn pick_provider_key(
    state: &Arc<AppState>,
    provider: &ProviderConfig,
) -> Option<ProviderKeyRecord> {
    let now = now_ms();
    if let Ok(all) = state.db.list_provider_keys().await {
        let eligible: Vec<ProviderKeyRecord> = all
            .into_iter()
            .filter(|k| k.provider_id == provider.id)
            .filter(|k| k.cooldown_until.map(|u| u <= now).unwrap_or(true))
            .collect();

        if !eligible.is_empty() {
            let counter = state
                .provider_key_rr
                .entry(provider.id.clone())
                .or_insert_with(|| std::sync::atomic::AtomicUsize::new(0));
            let idx = counter.fetch_add(1, Ordering::Relaxed) % eligible.len();
            return eligible.into_iter().nth(idx);
        }
    }

    if let Some(env_name) = provider.env_key.as_deref() {
        if let Ok(val) = std::env::var(env_name) {
            if !val.trim().is_empty() {
                return Some(ProviderKeyRecord {
                    id: String::new(),
                    provider_id: provider.id.clone(),
                    label: env_name.to_string(),
                    secret_key: val,
                    masked_key: "env".to_string(),
                    priority: 999,
                    status: "active".to_string(),
                    cooldown_until: None,
                    failovers: 0,
                    created_at: 0,
                });
            }
        }
    }

    None
}

pub async fn penalize_key(db: &Database, key_id: &str, status_code: u16) {
    let (status, cooldown_ms) = if status_code == 429 {
        ("rate_limited", 60_000i64)
    } else {
        ("auth_error", 300_000i64)
    };
    let until = now_ms() + cooldown_ms;
    let _ = db
        .update_provider_key_status(key_id, status, Some(until), true)
        .await;
}
