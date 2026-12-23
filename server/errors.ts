import type { Response } from "express";

export interface NormalizedOpenAiError {
  error: {
    message: string;
    type: string;
    code: string;
  };
}

export function buildOpenAiError(status: number, message: string, type?: string, code?: string): NormalizedOpenAiError {
  const mapped = defaultErrorMeta(status);
  return {
    error: {
      message: message.slice(0, 600) || mapped.defaultMessage,
      type: type ?? mapped.type,
      code: code ?? mapped.code,
    },
  };
}

export function normalizeUpstreamErrorPayload(status: number, raw: unknown): NormalizedOpenAiError {
  let msg = "";
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      msg = extractMessage(parsed) || raw;
    } catch {
      msg = raw;
    }
  } else if (raw && typeof raw === "object") {
    msg = extractMessage(raw as Record<string, unknown>);
  }
  if (!msg && raw instanceof Error) {
    msg = raw.message;
  }
  return buildOpenAiError(status, msg || defaultErrorMeta(status).defaultMessage);
}

export function sendOpenAiError(res: Response, status: number, message: string, type?: string, code?: string): void {
  res.status(status).json(buildOpenAiError(status, message, type, code));
}

function extractMessage(obj: Record<string, unknown>): string {
  const err = obj.error;
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const errObj = err as Record<string, unknown>;
    if (typeof errObj.message === "string") return errObj.message;
    if (typeof errObj.status === "string") return errObj.status;
  }
  if (typeof obj.message === "string") return obj.message;
  if (typeof obj.detail === "string") return obj.detail;
  return "";
}

function defaultErrorMeta(status: number): { type: string; code: string; defaultMessage: string } {
  if (status === 400) return { type: "invalid_request_error", code: "bad_request", defaultMessage: "Invalid request payload" };
  if (status === 401 || status === 403) return { type: "authentication_error", code: "invalid_api_key", defaultMessage: "Upstream authentication failed" };
  if (status === 404) return { type: "invalid_request_error", code: "model_not_found", defaultMessage: "Requested model or endpoint not found" };
  if (status === 429) return { type: "rate_limit_error", code: "rate_limit_exceeded", defaultMessage: "Rate limit or quota exceeded" };
  if (status === 504) return { type: "timeout_error", code: "upstream_timeout", defaultMessage: "Upstream request timed out" };
  if (status >= 500) return { type: "server_error", code: "upstream_unavailable", defaultMessage: "Upstream provider returned a server error" };
  return { type: "invalid_request_error", code: "upstream_error", defaultMessage: "Request failed" };
}
