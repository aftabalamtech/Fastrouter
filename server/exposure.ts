import { spawn, type ChildProcess } from "node:child_process";

export type ExposureState = "off" | "starting" | "active" | "error";

export interface TunnelStatus {
  state: ExposureState;
  installed: boolean;
  url: string | null;
  error: string | null;
  install_hint: string;
}

export interface TailscaleStatus {
  state: ExposureState;
  installed: boolean;
  logged_in: boolean;
  url: string | null;
  error: string | null;
  install_hint: string;
}

const CLOUDFLARED_HINT =
  "Install cloudflared: macOS `brew install cloudflared` · Linux `curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared` · Windows `winget install Cloudflare.cloudflared`";

const TAILSCALE_HINT =
  "Install & login to Tailscale: https://tailscale.com/download — then run `tailscale up` and enable Funnel in your Tailscale ACLs.";

let cloudflaredProc: ChildProcess | null = null;
let cloudflaredUrl: string | null = null;
let cloudflaredState: ExposureState = "off";
let cloudflaredError: string | null = null;

let tailscaleState: ExposureState = "off";
let tailscaleUrl: string | null = null;
let tailscaleError: string | null = null;

function runQuickCheck(bin: string, args: string[], timeoutMs = 2500): Promise<{ ok: boolean; stdout: string; stderr: string; notFound: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";

    let child: ChildProcess;
    try {
      child = spawn(bin, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      resolve({ ok: false, stdout: "", stderr: String(err), notFound: code === "ENOENT" });
      return;
    }

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        resolve({ ok: false, stdout, stderr: stderr || "Command timed out", notFound: false });
      }
    }, timeoutMs);

    child.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const code = (err as NodeJS.ErrnoException).code;
      resolve({ ok: false, stdout, stderr: err.message, notFound: code === "ENOENT" });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr, notFound: false });
    });
  });
}

function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid server port");
  }
  return port;
}

export function normalizePublicUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("URL cannot be empty");
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Public URL must start with http:// or https://");
  }
  const clean = parsed.toString().replace(/\/+$/, "");
  return clean.endsWith("/v1") ? clean : `${clean}/v1`;
}

export async function getTunnelStatus(): Promise<TunnelStatus> {
  const check = await runQuickCheck("cloudflared", ["--version"]);
  return {
    state: cloudflaredState,
    installed: check.ok && !check.notFound,
    url: cloudflaredUrl,
    error: cloudflaredError,
    install_hint: CLOUDFLARED_HINT,
  };
}

