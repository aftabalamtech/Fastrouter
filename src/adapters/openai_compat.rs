use axum::body::Body;
use futures_util::TryStreamExt;
use serde_json::{json, Value};
use std::time::Duration;

use crate::adapters::{build_auth_headers, AdapterError, ChatOutput};
use crate::config::ProviderConfig;

pub async fn chat_completions(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    api_key: &str,
    model_id: &str,
    payload: &Value,
    stream: bool,
) -> Result<ChatOutput, AdapterError> {
    let base = provider.base_url.trim_end_matches('/');
    let url = format!("{base}/chat/completions");

    let mut body = payload.clone();
    if let Some(obj) = body.as_object_mut() {
        obj.insert("model".to_string(), json!(model_id));
        obj.insert("stream".to_string(), json!(stream));
    }

    let req = build_auth_headers(client.post(&url), provider, api_key)
        .timeout(Duration::from_millis(provider.timeout_ms))
        .json(&body);

    let resp = req
        .send()
        .await
        .map_err(|e| AdapterError::new(502, "api_error", "network_error", e.to_string()))?;

    let status = resp.status().as_u16();
    if status >= 400 {
        let text = resp.text().await.unwrap_or_default();
        return Err(AdapterError::from_upstream(status, &text));
    }

    if stream {
        let byte_stream = resp
            .bytes_stream()
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()));
        return Ok(ChatOutput::Sse(Body::from_stream(byte_stream)));
    }

    let text = resp
        .text()
        .await
        .map_err(|e| AdapterError::new(502, "api_error", "read_error", e.to_string()))?;
    let parsed = serde_json::from_str::<Value>(&text)
        .map_err(|_| AdapterError::from_upstream(502, &text))?;
    Ok(ChatOutput::Json(parsed))
}

pub async fn embeddings(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    api_key: &str,
    model_id: &str,
    payload: &Value,
) -> Result<Value, AdapterError> {
    let base = provider.base_url.trim_end_matches('/');
    let url = format!("{base}/embeddings");

    let mut body = payload.clone();
    if let Some(obj) = body.as_object_mut() {
        obj.insert("model".to_string(), json!(model_id));
    }

    let resp = build_auth_headers(client.post(&url), provider, api_key)
        .timeout(Duration::from_millis(provider.timeout_ms))
        .json(&body)
        .send()
        .await
        .map_err(|e| AdapterError::new(502, "api_error", "network_error", e.to_string()))?;

    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    if status >= 400 {
        return Err(AdapterError::from_upstream(status, &text));
    }
    serde_json::from_str::<Value>(&text).map_err(|_| AdapterError::from_upstream(502, &text))
}

pub async fn images_generations(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    api_key: &str,
    model_id: &str,
    payload: &Value,
) -> Result<Value, AdapterError> {
    let base = provider.base_url.trim_end_matches('/');
    let url = format!("{base}/images/generations");

    let mut body = payload.clone();
    if let Some(obj) = body.as_object_mut() {
        obj.insert("model".to_string(), json!(model_id));
    }

    let resp = build_auth_headers(client.post(&url), provider, api_key)
        .timeout(Duration::from_millis(provider.timeout_ms))
        .json(&body)
        .send()
        .await
        .map_err(|e| AdapterError::new(502, "api_error", "network_error", e.to_string()))?;

    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    if status >= 400 {
        return Err(AdapterError::from_upstream(status, &text));
    }
    serde_json::from_str::<Value>(&text).map_err(|_| AdapterError::from_upstream(502, &text))
}

pub async fn audio_speech(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    api_key: &str,
    model_id: &str,
    payload: &Value,
) -> Result<(String, Body), AdapterError> {
    let base = provider.base_url.trim_end_matches('/');
    let url = format!("{base}/audio/speech");

    let mut body = payload.clone();
    if let Some(obj) = body.as_object_mut() {
        obj.insert("model".to_string(), json!(model_id));
    }

    let resp = build_auth_headers(client.post(&url), provider, api_key)
        .timeout(Duration::from_millis(provider.timeout_ms))
        .json(&body)
        .send()
        .await
        .map_err(|e| AdapterError::new(502, "api_error", "network_error", e.to_string()))?;

    let status = resp.status().as_u16();
    if status >= 400 {
        let text = resp.text().await.unwrap_or_default();
        return Err(AdapterError::from_upstream(status, &text));
    }

    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("audio/mpeg")
        .to_string();

    let byte_stream = resp
        .bytes_stream()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()));
    Ok((content_type, Body::from_stream(byte_stream)))
}

pub async fn discover_models(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    api_key: &str,
) -> Result<Vec<String>, AdapterError> {
    let base = provider.base_url.trim_end_matches('/');
    let endpoint = provider.models_endpoint.as_deref().unwrap_or("/models");
    let url = format!("{base}{endpoint}");

    let resp = build_auth_headers(client.get(&url), provider, api_key)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| AdapterError::new(502, "api_error", "network_error", e.to_string()))?;

    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    if status >= 400 {
        return Err(AdapterError::from_upstream(status, &text));
    }
    let parsed: Value =
        serde_json::from_str(&text).map_err(|_| AdapterError::from_upstream(502, &text))?;
    let ids = parsed
        .get("data")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("id").and_then(|id| id.as_str()).map(String::from))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(ids)
}
