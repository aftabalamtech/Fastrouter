use std::sync::Arc;

use crate::state::{now_ms, AppState, CircuitState, ModelHealth, ModelHealthStatus};

pub fn is_circuit_allowing(state: &Arc<AppState>, model_key: &str) -> bool {
    let Some(mut entry) = state.health.get_mut(model_key) else {
        return true;
    };
    if entry.circuit_state == CircuitState::Open {
        let now = now_ms();
        if entry.circuit_open_until.map(|u| now >= u).unwrap_or(true) {
            entry.circuit_state = CircuitState::HalfOpen;
            return true;
        }
        return false;
    }
    true
}

pub fn apply_failure(
    health: &mut ModelHealth,
    status_code: u16,
    error_message: &str,
    threshold: u32,
    cooldown_sec: u64,
    now: i64,
) {
    health.consecutive_failures = health.consecutive_failures.saturating_add(1);
    health.last_error = Some(error_message.chars().take(240).collect());
    health.last_checked_at = Some(now);
    health.status = if matches!(status_code, 401 | 403 | 404) {
        ModelHealthStatus::Dead
    } else {
        ModelHealthStatus::Degraded
    };
    if health.consecutive_failures >= threshold.max(1) {
        health.circuit_state = CircuitState::Open;
        health.circuit_open_until = Some(now + (cooldown_sec.max(5) as i64) * 1000);
    }
}

pub fn apply_success(health: &mut ModelHealth, latency_ms: i64, now: i64) {
    health.consecutive_failures = 0;
    health.circuit_state = CircuitState::Closed;
    health.circuit_open_until = None;
    health.last_error = None;
    health.latency_ms = Some(latency_ms);
    health.last_checked_at = Some(now);
    health.status = ModelHealthStatus::Healthy;
}

pub async fn record_success(state: &Arc<AppState>, model_key: &str, latency_ms: i64) {
    let now = now_ms();
    let updated = {
        let mut entry = state
            .health
            .entry(model_key.to_string())
            .or_insert_with(|| ModelHealth::new(model_key.to_string()));
        apply_success(&mut entry, latency_ms, now);
        entry.clone()
    };
    state.db.upsert_model_health(&updated).await;
}

pub async fn record_failure(
    state: &Arc<AppState>,
    model_key: &str,
    status_code: u16,
    error_message: &str,
    threshold: u32,
    cooldown_sec: u64,
) {
    let now = now_ms();
    let updated = {
        let mut entry = state
            .health
            .entry(model_key.to_string())
            .or_insert_with(|| ModelHealth::new(model_key.to_string()));
        apply_failure(&mut entry, status_code, error_message, threshold, cooldown_sec, now);
        entry.clone()
    };
    state.db.upsert_model_health(&updated).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn circuit_breaker_opens_and_recovers() {
        let mut h = ModelHealth::new("groq/llama-3.1-8b-instant".to_string());
        assert_eq!(h.circuit_state, CircuitState::Closed);

        apply_failure(&mut h, 500, "boom", 3, 30, 1000);
        assert_eq!(h.circuit_state, CircuitState::Closed);
        apply_failure(&mut h, 500, "boom", 3, 30, 2000);
        assert_eq!(h.circuit_state, CircuitState::Closed);
        apply_failure(&mut h, 500, "boom", 3, 30, 3000);
        assert_eq!(h.circuit_state, CircuitState::Open);
        assert_eq!(h.circuit_open_until, Some(33000));

        apply_success(&mut h, 142, 40000);
        assert_eq!(h.circuit_state, CircuitState::Closed);
        assert_eq!(h.status, ModelHealthStatus::Healthy);
        assert_eq!(h.consecutive_failures, 0);
        assert_eq!(h.latency_ms, Some(142));
    }
}
