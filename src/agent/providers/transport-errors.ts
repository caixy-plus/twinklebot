import { isContextOverflowError } from "../context.js";
import type { ModelStreamPhase, ModelStreamProgress } from "../../shared/config.js";

const MAX_CAUSE_DEPTH = 3;

const BILLING_HARD_ERROR_RE =
  /insufficient_quota|quota exceeded|out of budget|available balance|monthly usage limit|billing/i;

const TRANSIENT_TRANSPORT_RE =
  /\bterminated\b|econnreset|econnrefused|etimedout|epipe|ehostunreach|enetunreach|eai_again|und_err_socket|und_err_connect_timeout|und_err_headers_timeout|und_err_body_timeout|und_err_closed|socket hang up|other side closed|premature close|fetch failed|overloaded|server_busy|rate.?limit|too many requests|service.*unavailable|stream disconnected|connection reset|network error/i;

function readErrorParts(err: unknown): { code: string; message: string } {
  if (!err || typeof err !== "object") {
    return { code: "", message: String(err ?? "").trim() };
  }
  const obj = err as Record<string, any>;
  const code = typeof obj.code === "string" || typeof obj.code === "number"
    ? String(obj.code).trim()
    : "";
  const message = typeof obj.message === "string"
    ? obj.message.trim()
    : "";
  return { code, message };
}

/**
 * Collects top-level and up to 3 levels of nested `err.cause` codes/messages
 * into a single diagnostic string for error classification.
 */
export function collectErrorDiagnosticText(err: unknown): string {
  if (!err) return "";
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  for (let depth = 0; cur && depth <= MAX_CAUSE_DEPTH; depth++) {
    if (typeof cur === "object") {
      if (seen.has(cur)) break;
      seen.add(cur);
    }
    const { code, message } = readErrorParts(cur);
    if (code) parts.push(code);
    if (message) parts.push(message);
    if (typeof cur !== "object") break;
    cur = (cur as Record<string, any>).cause;
  }
  if (parts.length === 0) {
    return String(err).trim();
  }
  return parts.join(" | ");
}

/**
 * Formats an error with up to 3 levels of underlying `err.cause` details
 * so transport failures like `fetch failed` or `terminated` expose root causes.
 */
export function formatErrorWithCause(err: unknown): string {
  if (!err) return "unknown error";
  const top = readErrorParts(err);
  const topMsg = top.message || (typeof err === "object" ? String(err) : String(err).trim()) || "unknown error";

  const causes: string[] = [];
  const seen = new Set<unknown>();
  if (typeof err === "object") seen.add(err);

  let cur: unknown = typeof err === "object" ? (err as Record<string, any>).cause : undefined;
  for (let depth = 0; cur && depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof cur === "object") {
      if (seen.has(cur)) break;
      seen.add(cur);
    }
    const { code, message } = readErrorParts(cur);
    const dedupMsg = message && message !== topMsg ? message : "";
    let formatted = "";
    if (code && dedupMsg) {
      formatted = `${code}: ${dedupMsg}`;
    } else if (code) {
      formatted = code;
    } else if (dedupMsg) {
      formatted = dedupMsg;
    }
    if (formatted && !causes.includes(formatted)) {
      causes.push(formatted);
    }
    if (typeof cur !== "object") break;
    cur = (cur as Record<string, any>).cause;
  }

  return causes.length > 0 ? `${topMsg} (${causes.join("; ")})` : topMsg;
}

/**
 * Classifies transient HTTP, rate-limit, network, and mid-stream termination errors
 * (including nested `err.cause` details) as safe for automatic retry.
 */
export function isTransientProviderError(err: any): boolean {
  if (!err || isContextOverflowError(err)) return false;
  const diag = collectErrorDiagnosticText(err);
  if (BILLING_HARD_ERROR_RE.test(diag)) {
    return false;
  }
  const status = Number(err?.status ?? err?.statusCode ?? 0);
  if (status === 429 || status === 408 || (status >= 500 && status <= 599)) {
    return true;
  }
  return TRANSIENT_TRANSPORT_RE.test(diag);
}

/**
 * Throttles mid-stream SSE progress notifications so long reasoning/code generations
 * surface live phase and elapsed time without flooding the UI.
 */
export function createStreamProgressReporter(
  onStreamProgress?: (progress: ModelStreamProgress) => void,
  minDelayMs = 2500,
  intervalMs = 10_000
) {
  const startedAt = Date.now();
  let lastPhase: ModelStreamPhase | "" = "";
  let lastToolName = "";
  let lastEmitAt = 0;
  let reasoningChars = 0;
  let contentChars = 0;
  let toolArgChars = 0;

  return {
    record(
      phase: ModelStreamPhase,
      {
        deltaChars = 0,
        toolName = "",
      }: { deltaChars?: number; toolName?: string } = {}
    ) {
      if (phase === "thinking") reasoningChars += Math.max(0, deltaChars);
      else if (phase === "content") contentChars += Math.max(0, deltaChars);
      else if (phase === "tool_call") toolArgChars += Math.max(0, deltaChars);

      if (!onStreamProgress) return;
      const now = Date.now();
      const elapsedMs = Math.max(0, now - startedAt);
      if (elapsedMs < minDelayMs) return;

      const phaseChanged =
        phase !== lastPhase ||
        (phase === "tool_call" && Boolean(toolName) && toolName !== lastToolName);
      const due = lastEmitAt === 0 || now - lastEmitAt >= intervalMs;
      if (!phaseChanged && !due) return;

      lastPhase = phase;
      if (phase === "tool_call" && toolName) {
        lastToolName = toolName;
      } else if (phase !== "tool_call") {
        lastToolName = "";
      }
      lastEmitAt = now;
      try {
        onStreamProgress({
          phase,
          ...(phase === "tool_call" && lastToolName ? { toolName: lastToolName } : {}),
          elapsedMs,
          reasoningChars,
          contentChars,
          toolArgChars,
        });
      } catch {
        // Never allow UI progress observers to abort model streaming
      }
    },
  };
}
