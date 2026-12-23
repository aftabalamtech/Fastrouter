import crypto from "node:crypto";
import path from "node:path";

const SESSION_TOKENS = new Map<string, { createdAt: number }>();
const SESSION_TTL_MS = 1000 * 60 * 60 * 12;

export function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return "****";
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(":");
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function verifyEnvPassword(password: string, envPass: string): boolean {
  const a = Buffer.from(password);
  const b = Buffer.from(envPass);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function hashVirtualKey(key: string): string {
  return crypto.createHash("sha256").update(key).digest("hex");
}

export function generateVirtualKey(): { plaintext: string; prefix: string; hash: string } {
  const raw = crypto.randomBytes(24).toString("base64url");
  const plaintext = `fr-${raw}`;
  return {
    plaintext,
    prefix: `fr-${raw.slice(0, 6)}...${raw.slice(-4)}`,
    hash: hashVirtualKey(plaintext),
  };
}

export function createSessionToken(): string {
  const token = crypto.randomBytes(32).toString("base64url");
  SESSION_TOKENS.set(token, { createdAt: Date.now() });
  return token;
}

export function verifySessionToken(token: string | undefined): boolean {
  if (!token) return false;
  const record = SESSION_TOKENS.get(token);
  if (!record) return false;
  if (Date.now() - record.createdAt > SESSION_TTL_MS) {
    SESSION_TOKENS.delete(token);
    return false;
  }
  return true;
}

export function revokeSessionToken(token: string | undefined): void {
  if (token) SESSION_TOKENS.delete(token);
}

export function safeProviderYamlPath(providersDir: string, providerId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(providerId)) {
    throw new Error("Provider id must contain only ASCII letters, digits, '-' or '_'");
  }
  const base = path.resolve(providersDir);
  const resolved = path.resolve(base, `${providerId}.yaml`);
  if (!resolved.startsWith(base + path.sep)) {
    throw new Error("Invalid provider file path");
  }
  return resolved;
}

export function validateExternalUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL format");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// upstream URLs are allowed");
  }

  const allowPrivate = process.env.ALLOW_PRIVATE_UPSTREAMS === "true";
  if (!allowPrivate) {
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "0.0.0.0" ||
      host === "169.254.169.254" ||
      host.endsWith(".local") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host.startsWith("169.254.")
    ) {
      throw new Error("Private or loopback upstream addresses are disabled unless ALLOW_PRIVATE_UPSTREAMS=true");
    }
  }
  return parsed;
}

const RPM_BUCKETS = new Map<string, number[]>();

export function checkRateLimit(bucketKey: string, limitPerMinute: number): boolean {
  if (limitPerMinute <= 0) return true;
  const now = Date.now();
  const windowStart = now - 60_000;
  const hits = (RPM_BUCKETS.get(bucketKey) ?? []).filter((t) => t > windowStart);
  if (hits.length >= limitPerMinute) {
    RPM_BUCKETS.set(bucketKey, hits);
    return false;
  }
  hits.push(now);
  RPM_BUCKETS.set(bucketKey, hits);
  return true;
}
