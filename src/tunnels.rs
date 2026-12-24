use serde::{Deserialize, Serialize};
use std::process::Stdio;
use std::sync::{Arc, RwLock};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExposureStatus {
    pub state: String,
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logged_in: Option<bool>,
    pub url: Option<String>,
    pub error: Option<String>,
    pub install_hint: String,
}

pub struct TunnelManager {
    port: u16,
    tunnel_child: Mutex<Option<Child>>,
    tunnel_state: Arc<RwLock<ExposureStatus>>,
    tailscale_state: Arc<RwLock<ExposureStatus>>,
}

impl TunnelManager {
    pub fn new(port: u16) -> Self {
        Self {
            port,
            tunnel_child: Mutex::new(None),
            tunnel_state: Arc::new(RwLock::new(ExposureStatus {
                state: "off".to_string(),
                installed: false,
                logged_in: None,
                url: None,
                error: None,
                install_hint: "brew install cloudflared · or https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/".to_string(),
            })),
            tailscale_state: Arc::new(RwLock::new(ExposureStatus {
                state: "off".to_string(),
                installed: false,
                logged_in: Some(false),
                url: None,
                error: None,
                install_hint: "curl -fsSL https://tailscale.com/install.sh | sh && tailscale up".to_string(),
            })),
        }
    }

    pub async fn binary_exists(name: &str) -> bool {
        Command::new(name)
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .is_ok()
    }

    pub async fn snapshot(&self) -> (ExposureStatus, ExposureStatus) {
        let cf_installed = Self::binary_exists("cloudflared").await;
        let ts_installed = Self::binary_exists("tailscale").await;

        let mut tunnel = self.tunnel_state.read().map(|g| g.clone()).unwrap_or_else(|_| ExposureStatus {
            state: "off".to_string(),
            installed: cf_installed,
            logged_in: None,
            url: None,
            error: None,
            install_hint: "Install cloudflared to enable Quick Tunnel".to_string(),
        });
        tunnel.installed = cf_installed;

        let mut tailscale = self.tailscale_state.read().map(|g| g.clone()).unwrap_or_else(|_| ExposureStatus {
            state: "off".to_string(),
            installed: ts_installed,
            logged_in: Some(false),
            url: None,
            error: None,
            install_hint: "Install tailscale to enable Tailscale Funnel".to_string(),
        });
        tailscale.installed = ts_installed;

        (tunnel, tailscale)
    }

    pub async fn enable_tunnel(&self) -> Result<ExposureStatus, String> {
        if !Self::binary_exists("cloudflared").await {
            let msg = "cloudflared CLI is not installed on this host.".to_string();
            if let Ok(mut g) = self.tunnel_state.write() {
                g.installed = false;
                g.state = "error".to_string();
                g.error = Some(msg.clone());
            }
            return Err(msg);
        }

        let _ = self.disable_tunnel().await;
        let local_target = format!("http://127.0.0.1:{}", self.port);

        let mut child = Command::new("cloudflared")
            .args(["tunnel", "--url", &local_target, "--no-autoupdate"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to start cloudflared: {e}"))?;

        if let Ok(mut g) = self.tunnel_state.write() {
            g.installed = true;
            g.state = "starting".to_string();
            g.url = None;
            g.error = None;
        }

        let state_ref = self.tunnel_state.clone();
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(found) = extract_trycloudflare_url(&line) {
                        if let Ok(mut g) = state_ref.write() {
                            g.state = "active".to_string();
                            g.url = Some(format!("{found}/v1"));
                            g.error = None;
                        }
                    }
                }
            });
        }

        let state_ref_out = self.tunnel_state.clone();
        if let Some(stdout) = child.stdout.take() {
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(found) = extract_trycloudflare_url(&line) {
                        if let Ok(mut g) = state_ref_out.write() {
                            g.state = "active".to_string();
                            g.url = Some(format!("{found}/v1"));
                            g.error = None;
                        }
                    }
                }
            });
        }

        *self.tunnel_child.lock().await = Some(child);

        for _ in 0..24 {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            if let Ok(g) = self.tunnel_state.read() {
                if g.state == "active" {
                    return Ok(g.clone());
                }
            }
        }

        Ok(self.tunnel_state.read().unwrap().clone())
    }

    pub async fn disable_tunnel(&self) -> Result<(), String> {
        if let Some(mut child) = self.tunnel_child.lock().await.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        if let Ok(mut g) = self.tunnel_state.write() {
            g.state = "off".to_string();
            g.url = None;
            g.error = None;
        }
        Ok(())
    }

    pub async fn enable_tailscale(&self) -> Result<ExposureStatus, String> {
        if !Self::binary_exists("tailscale").await {
            let msg = "tailscale CLI is not installed on this host.".to_string();
            if let Ok(mut g) = self.tailscale_state.write() {
                g.installed = false;
                g.state = "error".to_string();
                g.error = Some(msg.clone());
            }
            return Err(msg);
        }

        let port_str = self.port.to_string();
        let output = Command::new("tailscale")
            .args(["funnel", "--bg", &port_str])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .await
            .map_err(|e| format!("Failed to invoke tailscale funnel: {e}"))?;

        if !output.status.success() {
            let err_text = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let msg = if err_text.is_empty() {
                "tailscale funnel failed — ensure tailscale is logged in and Funnel is enabled on your tailnet.".to_string()
            } else {
                err_text
            };
            if let Ok(mut g) = self.tailscale_state.write() {
                g.installed = true;
                g.state = "error".to_string();
                g.error = Some(msg.clone());
            }
            return Err(msg);
        }

        let status_out = Command::new("tailscale")
            .args(["status", "--json"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .await
            .ok();

        let dns_url = status_out
            .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok())
            .and_then(|v| {
                v.get("Self")
                    .and_then(|s| s.get("DNSName"))
                    .and_then(|d| d.as_str())
                    .map(|dns| format!("https://{}/v1", dns.trim_end_matches('.')))
            });

        if let Ok(mut g) = self.tailscale_state.write() {
            g.installed = true;
            g.logged_in = Some(dns_url.is_some());
            g.state = if dns_url.is_some() { "active" } else { "starting" }.to_string();
            g.url = dns_url;
            g.error = None;
        }

        Ok(self.tailscale_state.read().unwrap().clone())
    }

    pub async fn disable_tailscale(&self) -> Result<(), String> {
        if Self::binary_exists("tailscale").await {
            let port_str = self.port.to_string();
            let _ = Command::new("tailscale")
                .args(["funnel", "--https=443", "off", &port_str])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
        }
        if let Ok(mut g) = self.tailscale_state.write() {
            g.state = "off".to_string();
            g.url = None;
            g.error = None;
        }
        Ok(())
    }

    pub async fn shutdown(&self) {
        let _ = self.disable_tunnel().await;
    }
}

pub fn normalize_public_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("Public URL must start with http:// or https://".to_string());
    }
    if trimmed.ends_with("/v1") {
        Ok(trimmed.to_string())
    } else {
        Ok(format!("{trimmed}/v1"))
    }
}

fn extract_trycloudflare_url(line: &str) -> Option<String> {
    for token in line.split_whitespace() {
        let clean = token.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != ':' && c != '/' && c != '.' && c != '-');
        if clean.starts_with("https://") && clean.contains(".trycloudflare.com") {
            return Some(clean.trim_end_matches('/').to_string());
        }
    }
    None
}
