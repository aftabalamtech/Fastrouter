use serde_json::{json, Value};
use std::time::Duration;

use crate::adapters::{build_auth_headers, extract_messages_text, AdapterError};
use crate::config::ProviderConfig;

pub async fn chat_completions(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    api_key: &str,
    model_id: &str,
    payload: &Value,
) -> Result<Value, AdapterError> {
    let spec = provider.json_mapper.as_ref().ok_or_else(|| {
        AdapterError::new(
            400,
            "invalid_request_error",
            "missing_json_mapper",
            "Provider uses json_mapper adapter without a json_mapper YAML block",
        )
    })?;

    let base = provider.base_url.trim_end_matches('/');
    let endpoint = spec.endpoint.replace("{{model}}", model_id);
    let url = format!("{base}{endpoint}");
    let (system_text, prompt_text) = extract_messages_text(payload);
    let rendered = render_template(&spec.body_template, model_id, &system_text, &prompt_text);

    let method = reqwest::Method::from_bytes(spec.method.to_uppercase().as_bytes())
        .unwrap_or(reqwest::Method::POST);

    let resp = build_auth_headers(client.request(method, &url), provider, api_key)
        .timeout(Duration::from_millis(provider.timeout_ms))
        .json(&rendered)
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
    let content = extract_path(&parsed, &spec.response_text_path)
        .and_then(|v| v.as_str().map(String::from).or_else(|| Some(v.to_string())))
        .unwrap_or_default();

    Ok(json!({
        "id": format!("chatcmpl-{}", uuid::Uuid::new_v4().simple()),
        "object": "chat.completion",
        "created": crate::state::now_ms() / 1000,
        "model": model_id,
        "choices": [{
            "index": 0,
            "message": { "role": "assistant", "content": content },
            "finish_reason": "stop"
        }],
        "usage": { "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 }
    }))
}

fn render_template(val: &Value, model: &str, system: &str, prompt: &str) -> Value {
    match val {
        Value::String(s) => Value::String(
            s.replace("{{model}}", model)
                .replace("{{system}}", system)
                .replace("{{prompt}}", prompt),
        ),
        Value::Array(arr) => Value::Array(
            arr.iter()
                .map(|item| render_template(item, model, system, prompt))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                out.insert(k.clone(), render_template(v, model, system, prompt));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub fn extract_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    if path.trim().is_empty() {
        return Some(root);
    }
    let mut current = root;
    for segment in path.split('.') {
        if let Ok(idx) = segment.parse::<usize>() {
            current = current.get(idx)?;
        } else {
            current = current.get(segment)?;
        }
    }
    Some(current)
}
