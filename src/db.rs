use sqlx::postgres::PgPoolOptions;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use sqlx::{PgPool, Row, SqlitePool};
use std::str::FromStr;
use std::time::Duration;
use tokio::sync::mpsc;
use tracing::{error, info};

use crate::state::{
    now_ms, CircuitState, ComboItem, ComboTarget, HopRecord, ModelHealth, ModelHealthStatus,
    ProviderKeyRecord, RequestLogItem, VirtualKeyRecord,
};

#[derive(Clone)]
pub enum DbPool {
    Sqlite(SqlitePool),
    Postgres(PgPool),
}

#[derive(Clone)]
pub struct Database {
    pool: DbPool,
}

impl Database {
    pub async fn connect_and_migrate(database_url: &str) -> Result<Self, String> {
        let is_postgres =
            database_url.starts_with("postgres://") || database_url.starts_with("postgresql://");

        let db = if is_postgres {
            let pool = PgPoolOptions::new()
                .max_connections(16)
                .acquire_timeout(Duration::from_secs(10))
                .connect(database_url)
                .await
                .map_err(|e| format!("Failed to connect to PostgreSQL: {e}"))?;
            info!("Connected to PostgreSQL database");
            Self {
                pool: DbPool::Postgres(pool),
            }
        } else {
            if let Some(path_part) = database_url
                .strip_prefix("sqlite://")
                .or_else(|| database_url.strip_prefix("sqlite:"))
            {
                let file_path = path_part.split('?').next().unwrap_or("");
                if !file_path.is_empty() && file_path != ":memory:" {
                    if let Some(parent) = std::path::Path::new(file_path).parent() {
                        if !parent.as_os_str().is_empty() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                    }
                }
            }
            let opts = SqliteConnectOptions::from_str(database_url)
                .map_err(|e| format!("Invalid SQLite DATABASE_URL: {e}"))?
                .create_if_missing(true)
                .journal_mode(SqliteJournalMode::Wal)
                .synchronous(SqliteSynchronous::Normal)
                .busy_timeout(Duration::from_secs(5));
            let pool = SqlitePoolOptions::new()
                .max_connections(8)
                .connect_with(opts)
                .await
                .map_err(|e| format!("Failed to connect to SQLite: {e}"))?;
            info!("Connected to SQLite database (WAL mode)");
            Self {
                pool: DbPool::Sqlite(pool),
            }
        };

        db.migrate().await?;
        db.seed_default_combos().await?;
        Ok(db)
    }

