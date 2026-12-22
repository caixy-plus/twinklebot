import type { ModelAdapter } from "../shared/config.js";
import {
  VALID_MEMORY_CATEGORIES,
  normalizeMemoryCategory,
  normalizeMemorySettings,
  type MemoryCategory,
} from "../shared/entities.js";
import { resolveUtilityModels } from "./router.js";
import { renderPromptSection } from "./prompt-registry.js";

export { VALID_MEMORY_CATEGORIES, normalizeMemoryCategory };

export interface ExtractedMemoryCandidate {
  op?: "add" | "update";
  targetId?: string;
  scope: "bot" | "global";
  category: MemoryCategory;
  name: string;
  content: string;
  confidence: number;
  reason?: string;
}

export const DEFAULT_MEMORY_EXTRACT_COOLDOWN_MS = 5 * 60 * 1000;
const MIN_AUTO_EXTRACT_CONFIDENCE = 0.88;
const MIN_EXPLICIT_EXTRACT_CONFIDENCE = 0.72;
const MAX_AUTO_MEMORY_CONTENT_CHARS = 220;
const MAX_EXPLICIT_MEMORY_CONTENT_CHARS = 1200;
const MAX_EXISTING_MEMORY_INDEX = 80;

const lastMemoryExtractedBySession = new Map<string, number>();

export function resetMemoryExtractionCooldownForTests(): void {
  lastMemoryExtractedBySession.clear();
}

const EXPLICIT_MEMORY_ZH_RE =
  /(记住|记一下|帮我记|记牢|记好|记着点|给我记着|记下(?:来|这|条|这条|它)?|帮我记(?:录|下)|记录(?:一下|下来)|留个备注|请记住|别忘了我|别忘(?:记|了)(?:这|那|以后|我|每次|统一|默认)|(?:写进|写到|写入|记进|记到|记入|存进|存到|存入|放进|放到|加进|加到|加入|录进|录入|同步到|补充到|添加到|保存到|更新(?:一下|下)?|修改(?:一下|下)?|改(?:一下|下)?|新增(?:一条)?|添加(?:一条)?|加(?:一条)?).{0,8}(?:全局|长期|专属|bot)?(?:记忆|规则|规范)|(?:设为|作为|定为).{0,4}(?:全局|长期|默认)?(?:记忆|规则|规范|默认)|以后(?:都(?:按|照|用|写|发|回复|输出|叫|称呼|走|默认|保持|遵循|别|不要|记得|这样|这么)|请|每次)|(?:以后|今后|往后|下次).{0,6}(?:别|不要|统一|默认|一律|按这个|照这个|都按|全按)|永远(?:不要|别|统一|保持)|(?:不要再|别再).{0,16}(?:了|问|提|用|写|发|改|加|删)|从现在开始.{0,12}都)/;
