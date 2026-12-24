use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, Semaphore};

use crate::adapters::{dispatch_chat, discover_models};
use crate::router::{pool, retry};
use crate::state::{ActiveTestJob, AppState, TestProgressEvent};

pub struct TestRunRequest {
    pub models: Vec<String>,
    pub mode: String,
    pub global_concurrency: usize,
    pub timeout_ms: u64,
    pub auto_exclude_dead: bool,
}

pub fn start_batch_test(state: Arc<AppState>, req: TestRunRequest) -> (String, usize) {
    let job_id = format!("test-{}", uuid::Uuid::new_v4().simple());
    let total = req.models.len();
    let cancelled = Arc::new(AtomicBool::new(false));
    let (tx, _) = broadcast::channel::<TestProgressEvent>(512);

    state.active_tests.insert(
        job_id.clone(),
        ActiveTestJob {
            cancelled: cancelled.clone(),
            tx: tx.clone(),
        },
    );

    let global_sem = Arc::new(Semaphore::new(req.global_concurrency.clamp(1, 512)));
    let completed = Arc::new(AtomicUsize::new(0));
    let job_id_bg = job_id.clone();

    tokio::spawn(async move {
        let mut handles = Vec::with_capacity(total);
        for model_key in req.models {
            if cancelled.load(Ordering::Relaxed) {
                break;
            }
            let st = state.clone();
            let g_sem = global_sem.clone();
            let c_flag = cancelled.clone();
            let tx_ev = tx.clone();
            let done_cnt = completed.clone();
            let mode = req.mode.clone();
            let timeout_ms = req.timeout_ms.clamp(1000, 120_000);
            let auto_exclude = req.auto_exclude_dead;

            let handle = tokio::spawn(async move {
                let _global_permit = g_sem.acquire().await.ok();
                if c_flag.load(Ordering::Relaxed) {
                    return;
                }
                let Some((provider_id, model_id)) = model_key.split_once('/') else {
                    return;
                };
                let Some(mut cfg) = st.providers.get(provider_id).map(|e| e.config.clone()) else {
                    return;
                };
                cfg.timeout_ms = timeout_ms;
                let p_sem = st.provider_semaphore(provider_id, cfg.max_concurrency);
                let _provider_permit = p_sem.acquire().await.ok();
                if c_flag.load(Ordering::Relaxed) {
                    return;
                }

                let key_opt = pool::pick_provider_key(&st, &cfg).await;
                let api_key = key_opt.as_ref().map(|k| k.secret_key.as_str()).unwrap_or("");

                let started = Instant::now();
                let res = tokio::time::timeout(Duration::from_millis(timeout_ms), async {
                    if mode == "quick_ping" {
                        discover_models(&st.http_client, &cfg, api_key)
                            .await
                            .map(|_| ())
                    } else {
                        let probe = json!({
                            "model": model_id,
                            "max_tokens": 8,
                            "messages": [{ "role": "user", "content": "Reply with OK" }]
                        });
                        dispatch_chat(&st.http_client, &cfg, api_key, model_id, &probe, false)
                            .await
                            .map(|_| ())
                    }
                })
                .await;
                let latency_ms = started.elapsed().as_millis() as i64;

                let (status_str, err_msg) = match res {
                    Ok(Ok(())) => {
                        retry::record_success(&st, &model_key, latency_ms).await;
                        ("healthy", None)
                    }
                    Ok(Err(err)) => {
                        retry::record_failure(&st, &model_key, err.status, &err.message, 2, 30).await;
                        if auto_exclude {
                            auto_exclude_from_combos(&st, provider_id, model_id).await;
                        }
                        let st_name = if matches!(err.status, 401 | 403 | 404) {
                            "dead"
                        } else {
                            "degraded"
                        };
                        (st_name, Some(err.message))
                    }
                    Err(_) => {
                        let msg = format!("Timed out after {timeout_ms}ms");
                        retry::record_failure(&st, &model_key, 408, &msg, 2, 30).await;
                        if auto_exclude {
                            auto_exclude_from_combos(&st, provider_id, model_id).await;
                        }
                        ("degraded", Some(msg))
                    }
                };

                let finished = done_cnt.fetch_add(1, Ordering::Relaxed) + 1;
                let _ = tx_ev.send(TestProgressEvent {
                    model_key: Some(model_key),
                    status: Some(status_str.to_string()),
                    latency_ms: Some(latency_ms),
                    completed: finished,
                    total,
                    error: err_msg,
                    done: None,
                    cancelled: None,
                });
            });
            handles.push(handle);
        }

        for h in handles {
            let _ = h.await;
        }

        let was_cancelled = cancelled.load(Ordering::Relaxed);
        let _ = tx.send(TestProgressEvent {
            model_key: None,
            status: None,
            latency_ms: None,
            completed: completed.load(Ordering::Relaxed),
            total,
            error: None,
            done: Some(true),
            cancelled: Some(was_cancelled),
        });
        state.active_tests.remove(&job_id_bg);
    });

    (job_id, total)
}

async fn auto_exclude_from_combos(state: &Arc<AppState>, provider_id: &str, model_id: &str) {
    if let Ok(combos) = state.db.list_combos().await {
        for mut combo in combos {
            if !combo.auto_exclude_dead {
                continue;
            }
            let mut changed = false;
            for target in &mut combo.targets {
                if target.provider_id == provider_id && target.model_id == model_id && !target.excluded {
                    target.excluded = true;
                    changed = true;
                }
            }
            if changed {
                let _ = state.db.upsert_combo(&combo).await;
            }
        }
    }
}
