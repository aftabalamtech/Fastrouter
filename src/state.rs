use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use tokio::sync::{broadcast, mpsc, Semaphore};

use crate::config::ProviderConfig;
use crate::db::Database;
use crate::tunnels::TunnelManager;

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    hex::encode(digest)
}

pub fn constant_time_eq_str(a: &str, b: &str) -> bool {
    let hash_a = Sha256::digest(a.as_bytes());
    let hash_b = Sha256::digest(b.as_bytes());
    hash_a.as_slice().ct_eq(hash_b.as_slice()).into()
}

pub fn mask_secret(secret: &str) -> String {
    let s = secret.trim();
    if s.len() <= 8 {
        return "••••••••".to_string();
    }
    let prefix: String = s.chars().take(4).collect();
    let suffix: String = s
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("{prefix}...{suffix}")
}

pub fn generate_token(prefix: &str, bytes_len: usize) -> String {
    let mut raw = vec![0u8; bytes_len];
    let mut filled = 0;
    while filled < bytes_len {
        let chunk: [u8; 16] = rand::random();
        let take = (bytes_len - filled).min(16);
        raw[filled..filled + take].copy_from_slice(&chunk[..take]);
        filled += take;
    }
    format!("{prefix}{}", hex::encode(raw))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderEntry {
    pub config: ProviderConfig,
    pub yaml: String,
    pub loaded_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReloadEvent {
    pub id: String,
    pub action: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ModelHealthStatus {
    Healthy,
    Degraded,
    Dead,
    Unknown,
}

impl ModelHealthStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Healthy => "healthy",
            Self::Degraded => "degraded",
            Self::Dead => "dead",
            Self::Unknown => "unknown",
        }
    }

    pub fn from_str_lossy(s: &str) -> Self {
        match s {
            "healthy" => Self::Healthy,
            "degraded" => Self::Degraded,
            "dead" => Self::Dead,
            _ => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CircuitState {
    Closed,
    Open,
    HalfOpen,
}

impl CircuitState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Closed => "closed",
            Self::Open => "open",
            Self::HalfOpen => "half_open",
        }
    }

    pub fn from_str_lossy(s: &str) -> Self {
        match s {
            "open" => Self::Open,
            "half_open" => Self::HalfOpen,
            _ => Self::Closed,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelHealth {
    pub model_key: String,
    pub status: ModelHealthStatus,
    pub latency_ms: Option<i64>,
    pub ttft_ms: Option<i64>,
    pub circuit_state: CircuitState,
    pub consecutive_failures: u32,
    pub circuit_open_until: Option<i64>,
    pub last_error: Option<String>,
    pub last_checked_at: Option<i64>,
}

impl ModelHealth {
    pub fn new(model_key: String) -> Self {
        Self {
            model_key,
            status: ModelHealthStatus::Unknown,
            latency_ms: None,
            ttft_ms: None,
            circuit_state: CircuitState::Closed,
            consecutive_failures: 0,
            circuit_open_until: None,
            last_error: None,
            last_checked_at: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComboTarget {
    pub provider_id: String,
    pub model_id: String,
    #[serde(default)]
    pub excluded: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComboItem {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub strategy: String,
    #[serde(default)]
    pub targets: Vec<ComboTarget>,
    #[serde(default = "default_retries")]
    pub max_retries: u32,
    #[serde(default = "default_circuit_threshold")]
    pub circuit_threshold: u32,
    #[serde(default = "default_circuit_cooldown")]
    pub circuit_cooldown_sec: u64,
    #[serde(default = "default_true")]
    pub auto_exclude_dead: bool,
    #[serde(default = "now_ms")]
    pub updated_at: i64,
}

fn default_retries() -> u32 {
    2
}
fn default_circuit_threshold() -> u32 {
    3
}
fn default_circuit_cooldown() -> u64 {
    30
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HopRecord {
    pub target: String,
    pub status: u16,
    pub latency_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequestLogItem {
    pub id: String,
    pub timestamp: i64,
    pub endpoint: String,
    pub virtual_key_label: String,
    pub requested_model: String,
    pub resolved_provider: String,
    pub resolved_model: String,
    pub strategy: String,
    pub hops: Vec<HopRecord>,
    pub status_code: u16,
    pub ttft_ms: Option<i64>,
    pub latency_ms: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub error_message: Option<String>,
    pub tool_calls_count: i64,
    pub tool_calls_preview: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MaskedProviderKey {
    pub id: String,
    pub provider_id: String,
    pub label: String,
    pub masked_key: String,
    pub priority: i64,
    pub status: String,
    pub cooldown_until: Option<i64>,
    pub failovers: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct ProviderKeyRecord {
    pub id: String,
    pub provider_id: String,
    pub label: String,
    pub secret_key: String,
    pub masked_key: String,
    pub priority: i64,
    pub status: String,
    pub cooldown_until: Option<i64>,
    pub failovers: i64,
    pub created_at: i64,
}

impl ProviderKeyRecord {
    pub fn to_masked(&self) -> MaskedProviderKey {
        MaskedProviderKey {
            id: self.id.clone(),
            provider_id: self.provider_id.clone(),
            label: self.label.clone(),
            masked_key: self.masked_key.clone(),
            priority: self.priority,
            status: self.status.clone(),
            cooldown_until: self.cooldown_until,
            failovers: self.failovers,
            created_at: self.created_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VirtualKeyItem {
    pub id: String,
    pub name: String,
    pub key_prefix: String,
    pub rpm_limit: i64,
    pub allowed_models: Vec<String>,
    pub enabled: bool,
    pub usage_count: i64,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct VirtualKeyRecord {
    pub id: String,
    pub name: String,
    pub key_prefix: String,
    pub key_hash: String,
    pub rpm_limit: i64,
    pub allowed_models: Vec<String>,
    pub enabled: bool,
    pub usage_count: i64,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
}

impl VirtualKeyRecord {
    pub fn to_public(&self) -> VirtualKeyItem {
        VirtualKeyItem {
            id: self.id.clone(),
            name: self.name.clone(),
            key_prefix: self.key_prefix.clone(),
            rpm_limit: self.rpm_limit,
            allowed_models: self.allowed_models.clone(),
            enabled: self.enabled,
            usage_count: self.usage_count,
            created_at: self.created_at,
            last_used_at: self.last_used_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestProgressEvent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<i64>,
    pub completed: usize,
    pub total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
}

pub struct ActiveTestJob {
    pub cancelled: Arc<AtomicBool>,
    pub tx: broadcast::Sender<TestProgressEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VideoJobRecord {
    pub id: String,
    pub provider_id: String,
    pub model_id: String,
    pub status: String,
    pub upstream_job_id: Option<String>,
    pub result_json: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct RateBucket {
    pub window_start_ms: i64,
    pub count: i64,
}

pub struct AppState {
    pub port: u16,
    pub providers_dir: PathBuf,
    pub http_client: reqwest::Client,
    pub db: Database,
    pub started_at: Instant,
    pub providers: DashMap<String, ProviderEntry>,
    pub health: DashMap<String, ModelHealth>,
    pub round_robin: DashMap<String, AtomicUsize>,
    pub provider_key_rr: DashMap<String, AtomicUsize>,
    pub provider_semaphores: DashMap<String, Arc<Semaphore>>,
    pub active_tests: DashMap<String, ActiveTestJob>,
    pub vkey_rate_limits: DashMap<String, RateBucket>,
    pub admin_sessions: DashMap<String, i64>,
    pub video_jobs: DashMap<String, VideoJobRecord>,
    pub log_tx: mpsc::Sender<RequestLogItem>,
    pub log_broadcast: broadcast::Sender<RequestLogItem>,
    pub recent_logs: Mutex<VecDeque<RequestLogItem>>,
    pub total_requests: AtomicU64,
    pub last_reload: RwLock<Option<ReloadEvent>>,
    pub env_admin_password: Option<String>,
    pub sysinfo: Mutex<System>,
    pub tunnels: Arc<TunnelManager>,
}

impl AppState {
    pub fn new(
        port: u16,
        providers_dir: PathBuf,
        db: Database,
        log_tx: mpsc::Sender<RequestLogItem>,
        env_admin_password: Option<String>,
    ) -> Arc<Self> {
        let http_client = reqwest::Client::builder()
            .pool_max_idle_per_host(64)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_keepalive(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(10))
            .user_agent("FastRouter/1.0")
            .build()
            .expect("failed to build shared reqwest client");

        let (log_broadcast, _) = broadcast::channel(512);
        let tunnels = Arc::new(TunnelManager::new(port));

        Arc::new(Self {
            port,
            providers_dir,
            http_client,
            db,
            started_at: Instant::now(),
            providers: DashMap::new(),
            health: DashMap::new(),
            round_robin: DashMap::new(),
            provider_key_rr: DashMap::new(),
            provider_semaphores: DashMap::new(),
            active_tests: DashMap::new(),
            vkey_rate_limits: DashMap::new(),
            admin_sessions: DashMap::new(),
            video_jobs: DashMap::new(),
            log_tx,
            log_broadcast,
            recent_logs: Mutex::new(VecDeque::with_capacity(200)),
            total_requests: AtomicU64::new(0),
            last_reload: RwLock::new(None),
            env_admin_password,
            sysinfo: Mutex::new(System::new()),
            tunnels,
        })
    }

    pub fn set_last_reload(&self, ev: ReloadEvent) {
        if let Ok(mut guard) = self.last_reload.write() {
            *guard = Some(ev);
        }
    }

    pub fn get_last_reload(&self) -> Option<ReloadEvent> {
        self.last_reload.read().ok().and_then(|g| g.clone())
    }

    pub fn provider_semaphore(&self, provider_id: &str, max_concurrency: usize) -> Arc<Semaphore> {
        if let Some(existing) = self.provider_semaphores.get(provider_id) {
            return existing.clone();
        }
        let sem = Arc::new(Semaphore::new(max_concurrency.max(1)));
        self.provider_semaphores
            .insert(provider_id.to_string(), sem.clone());
        sem
    }

    pub fn record_log(&self, item: RequestLogItem) {
        self.total_requests
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if let Ok(mut guard) = self.recent_logs.lock() {
            if guard.len() >= 200 {
                guard.pop_back();
            }
            guard.push_front(item.clone());
        }
        let _ = self.log_broadcast.send(item.clone());
        let _ = self.log_tx.try_send(item);
    }

    pub fn rss_mb(&self) -> f64 {
        let pid = Pid::from_u32(std::process::id());
        if let Ok(mut sys) = self.sysinfo.lock() {
            sys.refresh_processes_specifics(
                ProcessesToUpdate::Some(&[pid]),
                true,
                ProcessRefreshKind::nothing().with_memory(),
            );
            if let Some(proc_info) = sys.process(pid) {
                return (proc_info.memory() as f64) / (1024.0 * 1024.0);
            }
        }
        0.0
    }

    pub fn uptime_sec(&self) -> u64 {
        self.started_at.elapsed().as_secs()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_secrets_safely() {
        assert_eq!(mask_secret("sk-1234567890abcd"), "sk-1...abcd");
        assert_eq!(mask_secret("short"), "••••••••");
    }

    #[test]
    fn hashes_and_compares_virtual_keys() {
        let key = "fr-test-secret-key";
        let h1 = sha256_hex(key);
        let h2 = sha256_hex(key);
        assert_eq!(h1.len(), 64);
        assert_eq!(h1, h2);
        assert!(constant_time_eq_str(&h1, &h2));
        assert!(!constant_time_eq_str(&h1, &sha256_hex("fr-wrong")));
    }
}
