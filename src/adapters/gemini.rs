use axum::body::Body;
use base64::Engine;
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
    let endpoint = if stream {
        format!("{base}/v1beta/models/{model_id}:streamGenerateContent?alt=sse")
    } else {
        format!("{base}/v1beta/models/{model_id}:generateContent")
    };

    let mut system_parts = Vec::new();
    let mut contents = Vec::new();
    if let Some(messages) = payload.get("messages").and_then(|v| v.as_array()) {
        for msg in messages {
            let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("user");
            if role == "system" {
                if let Some(text) = msg.get("content").and_then(|v| v.as_str()) {
                    system_parts.push(text.to_string());
                }
                continue;
            }
            let gemini_role = if role == "assistant" { "model" } else { "user" };
            let parts = translate_parts(msg.get("content"));
            if !parts.is_empty() {
                contents.push(json!({ "role": gemini_role, "parts": parts }));
            }
        }
    }

    let mut body = json!({ "contents": contents });
    if !system_parts.is_empty() {
        body["systemInstruction"] = json!({
            "parts": [{ "text": system_parts.join("\n") }]
        });
    }

    let mut gen_cfg = serde_json::Map::new();
    if let Some(temp) = payload.get("temperature") {
        gen_cfg.insert("temperature".to_string(), temp.clone());
    }
    if let Some(max_tok) = payload.get("max_tokens") {
        gen_cfg.insert("maxOutputTokens".to_string(), max_tok.clone());
    }
    if payload
        .pointer("/response_format/type")
        .and_then(|v| v.as_str())
        == Some("json_object")
    {
        gen_cfg.insert("responseMimeType".to_string(), json!("application/json"));
    }
    if !gen_cfg.is_empty() {
        body["generationConfig"] = Value::Object(gen_cfg);
    }

    if let Some(tools) = payload.get("tools").and_then(|v| v.as_array()) {
        let decls: Vec<Value> = tools
            .iter()
            .filter_map(|t| {
                let f = t.get("function")?;
                Some(json!({
                    "name": f.get("name")?.clone(),
                    "description": f.get("description").cloned().unwrap_or(json!("")),
                    "parameters": f.get("parameters").cloned().unwrap_or(json!({"type": "object"}))
                }))
            })
            .collect();
        if !decls.is_empty() {
            body["tools"] = json!([{ "functionDeclarations": decls }]);
        }
    }

    let resp = build_auth_headers(client.post(&endpoint), provider, api_key)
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
                            let s = data.trim();
                            if let Ok(ev) = serde_json::from_str::<Value>(s) {
                                if let Some(text) = ev
                                    .pointer("/candidates/0/content/parts/0/text")
                                    .and_then(|v| v.as_str())
                                {
                                    let chunk =
                                        make_sse_chunk(&model, json!({ "content": text }), None);
                                    return Some((
                                        Ok::<bytes::Bytes, std::io::Error>(bytes::Bytes::from(chunk)),
                                        (upstream, buf, model, false),
                                    ));
                                }
                            }
                        }
                        continue;
                    }
                    match upstream.next().await {
                        Some(Ok(bytes)) => buf.push_str(&String::from_utf8_lossy(&bytes)),
                        Some(Err(e)) => {
                            return Some((
                                Err(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())),
                                (upstream, buf, model, true),
                            ));
                        }
                        None => {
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
    if let Some(parts) = parsed
        .pointer("/candidates/0/content/parts")
        .and_then(|v| v.as_array())
    {
        for (i, part) in parts.iter().enumerate() {
            if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
                content_text.push_str(t);
            }
            if let Some(fc) = part.get("functionCall") {
                tool_calls.push(json!({
                    "id": format!("call_{i}"),
                    "type": "function",
                    "function": {
                        "name": fc.get("name").cloned().unwrap_or(json!("")),
                        "arguments": serde_json::to_string(&fc.get("args").cloned().unwrap_or(json!({}))).unwrap_or_default()
                    }
                }));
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
        .pointer("/usageMetadata/promptTokenCount")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let completion_tokens = parsed
        .pointer("/usageMetadata/candidatesTokenCount")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);

    Ok(ChatOutput::Json(json!({
        "id": format!("chatcmpl-{}", uuid::Uuid::new_v4().simple()),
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

pub async fn embeddings(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    api_key: &str,
    model_id: &str,
    payload: &Value,
) -> Result<Value, AdapterError> {
    let base = provider.base_url.trim_end_matches('/');
    let url = format!("{base}/v1beta/models/{model_id}:embedContent");

    let input_text = match payload.get("input") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(arr)) => arr
            .first()
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        _ => String::new(),
    };

    let body = json!({
        "content": { "parts": [{ "text": input_text }] }
    });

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
    let parsed: Value =
        serde_json::from_str(&text).map_err(|_| AdapterError::from_upstream(502, &text))?;
    let values = parsed
        .pointer("/embedding/values")
        .cloned()
        .unwrap_or(json!([]));

    Ok(json!({
        "object": "list",
        "model": model_id,
        "data": [{
            "object": "embedding",
            "index": 0,
            "embedding": values
        }],
        "usage": { "prompt_tokens": 0, "total_tokens": 0 }
    }))
}

pub async fn audio_speech(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    api_key: &str,
    model_id: &str,
    payload: &Value,
) -> Result<(String, Vec<u8>), AdapterError> {
    let base = provider.base_url.trim_end_matches('/');
    let url = format!("{base}/v1beta/models/{model_id}:generateContent");

    let input = payload.get("input").and_then(|v| v.as_str()).unwrap_or("");
    let voice = payload.get("voice").and_then(|v| v.as_str()).unwrap_or("Kore");

    let body = json!({
        "contents": [{ "parts": [{ "text": input }] }],
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": {
                "voiceConfig": {
                    "prebuiltVoiceConfig": { "voiceName": voice }
                }
            }
        }
    });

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

    let parsed: Value =
        serde_json::from_str(&text).map_err(|_| AdapterError::from_upstream(502, &text))?;
    let inline = parsed
        .pointer("/candidates/0/content/parts/0/inlineData")
        .ok_or_else(|| AdapterError::new(502, "api_error", "empty_audio", "No audio returned by provider"))?;
    let b64 = inline
        .get("data")
        .and_then(|v| v.as_str())
        .ok_or_else(|| AdapterError::new(502, "api_error", "empty_audio", "Missing inline audio data"))?;
    let mime = inline
        .get("mimeType")
        .and_then(|v| v.as_str())
        .unwrap_or("audio/pcm");
    let pcm_bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| AdapterError::new(502, "api_error", "decode_error", e.to_string()))?;

    if mime.contains("wav") {
        Ok(("audio/wav".to_string(), pcm_bytes))
    } else {
        Ok(("audio/wav".to_string(), wrap_pcm16_as_wav(&pcm_bytes, 24000, 1)))
    }
}

pub async fn transcribe_audio(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    api_key: &str,
    model_id: &str,
    bytes: &[u8],
    mime_type: &str,
) -> Result<Value, AdapterError> {
    let base = provider.base_url.trim_end_matches('/');
    let url = format!("{base}/v1beta/models/{model_id}:generateContent");
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);

    let body = json!({
        "contents": [{
            "parts": [
                { "text": "Transcribe the following audio accurately. Return only the transcript." },
                { "inlineData": { "mimeType": mime_type, "data": encoded } }
            ]
        }]
    });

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
    let parsed: Value =
        serde_json::from_str(&text).map_err(|_| AdapterError::from_upstream(502, &text))?;
    let transcript = parsed
        .pointer("/candidates/0/content/parts/0/text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    Ok(json!({ "text": transcript }))
}

pub async fn discover_models(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    api_key: &str,
) -> Result<Vec<String>, AdapterError> {
    let base = provider.base_url.trim_end_matches('/');
    let url = format!("{base}/v1beta/models");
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
        .get("models")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    m.get("name")
                        .and_then(|n| n.as_str())
                        .map(|s| s.strip_prefix("models/").unwrap_or(s).to_string())
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(ids)
}

fn translate_parts(content: Option<&Value>) -> Vec<Value> {
    match content {
        Some(Value::String(s)) => vec![json!({ "text": s })],
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|p| {
                let t = p.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if t == "text" {
                    Some(json!({ "text": p.get("text").cloned().unwrap_or(json!("")) }))
                } else if t == "image_url" {
                    let url = p.pointer("/image_url/url").and_then(|v| v.as_str())?;
                    let rest = url.strip_prefix("data:")?;
                    let (mime, data) = rest.split_once(";base64,")?;
                    Some(json!({ "inlineData": { "mimeType": mime, "data": data } }))
                } else {
                    None
                }
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn wrap_pcm16_as_wav(pcm: &[u8], sample_rate: u32, channels: u16) -> Vec<u8> {
    let byte_rate = sample_rate * (channels as u32) * 2;
    let block_align = channels * 2;
    let data_len = pcm.len() as u32;
    let mut wav = Vec::with_capacity(44 + pcm.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&channels.to_le_bytes());
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&byte_rate.to_le_bytes());
    wav.extend_from_slice(&block_align.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    wav.extend_from_slice(pcm);
    wav
}