export async function startCloudflareTunnel(portInput: number): Promise<TunnelStatus> {
  const port = validatePort(portInput);
  const check = await runQuickCheck("cloudflared", ["--version"]);
  if (!check.ok || check.notFound) {
    cloudflaredState = "error";
    cloudflaredError = "cloudflared CLI is not installed on this host.";
    return {
      state: "error",
      installed: false,
      url: null,
      error: cloudflaredError,
      install_hint: CLOUDFLARED_HINT,
    };
  }

  if (cloudflaredProc && cloudflaredState === "active" && cloudflaredUrl) {
    return getTunnelStatus();
  }

  stopCloudflareTunnel();
  cloudflaredState = "starting";
  cloudflaredError = null;
  cloudflaredUrl = null;

  const target = `http://127.0.0.1:${port}`;
  const proc = spawn("cloudflared", ["tunnel", "--url", target, "--no-autoupdate"], {
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  cloudflaredProc = proc;

  const urlRegex = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

  await new Promise<void>((resolve) => {
    let resolved = false;
    const done = () => {
      if (!resolved) {
        resolved = true;
        resolve();
      }
    };

    const timeout = setTimeout(() => {
      if (cloudflaredState === "starting") {
        cloudflaredError = "Timed out waiting for Cloudflare Quick Tunnel URL.";
        cloudflaredState = "error";
      }
      done();
    }, 12_000);

    const inspectChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf-8");
      const match = text.match(urlRegex);
      if (match && match[0]) {
        cloudflaredUrl = `${match[0]}/v1`;
        cloudflaredState = "active";
        cloudflaredError = null;
        clearTimeout(timeout);
        done();
      }
    };

    proc.stdout?.on("data", inspectChunk);
    proc.stderr?.on("data", inspectChunk);
    proc.on("error", (err) => {
      cloudflaredState = "error";
      cloudflaredError = err.message;
      clearTimeout(timeout);
      done();
    });
    proc.on("exit", (code) => {
      if (cloudflaredProc === proc) {
        cloudflaredProc = null;
        if (cloudflaredState !== "off") {
          cloudflaredState = code === 0 ? "off" : "error";
          if (code !== 0 && !cloudflaredError) {
            cloudflaredError = `cloudflared exited with code ${code ?? "unknown"}`;
          }
          cloudflaredUrl = null;
        }
      }
      clearTimeout(timeout);
      done();
    });
  });

  return getTunnelStatus();
}

export function stopCloudflareTunnel(): TunnelStatus {
  cloudflaredState = "off";
  cloudflaredUrl = null;
  cloudflaredError = null;
  if (cloudflaredProc) {
    try {
      cloudflaredProc.kill("SIGTERM");
    } catch {
      // ignore
    }
    cloudflaredProc = null;
  }
  return {
    state: "off",
    installed: true,
    url: null,
    error: null,
    install_hint: CLOUDFLARED_HINT,
  };
}

export async function getTailscaleStatus(): Promise<TailscaleStatus> {
  const ver = await runQuickCheck("tailscale", ["version"]);
  if (!ver.ok || ver.notFound) {
    return {
      state: tailscaleState === "active" ? "off" : tailscaleState,
      installed: false,
      logged_in: false,
      url: null,
      error: null,
      install_hint: TAILSCALE_HINT,
    };
  }

  const statusRes = await runQuickCheck("tailscale", ["status", "--json"]);
  let loggedIn = false;
  let dnsName: string | null = null;
  if (statusRes.ok && statusRes.stdout) {
    try {
      const json = JSON.parse(statusRes.stdout) as {
        BackendState?: string;
        Self?: { DNSName?: string };
      };
      loggedIn = json.BackendState === "Running";
      if (json.Self?.DNSName) {
        dnsName = json.Self.DNSName.replace(/\.+$/, "");
      }
    } catch {
      // ignore JSON parse issues
    }
  }

  return {
    state: tailscaleState,
    installed: true,
    logged_in: loggedIn,
    url: tailscaleUrl ?? (tailscaleState === "active" && dnsName ? `https://${dnsName}/v1` : null),
    error: tailscaleError,
    install_hint: TAILSCALE_HINT,
  };
}

export async function enableTailscaleFunnel(portInput: number): Promise<TailscaleStatus> {
  const port = validatePort(portInput);
  const current = await getTailscaleStatus();
  if (!current.installed) {
    tailscaleState = "error";
    tailscaleError = "Tailscale CLI is not installed on this host.";
    return { ...current, state: "error", error: tailscaleError };
  }
  if (!current.logged_in) {
    tailscaleState = "error";
    tailscaleError = "Tailscale is installed but not logged in. Run `tailscale up` first.";
    return { ...current, state: "error", error: tailscaleError };
  }

  const res = await runQuickCheck("tailscale", ["funnel", "--bg", String(port)], 8000);
  if (!res.ok) {
    tailscaleState = "error";
    tailscaleError = (res.stderr || res.stdout || "Failed to enable Tailscale Funnel").trim().slice(0, 300);
    return { ...current, state: "error", error: tailscaleError };
  }

  const statusAfter = await getTailscaleStatus();
  const urlMatch = `${res.stdout}\n${res.stderr}`.match(/https:\/\/[^\s/]+/i);
  tailscaleUrl = urlMatch?.[0] ? `${urlMatch[0]}/v1` : statusAfter.url;
  tailscaleState = "active";
  tailscaleError = null;
  return { ...statusAfter, state: "active", url: tailscaleUrl, error: null };
}

export async function disableTailscaleFunnel(): Promise<TailscaleStatus> {
  const current = await getTailscaleStatus();
  if (current.installed) {
    await runQuickCheck("tailscale", ["funnel", "--https=443", "off"], 5000);
  }
  tailscaleState = "off";
  tailscaleUrl = null;
  tailscaleError = null;
  return { ...current, state: "off", url: null, error: null };
}

export function disposeExposureProcesses(): void {
  stopCloudflareTunnel();
}