    async fn migrate(&self) -> Result<(), String> {
        let statements = [
            "CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )",
            "CREATE TABLE IF NOT EXISTS combos (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT,
                strategy TEXT NOT NULL,
                targets_json TEXT NOT NULL,
                max_retries INTEGER NOT NULL DEFAULT 2,
                circuit_threshold INTEGER NOT NULL DEFAULT 3,
                circuit_cooldown_sec INTEGER NOT NULL DEFAULT 30,
                auto_exclude_dead INTEGER NOT NULL DEFAULT 1,
                updated_at BIGINT NOT NULL
            )",
            "CREATE TABLE IF NOT EXISTS virtual_keys (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                key_prefix TEXT NOT NULL,
                key_hash TEXT NOT NULL,
                rpm_limit INTEGER NOT NULL DEFAULT 60,
                allowed_models_json TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                usage_count BIGINT NOT NULL DEFAULT 0,
                created_at BIGINT NOT NULL,
                last_used_at BIGINT
            )",
            "CREATE TABLE IF NOT EXISTS provider_keys (
                id TEXT PRIMARY KEY,
                provider_id TEXT NOT NULL,
                label TEXT NOT NULL,
                secret_key TEXT NOT NULL,
                masked_key TEXT NOT NULL,
                priority INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'active',
                cooldown_until BIGINT,
                failovers BIGINT NOT NULL DEFAULT 0,
                created_at BIGINT NOT NULL
            )",
            "CREATE TABLE IF NOT EXISTS model_health (
                model_key TEXT PRIMARY KEY,
                status TEXT NOT NULL,
                latency_ms BIGINT,
                ttft_ms BIGINT,
                circuit_state TEXT NOT NULL,
                consecutive_failures INTEGER NOT NULL DEFAULT 0,
                circuit_open_until BIGINT,
                last_error TEXT,
                last_checked_at BIGINT
            )",
            "CREATE TABLE IF NOT EXISTS request_logs (
                id TEXT PRIMARY KEY,
                timestamp BIGINT NOT NULL,
                endpoint TEXT NOT NULL,
                virtual_key_label TEXT NOT NULL,
                requested_model TEXT NOT NULL,
                resolved_provider TEXT NOT NULL,
                resolved_model TEXT NOT NULL,
                strategy TEXT NOT NULL,
                hops_json TEXT NOT NULL,
                status_code INTEGER NOT NULL,
                ttft_ms BIGINT,
                latency_ms BIGINT NOT NULL,
                prompt_tokens BIGINT NOT NULL DEFAULT 0,
                completion_tokens BIGINT NOT NULL DEFAULT 0,
                error_message TEXT,
                tool_calls_count BIGINT NOT NULL DEFAULT 0,
                tool_calls_preview TEXT
            )",
        ];

        for stmt in statements {
            match &self.pool {
                DbPool::Sqlite(p) => {
                    sqlx::query(stmt)
                        .execute(p)
                        .await
                        .map_err(|e| format!("SQLite migration failed: {e}"))?;
                }
                DbPool::Postgres(p) => {
                    sqlx::query(stmt)
                        .execute(p)
                        .await
                        .map_err(|e| format!("PostgreSQL migration failed: {e}"))?;
                }
            }
        }
        Ok(())
    }

    async fn seed_default_combos(&self) -> Result<(), String> {
        let existing = self.list_combos().await?;
        if !existing.is_empty() {
            return Ok(());
        }
        let defaults = vec![
            ComboItem {
                id: "fast-chat".to_string(),
                name: "Fast Chat".to_string(),
                description: Some("Low-latency fallback across Gemini, Groq, and OpenRouter".to_string()),
                strategy: "fallback".to_string(),
                targets: vec![
                    ComboTarget {
                        provider_id: "gemini".to_string(),
                        model_id: "gemini-3.5-flash-lite".to_string(),
                        excluded: false,
                    },
                    ComboTarget {
                        provider_id: "groq".to_string(),
                        model_id: "llama-3.1-8b-instant".to_string(),
                        excluded: false,
                    },
                    ComboTarget {
                        provider_id: "openrouter".to_string(),
                        model_id: "openai/gpt-4o-mini".to_string(),
                        excluded: false,
                    },
                ],
                max_retries: 2,
                circuit_threshold: 3,
                circuit_cooldown_sec: 30,
                auto_exclude_dead: true,
                updated_at: now_ms(),
            },
            ComboItem {
                id: "smart-race".to_string(),
                name: "Smart Race".to_string(),
                description: Some("Race fastest healthy targets and cancel slower requests".to_string()),
                strategy: "fastest".to_string(),
                targets: vec![
                    ComboTarget {
                        provider_id: "gemini".to_string(),
                        model_id: "gemini-helium".to_string(),
                        excluded: false,
                    },
                    ComboTarget {
                        provider_id: "groq".to_string(),
                        model_id: "llama-3.3-70b-versatile".to_string(),
                        excluded: false,
                    },
                ],
                max_retries: 1,
                circuit_threshold: 3,
                circuit_cooldown_sec: 30,
                auto_exclude_dead: true,
                updated_at: now_ms(),
            },
        ];
        for combo in defaults {
            self.upsert_combo(&combo).await?;
        }
        Ok(())
    }

    pub async fn get_setting(&self, key: &str) -> Option<String> {
        match &self.pool {
            DbPool::Sqlite(p) => sqlx::query_scalar::<_, String>("SELECT value FROM settings WHERE key = ?")
                .bind(key)
                .fetch_optional(p)
                .await
                .ok()
                .flatten(),
            DbPool::Postgres(p) => sqlx::query_scalar::<_, String>("SELECT value FROM settings WHERE key = $1")
                .bind(key)
                .fetch_optional(p)
                .await
                .ok()
                .flatten(),
        }
    }

    pub async fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        match &self.pool {
            DbPool::Sqlite(p) => {
                sqlx::query(
                    "INSERT INTO settings (key, value) VALUES (?, ?)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                )
                .bind(key)
                .bind(value)
                .execute(p)
                .await
                .map_err(|e| e.to_string())?;
            }
            DbPool::Postgres(p) => {
                sqlx::query(
                    "INSERT INTO settings (key, value) VALUES ($1, $2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                )
                .bind(key)
                .bind(value)
                .execute(p)
                .await
                .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    pub async fn delete_setting(&self, key: &str) -> Result<(), String> {
        match &self.pool {
            DbPool::Sqlite(p) => {
                sqlx::query("DELETE FROM settings WHERE key = ?")
                    .bind(key)
                    .execute(p)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            DbPool::Postgres(p) => {
                sqlx::query("DELETE FROM settings WHERE key = $1")
                    .bind(key)
                    .execute(p)
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    pub async fn list_combos(&self) -> Result<Vec<ComboItem>, String> {
        let mut out = Vec::new();
        match &self.pool {
            DbPool::Sqlite(p) => {
                let rows = sqlx::query(
                    "SELECT id, name, description, strategy, targets_json, max_retries, circuit_threshold, circuit_cooldown_sec, auto_exclude_dead, updated_at FROM combos ORDER BY id ASC",
                )
                .fetch_all(p)
                .await
                .map_err(|e| e.to_string())?;
                for r in rows {
                    let targets_json: String = r.get("targets_json");
                    out.push(ComboItem {
                        id: r.get("id"),
                        name: r.get("name"),
                        description: r.get("description"),
                        strategy: r.get("strategy"),
                        targets: serde_json::from_str(&targets_json).unwrap_or_default(),
                        max_retries: r.get::<i64, _>("max_retries").max(0) as u32,
                        circuit_threshold: r.get::<i64, _>("circuit_threshold").max(1) as u32,
                        circuit_cooldown_sec: r.get::<i64, _>("circuit_cooldown_sec").max(1) as u64,
                        auto_exclude_dead: r.get::<i64, _>("auto_exclude_dead") != 0,
                        updated_at: r.get("updated_at"),
                    });
                }
            }
            DbPool::Postgres(p) => {
                let rows = sqlx::query(
                    "SELECT id, name, description, strategy, targets_json, max_retries, circuit_threshold, circuit_cooldown_sec, auto_exclude_dead, updated_at FROM combos ORDER BY id ASC",
                )
                .fetch_all(p)
                .await
                .map_err(|e| e.to_string())?;
                for r in rows {
                    let targets_json: String = r.get("targets_json");
                    out.push(ComboItem {
                        id: r.get("id"),
                        name: r.get("name"),
                        description: r.get("description"),
                        strategy: r.get("strategy"),
                        targets: serde_json::from_str(&targets_json).unwrap_or_default(),
                        max_retries: r.get::<i32, _>("max_retries").max(0) as u32,
                        circuit_threshold: r.get::<i32, _>("circuit_threshold").max(1) as u32,
                        circuit_cooldown_sec: r.get::<i32, _>("circuit_cooldown_sec").max(1) as u64,
                        auto_exclude_dead: r.get::<i32, _>("auto_exclude_dead") != 0,
                        updated_at: r.get("updated_at"),
                    });
                }
            }
        }
        Ok(out)
    }

    pub async fn get_combo(&self, id: &str) -> Option<ComboItem> {
        self.list_combos().await.ok()?.into_iter().find(|c| c.id == id)
    }

    pub async fn upsert_combo(&self, combo: &ComboItem) -> Result<(), String> {
        let targets_json = serde_json::to_string(&combo.targets).map_err(|e| e.to_string())?;
        let auto_excl = if combo.auto_exclude_dead { 1 } else { 0 };
        match &self.pool {
            DbPool::Sqlite(p) => {
                sqlx::query(
                    "INSERT INTO combos (id, name, description, strategy, targets_json, max_retries, circuit_threshold, circuit_cooldown_sec, auto_exclude_dead, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(id) DO UPDATE SET
                        name=excluded.name,
                        description=excluded.description,
                        strategy=excluded.strategy,
                        targets_json=excluded.targets_json,
                        max_retries=excluded.max_retries,
                        circuit_threshold=excluded.circuit_threshold,
                        circuit_cooldown_sec=excluded.circuit_cooldown_sec,
                        auto_exclude_dead=excluded.auto_exclude_dead,
                        updated_at=excluded.updated_at",
                )
                .bind(&combo.id)
                .bind(&combo.name)
                .bind(&combo.description)
                .bind(&combo.strategy)
                .bind(&targets_json)
                .bind(combo.max_retries as i64)
                .bind(combo.circuit_threshold as i64)
                .bind(combo.circuit_cooldown_sec as i64)
                .bind(auto_excl)
                .bind(combo.updated_at)
                .execute(p)
                .await
                .map_err(|e| e.to_string())?;
            }
            DbPool::Postgres(p) => {
                sqlx::query(
                    "INSERT INTO combos (id, name, description, strategy, targets_json, max_retries, circuit_threshold, circuit_cooldown_sec, auto_exclude_dead, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                     ON CONFLICT(id) DO UPDATE SET
                        name=excluded.name,
                        description=excluded.description,
                        strategy=excluded.strategy,
                        targets_json=excluded.targets_json,
                        max_retries=excluded.max_retries,
                        circuit_threshold=excluded.circuit_threshold,
                        circuit_cooldown_sec=excluded.circuit_cooldown_sec,
                        auto_exclude_dead=excluded.auto_exclude_dead,
                        updated_at=excluded.updated_at",
                )
                .bind(&combo.id)
                .bind(&combo.name)
                .bind(&combo.description)
                .bind(&combo.strategy)
                .bind(&targets_json)
                .bind(combo.max_retries as i32)
                .bind(combo.circuit_threshold as i32)
                .bind(combo.circuit_cooldown_sec as i32)
                .bind(auto_excl)
                .bind(combo.updated_at)
                .execute(p)
                .await
                .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    pub async fn delete_combo(&self, id: &str) -> Result<(), String> {
        match &self.pool {
            DbPool::Sqlite(p) => {
                sqlx::query("DELETE FROM combos WHERE id = ?")
                    .bind(id)
                    .execute(p)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            DbPool::Postgres(p) => {
                sqlx::query("DELETE FROM combos WHERE id = $1")
                    .bind(id)
                    .execute(p)
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    pub async fn list_provider_keys(&self) -> Result<Vec<ProviderKeyRecord>, String> {
        let mut out = Vec::new();
        match &self.pool {
            DbPool::Sqlite(p) => {
                let rows = sqlx::query(
                    "SELECT id, provider_id, label, secret_key, masked_key, priority, status, cooldown_until, failovers, created_at FROM provider_keys ORDER BY priority ASC, created_at ASC",
                )
                .fetch_all(p)
                .await
                .map_err(|e| e.to_string())?;
                for r in rows {
                    out.push(ProviderKeyRecord {
                        id: r.get("id"),
                        provider_id: r.get("provider_id"),
                        label: r.get("label"),
                        secret_key: r.get("secret_key"),
                        masked_key: r.get("masked_key"),
                        priority: r.get("priority"),
                        status: r.get("status"),
                        cooldown_until: r.get("cooldown_until"),
                        failovers: r.get("failovers"),
                        created_at: r.get("created_at"),
                    });
                }
            }
            DbPool::Postgres(p) => {
                let rows = sqlx::query(
                    "SELECT id, provider_id, label, secret_key, masked_key, priority, status, cooldown_until, failovers, created_at FROM provider_keys ORDER BY priority ASC, created_at ASC",
                )
                .fetch_all(p)
                .await
                .map_err(|e| e.to_string())?;
                for r in rows {
                    out.push(ProviderKeyRecord {
                        id: r.get("id"),
                        provider_id: r.get("provider_id"),
                        label: r.get("label"),
                        secret_key: r.get("secret_key"),
                        masked_key: r.get("masked_key"),
                        priority: r.get::<i32, _>("priority") as i64,
                        status: r.get("status"),
                        cooldown_until: r.get("cooldown_until"),
                        failovers: r.get("failovers"),
                        created_at: r.get("created_at"),
                    });
                }
            }
        }
        Ok(out)
    }

    pub async fn insert_provider_key(&self, rec: &ProviderKeyRecord) -> Result<(), String> {
        match &self.pool {
            DbPool::Sqlite(p) => {
                sqlx::query(
                    "INSERT INTO provider_keys (id, provider_id, label, secret_key, masked_key, priority, status, cooldown_until, failovers, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(&rec.id)
                .bind(&rec.provider_id)
                .bind(&rec.label)
                .bind(&rec.secret_key)
                .bind(&rec.masked_key)
                .bind(rec.priority)
                .bind(&rec.status)
                .bind(rec.cooldown_until)
                .bind(rec.failovers)
                .bind(rec.created_at)
                .execute(p)
                .await
                .map_err(|e| e.to_string())?;
            }
            DbPool::Postgres(p) => {
                sqlx::query(
                    "INSERT INTO provider_keys (id, provider_id, label, secret_key, masked_key, priority, status, cooldown_until, failovers, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
                )
                .bind(&rec.id)
                .bind(&rec.provider_id)
                .bind(&rec.label)
                .bind(&rec.secret_key)
                .bind(&rec.masked_key)
                .bind(rec.priority as i32)
                .bind(&rec.status)
                .bind(rec.cooldown_until)
                .bind(rec.failovers)
                .bind(rec.created_at)
                .execute(p)
                .await
                .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    pub async fn update_provider_key_status(
        &self,
        id: &str,
        status: &str,
        cooldown_until: Option<i64>,
        increment_failover: bool,
    ) -> Result<(), String> {
        let delta: i64 = if increment_failover { 1 } else { 0 };
        match &self.pool {
            DbPool::Sqlite(p) => {
                sqlx::query(
                    "UPDATE provider_keys SET status = ?, cooldown_until = ?, failovers = failovers + ? WHERE id = ?",
                )
                .bind(status)
                .bind(cooldown_until)
                .bind(delta)
                .bind(id)
                .execute(p)
                .await
                .map_err(|e| e.to_string())?;
            }
            DbPool::Postgres(p) => {
                sqlx::query(
                    "UPDATE provider_keys SET status = $1, cooldown_until = $2, failovers = failovers + $3 WHERE id = $4",
                )
                .bind(status)
                .bind(cooldown_until)
                .bind(delta)
                .bind(id)
                .execute(p)
                .await
                .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    pub async fn delete_provider_key(&self, id: &str) -> Result<(), String> {
        match &self.pool {
            DbPool::Sqlite(p) => {
                sqlx::query("DELETE FROM provider_keys WHERE id = ?")
                    .bind(id)
                    .execute(p)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            DbPool::Postgres(p) => {
                sqlx::query("DELETE FROM provider_keys WHERE id = $1")
                    .bind(id)
                    .execute(p)
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    pub async fn list_virtual_keys(&self) -> Result<Vec<VirtualKeyRecord>, String> {
        let mut out = Vec::new();
        match &self.pool {
            DbPool::Sqlite(p) => {
                let rows = sqlx::query(
                    "SELECT id, name, key_prefix, key_hash, rpm_limit, allowed_models_json, enabled, usage_count, created_at, last_used_at FROM virtual_keys ORDER BY created_at DESC",
                )
                .fetch_all(p)
                .await
                .map_err(|e| e.to_string())?;
                for r in rows {
                    let allowed_json: String = r.get("allowed_models_json");
                    out.push(VirtualKeyRecord {
                        id: r.get("id"),
                        name: r.get("name"),
                        key_prefix: r.get("key_prefix"),
                        key_hash: r.get("key_hash"),
                        rpm_limit: r.get("rpm_limit"),
                        allowed_models: serde_json::from_str(&allowed_json).unwrap_or_default(),
                        enabled: r.get::<i64, _>("enabled") != 0,
                        usage_count: r.get("usage_count"),
                        created_at: r.get("created_at"),
                        last_used_at: r.get("last_used_at"),
                    });
                }
            }
            DbPool::Postgres(p) => {
                let rows = sqlx::query(
                    "SELECT id, name, key_prefix, key_hash, rpm_limit, allowed_models_json, enabled, usage_count, created_at, last_used_at FROM virtual_keys ORDER BY created_at DESC",
                )
                .fetch_all(p)
                .await
                .map_err(|e| e.to_string())?;
                for r in rows {
                    let allowed_json: String = r.get("allowed_models_json");
                    out.push(VirtualKeyRecord {
                        id: r.get("id"),
                        name: r.get("name"),
                        key_prefix: r.get("key_prefix"),
                        key_hash: r.get("key_hash"),
                        rpm_limit: r.get::<i32, _>("rpm_limit") as i64,
                        allowed_models: serde_json::from_str(&allowed_json).unwrap_or_default(),
                        enabled: r.get::<i32, _>("enabled") != 0,
                        usage_count: r.get("usage_count"),
                        created_at: r.get("created_at"),
                        last_used_at: r.get("last_used_at"),
                    });
                }
            }
        }
        Ok(out)
    }

    pub async fn upsert_virtual_key(&self, rec: &VirtualKeyRecord) -> Result<(), String> {
        let allowed_json = serde_json::to_string(&rec.allowed_models).map_err(|e| e.to_string())?;
        let enabled_int = if rec.enabled { 1 } else { 0 };
        match &self.pool {
            DbPool::Sqlite(p) => {
                sqlx::query(
                    "INSERT INTO virtual_keys (id, name, key_prefix, key_hash, rpm_limit, allowed_models_json, enabled, usage_count, created_at, last_used_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(id) DO UPDATE SET
                        name=excluded.name,
                        key_prefix=excluded.key_prefix,
                        key_hash=excluded.key_hash,
                        rpm_limit=excluded.rpm_limit,
                        allowed_models_json=excluded.allowed_models_json,
                        enabled=excluded.enabled,
                        usage_count=excluded.usage_count,
                        last_used_at=excluded.last_used_at",
                )
                .bind(&rec.id)
                .bind(&rec.name)
                .bind(&rec.key_prefix)
                .bind(&rec.key_hash)
                .bind(rec.rpm_limit)
                .bind(&allowed_json)
                .bind(enabled_int)
                .bind(rec.usage_count)
                .bind(rec.created_at)
                .bind(rec.last_used_at)
                .execute(p)
                .await
                .map_err(|e| e.to_string())?;
            }
            DbPool::Postgres(p) => {
                sqlx::query(
                    "INSERT INTO virtual_keys (id, name, key_prefix, key_hash, rpm_limit, allowed_models_json, enabled, usage_count, created_at, last_used_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                     ON CONFLICT(id) DO UPDATE SET
                        name=excluded.name,
                        key_prefix=excluded.key_prefix,
                        key_hash=excluded.key_hash,
                        rpm_limit=excluded.rpm_limit,
                        allowed_models_json=excluded.allowed_models_json,
                        enabled=excluded.enabled,
                        usage_count=excluded.usage_count,
                        last_used_at=excluded.last_used_at",
                )
                .bind(&rec.id)
                .bind(&rec.name)
                .bind(&rec.key_prefix)
                .bind(&rec.key_hash)
                .bind(rec.rpm_limit as i32)
                .bind(&allowed_json)
                .bind(enabled_int)
                .bind(rec.usage_count)
                .bind(rec.created_at)
                .bind(rec.last_used_at)
                .execute(p)
                .await
                .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    pub async fn mark_virtual_key_used(&self, id: &str) {
        let ts = now_ms();
        match &self.pool {
            DbPool::Sqlite(p) => {
                let _ = sqlx::query("UPDATE virtual_keys SET usage_count = usage_count + 1, last_used_at = ? WHERE id = ?")
                    .bind(ts)
                    .bind(id)
                    .execute(p)
                    .await;
            }
            DbPool::Postgres(p) => {
                let _ = sqlx::query("UPDATE virtual_keys SET usage_count = usage_count + 1, last_used_at = $1 WHERE id = $2")
                    .bind(ts)
                    .bind(id)
                    .execute(p)
                    .await;
            }
        }
    }

    pub async fn delete_virtual_key(&self, id: &str) -> Result<(), String> {
        match &self.pool {
            DbPool::Sqlite(p) => {
                sqlx::query("DELETE FROM virtual_keys WHERE id = ?")
                    .bind(id)
                    .execute(p)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            DbPool::Postgres(p) => {
                sqlx::query("DELETE FROM virtual_keys WHERE id = $1")
                    .bind(id)
                    .execute(p)
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    pub async fn load_model_health(&self) -> Vec<ModelHealth> {
        let mut out = Vec::new();
        match &self.pool {
            DbPool::Sqlite(p) => {
                if let Ok(rows) = sqlx::query(
                    "SELECT model_key, status, latency_ms, ttft_ms, circuit_state, consecutive_failures, circuit_open_until, last_error, last_checked_at FROM model_health",
                )
                .fetch_all(p)
                .await
                {
                    for r in rows {
                        let status: String = r.get("status");
                        let cstate: String = r.get("circuit_state");
                        out.push(ModelHealth {
                            model_key: r.get("model_key"),
                            status: ModelHealthStatus::from_str_lossy(&status),
                            latency_ms: r.get("latency_ms"),
                            ttft_ms: r.get("ttft_ms"),
                            circuit_state: CircuitState::from_str_lossy(&cstate),
                            consecutive_failures: r.get::<i64, _>("consecutive_failures").max(0) as u32,
                            circuit_open_until: r.get("circuit_open_until"),
                            last_error: r.get("last_error"),
                            last_checked_at: r.get("last_checked_at"),
                        });
                    }
                }
            }
            DbPool::Postgres(p) => {
                if let Ok(rows) = sqlx::query(
                    "SELECT model_key, status, latency_ms, ttft_ms, circuit_state, consecutive_failures, circuit_open_until, last_error, last_checked_at FROM model_health",
                )
                .fetch_all(p)
                .await
                {
                    for r in rows {
                        let status: String = r.get("status");
                        let cstate: String = r.get("circuit_state");
                        out.push(ModelHealth {
                            model_key: r.get("model_key"),
                            status: ModelHealthStatus::from_str_lossy(&status),
                            latency_ms: r.get("latency_ms"),
                            ttft_ms: r.get("ttft_ms"),
                            circuit_state: CircuitState::from_str_lossy(&cstate),
                            consecutive_failures: r.get::<i32, _>("consecutive_failures").max(0) as u32,
                            circuit_open_until: r.get("circuit_open_until"),
                            last_error: r.get("last_error"),
                            last_checked_at: r.get("last_checked_at"),
                        });
                    }
                }
            }
        }
        out
    }

    pub async fn upsert_model_health(&self, h: &ModelHealth) {
        match &self.pool {
            DbPool::Sqlite(p) => {
                let _ = sqlx::query(
                    "INSERT INTO model_health (model_key, status, latency_ms, ttft_ms, circuit_state, consecutive_failures, circuit_open_until, last_error, last_checked_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(model_key) DO UPDATE SET
                        status=excluded.status,
                        latency_ms=excluded.latency_ms,
                        ttft_ms=excluded.ttft_ms,
                        circuit_state=excluded.circuit_state,
                        consecutive_failures=excluded.consecutive_failures,
                        circuit_open_until=excluded.circuit_open_until,
                        last_error=excluded.last_error,
                        last_checked_at=excluded.last_checked_at",
                )
                .bind(&h.model_key)
                .bind(h.status.as_str())
                .bind(h.latency_ms)
                .bind(h.ttft_ms)
                .bind(h.circuit_state.as_str())
                .bind(h.consecutive_failures as i64)
                .bind(h.circuit_open_until)
                .bind(&h.last_error)
                .bind(h.last_checked_at)
                .execute(p)
                .await;
            }
            DbPool::Postgres(p) => {
                let _ = sqlx::query(
                    "INSERT INTO model_health (model_key, status, latency_ms, ttft_ms, circuit_state, consecutive_failures, circuit_open_until, last_error, last_checked_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                     ON CONFLICT(model_key) DO UPDATE SET
                        status=excluded.status,
                        latency_ms=excluded.latency_ms,
                        ttft_ms=excluded.ttft_ms,
                        circuit_state=excluded.circuit_state,
                        consecutive_failures=excluded.consecutive_failures,
                        circuit_open_until=excluded.circuit_open_until,
                        last_error=excluded.last_error,
                        last_checked_at=excluded.last_checked_at",
                )
                .bind(&h.model_key)
                .bind(h.status.as_str())
                .bind(h.latency_ms)
                .bind(h.ttft_ms)
                .bind(h.circuit_state.as_str())
                .bind(h.consecutive_failures as i32)
                .bind(h.circuit_open_until)
                .bind(&h.last_error)
                .bind(h.last_checked_at)
                .execute(p)
                .await;
            }
        }
    }

    pub async fn insert_log_batch(&self, batch: &[RequestLogItem]) {
        for item in batch {
            let hops_json = serde_json::to_string(&item.hops).unwrap_or_else(|_| "[]".to_string());
            let res = match &self.pool {
                DbPool::Sqlite(p) => {
                    sqlx::query(
                        "INSERT OR IGNORE INTO request_logs (id, timestamp, endpoint, virtual_key_label, requested_model, resolved_provider, resolved_model, strategy, hops_json, status_code, ttft_ms, latency_ms, prompt_tokens, completion_tokens, error_message, tool_calls_count, tool_calls_preview)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    )
                    .bind(&item.id)
                    .bind(item.timestamp)
                    .bind(&item.endpoint)
                    .bind(&item.virtual_key_label)
                    .bind(&item.requested_model)
                    .bind(&item.resolved_provider)
                    .bind(&item.resolved_model)
                    .bind(&item.strategy)
                    .bind(&hops_json)
                    .bind(item.status_code as i64)
                    .bind(item.ttft_ms)
                    .bind(item.latency_ms)
                    .bind(item.prompt_tokens)
                    .bind(item.completion_tokens)
                    .bind(&item.error_message)
                    .bind(item.tool_calls_count)
                    .bind(&item.tool_calls_preview)
                    .execute(p)
                    .await
                }
                DbPool::Postgres(p) => {
                    sqlx::query(
                        "INSERT INTO request_logs (id, timestamp, endpoint, virtual_key_label, requested_model, resolved_provider, resolved_model, strategy, hops_json, status_code, ttft_ms, latency_ms, prompt_tokens, completion_tokens, error_message, tool_calls_count, tool_calls_preview)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
                         ON CONFLICT (id) DO NOTHING",
                    )
                    .bind(&item.id)
                    .bind(item.timestamp)
                    .bind(&item.endpoint)
                    .bind(&item.virtual_key_label)
                    .bind(&item.requested_model)
                    .bind(&item.resolved_provider)
                    .bind(&item.resolved_model)
                    .bind(&item.strategy)
                    .bind(&hops_json)
                    .bind(item.status_code as i32)
                    .bind(item.ttft_ms)
                    .bind(item.latency_ms)
                    .bind(item.prompt_tokens)
                    .bind(item.completion_tokens)
                    .bind(&item.error_message)
                    .bind(item.tool_calls_count)
                    .bind(&item.tool_calls_preview)
                    .execute(p)
                    .await
                }
            };
            if let Err(err) = res {
                error!("Failed to flush request log: {err}");
            }
        }
    }

    pub async fn list_logs(&self, limit: i64) -> Vec<RequestLogItem> {
        let clamped = limit.clamp(1, 500);
        let mut out = Vec::new();
        match &self.pool {
            DbPool::Sqlite(p) => {
                if let Ok(rows) = sqlx::query(
                    "SELECT id, timestamp, endpoint, virtual_key_label, requested_model, resolved_provider, resolved_model, strategy, hops_json, status_code, ttft_ms, latency_ms, prompt_tokens, completion_tokens, error_message, tool_calls_count, tool_calls_preview FROM request_logs ORDER BY timestamp DESC LIMIT ?",
                )
                .bind(clamped)
                .fetch_all(p)
                .await
                {
                    for r in rows {
                        let hops_json: String = r.get("hops_json");
                        let hops: Vec<HopRecord> = serde_json::from_str(&hops_json).unwrap_or_default();
                        out.push(RequestLogItem {
                            id: r.get("id"),
                            timestamp: r.get("timestamp"),
                            endpoint: r.get("endpoint"),
                            virtual_key_label: r.get("virtual_key_label"),
                            requested_model: r.get("requested_model"),
                            resolved_provider: r.get("resolved_provider"),
                            resolved_model: r.get("resolved_model"),
                            strategy: r.get("strategy"),
                            hops,
                            status_code: r.get::<i64, _>("status_code").clamp(0, 65535) as u16,
                            ttft_ms: r.get("ttft_ms"),
                            latency_ms: r.get("latency_ms"),
                            prompt_tokens: r.get("prompt_tokens"),
                            completion_tokens: r.get("completion_tokens"),
                            error_message: r.get("error_message"),
                            tool_calls_count: r.get("tool_calls_count"),
                            tool_calls_preview: r.get("tool_calls_preview"),
                        });
                    }
                }
            }
            DbPool::Postgres(p) => {
                if let Ok(rows) = sqlx::query(
                    "SELECT id, timestamp, endpoint, virtual_key_label, requested_model, resolved_provider, resolved_model, strategy, hops_json, status_code, ttft_ms, latency_ms, prompt_tokens, completion_tokens, error_message, tool_calls_count, tool_calls_preview FROM request_logs ORDER BY timestamp DESC LIMIT $1",
                )
                .bind(clamped)
                .fetch_all(p)
                .await
                {
                    for r in rows {
                        let hops_json: String = r.get("hops_json");
                        let hops: Vec<HopRecord> = serde_json::from_str(&hops_json).unwrap_or_default();
                        out.push(RequestLogItem {
                            id: r.get("id"),
                            timestamp: r.get("timestamp"),
                            endpoint: r.get("endpoint"),
                            virtual_key_label: r.get("virtual_key_label"),
                            requested_model: r.get("requested_model"),
                            resolved_provider: r.get("resolved_provider"),
                            resolved_model: r.get("resolved_model"),
                            strategy: r.get("strategy"),
                            hops,
                            status_code: r.get::<i32, _>("status_code").clamp(0, 65535) as u16,
                            ttft_ms: r.get("ttft_ms"),
                            latency_ms: r.get("latency_ms"),
                            prompt_tokens: r.get("prompt_tokens"),
                            completion_tokens: r.get("completion_tokens"),
                            error_message: r.get("error_message"),
                            tool_calls_count: r.get("tool_calls_count"),
                            tool_calls_preview: r.get("tool_calls_preview"),
                        });
                    }
                }
            }
        }
        out
    }

    pub async fn clear_logs(&self) -> Result<(), String> {
        match &self.pool {
            DbPool::Sqlite(p) => {
                sqlx::query("DELETE FROM request_logs")
                    .execute(p)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            DbPool::Postgres(p) => {
                sqlx::query("DELETE FROM request_logs")
                    .execute(p)
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    pub fn spawn_log_writer(self) -> mpsc::Sender<RequestLogItem> {
        let (tx, mut rx) = mpsc::channel::<RequestLogItem>(2048);
        tokio::spawn(async move {
            let mut buffer: Vec<RequestLogItem> = Vec::with_capacity(64);
            let mut interval = tokio::time::interval(Duration::from_millis(250));
            loop {
                tokio::select! {
                    maybe_item = rx.recv() => {
                        match maybe_item {
                            Some(item) => {
                                buffer.push(item);
                                if buffer.len() >= 32 {
                                    self.insert_log_batch(&buffer).await;
                                    buffer.clear();
                                }
                            }
                            None => {
                                if !buffer.is_empty() {
                                    self.insert_log_batch(&buffer).await;
                                }
                                break;
                            }
                        }
                    }
                    _ = interval.tick() => {
                        if !buffer.is_empty() {
                            self.insert_log_batch(&buffer).await;
                            buffer.clear();
                        }
                    }
                }
            }
        });
        tx
    }
}
