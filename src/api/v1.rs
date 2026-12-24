use axum::extract::{Multipart, Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Instant;

use crate::adapters::{gemini, multipart, openai_compat, AdapterError, ChatOutput};
use crate::api::check_virtual_key;
use crate::router::{pool, resolve_target, route_chat};
use crate::state::{now_ms, AppState, RequestLogItem, VideoJobRecord};

pub async fn health(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({
        "status": "ok",
        "service": "fastrouter",
        "version": env!("CARGO_PKG_VERSION"),
        "uptime_sec": state.uptime_sec(),
        "providers": state.providers.len()
    }))
}

pub async fn list_models(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if let Err(err) = check_virtual_key(&state, &headers, "").await {
        return err.into_openai_response();
    }

    let created = now_ms() / 1000;
    let mut data = Vec::new();

    if let Ok(combos) = state.db.list_combos().await {
        for c in combos {
            data.push(json!({
                "id": c.id,
                "object": "model",
                "created": created,
                "owned_by": "fastrouter-combo"
            }));
        }
    }

    for entry in state.providers.iter() {
        if !entry.config.enabled {
            continue;
        }
        for model in &entry.config.models {
            data.push(json!({
                "id": format!("{}/{}", entry.config.id, model.id),
                "object": "model",
                "created": created,
                "owned_by": entry.config.id
            }));
        }
    }

    Json(json!({
        "object": "list",
        "data": data
    }))
    .into_response()
}

pub async fn chat_completions(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    let requested_model = payload
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("fast-chat")
        .to_string();
    let stream = payload
        .get("stream")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let key_label = match check_virtual_key(&state, &headers, &requested_model).await {
        Ok(lbl) => lbl,
        Err(err) => return err.into_openai_response(),
    };

    let started = Instant::now();
    match route_chat(state.clone(), &requested_model, &payload, stream).await {
        Ok(success) => {
            let latency_ms = started.elapsed().as_millis() as i64;
            let (prompt_tokens, completion_tokens, tool_calls_count, tool_calls_preview) =
                match &success.output {
                    ChatOutput::Json(val) => {
                        let pt = val.pointer("/usage/prompt_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
                        let ct = val.pointer("/usage/completion_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
                        let tc = val.pointer("/choices/0/message/tool_calls").and_then(|v| v.as_array());
                        let tc_count = tc.map(|a| a.len() as i64).unwrap_or(0);
                        let tc_prev = tc.and_then(|a| serde_json::to_string(a).ok());
                        (pt, ct, tc_count, tc_prev)
                    }
                    ChatOutput::Sse(_) => (0, 0, 0, None),
                };

            state.record_log(RequestLogItem {
                id: format!("req-{}", uuid::Uuid::new_v4().simple()),
                timestamp: now_ms(),
                endpoint: "/v1/chat/completions".to_string(),
                virtual_key_label: key_label,
                requested_model,
                resolved_provider: success.provider_id.clone(),
                resolved_model: success.model_id.clone(),
                strategy: success.strategy,
                hops: success.hops.clone(),
                status_code: 200,
                ttft_ms: Some(latency_ms),
                latency_ms,
                prompt_tokens,
                completion_tokens,
                error_message: None,
                tool_calls_count,
                tool_calls_preview,
            });

            match success.output {
                ChatOutput::Json(mut val) => {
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
                }
                ChatOutput::Sse(body) => Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "text/event-stream")
                    .header(header::CACHE_CONTROL, "no-cache")
                    .header("x-fastrouter-provider", success.provider_id)
                    .body(body)
                    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
            }
        }
        Err((err, hops, strategy)) => {
            let latency_ms = started.elapsed().as_millis() as i64;
            state.record_log(RequestLogItem {
                id: format!("req-{}", uuid::Uuid::new_v4().simple()),
                timestamp: now_ms(),
                endpoint: "/v1/chat/completions".to_string(),
                virtual_key_label: key_label,
                requested_model,
                resolved_provider: String::new(),
                resolved_model: String::new(),
                strategy,
                hops,
                status_code: err.status,
                ttft_ms: None,
                latency_ms,
                prompt_tokens: 0,
                completion_tokens: 0,
                error_message: Some(err.message.clone()),
                tool_calls_count: 0,
                tool_calls_preview: None,
            });
            err.into_openai_response()
        }
    }
}

pub async fn embeddings(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    let requested_model = payload
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("gemini/gemini-embedding-2")
        .to_string();

    if let Err(err) = check_virtual_key(&state, &headers, &requested_model).await {
        return err.into_openai_response();
    }

    let Some((_, targets, _)) = resolve_target(&state, &requested_model).await else {
        return AdapterError::new(404, "not_found_error", "model_not_found", "Embedding model not found")
            .into_openai_response();
    };
    let Some(target) = targets.first() else {
        return AdapterError::new(404, "not_found_error", "model_not_found", "No target available")
            .into_openai_response();
    };
    let Some(cfg) = state.providers.get(&target.provider_id).map(|e| e.config.clone()) else {
        return AdapterError::new(404, "not_found_error", "provider_not_found", "Provider not found")
            .into_openai_response();
    };
    let api_key = pool::pick_provider_key(&state, &cfg)
        .await
        .map(|k| k.secret_key)
        .unwrap_or_default();

    let res = if cfg.adapter == "gemini" {
        gemini::embeddings(&state.http_client, &cfg, &api_key, &target.model_id, &payload).await
    } else {
        openai_compat::embeddings(&state.http_client, &cfg, &api_key, &target.model_id, &payload).await
    };

    match res {
        Ok(val) => Json(val).into_response(),
        Err(err) => err.into_openai_response(),
    }
}

pub async fn images_generations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    let requested_model = payload
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if let Err(err) = check_virtual_key(&state, &headers, &requested_model).await {
        return err.into_openai_response();
    }

    let Some((_, targets, _)) = resolve_target(&state, &requested_model).await else {
        return AdapterError::new(404, "not_found_error", "model_not_found", "Image model not found")
            .into_openai_response();
    };
    let target = &targets[0];
    let Some(cfg) = state.providers.get(&target.provider_id).map(|e| e.config.clone()) else {
        return AdapterError::new(404, "not_found_error", "provider_not_found", "Provider not found")
            .into_openai_response();
    };
    let api_key = pool::pick_provider_key(&state, &cfg)
        .await
        .map(|k| k.secret_key)
        .unwrap_or_default();

    match openai_compat::images_generations(&state.http_client, &cfg, &api_key, &target.model_id, &payload).await {
        Ok(val) => Json(val).into_response(),
        Err(err) => err.into_openai_response(),
    }
}

