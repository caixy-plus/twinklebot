import type { ModelAdapter, TokenUsage } from "../shared/config.js";
import { resolveProgressSummaryModel } from "./router.js";
import { resolveSummaryThinkingLevel } from "./route-stats.js";
import { compactThinkingSummary } from "../shared/thinking-summary.js";
import { renderPromptSection } from "./prompt-registry.js";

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
  if (firstName.startsWith("mcp__mobile_mcp__")) {
    if (firstName.endsWith("__mobile_launch_app")) return "正在打开应用";
    if (firstName.endsWith("__mobile_swipe_on_screen")) return "正在滑动页面";
    return "正在查看手机";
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

const sentences = new Intl.Segmenter("zh", { granularity: "sentence" });

export const MILESTONE_PREFIX = /^\s*\[milestone\]\s*/i;

export function openingProgressText(text: string, fallback: string): string {
  const first = sentences.segment(text.trim())[Symbol.iterator]().next().value?.segment.trim();
  return first && Array.from(first).length <= 180 && !INTERIM_RAW_LEAK_RE.test(first) ? first : fallback;
}

export function progressCandidate(text = ""): string {
  const clean = text.trim();
  if (!clean || INTERIM_RAW_LEAK_RE.test(clean)) return "";
  const content = stripLeadingAckPrefixes(clean);
  if (!content || INTERIM_PURE_FILLER_RE.test(content)) return "";
  let excerpt = "";
  let length = 0;
  for (const { segment } of sentences.segment(clean)) {
    length += Array.from(segment).length;
    if (length > 180) break;
    excerpt += segment;
  }
  return excerpt.trim();
}

// Some fast models echo a next-action sentence even when explicitly asked for a finding.
const ROUTINE_NEXT_ACTION_RE =
  /^(?:(?:我(?:会|将|要|准备|打算)?(?:先|再|接着|继续)|接下来我(?:会|将)?)(?:打开|检查|核对|查看|查阅|读取|看看)|(?:I'll|I will|let me) (?:check|open|read|review|verify)\b)[^，,。.!！？?；;]*[。.!！？?]?$/iu;

function parseProgressReply(raw: string, candidates: string[]): { label: string; chat?: string } {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    const result = JSON.parse(text);
    const label = compactThinkingSummary(typeof result?.summary === "string" ? result.summary : "");
    // Select by sentence number so paraphrasing cannot lose or invent a milestone.
    const chat = Number.isInteger(result?.chat) ? candidates[result.chat - 1] : undefined;
    if (!chat || !progressCandidate(chat) || ROUTINE_NEXT_ACTION_RE.test(stripLeadingAckPrefixes(chat))) {
      return { label };
    }
    return { label, chat };
  } catch {
    return { label: text.startsWith("{") ? "" : compactThinkingSummary(text) };
  }
}

export interface SummarizeThinkingProgressOptions {
  model?: ModelAdapter | null;
  userText?: string;
  calls?: any[];
  stepNo?: number;
  config?: Record<string, any>;
  cache?: Map<string, string>;
  candidate?: string;
  markedMilestone?: boolean;
  visibleCount?: number;
  sinceLastVisibleMs?: number;
  previousChat?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SummarizeThinkingProgressResult {
  text: string;
  chat?: string;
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
  candidate = "",
  markedMilestone = false,
  visibleCount = 0,
  sinceLastVisibleMs = 0,
  previousChat = "",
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
  const actionPrompt = task ? `进度：${fallback}\n任务：${task}` : `进度：${fallback}`;
  const excerpt = progressCandidate(candidate);
  const candidates = Array.from(sentences.segment(excerpt), part => part.segment.trim()).filter(Boolean);
  const hasMilestone = Boolean(candidates.length && markedMilestone);
  const prompt = renderPromptSection("auxiliary/thinking-summarizer.md", "user", {
    fallback,
    task,
    hasMilestone,
    visibleCount,
    silenceSeconds: Math.round(sinceLastVisibleMs / 1000),
    previousChatSnippet: previousChat ? Array.from(previousChat).slice(0, 60).join("") : "",
    firstCandidate: candidates[0] || "",
    excerpt,
  });
  const summaryThinkingLevel = resolveSummaryThinkingLevel(config?.routing);
  const cacheKey = JSON.stringify([targetModel, summaryThinkingLevel, actionPrompt, excerpt, markedMilestone]);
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
      thinkingLevel: summaryThinkingLevel,
      timeoutMs,
      systemInstruction: renderPromptSection("auxiliary/thinking-summarizer.md", "system"),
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

    const { label: text, chat } = parseProgressReply(turn?.text || "", markedMilestone ? candidates.slice(0, 1) : []);
    if (text && !combinedSignal.aborted) cache?.set(cacheKey, text);
    return {
      text: text || fallback,
      chat,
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
};
