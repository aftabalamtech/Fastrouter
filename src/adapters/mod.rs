pub mod anthropic;
pub mod gemini;
pub mod json_mapper;
pub mod multipart;
pub mod openai_compat;

use axum::body::Body;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};

use crate::config::ProviderConfig;

#[derive(Debug, Clone)]
pub struct AdapterError {
    pub status: u16,
    pub error_type: String,
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

impl AdapterError {
    pub fn new(status: u16, error_type: impl Into<String>, code: impl Into<String>, message: impl Into<String>) -> Self {
        let retryable = matches!(status, 408 | 429 | 500 | 502 | 503 | 504);
        Self {
            status,
            error_type: error_type.into(),
            code: code.into(),
            message: message.into(),
            retryable,
        }
    }

    pub fn from_upstream(status: u16, raw_body: &str) -> Self {
        let message = extract_clean_error_message(status, raw_body);
        let (error_type, code) = match status {
            401 => ("authentication_error", "invalid_api_key"),
            403 => ("permission_error", "forbidden"),
            404 => ("not_found_error", "model_not_found"),
            429 => ("rate_limit_error", "rate_limit_exceeded"),
            400..=499 => ("invalid_request_error", "bad_request"),
            _ => ("api_error", "upstream_error"),
        };
        Self::new(status, error_type, code, message)
    }

    pub fn into_openai_response(self) -> Response {
        let http_status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::BAD_GATEWAY);
        let body = json!({
            "error": {
                "message": self.message,
                "type": self.error_type,
                "param": Value::Null,
                "code": self.code
            }
        });
        (http_status, axum::Json(body)).into_response()
    }
}

pub fn extract_clean_error_message(status: u16, raw_body: &str) -> String {
    let trimmed = raw_body.trim();
    if trimmed.is_empty() {
        return format!("Upstream provider returned HTTP {status}");
    }
    if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
        if let Some(msg) = parsed.pointer("/error/message").and_then(|v| v.as_str()) {
            return msg.to_string();
        }
        if let Some(msg) = parsed.get("message").and_then(|v| v.as_str()) {
            return msg.to_string();
        }
        if let Some(msg) = parsed.get("detail").and_then(|v| v.as_str()) {
            return msg.to_string();
        }
    }
    if trimmed.starts_with("<!") || trimmed.to_lowercase().contains("<html") {
        return format!("Upstream provider returned an HTML error page (HTTP {status})");
    }
    trimmed.chars().take(400).collect()
}

pub enum ChatOutput {
    Json(Value),
    Sse(Body),
}

pub fn build_auth_headers(
    req: reqwest::RequestBuilder,
    provider: &ProviderConfig,
    api_key: &str,
) -> reqwest::RequestBuilder {
    let mut r = req;
    let header_name = provider.auth_header.trim();
    if !header_name.is_empty() && !api_key.is_empty() {
        let val = if header_name.eq_ignore_ascii_case("authorization")
            && !api_key.to_lowercase().starts_with("bearer ")
        {
            format!("Bearer {api_key}")
        } else {
            api_key.to_string()
        };
        r = r.header(header_name, val);
    }
    for (k, v) in &provider.headers {
        r = r.header(k, v);
    }
    r
}

pub async fn dispatch_chat(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    api_key: &str,
    model_id: &str,
    payload: &Value,
    stream: bool,
) -> Result<ChatOutput, AdapterError> {
    match provider.adapter.as_str() {
        "openai_compat" => {
            openai_compat::chat_completions(client, provider, api_key, model_id, payload, stream).await
        }
        "anthropic" => {
            anthropic::chat_completions(client, provider, api_key, model_id, payload, stream).await
        }
        "gemini" => {
            gemini::chat_completions(client, provider, api_key, model_id, payload, stream).await
        }
        "json_mapper" => {
            let value = json_mapper::chat_completions(client, provider, api_key, model_id, payload).await?;
            Ok(ChatOutput::Json(value))
        }
        other => Err(AdapterError::new(
            400,
            "invalid_request_error",
            "unsupported_adapter",
            format!("Unsupported provider adapter '{other}'"),
        )),
    }
}

pub async fn discover_models(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    api_key: &str,
) -> Result<Vec<String>, AdapterError> {
    match provider.adapter.as_str() {
        "gemini" => gemini::discover_models(client, provider, api_key).await,
        "anthropic" => Ok(provider.models.iter().map(|m| m.id.clone()).collect()),
        _ => openai_compat::discover_models(client, provider, api_key).await,
    }
}

pub fn extract_messages_text(payload: &Value) -> (String, String) {
    let mut system_parts = Vec::new();
    let mut user_parts = Vec::new();
    if let Some(messages) = payload.get("messages").and_then(|v| v.as_array()) {
        for msg in messages {
            let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("user");
            let content = match msg.get("content") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Array(arr)) => arr
                    .iter()
                    .filter_map(|p| {
                        if p.get("type").and_then(|t| t.as_str()) == Some("text") {
                            p.get("text").and_then(|t| t.as_str()).map(String::from)
                        } else {
                            None
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n"),
                _ => String::new(),
            };
            if role == "system" {
                system_parts.push(content);
            } else {
                user_parts.push(content);
            }
        }
    }
    (system_parts.join("\n"), user_parts.join("\n"))
}

pub fn make_sse_chunk(model: &str, delta: Value, finish_reason: Option<&str>) -> String {
    let frame = json!({
        "id": format!("chatcmpl-{}", uuid::Uuid::new_v4().simple()),
        "object": "chat.completion.chunk",
        "created": crate::state::now_ms() / 1000,
        "model": model,
        "choices": [{
            "index": 0,
            "delta": delta,
            "finish_reason": finish_reason
        }]
    });
    format!("data: {frame}\n\n")
}