pub async fn videos_generations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    let requested_model = payload
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if let Err(err) = check_virtual_key(&state, &headers, &requested_model).await {
        return err.into_openai_response();
    }

    let (provider_id, model_id) = match requested_model.split_once('/') {
        Some((p, m)) => (p.to_string(), m.to_string()),
        None => ("default".to_string(), requested_model.clone()),
    };

    if !state.providers.contains_key(&provider_id) {
        return AdapterError::new(
            404,
            "not_found_error",
            "provider_not_found",
            "Configure a video-capable provider YAML to submit video jobs",
        )
        .into_openai_response();
    }

    let job_id = format!("vid-{}", uuid::Uuid::new_v4().simple());
    let record = VideoJobRecord {
        id: job_id.clone(),
        provider_id,
        model_id,
        status: "queued".to_string(),
        upstream_job_id: None,
        result_json: None,
        created_at: now_ms(),
    };
    state.video_jobs.insert(job_id.clone(), record.clone());

    (
        StatusCode::ACCEPTED,
        Json(json!({
            "id": record.id,
            "object": "video.generation.job",
            "status": record.status,
            "model": requested_model,
            "created_at": record.created_at
        })),
    )
        .into_response()
}

pub async fn videos_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(job_id): Path<String>,
) -> Response {
    if let Err(err) = check_virtual_key(&state, &headers, "").await {
        return err.into_openai_response();
    }
    match state.video_jobs.get(&job_id) {
        Some(job) => Json(json!({
            "id": job.id,
            "object": "video.generation.job",
            "provider": job.provider_id,
            "model": job.model_id,
            "status": job.status,
            "created_at": job.created_at
        }))
        .into_response(),
        None => AdapterError::new(404, "not_found_error", "job_not_found", "Video job not found")
            .into_openai_response(),
    }
}

