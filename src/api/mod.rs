pub mod admin;
pub mod v1;

use axum::http::HeaderMap;
use std::sync::Arc;

use crate::adapters::AdapterError;
use crate::state::{constant_time_eq_str, now_ms, sha256_hex, AppState, RateBucket};

pub fn extract_bearer(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(axum::http::header::AUTHORIZATION)?.to_str().ok()?;
    let trimmed = raw.trim();
    if let Some(tok) = trimmed.strip_prefix("Bearer ").or_else(|| trimmed.strip_prefix("bearer ")) {
        let t = tok.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    None
}

pub async fn is_admin_locked(state: &Arc<AppState>) -> (bool, bool) {
    if state.env_admin_password.is_some() {
        return (true, true);
    }
    let has_db_hash = state.db.get_setting("admin_password_hash").await.is_some();
    (has_db_hash, false)
}

pub fn is_session_valid(state: &Arc<AppState>, headers: &HeaderMap) -> bool {
    let Some(token) = extract_bearer(headers) else {
        return false;
    };
    if let Some(exp) = state.admin_sessions.get(&token) {
        if *exp > now_ms() {
            return true;
        }
        drop(exp);
        state.admin_sessions.remove(&token);
    }
    false
}

pub async fn require_admin(state: &Arc<AppState>, headers: &HeaderMap) -> Result<(), AdapterError> {
    let (locked, _) = is_admin_locked(state).await;
    if !locked {
        return Ok(());
    }
    if is_session_valid(state, headers) {
        return Ok(());
    }
    Err(AdapterError::new(
        401,
        "authentication_error",
        "admin_auth_required",
        "Admin session required. Sign in with your admin password.",
    ))
}

pub async fn check_virtual_key(
    state: &Arc<AppState>,
    headers: &HeaderMap,
    requested_model: &str,
) -> Result<String, AdapterError> {
    let enforce = state
        .db
        .get_setting("enforce_virtual_keys")
        .await
        .map(|v| v == "true" || v == "1")
        .unwrap_or(false);

    let token_opt = extract_bearer(headers);
    if token_opt.is_none() {
        if enforce {
            return Err(AdapterError::new(
                401,
                "authentication_error",
                "missing_api_key",
                "Missing Authorization: Bearer fr-... virtual API key",
            ));
        }
        return Ok("anonymous".to_string());
    }

    let token = token_opt.unwrap();
    if !token.starts_with("fr-") {
        if enforce {
            return Err(AdapterError::new(
                401,
                "authentication_error",
                "invalid_api_key",
                "Invalid virtual API key format",
            ));
        }
        return Ok("anonymous".to_string());
    }

    let hash = sha256_hex(&token);
    let keys = state.db.list_virtual_keys().await.unwrap_or_default();
    let matched = keys.into_iter().find(|k| constant_time_eq_str(&k.key_hash, &hash));
    let Some(vk) = matched else {
        return Err(AdapterError::new(
            401,
            "authentication_error",
            "invalid_api_key",
            "Virtual API key not recognized",
        ));
    };
    if !vk.enabled {
        return Err(AdapterError::new(
            403,
            "permission_error",
            "key_disabled",
            "Virtual API key is disabled",
        ));
    }
    if !vk.allowed_models.is_empty() && !requested_model.is_empty() {
        let allowed = vk.allowed_models.iter().any(|m| m == requested_model || m == "*");
        if !allowed {
            return Err(AdapterError::new(
                403,
                "permission_error",
                "model_not_allowed",
                format!("Virtual key '{}' cannot access model '{requested_model}'", vk.name),
            ));
        }
    }

    if vk.rpm_limit > 0 {
        let now = now_ms();
        let mut bucket = state
            .vkey_rate_limits
            .entry(vk.id.clone())
            .or_insert_with(|| RateBucket {
                window_start_ms: now,
                count: 0,
            });
        if now - bucket.window_start_ms >= 60_000 {
            bucket.window_start_ms = now;
            bucket.count = 0;
        }
        if bucket.count >= vk.rpm_limit {
            return Err(AdapterError::new(
                429,
                "rate_limit_error",
                "rate_limit_exceeded",
                format!("Rate limit exceeded ({} RPM)", vk.rpm_limit),
            ));
        }
        bucket.count += 1;
    }

    let db = state.db.clone();
    let vk_id = vk.id.clone();
    tokio::spawn(async move {
        db.mark_virtual_key_used(&vk_id).await;
    });

    Ok(vk.name)
}
