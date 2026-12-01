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
        "Distill the current task progress into an ultra-short Chinese phrase. Aim for 10 characters and fit within 15. Output one natural line, for example 正在核对服务运行状态. No quotes, trailing punctuation, commands, paths, URLs or tool names.",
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
};
