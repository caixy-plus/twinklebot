import type { ModelAdapter, TokenUsage } from "../shared/config.js";
import { resolveProgressSummaryModel } from "./router.js";
import { compactThinkingSummary } from "../shared/thinking-summary.js";

export function fallbackThinkingSummary(calls: any[] = [], stepNo = 1): string {
  const firstName = String(calls?.[0]?.name || "");
  if (firstName === "run_shell" || firstName === "host_run_shell") {
    return "正在核查运行环境";
  }
  if (firstName === "read_file" || firstName === "host_read_file") {
    return "正在查阅相关文件";
  }
  if (firstName === "write_file" || firstName === "host_write_file") {
    return "正在整理写入文件";
  }
  if (firstName === "web_search") {
    return "正在联网搜索查证";
  }
  if (firstName === "web_fetch") {
    return "正在阅读网页内容";
  }
  if (firstName === "open_url" || firstName.startsWith("browser_")) {
    return "正在浏览网页信息";
  }
  if (
    firstName === "screenshot" ||
    firstName === "click" ||
    firstName === "double_click" ||
    firstName === "right_click" ||
    firstName === "move" ||
    firstName === "drag" ||
    firstName === "scroll" ||
    firstName === "type_text" ||
    firstName === "key" ||
    firstName.startsWith("mcp__kimi_cu__")
  ) {
    return "正在查看桌面操作";
  }
  if (firstName.startsWith("mail_")) {
    return "正在处理邮件请求";
  }
  if (firstName === "generate_image") {
    return "正在绘制所需图片";
  }
  if (firstName === "send_file") {
    return "正在整理发送文件";
  }
  if (
    firstName === "create_bot" ||
    firstName === "send_bot_message" ||
    firstName === "bot_manage"
  ) {
    return "正在协调伙伴处理";
  }
  if (firstName === "schedule_manage") {
    return "正在配置日程提醒";
  }
  if (firstName === "memory_manage") {
    return "正在更新记忆偏好";
  }
  if (firstName === "custom_skill_manage") {
    return "正在处理扩展技能";
  }
  if (
    firstName === "ask_user_choice" ||
    firstName === "propose_draft" ||
    firstName === "request_credential"
  ) {
    return "正在准备交互确认";
  }
  if (stepNo <= 1) {
    return "正在分析当前需求";
  }
  return "正在思考推进任务";
}

export function sanitizeThinkingSummary(rawText = "", fallback = "正在思考推进任务"): string {
  return compactThinkingSummary(rawText) || compactThinkingSummary(fallback) || "正在思考推进任务";
}

export const INTERIM_PROGRESS_COOLDOWN_MS = 15_000;
export const INTERIM_PROGRESS_SILENCE_FALLBACK_MS = 30_000;
export const INTERIM_PROGRESS_MAX_BUBBLES_PER_TURN = 3;
export const INTERIM_PROGRESS_FIRST_MIN_CHARS = 10;
export const INTERIM_PROGRESS_MID_MIN_CHARS = 14;
export const INTERIM_PROGRESS_CLASSIFY_TIMEOUT_MS = 2_500;

export type InterimProgressKind = "progress_update" | "thinking_only";

export interface InterimProgressGateInput {
  text: string;
  stepNo: number;
  emittedVisibleCount: number;
  elapsedSinceTurnStartMs: number;
  elapsedSinceLastVisibleMs: number;
}

export interface InterimProgressGateResult {
  decision: "emit" | "fold" | "classify";
  reason:
    | "empty_or_leak"
    | "too_short_or_filler"
    | "max_bubbles_reached"
    | "cooldown"
    | "first_ack"
    | "silence_fallback"
    | "ambiguous_milestone";
}

