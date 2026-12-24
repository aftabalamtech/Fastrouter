use reqwest::multipart::{Form, Part};
use serde_json::Value;
use std::time::Duration;

use crate::adapters::{build_auth_headers, AdapterError};
use crate::config::ProviderConfig;

pub async fn forward_transcription(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    api_key: &str,
    model_id: &str,
    file_name: String,
    mime_type: String,
    file_bytes: Vec<u8>,
    language: Option<String>,
) -> Result<Value, AdapterError> {
    let base = provider.base_url.trim_end_matches('/');
    let url = format!("{base}/audio/transcriptions");

    let part = Part::bytes(file_bytes)
        .file_name(file_name)
        .mime_str(&mime_type)
        .map_err(|e| AdapterError::new(400, "invalid_request_error", "bad_mime", e.to_string()))?;

    let mut form = Form::new()
        .part("file", part)
        .text("model", model_id.to_string());
    if let Some(lang) = language {
        if !lang.is_empty() {
            form = form.text("language", lang);
        }
    }

    let resp = build_auth_headers(client.post(&url), provider, api_key)
        .timeout(Duration::from_millis(provider.timeout_ms))
        .multipart(form)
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
