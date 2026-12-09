import type { ModelAdapter, ModelStreamProgress, TokenUsage } from "../shared/config.js";
import { resolveProgressSummaryModel } from "./router.js";
import { resolveSummaryThinkingLevel } from "./route-stats.js";
import { compactThinkingSummary } from "../shared/thinking-summary.js";
import type { TaskProgressStep } from "../shared/task-progress.js";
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
  /\b(?:run_shell|host_run_shell|mcp__[a-z0-9_]+|read_file|write_file|host_read_file|host_write_file|browser_snapshot|function_call|report_progress|update_task_list)\b/i;

const sentences = new Intl.Segmenter("zh", { granularity: "sentence" });

export const REPORT_PROGRESS_TOOL = {
  type: "function",
  name: "report_progress",
  description: "Propose a brief chat update about a substantive finding while work continues. Can be called alongside the next action.",
  parameters: {
    type: "object",
    properties: { message: { type: "string", description: "What the user now knows, in their language." } },
    required: ["message"],
  },
};

export const MILESTONE_PREFIX = /^\s*\[milestone\]\s*/i;

export function openingProgressText(text: string, fallback: string): string {
  return progressCandidate(text) || fallback;
}

export function progressCandidate(text = ""): string {
  const clean = text.trim();
  if (!clean) return "";
  let excerpt = "";
  let length = 0;
  for (const { segment } of sentences.segment(clean)) {
    if (INTERIM_RAW_LEAK_RE.test(segment)) continue;
    length += Array.from(segment).length;
    if (length > 180) break;
    excerpt += segment;
  }
  return excerpt.trim();
}

function parseProgressReply(raw: string): { label: string; publish?: boolean } {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    const result = JSON.parse(text);
    if (typeof result?.summary !== "string") return { label: "" };
    const label = compactThinkingSummary(result.summary);
    if (result.chat === 0 || result.chat === 1) return { label, publish: result.chat === 1 };
    return { label };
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
  previousChat?: string;
  taskProgress?: TaskProgressStep[] | null;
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
  previousChat = "",
  taskProgress = null,
}: SummarizeThinkingProgressOptions = {}): Promise<SummarizeThinkingProgressResult> {
  const fallback = fallbackThinkingSummary(calls, stepNo);
  const excerpt = progressCandidate(candidate);
  const fallbackResult = (): SummarizeThinkingProgressResult => ({
    text: fallback,
    ...(markedMilestone && excerpt && !signal?.aborted ? { chat: excerpt } : {}),
    source: "fallback",
    usedModel: null,
    usage: null,
  });
  const targetModel = resolveProgressSummaryModel(config);
  if (!targetModel || !model || typeof model.summarizeTurn !== "function") return fallbackResult();

  const task = Array.from(userText.replace(/\s+/g, " ").trim()).slice(0, 72).join("");
  const checklist = excerpt && taskProgress?.length
    ? taskProgress.map(({ title, status }) => `${title} (${status})`).join("、")
    : "";
  const prompt = renderPromptSection("auxiliary/thinking-summarizer.md", "user", {
    fallback,
    task: checklist ? `${task}\n待办：${checklist}` : task,
    hasMilestone: Boolean(excerpt),
    previousChatSnippet: previousChat,
    firstCandidate: excerpt, // Older prompt packs read this name.
    excerpt,
  });
  const summaryThinkingLevel = resolveSummaryThinkingLevel(config?.routing);
  const cacheKey = JSON.stringify([targetModel, summaryThinkingLevel, task, fallback]);
  const cached = excerpt ? undefined : cache?.get(cacheKey);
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

    const { label: text, publish } = parseProgressReply(turn?.text || "");
    const showCandidate = publish ?? markedMilestone;
    if (text && !excerpt && !combinedSignal.aborted) cache?.set(cacheKey, text);
    return {
      text: text || fallback,
      chat: showCandidate && excerpt && !signal?.aborted ? excerpt : undefined,
      source: "model",
      usedModel: turn?.usedModel || targetModel,
      usedProviderId: turn?.usedProviderId || null,
      usage: turn?.usage || null,
    };
  } catch {
    return fallbackResult();
  }
}

function formatElapsedZh(elapsedMs: number): string {
  const sec = Math.max(1, Math.floor(elapsedMs / 1000));
  if (sec < 60) return `${sec}秒`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${mins}分${rem}秒` : `${mins}分`;
}

/**
 * Formats an SSE streaming progress update into an 8–15 char Chinese status label
 * that complies with `compactThinkingSummary` without leaking tool names or paths.
 */
export function formatStreamProgressSummary(progress: ModelStreamProgress): string {
  const showTimer = Number(progress?.elapsedMs) >= 10_000;
  const elapsed = showTimer ? formatElapsedZh(progress.elapsedMs) : "";
  let raw = "";
  if (progress?.phase === "tool_call") {
    const base = fallbackThinkingSummary(
      progress.toolName ? [{ name: progress.toolName }] : [],
      2
    );
    if (showTimer) {
      const candidate = `${base}（${elapsed}）`;
      raw = Array.from(candidate).length <= 15 ? candidate : `正在准备执行（${elapsed}）`;
    } else {
      raw = base;
    }
  } else if (progress?.phase === "content") {
    raw = showTimer ? `正在编写回复（${elapsed}）` : "正在整理生成回复内容";
  } else {
    raw = showTimer ? `正在深度思考（${elapsed}）` : "正在深度思考处理方案";
  }
  return compactThinkingSummary(raw) || "正在深度思考处理方案";
}

export default {
  fallbackThinkingSummary,
  formatStreamProgressSummary,
  sanitizeThinkingSummary,
  summarizeThinkingProgress,
};