pub async fn audio_speech(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    let requested_model = payload
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("gemini/gemini-3.8-flash-lite-tts")
        .to_string();

    if let Err(err) = check_virtual_key(&state, &headers, &requested_model).await {
        return err.into_openai_response();
    }

    let Some((_, targets, _)) = resolve_target(&state, &requested_model).await else {
        return AdapterError::new(404, "not_found_error", "model_not_found", "TTS model not found")
            .into_openai_response();
    };
    let target = &targets[0];
    let Some(cfg) = state.providers.get(&target.provider_id).map(|e| e.config.clone()) else {
        return AdapterError::new(404, "not_found_error", "provider_not_found", "Provider not found")
            .into_openai_response();
    };
    let api_key = pool::pick_provider_key(&state, &cfg)
        .await
        .map(|k| k.secret_key)
        .unwrap_or_default();

    if cfg.adapter == "gemini" {
        match gemini::audio_speech(&state.http_client, &cfg, &api_key, &target.model_id, &payload).await {
            Ok((mime, bytes)) => Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime)
                .body(axum::body::Body::from(bytes))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
            Err(err) => err.into_openai_response(),
        }
    } else {
        match openai_compat::audio_speech(&state.http_client, &cfg, &api_key, &target.model_id, &payload).await {
            Ok((mime, body)) => Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime)
                .body(body)
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
            Err(err) => err.into_openai_response(),
        }
    }
}

pub async fn audio_transcriptions(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    mut form: Multipart,
) -> Response {
    let mut file_bytes: Option<Vec<u8>> = None;
    let mut file_name = "audio.wav".to_string();
    let mut mime_type = "audio/wav".to_string();
    let mut requested_model = "gemini/gemini-3.5-transcribe".to_string();
    let mut language: Option<String> = None;

    while let Ok(Some(field)) = form.next_field().await {
        let name = field.name().unwrap_or("").to_string();
        match name.as_str() {
            "file" => {
                if let Some(fname) = field.file_name() {
                    file_name = fname.to_string();
                }
                if let Some(ct) = field.content_type() {
                    mime_type = ct.to_string();
                }
                if let Ok(bytes) = field.bytes().await {
                    file_bytes = Some(bytes.to_vec());
                }
            }
            "model" => {
                if let Ok(t) = field.text().await {
                    if !t.trim().is_empty() {
                        requested_model = t.trim().to_string();
                    }
                }
            }
            "language" => {
                if let Ok(t) = field.text().await {
                    language = Some(t);
                }
            }
            _ => {}
        }
    }

    if let Err(err) = check_virtual_key(&state, &headers, &requested_model).await {
        return err.into_openai_response();
    }

    let Some(bytes) = file_bytes else {
        return AdapterError::new(
            400,
            "invalid_request_error",
            "missing_file",
            "Multipart form must include an audio 'file' field",
        )
        .into_openai_response();
    };

    let Some((_, targets, _)) = resolve_target(&state, &requested_model).await else {
        return AdapterError::new(404, "not_found_error", "model_not_found", "STT model not found")
            .into_openai_response();
    };
    let target = &targets[0];
    let Some(cfg) = state.providers.get(&target.provider_id).map(|e| e.config.clone()) else {
        return AdapterError::new(404, "not_found_error", "provider_not_found", "Provider not found")
            .into_openai_response();
    };
    let api_key = pool::pick_provider_key(&state, &cfg)
        .await
        .map(|k| k.secret_key)
        .unwrap_or_default();

    let res = if cfg.adapter == "gemini" {
        gemini::transcribe_audio(&state.http_client, &cfg, &api_key, &target.model_id, &bytes, &mime_type).await
    } else {
        multipart::forward_transcription(
            &state.http_client,
            &cfg,
            &api_key,
            &target.model_id,
            file_name,
            mime_type,
            bytes,
            language,
        )
        .await
    };

    match res {
        Ok(val) => Json(val).into_response(),
        Err(err) => err.into_openai_response(),
    }
}

#[cfg(test)]
mod tests {
    use crate::adapters::extract_clean_error_message;

    #[test]
    fn normalizes_html_and_json_upstream_errors() {
        let html = "<!DOCTYPE html><html><body>502 Bad Gateway</body></html>";
        let clean = extract_clean_error_message(502, html);
        assert!(clean.contains("HTML error page"));

        let json_err = r#"{"error":{"message":"Quota exceeded"}}"#;
        assert_eq!(extract_clean_error_message(429, json_err), "Quota exceeded");
    }
}