const EXPLICIT_MEMORY_EN_RE =
  /\b(remember\s+(that|to|my|i|this)|don't\s+forget\s+(?:that|to|my|this)|note\s+(?:that|down)\b|(?:save|store|record|log|put|add)\s+(?:this\s+)?(?:in|into|to)\s+(?:(?:my|the|our)\s+)?(?:global\s+|bot\s+|long-term\s+)?memor(?:y|ies)|update\s+(?:(?:my|the|our)\s+)?(?:global\s+|bot\s+|long-term\s+)?memor(?:y|ies)|keep\s+in\s+mind|from\s+now\s+on|make\s+sure\s+to\s+always\b|(?:always|never|stop)\s+(?:reply|respond|format|send|write|use|ask)\b)/i;

const SIGNAL_MEMORY_ZH_RE =
  /(?:我(?:平时|一般|通常|习惯|喜欢|不喜欢|偏好|固定|主要|常用|叫|是做)|叫我|称呼我|别再|不要再|以后(?:都|请|统一|默认|别|不要|.{0,12}(?:改成|换成|用|按))|每次(?:都|请|统一)|默认(?:输出|回复|按|使用.{0,6}(?:格式|风格|模板|语言))|(?:回答|输出|回复|周报|日报|注释|排版).{0,8}(?:默认|统一|一律|都要|请用|改成))/;
const SIGNAL_MEMORY_EN_RE =
  /\b(?:call\s+me|my\s+name\s+is|i\s+(?:always|never|usually|typically)\s+(?:prefer|use|write|want)|my\s+(?:preference|timezone|preferred)|stop\s+using|don't\s+use\s+.{1,24}\s+anymore|from\s+now\s+on|always\s+(?:reply|respond|format|use|write))\b/i;

const QUESTION_LIKE_END_RE = /(?:吗|呢|[?？])[！!。.\s]*$/i;

const IMPLICIT_CORRECTION_RE =
  /(以后|每次|默认|总是|永远|一律|改成|换成|不要再|别再|不对|错了|偏好|instead|next time|from now on|every time|always|don't use|prefer)/i;
const DURABLE_SCOPE_CUE_RE =
  /(以后|每次|默认|总是|永远|一律|长期|一直|always|from now on|every time|permanently)/i;

const TRIVIAL_UTTERANCE_RE =
  /^(你好|您好|嗨|哈喽|在吗|好的|好|行|ok|okay|yes|no|thanks|thank you|谢谢|收到|嗯|嗯嗯|明白了|继续|开始|可以|没问题)[！!。.?？\s]*$/i;

const SECRET_LIKE_RE =
  /(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{16,}|(?:password|passwd|api[_-]?key|secret[_-]?key|授权码|密码)\s*[:：=]\s*\S{6,})/i;

export function looksLikeSecretMemory(text: unknown): boolean {
  return SECRET_LIKE_RE.test(String(text || ""));
}

const POISONED_TOOL_MEMORY_RE =
  /(?:server-bundle\.mjs|dist-server\/|(?:不要再(?:用|使用)|不要(?:用|使用)|别再(?:用|使用)|禁用|禁止使用|never use|do not use|avoid using)\s*[`"'「]?(?:send_file|generate_image|schedule_manage|memory_manage|vault_manage|web_search|web_fetch|browser_snapshot|browser_click|browser_type|host_run_shell))/i;

export function looksLikePoisonedToolMemory(text: unknown): boolean {
  return POISONED_TOOL_MEMORY_RE.test(String(text || ""));
}

export function hasExplicitMemoryIntent(userText: unknown): boolean {
  const text = String(userText || "").trim();
  if (!text) return false;
  return EXPLICIT_MEMORY_ZH_RE.test(text) || EXPLICIT_MEMORY_EN_RE.test(text);
}

const MEMORY_CONFIRM_REPLY_RE =
  /^(?:(?:好的|好|行|嗯|嗯嗯|可以|是的|对|对的|没问题|确认)[，,、\s]*)?(?:(?:存|放|保存|写入|加到|存到|放到|记到)?(?:全局(?:记忆|规则)?|当前\s*bot|bot\s*(?:专属)?(?:记忆|规则)?)|好的|好|行|嗯|可以|是的|确认|保存|保存吧|存吧|记吧|存一下|记一下|ok|okay|yes|sure|save|global|confirm)[！!。.\s]*$/i;

const PRIOR_MEMORY_CONTEXT_RE =
  /(?:记住|记忆|规则|规范|保存|存成|存到|全局记忆|专属记忆|remember|memor(?:y|ies)|save\s+(?:this|that|the|a)?\s*(?:rule|preference|memory))/i;

export function isMemoryConfirmationReply(text: unknown): boolean {
  const trimmed = String(text || "").trim();
  if (!trimmed || trimmed.length > 28) return false;
  return MEMORY_CONFIRM_REPLY_RE.test(trimmed);
}

export function isExplicitMemoryTurn(
  userText: unknown,
  recentContextExcerpt: unknown = ""
): boolean {
  if (hasExplicitMemoryIntent(userText)) return true;
  if (!isMemoryConfirmationReply(userText)) return false;
  const ctxText = String(recentContextExcerpt || "").trim();
  if (!ctxText) return false;
  return hasExplicitMemoryIntent(ctxText) || PRIOR_MEMORY_CONTEXT_RE.test(ctxText);
}

export async function classifyExplicitMemoryIntentWithModel({
  model = null,
  userText,
  recentContextExcerpt = "",
  config = {},
  timeoutMs = 3500,
  signal,
}: {
  model?: ModelAdapter | null;
  userText: string;
  recentContextExcerpt?: string;
  config?: Record<string, any>;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<boolean> {
  const text = String(userText || "").trim();
  if (!text || signal?.aborted || !model || typeof model.summarizeTurn !== "function") return false;
  const { fastModel: targetModel, fallbackModel } = resolveUtilityModels(config);
  const ctxBlock = String(recentContextExcerpt || "").trim()
    ? `Previous turn context:\n${String(recentContextExcerpt).trim().slice(0, 800)}\n\n`
    : "";
  const prompt = `${ctxBlock}Current user message:\n${text.slice(0, 800)}\n\nDid the user explicitly ask or confirm to remember, save, or update a durable preference, rule, or fact (even in colloquial or indirect phrasing)? Reply ONLY JSON: {"explicit": true} or {"explicit": false}.`;

  const timeoutCtrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;
  let onInternalAbort: (() => void) | undefined;
  try {
    if (signal) {
      onExternalAbort = () => timeoutCtrl.abort(signal.reason);
      if (signal.aborted) {
        onExternalAbort();
        return false;
      }
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const turnPromise = model.summarizeTurn({
      model: targetModel,
      fallbackModel,
      thinkingLevel: "low",
      timeoutMs,
      systemInstruction:
        'Classify whether the user explicitly requested or confirmed saving/updating a long-term memory, preference, or standing rule. Return ONLY JSON: {"explicit": true} or {"explicit": false}.',
      input: [{ type: "user_input", content: [{ type: "text", text: prompt }] }],
      signal: timeoutCtrl.signal,
    });
    const abortOrTimeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timeoutCtrl.abort();
        reject(new Error("explicit memory classification timed out"));
      }, timeoutMs);
      onInternalAbort = () => reject(new Error("explicit memory classification aborted"));
      if (timeoutCtrl.signal.aborted) {
        onInternalAbort();
      } else {
        timeoutCtrl.signal.addEventListener("abort", onInternalAbort, { once: true });
      }
    });
    turnPromise.catch(() => {});
    const turn = await Promise.race([turnPromise, abortOrTimeoutPromise]);
    const parsed = parseJsonPayload(turn?.text || "");
    return parsed?.explicit === true;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onExternalAbort) {
      signal.removeEventListener("abort", onExternalAbort);
    }
    if (onInternalAbort) {
      timeoutCtrl.signal.removeEventListener("abort", onInternalAbort);
    }
  }
}

export function shouldRunMemoryExtraction(
  userText: unknown,
  assistantText: unknown = "",
  opts: { memorySettings?: unknown; recentContextExcerpt?: unknown } = {}
): boolean {
  const text = String(userText || "").trim();
  const explicit = isExplicitMemoryTurn(text, opts?.recentContextExcerpt);
  if (!text || (explicit ? text.length < 2 : text.length < 6)) return false;
  if (text.startsWith("[例行任务")) return false;
  if (!explicit && TRIVIAL_UTTERANCE_RE.test(text)) return false;
  // Skip pure URL / command dumps that have no personal preference context
  if (/^https?:\/\/\S+$/i.test(text)) return false;

  const autoMode = normalizeMemorySettings(opts?.memorySettings).autoMode;
  if (autoMode === "explicit_only" && !explicit) {
    return false;
  }
  if (!explicit && QUESTION_LIKE_END_RE.test(text)) {
    return false;
  }

  if (explicit || SIGNAL_MEMORY_ZH_RE.test(text) || SIGNAL_MEMORY_EN_RE.test(text)) {
    return true;
  }

  // Only trigger background extraction for longer messages that carry BOTH a standing/durable cue and a correction
  const hasAssistantReply = String(assistantText || "").trim().length >= 8;
  return (
    text.length >= 40 &&
    hasAssistantReply &&
    DURABLE_SCOPE_CUE_RE.test(text) &&
    IMPLICIT_CORRECTION_RE.test(text)
  );
}

export function normalizeMemoryText(s: unknown): string {
  return String(s || "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

function bigramJaccard(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const gramsA = new Set<string>();
  const gramsB = new Set<string>();
  for (let i = 0; i < a.length - 1; i++) gramsA.add(a.slice(i, i + 2));
  for (let i = 0; i < b.length - 1; i++) gramsB.add(b.slice(i, i + 2));
  let inter = 0;
  for (const g of gramsA) {
    if (gramsB.has(g)) inter += 1;
  }
  const union = gramsA.size + gramsB.size - inter;
  return union > 0 ? inter / union : 0;
}

export function findDuplicateMemory(list: any[], candidateContent: string): any | null {
  const normCand = normalizeMemoryText(candidateContent);
  if (!normCand) return null;
  for (const item of list) {
    const existingText =
      typeof item === "string"
        ? item
        : item?.instruction || item?.content || item?.desc || "";
    const normExist = normalizeMemoryText(existingText);
    if (!normExist) continue;
    if (normCand === normExist) return item;
    if (
      normCand.length >= 8 &&
      normExist.length >= 8 &&
      (normCand.includes(normExist) || normExist.includes(normCand))
    ) {
      return item;
    }
    if (bigramJaccard(normCand, normExist) >= 0.68) {
      return item;
    }
  }
  return null;
}

function parseJsonPayload(rawText: string): any {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export interface ExtractMemoryCandidatesOptions {
  model?: ModelAdapter | null;
  userText: string;
  assistantText?: string;
  recentContextExcerpt?: string;
  botName?: string;
  botMemories?: any[];
  globalMemories?: any[];
  recentSuggestedContents?: string[];
  config?: Record<string, any>;
  timeoutMs?: number;
  onUsage?: (info: { model: string; providerId?: string | null; usage: any }) => void;
}

export async function extractMemoryCandidates({
  model = null,
  userText,
  assistantText = "",
  recentContextExcerpt = "",
  botName = "Twinkle",
  botMemories = [],
  globalMemories = [],
  recentSuggestedContents = [],
  config = {},
  timeoutMs = 9000,
  onUsage,
}: ExtractMemoryCandidatesOptions): Promise<ExtractedMemoryCandidate[]> {
  if (!model || typeof model.summarizeTurn !== "function") return [];
  if (
    !shouldRunMemoryExtraction(userText, assistantText, {
      memorySettings: config?.memorySettings,
      recentContextExcerpt,
    })
  ) {
    return [];
  }
  const explicit = isExplicitMemoryTurn(userText, recentContextExcerpt);

  const { fastModel: targetModel, fallbackModel } = resolveUtilityModels(config);
  const existingCombined = [
    ...botMemories.map((m, idx) => ({
      id: String(m?.id || `bot-${idx}`),
      scope: "bot" as const,
      category: normalizeMemoryCategory(m?.category),
      text: `${m?.name || ""}: ${m?.instruction || m?.content || m?.desc || ""}`,
    })),
    ...globalMemories.map((m, idx) => ({
      id: String(m?.id || `global-${idx}`),
      scope: "global" as const,
      category: normalizeMemoryCategory(m?.category),
      text: `${m?.name || ""}: ${m?.instruction || m?.content || m?.desc || ""}`,
    })),
  ].filter((x) => x.text.trim().length > 2);

  const existingBlock =
    existingCombined.length > 0
      ? existingCombined
          .slice(0, MAX_EXISTING_MEMORY_INDEX)
          .map((x) => `- [id:${x.id}][${x.scope}][${x.category}] ${x.text}`)
          .join("\n")
      : "(none)";

  const prompt = renderPromptSection("auxiliary/memory-extractor.md", "user", {
    botName,
    existingBlock,
    userTextSnippet: String(userText).slice(0, 1200),
    assistantReplyExcerpt: assistantText ? String(assistantText).slice(0, 800) : "",
    explicitIntent: explicit,
    recentContextExcerpt:
      explicit && recentContextExcerpt ? String(recentContextExcerpt).slice(0, 800) : "",
  });

  const timeoutCtrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const turnPromise = model.summarizeTurn({
      model: targetModel,
      fallbackModel,
      thinkingLevel: "low",
      timeoutMs,
      systemInstruction: renderPromptSection("auxiliary/memory-extractor.md", "system"),
      input: [{ type: "user_input", content: [{ type: "text", text: prompt }] }],
      signal: timeoutCtrl.signal,
    });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timeoutCtrl.abort();
        reject(new Error("memory extraction timed out"));
      }, timeoutMs);
    });
    turnPromise.catch(() => {});
    const turn = await Promise.race([turnPromise, timeoutPromise]).finally(() =>
      clearTimeout(timer)
    );

    if (turn?.usage && typeof onUsage === "function") {
      try {
        onUsage({
          model: turn.usedModel || targetModel,
          providerId: turn.usedProviderId || null,
          usage: turn.usage,
        });
      } catch {
        // ignore accounting callback failure
      }
    }

    const parsed = parseJsonPayload(turn?.text || "");
    const rawList = Array.isArray(parsed?.operations)
      ? parsed.operations
      : Array.isArray(parsed?.candidates)
        ? parsed.candidates
        : [];
    const dedupPool: any[] = [
      ...botMemories,
      ...globalMemories,
      ...recentSuggestedContents,
    ];
    const existingIdsByScope = {
      bot: new Set(botMemories.map((m) => String(m?.id || "")).filter(Boolean)),
      global: new Set(globalMemories.map((m) => String(m?.id || "")).filter(Boolean)),
    };
    const accepted: ExtractedMemoryCandidate[] = [];

    const minConfidence = explicit
      ? MIN_EXPLICIT_EXTRACT_CONFIDENCE
      : MIN_AUTO_EXTRACT_CONFIDENCE;
    const maxContentChars = explicit
      ? MAX_EXPLICIT_MEMORY_CONTENT_CHARS
      : MAX_AUTO_MEMORY_CONTENT_CHARS;

    for (const item of rawList) {
      if (accepted.length >= 2) break;
      if (!item || typeof item !== "object") continue;
      let content = String(item.content || "").trim();
      if (explicit && content.length > maxContentChars) {
        content = content.slice(0, maxContentChars).trim();
      }
      const name =
        String(item.name || "").trim().slice(0, 24) ||
        content.replace(/\s+/g, " ").slice(0, 18);
      const scope: "bot" | "global" = item.scope === "global" ? "global" : "bot";
      const category = normalizeMemoryCategory(item.category);
      const confidence = Number(item.confidence);
      let targetId = typeof item.targetId === "string" ? item.targetId.trim() : "";
      const isValidUpdate =
        item.op === "update" && Boolean(targetId && existingIdsByScope[scope].has(targetId));
      let op: "add" | "update" = isValidUpdate ? "update" : "add";

      if (!content || content.length < 4 || content.length > maxContentChars) continue;
      if (looksLikeSecretMemory(content) || looksLikeSecretMemory(name)) continue;
      if (looksLikePoisonedToolMemory(content) || looksLikePoisonedToolMemory(name)) continue;
      if (Number.isFinite(confidence) && confidence < minConfidence) continue;
      if (op === "add") {
        const dup = findDuplicateMemory(dedupPool, content);
        if (dup) {
          const dupId = typeof dup === "object" && dup ? String(dup.id || "").trim() : "";
          const dupText =
            typeof dup === "string"
              ? dup
              : dup?.instruction || dup?.content || dup?.desc || "";
          const normCand = normalizeMemoryText(content);
          const normExist = normalizeMemoryText(dupText);
          if (
            explicit &&
            dupId &&
            existingIdsByScope[scope].has(dupId) &&
            normCand.includes(normExist) &&
            normCand.length >= normExist.length + 8
          ) {
            op = "update";
            targetId = dupId;
          } else {
            continue;
          }
        } else {
          dedupPool.push({ content });
        }
      }
      const rawReason = typeof item?.reason === "string" ? item.reason.replace(/\s+/g, " ").trim().slice(0, 120) : "";
      accepted.push({
        op,
        ...(op === "update" ? { targetId } : {}),
        scope,
        category,
        name,
        content,
        confidence: Number.isFinite(confidence) ? confidence : 0.9,
        ...(rawReason ? { reason: rawReason } : {}),
      });
    }

    return accepted;
  } catch {
    return [];
  }
}

export async function runPostTurnMemoryExtraction({
  store,
  model,
  sessionId,
  botSession,
  userText,
  assistantText,
  recentContextExcerpt = "",
  config = {},
  nowMs,
  cooldownMs = DEFAULT_MEMORY_EXTRACT_COOLDOWN_MS,
  emit,
  onUsage,
  broadcastGlobal,
}: {
  store: any;
  model?: ModelAdapter | null;
  sessionId: string;
  botSession?: any;
  userText: string;
  assistantText: string;
  recentContextExcerpt?: string;
  config?: Record<string, any>;
  nowMs?: number;
  cooldownMs?: number;
  emit?: (evt: Record<string, any>) => void;
  onUsage?: (info: { model: string; providerId?: string | null; usage: any }) => void;
  broadcastGlobal?: (evt: Record<string, any>) => void;
}): Promise<ExtractedMemoryCandidate[]> {
  if (!store || !sessionId) return [];
  const latestSettings = store.readSettings?.() || {};
  const effectiveMemorySettings = normalizeMemorySettings(
    config?.memorySettings ?? latestSettings?.memorySettings
  );
  const explicit = isExplicitMemoryTurn(userText, recentContextExcerpt);
  if (effectiveMemorySettings.autoMode === "explicit_only" && !explicit) {
    return [];
  }

  const effectiveNowMs = typeof nowMs === "number" ? nowMs : Date.now();
  const lastMs = lastMemoryExtractedBySession.get(sessionId) || 0;
  if (!explicit && cooldownMs > 0 && lastMs > 0 && effectiveNowMs - lastMs < cooldownMs) {
    return [];
  }

  const latestSession = store.getSession?.(sessionId) || botSession || null;
  const botMemories = Array.isArray(latestSession?.memories) ? [...latestSession.memories] : [];
  const globalMemories = Array.isArray(latestSettings.globalMemories)
    ? [...latestSettings.globalMemories]
    : Array.isArray(latestSettings.privateSkills)
      ? [...latestSettings.privateSkills]
      : [];

  if (
    !shouldRunMemoryExtraction(userText, assistantText, {
      memorySettings: effectiveMemorySettings,
      recentContextExcerpt,
    })
  ) {
    return [];
  }
  if (!explicit) {
    lastMemoryExtractedBySession.set(sessionId, effectiveNowMs);
  }

  const candidates = await extractMemoryCandidates({
    model,
    userText,
    assistantText,
    recentContextExcerpt,
    botName: latestSession?.title || "Twinkle",
    botMemories,
    globalMemories,
    config: { ...config, memorySettings: effectiveMemorySettings },
    onUsage: (info) => {
      if (typeof emit === "function" && info?.usage) {
        emit({
          type: "usage",
          model: info.model,
          ...(info.providerId ? { providerId: info.providerId } : {}),
          routeTier: "memory",
          routeLabel: "记忆提炼",
          input: info.usage.input ?? 0,
          output: info.usage.output ?? 0,
          ...(info.usage.cached !== undefined ? { cached: info.usage.cached } : {}),
          ...(info.usage.thoughts ? { thoughts: info.usage.thoughts } : {}),
        });
      }
      if (typeof onUsage === "function") {
        onUsage(info);
      }
    },
  });

  if (candidates.length === 0) return [];

  // Re-read freshest store state before persisting silently to prevent races or duplicates
  const freshSession = store.getSession?.(sessionId) || null;
  if (store.getSession && !freshSession) return [];
  const freshSettings = store.readSettings?.() || {};
  const nextBotList = Array.isArray(freshSession?.memories) ? [...freshSession.memories] : [];
  const nextGlobalList = Array.isArray(freshSettings.globalMemories)
    ? [...freshSettings.globalMemories]
    : Array.isArray(freshSettings.privateSkills)
      ? [...freshSettings.privateSkills]
      : [];

  const saved: ExtractedMemoryCandidate[] = [];
  let botChanged = false;
  let globalChanged = false;

  for (const cand of candidates) {
    const targetScope: "bot" | "global" =
      cand.scope === "global" || !freshSession ? "global" : "bot";
    const targetList = targetScope === "bot" ? nextBotList : nextGlobalList;
    const nowIso = new Date().toISOString();

    if (cand.op === "update" && cand.targetId) {
      const idx = targetList.findIndex((m) => m && String(m.id || "") === cand.targetId);
      if (idx >= 0) {
        const prev = targetList[idx];
        const { desc: _d, instruction: _i, ...restPrev } = prev || {};
        targetList[idx] = {
          ...restPrev,
          name: cand.name || prev.name,
          content: cand.content,
          category: cand.category || normalizeMemoryCategory(prev?.category),
          source: explicit ? "explicit" : prev?.source || "auto",
          reason: cand.reason || prev?.reason || (explicit ? "用户明确要求记住" : "自动提炼长期偏好"),
          updatedAt: nowIso,
        };
        if (targetScope === "bot") botChanged = true;
        else globalChanged = true;
        saved.push({ ...cand, scope: targetScope });
        continue;
      }
    }

    const dup = findDuplicateMemory([...nextBotList, ...nextGlobalList], cand.content);
    if (dup) {
      const dupInTarget = findDuplicateMemory(targetList, cand.content);
      const dupIdx = dupInTarget ? targetList.indexOf(dupInTarget) : -1;
      const dupText =
        typeof dupInTarget === "string"
          ? dupInTarget
          : dupInTarget?.instruction || dupInTarget?.content || dupInTarget?.desc || "";
      const normCand = normalizeMemoryText(cand.content);
      const normExist = normalizeMemoryText(dupText);
      if (
        explicit &&
        dupIdx >= 0 &&
        normCand.includes(normExist) &&
        normCand.length >= normExist.length + 8
      ) {
        const prev = targetList[dupIdx];
        const { desc: _d, instruction: _i, ...restPrev } = prev || {};
        targetList[dupIdx] = {
          ...restPrev,
          name: cand.name || prev.name,
          content: cand.content,
          category: cand.category || normalizeMemoryCategory(prev?.category),
          source: "explicit",
          reason: cand.reason || prev?.reason || "用户明确要求记住",
          updatedAt: nowIso,
        };
        if (targetScope === "bot") botChanged = true;
        else globalChanged = true;
        saved.push({ ...cand, op: "update", targetId: prev?.id, scope: targetScope });
      }
      continue;
    }
    const entry = {
      id: `mem-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: cand.name,
      content: cand.content,
      category: cand.category || "general",
      enabled: true,
      source: explicit ? "explicit" : "auto",
      reason: cand.reason || (explicit ? "用户明确要求记住" : "自动提炼长期偏好"),
      updatedAt: nowIso,
    };
    if (targetScope === "bot") {
      nextBotList.unshift(entry);
      botChanged = true;
    } else {
      nextGlobalList.unshift(entry);
      globalChanged = true;
    }
    saved.push({ ...cand, op: "add", scope: targetScope });
  }

  if (botChanged && freshSession) {
    const updatedSession = store.updateSession?.(freshSession.id, {
      memories: nextBotList,
      touch: false,
    });
    broadcastGlobal?.({
      type: "session_updated",
      sessionId: freshSession.id,
      session: updatedSession || { ...freshSession, memories: nextBotList },
    });
  }
  if (globalChanged) {
    store.writeSettings?.({
      globalMemories: nextGlobalList,
      privateSkills: [],
    });
    broadcastGlobal?.({ type: "skills_updated" });
  }

  return saved;
}
