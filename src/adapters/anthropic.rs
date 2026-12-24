use axum::body::Body;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;

use crate::adapters::{build_auth_headers, make_sse_chunk, AdapterError, ChatOutput};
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
    let url = format!("{base}/v1/messages");

    let mut system_parts = Vec::new();
    let mut messages_out = Vec::new();

    if let Some(messages) = payload.get("messages").and_then(|v| v.as_array()) {
        for msg in messages {
            let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("user");
            if role == "system" {
                if let Some(s) = msg.get("content").and_then(|v| v.as_str()) {
                    system_parts.push(s.to_string());
                }
                continue;
            }
            if role == "tool" {
                let tool_call_id = msg
                    .get("tool_call_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool");
                let content = msg.get("content").and_then(|v| v.as_str()).unwrap_or("");
                messages_out.push(json!({
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": tool_call_id,
                        "content": content
                    }]
                }));
                continue;
            }
            let content = msg.get("content").cloned().unwrap_or(json!(""));
            messages_out.push(json!({
                "role": if role == "assistant" { "assistant" } else { "user" },
                "content": translate_content(content)
            }));
        }
    }

    let max_tokens = payload
        .get("max_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(2048);

    let mut body = json!({
        "model": model_id,
        "max_tokens": max_tokens,
        "messages": messages_out,
        "stream": stream
    });

    if !system_parts.is_empty() {
        body["system"] = json!(system_parts.join("\n"));
    }
    if let Some(temp) = payload.get("temperature") {
        body["temperature"] = temp.clone();
    }
    if let Some(tools) = payload.get("tools").and_then(|v| v.as_array()) {
        let converted: Vec<Value> = tools
            .iter()
            .filter_map(|t| {
                let f = t.get("function")?;
                Some(json!({
                    "name": f.get("name")?.clone(),
                    "description": f.get("description").cloned().unwrap_or(json!("")),
                    "input_schema": f.get("parameters").cloned().unwrap_or(json!({"type": "object"}))
                }))
            })
            .collect();
        if !converted.is_empty() {
            body["tools"] = json!(converted);
        }
    }

    let mut req = build_auth_headers(client.post(&url), provider, api_key)
        .timeout(Duration::from_millis(provider.timeout_ms))
        .json(&body);

    if !provider.headers.contains_key("anthropic-version") {
        req = req.header("anthropic-version", "2023-06-01");
    }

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
        let model_owned = model_id.to_string();
        let sse_stream = futures_util::stream::unfold(
            (resp.bytes_stream(), String::new(), model_owned, false),
            |(mut upstream, mut buf, model, done)| async move {
                if done {
                    return None;
                }
                loop {
                    if let Some(nl) = buf.find('\n') {
                        let line = buf[..nl].trim().to_string();
                        buf.drain(..=nl);
                        if let Some(data) = line.strip_prefix("data:") {
                            let payload_str = data.trim();
                            if let Ok(ev) = serde_json::from_str::<Value>(payload_str) {
                                let ev_type = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
                                if ev_type == "content_block_delta" {
                                    if let Some(text) =
                                        ev.pointer("/delta/text").and_then(|v| v.as_str())
                                    {
                                        let chunk = make_sse_chunk(&model, json!({ "content": text }), None);
                                        return Some((
                                            Ok::<bytes::Bytes, std::io::Error>(bytes::Bytes::from(chunk)),
                                            (upstream, buf, model, false),
                                        ));
                                    }
                                } else if ev_type == "message_stop" {
                                    let out = format!(
                                        "{}data: [DONE]\n\n",
                                        make_sse_chunk(&model, json!({}), Some("stop"))
                                    );
                                    return Some((
                                        Ok::<bytes::Bytes, std::io::Error>(bytes::Bytes::from(out)),
                                        (upstream, buf, model, true),
                                    ));
                                }
                            }
                        }
                        continue;
                    }
                    match upstream.next().await {
                        Some(Ok(bytes)) => {
                            buf.push_str(&String::from_utf8_lossy(&bytes));
                        }
                        Some(Err(e)) => {
                            return Some((
                                Err(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())),
                                (upstream, buf, model, true),
                            ));
                        }
                        None => {
                            let out = "data: [DONE]\n\n";
                            return Some((
                                Ok::<bytes::Bytes, std::io::Error>(bytes::Bytes::from(out)),
                                (upstream, buf, model, true),
                            ));
                        }
                    }
                }
            },
        );
        return Ok(ChatOutput::Sse(Body::from_stream(sse_stream)));
    }

    let text = resp
        .text()
        .await
        .map_err(|e| AdapterError::new(502, "api_error", "read_error", e.to_string()))?;
    let parsed: Value =
        serde_json::from_str(&text).map_err(|_| AdapterError::from_upstream(502, &text))?;

    let mut content_text = String::new();
    let mut tool_calls = Vec::new();
    if let Some(blocks) = parsed.get("content").and_then(|v| v.as_array()) {
        for block in blocks {
            match block.get("type").and_then(|v| v.as_str()) {
                Some("text") => {
                    if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
                        content_text.push_str(t);
                    }
                }
                Some("tool_use") => {
                    tool_calls.push(json!({
                        "id": block.get("id").cloned().unwrap_or(json!("call_0")),
                        "type": "function",
                        "function": {
                            "name": block.get("name").cloned().unwrap_or(json!("")),
                            "arguments": serde_json::to_string(&block.get("input").cloned().unwrap_or(json!({}))).unwrap_or_default()
                        }
                    }));
                }
                _ => {}
            }
        }
    }

    let mut message = json!({
        "role": "assistant",
        "content": content_text
    });
    if !tool_calls.is_empty() {
        message["tool_calls"] = json!(tool_calls);
    }

    let prompt_tokens = parsed
        .pointer("/usage/input_tokens")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let completion_tokens = parsed
        .pointer("/usage/output_tokens")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);

    Ok(ChatOutput::Json(json!({
        "id": parsed.get("id").cloned().unwrap_or(json!(format!("chatcmpl-{}", uuid::Uuid::new_v4().simple()))),
        "object": "chat.completion",
        "created": crate::state::now_ms() / 1000,
        "model": model_id,
        "choices": [{
            "index": 0,
            "message": message,
            "finish_reason": if !tool_calls.is_empty() { "tool_calls" } else { "stop" }
        }],
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens
        }
    })))
}

fn translate_content(content: Value) -> Value {
    match content {
        Value::String(s) => Value::String(s),
        Value::Array(parts) => {
            let mapped: Vec<Value> = parts
                .into_iter()
                .filter_map(|p| {
                    let kind = p.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    if kind == "text" {
                        Some(json!({
                            "type": "text",
                            "text": p.get("text").cloned().unwrap_or(json!(""))
                        }))
                    } else if kind == "image_url" {
                        let url = p.pointer("/image_url/url").and_then(|v| v.as_str())?;
                        if let Some(rest) = url.strip_prefix("data:") {
                            let (meta, data) = rest.split_once(";base64,")?;
                            Some(json!({
                                "type": "image",
                                "source": {
                                    "type": "base64",
                                    "media_type": meta,
                                    "data": data
                                }
                            }))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                })
                .collect();
            json!(mapped)
        }
        other => other,
    }
}