export interface DecideInterimProgressOptions extends InterimProgressGateInput {
  userText?: string;
  calls?: any[];
  model?: ModelAdapter | null;
  config?: Record<string, any>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DecideInterimProgressResult {
  emitToUser: boolean;
  interimKind: InterimProgressKind;
  reason: string;
  source: "rule" | "model" | "fallback";
  thinkingSummary?: string;
  usedModel?: string | null;
  usedProviderId?: string | null;
  usage?: TokenUsage | null;
}

const INTERIM_RAW_LEAK_RE =
  /\b(?:run_shell|host_run_shell|mcp__[a-z0-9_]+|read_file|write_file|host_read_file|host_write_file|browser_snapshot|function_call)\b/i;

const INTERIM_PURE_FILLER_RE =
  /^(?:好的|收到|明白|了解|没问题|嗯|行|好嘞|稍等|请稍等|马上|正在处理|我看看|我看一下|我先看看|我再看看|我查一下|我先查一下|我再查一下|我接着查|我继续查|我再核对一下|我先确认一下|ok|okay|sure|got it|on it|let me check|checking)[。.!！？?\s]*$/i;

const INTERIM_LEADING_ACK_RE =
  /^(?:[\u4e00-\u9fffA-Za-z0-9]{1,4}(?:大哥|哥|姐|总|老师|老板|先生|女士|同学|朋友)[，,！!：:\s]*|你好[，,！!\s]*|好的[，,！!\s]*|收到[，,！!\s]*|明白[，,！!\s]*|嗯[，,！!\s]*|ok[，,！!\s]*)/i;

function stripLeadingAckPrefixes(text: string): string {
  let out = text.trim();
  for (let i = 0; i < 2; i += 1) {
    const next = out.replace(INTERIM_LEADING_ACK_RE, "").trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

export function evaluateInterimProgressFastGate(
  input: InterimProgressGateInput
): InterimProgressGateResult {
  const trimmed = String(input?.text || "").trim();
  if (!trimmed || INTERIM_RAW_LEAK_RE.test(trimmed)) {
    return { decision: "fold", reason: "empty_or_leak" };
  }

  const strippedAck = stripLeadingAckPrefixes(trimmed);
  if (
    INTERIM_PURE_FILLER_RE.test(trimmed) ||
    !strippedAck ||
    INTERIM_PURE_FILLER_RE.test(strippedAck)
  ) {
    return { decision: "fold", reason: "too_short_or_filler" };
  }

  const substantive = strippedAck.replace(/[\p{P}\p{S}\s]/gu, "");
  const substantiveChars = Array.from(substantive).length;
  const minChars =
    input.stepNo === 1 && input.emittedVisibleCount === 0
      ? INTERIM_PROGRESS_FIRST_MIN_CHARS
      : INTERIM_PROGRESS_MID_MIN_CHARS;
  if (substantiveChars < minChars) {
    return { decision: "fold", reason: "too_short_or_filler" };
  }

  if (input.stepNo === 1 && input.emittedVisibleCount === 0) {
    return { decision: "emit", reason: "first_ack" };
  }

  if (input.emittedVisibleCount >= INTERIM_PROGRESS_MAX_BUBBLES_PER_TURN) {
    return { decision: "fold", reason: "max_bubbles_reached" };
  }

  if (input.emittedVisibleCount > 0) {
    if (input.elapsedSinceLastVisibleMs < INTERIM_PROGRESS_COOLDOWN_MS) {
      return { decision: "fold", reason: "cooldown" };
    }
    if (input.elapsedSinceLastVisibleMs >= INTERIM_PROGRESS_SILENCE_FALLBACK_MS) {
      return { decision: "emit", reason: "silence_fallback" };
    }
    return { decision: "classify", reason: "ambiguous_milestone" };
  }

  if (input.elapsedSinceTurnStartMs >= INTERIM_PROGRESS_SILENCE_FALLBACK_MS) {
    return { decision: "emit", reason: "silence_fallback" };
  }
  return { decision: "classify", reason: "ambiguous_milestone" };
}

function parseInterimClassifierOutput(rawText = ""): {
  emitToUser: boolean;
  thinkingSummary?: string;
} {
  const stripped = String(rawText || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!stripped) {
    return { emitToUser: false };
  }
  try {
    const parsed = JSON.parse(stripped);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const emitToUser = String((parsed as any).action || "").trim().toLowerCase() === "emit";
      const thinkingSummary = compactThinkingSummary(String((parsed as any).summary || "")) || undefined;
      return { emitToUser, thinkingSummary };
    }
  } catch {
    // Fall through to plain-text fallback below.
  }
  const emitToUser = /\bemit\b/i.test(stripped) && !/\bfold\b/i.test(stripped);
  const thinkingSummary = compactThinkingSummary(stripped) || undefined;
  return { emitToUser, thinkingSummary };
}

export async function decideInterimProgressVisibility(
  opts: DecideInterimProgressOptions
): Promise<DecideInterimProgressResult> {
  const gate = evaluateInterimProgressFastGate(opts);
  if (gate.decision === "emit") {
    return {
      emitToUser: true,
      interimKind: "progress_update",
      reason: gate.reason,
      source: "rule",
    };
  }
  if (gate.decision === "fold") {
    return {
      emitToUser: false,
      interimKind: "thinking_only",
      reason: gate.reason,
      source: "rule",
    };
  }

  const targetModel = resolveProgressSummaryModel(opts.config || {});
  if (!targetModel || !opts.model || typeof opts.model.summarizeTurn !== "function") {
    return {
      emitToUser: false,
      interimKind: "thinking_only",
      reason: "no_classifier_model",
      source: "fallback",
    };
  }

  const timeoutMs = opts.timeoutMs ?? INTERIM_PROGRESS_CLASSIFY_TIMEOUT_MS;
  const timeoutCtrl = new AbortController();
  const combinedSignal =
    opts.signal && typeof AbortSignal?.any === "function"
      ? AbortSignal.any([opts.signal, timeoutCtrl.signal])
      : timeoutCtrl.signal;

  const taskSnippet = Array.from(String(opts.userText || "").replace(/\s+/g, " ").trim())
    .slice(0, 60)
    .join("");
  const candidateSnippet = Array.from(String(opts.text || "").replace(/\s+/g, " ").trim())
    .slice(0, 180)
    .join("");
  const waitedSec = Math.max(
    0,
    Math.round(
      (opts.emittedVisibleCount > 0 ? opts.elapsedSinceLastVisibleMs : opts.elapsedSinceTurnStartMs) /
        1000
    )
  );
  const fallbackLabel = fallbackThinkingSummary(opts.calls || [], opts.stepNo);
  const prompt = [
    taskSnippet ? `任务：${taskSnippet}` : "",
    `已静默：${waitedSec}s`,
    `当前动作：${fallbackLabel}`,
    `候选汇报：${candidateSnippet}`,
  ]
    .filter(Boolean)
    .join("\n");

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const turnPromise = opts.model.summarizeTurn({
      model: targetModel,
      fallbackModel: targetModel,
      thinkingLevel: "none",
      timeoutMs,
      systemInstruction:
        'Classify a mid-task agent progress message. Reply JSON only: {"action":"emit"|"fold","summary":"正在..."}. Use "emit" ONLY for meaningful milestones (root cause found, major phase finished, blocker/plan change worth showing in chat). Use "fold" for routine transitions (checking another file/command). "summary" must be one short Chinese status phrase 「正在+动作和对象」 (8-12 chars), no punctuation, paths, URLs, or tool names.',
      input: [{ type: "user_input", content: [{ type: "text", text: prompt }] }],
      signal: combinedSignal,
    });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timeoutCtrl.abort();
        reject(new Error("interim progress classification timed out"));
      }, timeoutMs);
    });
    turnPromise.catch(() => {});
    const turn = await Promise.race([turnPromise, timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    const parsed = parseInterimClassifierOutput(turn?.text || "");
    return {
      emitToUser: parsed.emitToUser,
      interimKind: parsed.emitToUser ? "progress_update" : "thinking_only",
      reason: parsed.emitToUser ? "milestone_emit" : "routine_fold",
      source: "model",
      thinkingSummary: parsed.thinkingSummary,
      usedModel: turn?.usedModel || targetModel,
      usedProviderId: turn?.usedProviderId || null,
      usage: turn?.usage || null,
    };
  } catch {
    if (timer) clearTimeout(timer);
    return {
      emitToUser: false,
      interimKind: "thinking_only",
      reason: "classifier_fallback",
      source: "fallback",
    };
  }
}

export interface SummarizeThinkingProgressOptions {
  model?: ModelAdapter | null;
  userText?: string;
  calls?: any[];
  stepNo?: number;
  config?: Record<string, any>;
  cache?: Map<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SummarizeThinkingProgressResult {
  text: string;
  source: "model" | "fallback";
  usedModel: string | null;
  usedProviderId?: string | null;
  usage: TokenUsage | null;
}

export async function summarizeThinkingProgress({
  model = null,
  userText = "",
  calls = [],
  stepNo = 1,
  config = {},
  cache,
  signal,
  timeoutMs = 8000,
}: SummarizeThinkingProgressOptions = {}): Promise<SummarizeThinkingProgressResult> {
  const fallback = fallbackThinkingSummary(calls, stepNo);
  const targetModel = resolveProgressSummaryModel(config);
  if (!targetModel || !model || typeof model.summarizeTurn !== "function") {
    return {
      text: fallback,
      source: "fallback",
      usedModel: null,
      usage: null,
    };
  }

  const task = Array.from(userText.replace(/\s+/g, " ").trim()).slice(0, 72).join("");
  const prompt = task ? `进度：${fallback}\n任务：${task}` : `进度：${fallback}`;
  const cacheKey = `${targetModel}\n${prompt}`;
  const cached = cache?.get(cacheKey);
  if (cached) return { text: cached, source: "model", usedModel: null, usage: null };

  const timeoutCtrl = new AbortController();
  const combinedSignal =
    signal && typeof AbortSignal?.any === "function"
      ? AbortSignal.any([signal, timeoutCtrl.signal])
      : timeoutCtrl.signal;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const turnPromise = model.summarizeTurn({
      model: targetModel,
      fallbackModel: targetModel,
      thinkingLevel: "none",
      timeoutMs,
      systemInstruction:
        "Distill the current task progress into an ultra-short Chinese phrase. 一行「正在＋动作和对象」，8–12 字。省略称呼、标点、命令、路径、网址和工具名。",
      input: [{ type: "user_input", content: [{ type: "text", text: prompt }] }],
      signal: combinedSignal,
    });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timeoutCtrl.abort();
        reject(new Error("thinking summary timed out"));
      }, timeoutMs);
    });
    turnPromise.catch(() => {});
    const turn = await Promise.race([turnPromise, timeoutPromise]).finally(() =>
      clearTimeout(timer)
    );

    const text = compactThinkingSummary(turn?.text || "");
    if (text && !combinedSignal.aborted) cache?.set(cacheKey, text);
    return {
      text: text || fallback,
      source: "model",
      usedModel: turn?.usedModel || targetModel,
      usedProviderId: turn?.usedProviderId || null,
      usage: turn?.usage || null,
    };
  } catch {
    return {
      text: fallback,
      source: "fallback",
      usedModel: null,
      usage: null,
    };
  }
}

export default {
  fallbackThinkingSummary,
  sanitizeThinkingSummary,
  summarizeThinkingProgress,
  evaluateInterimProgressFastGate,
  decideInterimProgressVisibility,
};
