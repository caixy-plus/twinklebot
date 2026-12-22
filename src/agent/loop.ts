import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { TOOL_DECLARATIONS, runTool, hashScreenshot } from "./tools.js";
import { SCREEN_REQUIRED_TOOLS } from "../shared/screen-pool.js";
import {
  isBrowserAutomationTool,
  hasVerificationChallenge,
  normalizeBrowserAutomationSettings,
  resolveEffectiveBrowserMode,
} from "../shared/browser-automation.js";
import { resolveEffectiveLocale } from "../shared/i18n.js";
import { getDefaultLocalChromeManager } from "../lib/local-chrome-cdp.js";
import {
  formatLocalTimestampWithOffset,
  formatMessageSourceHeader,
  formatMessageTimeHeader,
  redactSensitiveTokensInText,
  sanitizeChannelMeta,
  sanitizeClientTimeZone,
} from "../lib/channel-integrations.js";
import {
  HOST_TOOL_DECLARATIONS,
  isHostTool,
  runHostTool,
} from "./host-tools.js";
import { isMcpToolName, parseMcpFunctionName } from "../lib/mcp-client.js";
import { createMobileAutomationAdb } from "../lib/mobile-automation-adb.js";
import { createMobileAutomationActivity, readMobileMcpDevices } from "../lib/mobile-automation-activity.js";
import { normalizeMemorySettings } from "../shared/entities.js";
import {
  extractLatestTaskListFromHistory,
  formatResumeTaskChecklistNotice,
  hasIncompleteTaskSteps,
  normalizeTaskProgressSteps,
  taskProgressLabel,
  type TaskProgressStep,
} from "../shared/task-progress.js";
import { TASK_LIST_TOOL } from "./task-progress-tool.js";
import type { ToolCall } from "../shared/config.js";
import {
  CHAT_INLINE_IMAGE_EXTS,
  expandUserPath,
  inferFileMimeType,
  isSensitiveFilePath,
  resolveCanonicalPath,
} from "../lib/file-attachments.js";
import {
  collectKnownBotSessionIds,
  ensureBotWorkspaceDir,
  isPathInsideBotAccessibleRoots,
  resolveBaseWorkspaceRoot,
  resolveBotWorkspaceRoot,
  resolveBotWriteRoots,
  sanitizeBotWorkspaceId,
} from "../lib/bot-workspace.js";
import {
  BOT_COLLAB_TOOL_DECLARATIONS,
  isBotCollabTool,
  runBotCollabTool,
  filterToolDeclarationsForSkills,
  redactToolArgsForDisplay,
} from "./bot-tools.js";
import { assessToolCall } from "./policy.js";
import { buildSystemInstruction } from "./prompt.js";
import { listOfficialPromptStoreSkills } from "./prompt-registry.js";
import { userStep, toolResultSteps } from "./model.js";
import {
  DEFAULT_KEEP_SCREENSHOTS,
  HOT_CACHE_CEILING_MULTIPLIER,
  contextReplyReserve,
  compressContextHistory,
  buildPersonalAssistantSummaryInstruction,
  estimateEffectiveHistoryTokens,
  estimateHistoryChars,
  estimateStepTokens,
  estimateTextTokens,
  isContextOverflowError,
  isRealUserTurnStep,
  pruneScreenshots,
  pruneScreenshotsOlderThanTurns,
  sanitizeOrphanedCalls,
  trimHistoryToTokenBudget,
  type CompressionCacheState,
} from "./context.js";
import {
  getEffectiveCompressionWindow,
  getModelContextWindow,
  normalizeContextCompressionSettings,
} from "../shared/context-compression.js";
import {
  selectRoute,
  buildSmartRoute,
  hasDesktopIntent,
  hasMacHostGuiIntent,
  resolveTierModels,
  resolveUtilityModels,
  type RouteTier,
} from "./router.js";
import { isSimpleFollowUp, isTrivialChat, planRoute } from "./route-planner.js";
import { formatErrorWithCause } from "./providers/transport-errors.js";
import {
  createRouteRuntime,
  beginStep,
  recordToolOutcome,
  requestEscalation,
  decideEscalation,
  commitStepTier,
  formatTierPath,
  ROUTE_ESCALATE_TOOL_DECLARATION,
} from "./route-signals.js";
import {
  MODE_PRESETS,
  normalizeRoutingSettings,
  createTurnBudget,
  tierFromPlan,
  resolveStepFromPlan,
  resolveTierMinThinking,
  maxThinkingLevel,
  thinkingRank,
  clampSameModelThinking,
  tierRank,
  getCategoryBias,
  recordRouteOutcome,
} from "./route-stats.js";
import { normalizeMailAuthStore } from "../lib/mail-client.js";
import {
  OFFICE_SKILLS,
  CATALOG_MCP_SERVER_IDS,
  isCatalogMcpServerId,
  resolveActiveMcpServerIds,
  resolveInstalledSkillIds,
} from "../shared/skills-catalog.js";
import {
  fallbackThinkingSummary,
  formatStreamProgressSummary,
  summarizeThinkingProgress,
  progressCandidate,
  openingProgressText,
  MILESTONE_PREFIX,
  REPORT_PROGRESS_TOOL,
} from "./thinking-summarizer.js";
import {
  hasExplicitMemoryIntent,
  isMemoryConfirmationReply,
  runPostTurnMemoryExtraction,
} from "./memory-extractor.js";
import {
  runPostTurnExperienceReflection,
  type TurnTraceEntry,
} from "./experience-reflector.js";
import { dispatchOperatorHooks, loadOperatorHooks } from "./operator-hooks.js";
import { createTurnHookState, runPreToolHooks, runPostToolHooks } from "./hooks.js";
import { USD_TO_CNY } from "./pricing.js";
import { stripVaultItemSecret } from "../store/index.js";
import {
  SECRET_HANDLE_EXACT_RE,
  VAULT_HANDLE_EXACT_RE,
  VAULT_HANDLE_RE,
  createSecretPairReplacer,
  scrubSecretValuesDeep,
  validateToolCallSecretHandles,
  type SecretRedactionPair,
} from "./secret-resolver.js";

const MAX_SESSION_TOKEN_SCALES = 256;

const SKIP_SECRET_REDACT_KEYS = new Set([
  "createdAt",
  "updatedAt",
  "sentAt",
  "at",
  "lastTurnCompletedAt",
  "lastUsedAt",
  "id",
  "callId",
  "sessionId",
  "botId",
  "type",
  "name",
  "status",
  "role",
  "interimKind",
  "routeTier",
]);

function replaceSecretDeepInMemory<T>(
  val: T,
  pairsOrSecret: SecretRedactionPair[] | string,
  replacement?: string
): T {
  if (val === null || val === undefined) return val;
  const pairs: SecretRedactionPair[] = Array.isArray(pairsOrSecret)
    ? pairsOrSecret
    : typeof pairsOrSecret === "string" && pairsOrSecret.length > 0
      ? [{ value: pairsOrSecret, replacement: String(replacement ?? "[REDACTED_SECRET]") }]
      : [];
  const replacer = createSecretPairReplacer(pairs);
  if (!replacer.hasPairs) return val;
  return replacer.replaceDeep(val, SKIP_SECRET_REDACT_KEYS).value;
}

function collectVaultSecretStrings(store: any, config: any): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (v: unknown) => {
    if (typeof v === "string" && v.length > 0 && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  };
  let items: any[] = [];
  try {
    const fromStore = store?.readVault?.();
    if (Array.isArray(fromStore)) items = fromStore;
  } catch {
    // ignore
  }
  if (items.length === 0 && Array.isArray(config?.vaultItems)) {
    items = config.vaultItems;
  }
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    push(item.secretValue);
    push(item.password);
    if (item.extraFields && typeof item.extraFields === "object") {
      for (const val of Object.values(item.extraFields)) {
        push(val);
      }
    }
  }
  return out;
}
const sessionTokenScaleMap = new Map<string, number>();

const MAX_SESSION_HOT_CACHE = 256;
export const HOT_CACHE_TTL_MS = 5 * 60 * 1000;
export const DEEPSEEK_HOT_CACHE_TTL_MS = 4 * 60 * 60 * 1000;

export interface SessionHotCacheSnapshot {
  cachedTokens: number;
  tier: RouteTier;
  model: string;
  updatedAt: number;
  providerType?: string;
  toolProfile?: "full" | "trimmed";
  thinkingLevel?: string;
}

const sessionHotCacheMap = new Map<string, SessionHotCacheSnapshot>();

export function resolveHotCacheTtlMs(model?: string, providerType?: string): number {
  const normalizedType = String(providerType || "").trim().toLowerCase();
  if (normalizedType === "deepseek") {
    return DEEPSEEK_HOT_CACHE_TTL_MS;
  }
  if (normalizedType && normalizedType !== "openai-compatible") {
    return HOT_CACHE_TTL_MS;
  }
  let clean = String(model || "").trim();
  const sepIdx = clean.indexOf("::");
  if (sepIdx !== -1) {
    clean = clean.slice(sepIdx + 2).trim();
  }
  if (/(?:^|\/)deepseek(?:-|$)/i.test(clean)) {
    return DEEPSEEK_HOT_CACHE_TTL_MS;
  }
  return HOT_CACHE_TTL_MS;
}

function resolveProviderTypeForModel(
  modelName: string,
  usedProviderId?: string,
  providers?: any[]
): string | undefined {
  if (!Array.isArray(providers) || providers.length === 0) return undefined;
  let pid = typeof usedProviderId === "string" ? usedProviderId.trim() : "";
  if (!pid) {
    const raw = String(modelName || "").trim();
    const sepIdx = raw.indexOf("::");
    if (sepIdx > 0) pid = raw.slice(0, sepIdx).trim();
  }
  if (!pid) return undefined;
  const matched = providers.find((p: any) => p && String(p.id || "").trim() === pid);
  return typeof matched?.type === "string" && matched.type.trim()
    ? matched.type.trim().toLowerCase()
    : undefined;
}

export function resolveCompressionCacheState(opts: {
  inTurnStep: boolean;
  isHotCache: boolean;
  activeModel: string;
  hotCacheModel?: string;
  activeThinkingLevel?: string;
  hotCacheThinkingLevel?: string;
  sessionIdleMs?: number;
  providerCacheTtlMs: number;
  hasPriorHistory: boolean;
}): CompressionCacheState {
  if (opts.isHotCache) {
    const sameModel = !opts.hotCacheModel || opts.activeModel === opts.hotCacheModel;
    let cleanModel = String(opts.activeModel || "").trim();
    const sepIdx = cleanModel.indexOf("::");
    if (sepIdx !== -1) {
      cleanModel = cleanModel.slice(sepIdx + 2).trim();
    }
    const prefixSensitiveThinking = /(?:^|\/)(?:deepseek|gemini|minimax)(?:-|$)/i.test(cleanModel);
    if (
      prefixSensitiveThinking &&
      opts.hotCacheThinkingLevel &&
      opts.activeThinkingLevel &&
      opts.hotCacheThinkingLevel !== opts.activeThinkingLevel
    ) {
      return "neutral";
    }
    if (sameModel) {
      return "hot";
    }
  }
  if (
    !opts.inTurnStep &&
    opts.hasPriorHistory &&
    typeof opts.sessionIdleMs === "number" &&
    Number.isFinite(opts.sessionIdleMs) &&
    opts.sessionIdleMs > opts.providerCacheTtlMs
  ) {
    return "cold";
  }
  return "neutral";
}

export function computeHotCacheContext(cachedTokens: number, historyTokens: number): boolean {
  return cachedTokens >= 60_000 || (cachedTokens >= 30_000 && historyTokens >= 60_000);
}

export function getSessionHotCache(
  sessionId: string,
  now: number = Date.now()
): SessionHotCacheSnapshot | null {
  if (!sessionId) return null;
  const entry = sessionHotCacheMap.get(sessionId);
  if (!entry) return null;
  if (now - entry.updatedAt > resolveHotCacheTtlMs(entry.model, entry.providerType)) {
    sessionHotCacheMap.delete(sessionId);
    return null;
  }
  return entry;
}

export function updateSessionHotCache(
  sessionId: string,
  snapshot: SessionHotCacheSnapshot
): void {
  if (!sessionId) return;
  if (!sessionHotCacheMap.has(sessionId) && sessionHotCacheMap.size >= MAX_SESSION_HOT_CACHE) {
    const oldestKey = sessionHotCacheMap.keys().next().value;
    if (oldestKey !== undefined) sessionHotCacheMap.delete(oldestKey);
  }
  sessionHotCacheMap.set(sessionId, snapshot);
}

export function clearSessionHotCache(sessionId: string): void {
  if (sessionId) sessionHotCacheMap.delete(sessionId);
}

function getSessionTokenScale(sessionId: string, store?: any): number {
  const cached = sessionTokenScaleMap.get(sessionId);
  if (cached !== undefined) return cached;
  try {
    const persisted = Number(store?.getSession?.(sessionId)?.tokenScale);
    if (Number.isFinite(persisted) && persisted > 1) {
      const clamped = Math.min(2.5, Math.max(1, persisted));
      sessionTokenScaleMap.set(sessionId, clamped);
      return clamped;
    }
  } catch {
    // ignore store lookup failures
  }
  return 1;
}

function updateSessionTokenScale(
  sessionId: string,
  rawEstimatedInput: number,
  actualInputTokens: unknown,
  store?: any,
  skipPersist = false
): void {
  const actual = Number(actualInputTokens);
  if (!sessionId || !Number.isFinite(actual) || actual <= 0 || rawEstimatedInput <= 0) {
    return;
  }
  // Ignore tiny synthetic test fixtures (< 50% of local estimate) so mocked usage does not skew budgets
  if (actual < rawEstimatedInput * 0.5) {
    return;
  }
  const prevScale = getSessionTokenScale(sessionId, store);
  const nextScale = Math.min(2.5, Math.max(1, actual / rawEstimatedInput));
  if (
    !sessionTokenScaleMap.has(sessionId) &&
    sessionTokenScaleMap.size >= MAX_SESSION_TOKEN_SCALES
  ) {
    const oldestKey = sessionTokenScaleMap.keys().next().value;
    if (oldestKey !== undefined) sessionTokenScaleMap.delete(oldestKey);
  }
  sessionTokenScaleMap.set(sessionId, nextScale);
  if (
    !skipPersist &&
    store?.updateSession &&
    Math.abs(nextScale - prevScale) >= 0.05
  ) {
    try {
      store.updateSession(sessionId, {
        tokenScale: Number(nextScale.toFixed(3)),
        touch: false,
      });
    } catch {
      // ignore missing/transient session persist error
    }
  }
}

function isPathInsideWriteRoots(targetPath: string, writeRoots: string[] = []): boolean {
  if (!Array.isArray(writeRoots) || writeRoots.length === 0) return true;
  const resolved = path.resolve(targetPath);
  return writeRoots.some((root) => {
    if (!root) return false;
    const base = path.resolve(root);
    return resolved === base || resolved.startsWith(base + path.sep);
  });
}

function loadVisualAttachmentImages(
  attachments: any,
  writeRoots: string[] = [],
  {
    sessionId = "",
    config = null,
  }: { sessionId?: string; config?: Record<string, any> | null } = {}
): Array<{ data: string; mimeType: string }> {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const images: Array<{ data: string; mimeType: string }> = [];
  for (const att of attachments) {
    if (!att || typeof att !== "object") continue;
    const rawPath = typeof att.path === "string" ? att.path.trim() : "";
    if (!rawPath) continue;
    const resolved = expandUserPath(rawPath);
    if (!resolved || isSensitiveFilePath(resolved)) continue;
    const canonical = resolveCanonicalPath(resolved);
    if (!canonical || isSensitiveFilePath(canonical)) continue;
    if (Array.isArray(writeRoots) && writeRoots.length > 0) {
      const canonicalWriteRoots = writeRoots.map((root) =>
        root ? resolveCanonicalPath(expandUserPath(root)) || root : root
      );
      if (sessionId) {
        if (!isPathInsideBotAccessibleRoots(resolved, { config, writeRoots, sessionId })) {
          continue;
        }
        const canonicalConfig = config
          ? {
              ...config,
              ...(typeof config.baseWorkspaceRoot === "string" && config.baseWorkspaceRoot.trim()
                ? {
                    baseWorkspaceRoot:
                      resolveCanonicalPath(expandUserPath(config.baseWorkspaceRoot)) ||
                      config.baseWorkspaceRoot,
                  }
                : {}),
              ...(Array.isArray(config.writeRoots)
                ? {
                    writeRoots: config.writeRoots.map((r: any) =>
                      typeof r === "string" && r.trim()
                        ? resolveCanonicalPath(expandUserPath(r)) || r
                        : r
                    ),
                  }
                : {}),
            }
          : config;
        if (
          !isPathInsideBotAccessibleRoots(canonical, {
            config: canonicalConfig,
            writeRoots: canonicalWriteRoots,
            sessionId,
          })
        ) {
          continue;
        }
      } else if (
        !isPathInsideWriteRoots(resolved, writeRoots) ||
        !isPathInsideWriteRoots(canonical, canonicalWriteRoots)
      ) {
        continue;
      }
    }
    const effectivePath = canonical;
    const ext = path.extname(effectivePath).toLowerCase();
    if (!CHAT_INLINE_IMAGE_EXTS.has(ext)) continue;
    try {
      if (!fs.existsSync(effectivePath)) continue;
      const st = fs.statSync(effectivePath);
      if (!st.isFile() || st.size <= 0 || st.size > 10 * 1024 * 1024) continue;
      const buf = fs.readFileSync(effectivePath);
      images.push({
        data: buf.toString("base64"),
        mimeType: inferFileMimeType(ext),
      });
      if (images.length >= 6) break;
    } catch {
      // ignore unreadable attachment
    }
  }
  return images;
}

export function truncateForDisplay(val: any, maxLen = 2000): any {
  if (typeof val === "string") {
    const clean = redactSensitiveTokensInText(val);
    return clean.length > maxLen ? clean.slice(0, maxLen) : clean;
  }
  if (Array.isArray(val)) {
    return val.map((item) => truncateForDisplay(item, maxLen));
  }
  if (val !== null && typeof val === "object") {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = truncateForDisplay(v, maxLen);
    }
    return out;
  }
  return val;
}

export function createControl() {
  let _stopped = false;
  let _paused = false;
  const abortController = new AbortController();
  const pauseWaiters = new Set<(reason: string) => void>();
  const pendingApprovals = new Map<string, (allowed: boolean) => void>();
  const resolvedApprovals = new Map<string, boolean>();
  const supersededApprovals = new Set<string>();
  const pendingChoices = new Map<string, (selection: any) => void>();
  const resolvedChoices = new Map<string, any>();
  const steeredMessages: Array<{ text: string; userMeta: any }> = [];
  let activeStepAbort: AbortController | null = null;

  return {
    get stopped() {
      return _stopped;
    },
    get paused() {
      return _paused;
    },
    isPaused() {
      return _paused;
    },
    get signal() {
      return abortController.signal;
    },
    stop() {
      _stopped = true;
      steeredMessages.length = 0;
      if (activeStepAbort && !activeStepAbort.signal.aborted) {
        try {
          activeStepAbort.abort(new Error("stopped"));
        } catch {
          // ignore
        }
      }
      activeStepAbort = null;
      try {
        abortController.abort(new Error("stopped"));
      } catch {
        // ignore
      }
      for (const resolve of pauseWaiters) {
        resolve("stopped");
      }
      pauseWaiters.clear();
      for (const [, resolve] of pendingApprovals) {
        resolve(false);
      }
      pendingApprovals.clear();
      resolvedApprovals.clear();
      supersededApprovals.clear();
      for (const [, resolve] of pendingChoices) {
        resolve(null);
      }
      pendingChoices.clear();
      resolvedChoices.clear();
    },
    pause() {
      if (!_stopped) {
        _paused = true;
      }
    },
    resume() {
      if (_paused) {
        _paused = false;
        for (const resolve of pauseWaiters) {
          resolve("resumed");
        }
        pauseWaiters.clear();
      }
    },
    /**
     * Injects a new follow-up user message into an active run immediately:
     * aborts any in-flight thinking request and wakes up paused/approval/choice gates
     * without losing prior conversation context or completed tool results.
     */
    steer(message: string | { text?: string; userMeta?: any }) {
      if (_stopped) return false;
      const entry =
        typeof message === "string"
          ? { text: message, userMeta: null }
          : {
              text: String(message?.text ?? ""),
              userMeta: message?.userMeta ?? null,
            };
      if (!entry.text && !entry.userMeta?.attachments?.length) {
        return false;
      }
      steeredMessages.push(entry);
      if (_paused) {
        _paused = false;
        for (const resolve of pauseWaiters) {
          resolve("steered");
        }
        pauseWaiters.clear();
      }
      for (const [callId, resolve] of [...pendingApprovals.entries()]) {
        pendingApprovals.delete(callId);
        supersededApprovals.add(callId);
        resolve(false);
      }
      for (const [callId, resolve] of [...pendingChoices.entries()]) {
        pendingChoices.delete(callId);
        resolve(null);
      }
      if (activeStepAbort && !activeStepAbort.signal.aborted) {
        try {
          activeStepAbort.abort(
            Object.assign(new Error("steered"), { name: "SteerAbortError", code: "STEERED" })
          );
        } catch {
          // ignore
        }
      }
      return true;
    },
    hasSteeredMessages() {
      return steeredMessages.length > 0;
    },
    consumeSteeredMessages() {
      if (steeredMessages.length === 0) return [];
      return steeredMessages.splice(0, steeredMessages.length);
    },
    setStepAbort(abortCtrl: AbortController | null) {
      activeStepAbort = abortCtrl || null;
    },
    wasApprovalSuperseded(callId: string) {
      if (!supersededApprovals.has(callId)) return false;
      supersededApprovals.delete(callId);
      return true;
    },
    async waitIfPaused(): Promise<string> {
      if (_stopped) return "stopped";
      if (!_paused) return "not_paused";
      return new Promise((resolve) => {
        pauseWaiters.add(resolve);
      });
    },
    async requestApproval(callId: string): Promise<boolean> {
      if (_stopped) return false;
      if (resolvedApprovals.has(callId)) {
        const val = resolvedApprovals.get(callId)!;
        resolvedApprovals.delete(callId);
        return val;
      }
      return new Promise((resolve) => {
        pendingApprovals.set(callId, resolve);
      });
    },
    resolveApproval(callId: string, allowed: boolean) {
      if (pendingApprovals.has(callId)) {
        const resolve = pendingApprovals.get(callId)!;
        pendingApprovals.delete(callId);
        resolve(Boolean(allowed));
      } else {
        resolvedApprovals.set(callId, Boolean(allowed));
      }
    },
    hasPendingApproval(callId: string) {
      return pendingApprovals.has(callId);
    },
    async requestChoice(callId: string): Promise<any> {
      if (_stopped) return null;
      if (resolvedChoices.has(callId)) {
        const val = resolvedChoices.get(callId);
        resolvedChoices.delete(callId);
        return val;
      }
      return new Promise((resolve) => {
        pendingChoices.set(callId, resolve);
      });
    },
    resolveChoice(callId: string, selection: any) {
      if (pendingChoices.has(callId)) {
        const resolve = pendingChoices.get(callId)!;
        pendingChoices.delete(callId);
        resolve(selection);
      } else {
        resolvedChoices.set(callId, selection);
      }
    },
    hasPendingChoice(callId: string) {
      return pendingChoices.has(callId);
    },
  };
}

async function withOptionalMutex<T>(
  mutex: { runExclusive<U>(fn: () => Promise<U> | U): Promise<U> } | null | undefined,
  shouldLock: boolean,
  fn: () => Promise<T> | T
): Promise<T> {
  if (!mutex || !shouldLock) {
    return fn();
  }
  return mutex.runExclusive(fn);
}

/**
 * Formats an on-demand completion header for the *previous* turn to inject into the
 * next `user` prompt ONLY when the prior turn took >= 60s or paused/awaited approval.
 */
export function formatPreviousTurnCompletionHeader(
  prevTurn?: {
    lastTurnCompletedAt?: string;
    lastTurnDurationMs?: number;
    lastTurnHadPauseOrApproval?: boolean;
  } | null,
  clientTimeZone?: string
): string {
  if (!prevTurn || !prevTurn.lastTurnCompletedAt) return "";
  const completedMs = Date.parse(String(prevTurn.lastTurnCompletedAt));
  if (!Number.isFinite(completedMs)) return "";
  const durMs = Math.max(0, Number(prevTurn.lastTurnDurationMs) || 0);
  const hadPause = Boolean(prevTurn.lastTurnHadPauseOrApproval);
  if (durMs < 60_000 && !hadPause) return "";
  const totalSec = Math.max(1, Math.round(durMs / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const durLabel =
    hours > 0
      ? `${hours}h${mins}m${secs}s`
      : mins > 0
        ? `${mins}m${secs}s`
        : `${secs}s`;
  const formattedTs = formatLocalTimestampWithOffset(completedMs, clientTimeZone);
  return `[上轮回复完成：${formattedTs}，耗时 ${durLabel}]`;
}

/**
 * Builds a concise human-readable summary of an approval target (button label/URL,
 * shell command, file path, or mail recipient) so ApprovalCards never show bare refs alone.
 */
export function buildApprovalContextSummary(
  toolName: string,
  args: Record<string, any> = {},
  ctx: { browserElements?: Map<string, string>; browserUrl?: string } = {}
): string {
  const safeArgs = args && typeof args === "object" ? args : {};
  if (
    toolName === "browser_click" ||
    toolName === "browser_type" ||
    toolName === "browser_select" ||
    toolName === "browser_upload_file"
  ) {
    const ref = String(safeArgs.ref || "").trim();
    const label = ref && ctx.browserElements ? ctx.browserElements.get(ref) : "";
    let hostHint = "";
    if (ctx.browserUrl) {
      try {
        const u = new URL(ctx.browserUrl);
        hostHint = u.host || ctx.browserUrl.slice(0, 60);
      } catch {
        hostHint = String(ctx.browserUrl).slice(0, 60);
      }
    }
    const pagePart = hostHint ? ` · 页面：${hostHint}` : "";
    if (label && ref) return `元素：「${label}」(${ref})${pagePart}`;
    if (ref && hostHint) return `元素 ${ref}${pagePart}`;
    if (hostHint) return `页面：${hostHint}`;
    return "";
  }
  if (toolName === "host_run_shell" || toolName === "run_shell") {
    const cmd = String(safeArgs.command || "").replace(/\s+/g, " ").trim().slice(0, 140);
    return cmd ? `命令：${cmd}` : "";
  }
  if (
    toolName === "write_file" ||
    toolName === "edit_file" ||
    toolName === "host_write_file" ||
    toolName === "host_edit_file"
  ) {
    const p = String(safeArgs.path || "").trim();
    return p ? `文件：${p}` : "";
  }
  if (toolName === "mail_send_message") {
    const to = String(safeArgs.to || "").trim();
    const subj = String(safeArgs.subject || "").trim().slice(0, 60);
    if (to || subj) return `收件人：${to || "未指定"}${subj ? ` · 主题：${subj}` : ""}`;
  }
  return "";
}

/**
 * Public entry point: runs a turn and records Smart Router v2 outcome stats (L4) on every exit path.
 */
export async function runTask(opts: Record<string, any> = {}): Promise<{ status: string; text: string }> {
  const routeTrace: Record<string, any> = { active: false };
  let result: { status: string; text: string } | undefined;
  try {
    result = await runTaskInner({ ...opts, routeTrace });
    return result;
  } finally {
    if (routeTrace.active) {
      recordRouteOutcome(opts?.deps?.store, {
        sessionId: opts.sessionId || "default",
        botId: routeTrace.botId,
        category: routeTrace.plan?.category || "other",
        complexity: routeTrace.plan?.complexity,
        planSource: routeTrace.planSource,
        mode: routeTrace.mode,
        baseTier: routeTrace.initialBaseTier,
        tierPath: routeTrace.runtime?.tierPath || [],
        tierPathLabel: formatTierPath(routeTrace.runtime?.tierPath || [], {
          modelPath: routeTrace.runtime?.modelPath,
        }),
        steps: routeTrace.runtime?.tierPath?.length || 0,
        errors: routeTrace.runtime?.errorsTotal || 0,
        softFailures: routeTrace.runtime?.softFailuresTotal || 0,
        escalations:
          (routeTrace.runtime?.escalationEvents?.length || 0) +
          (routeTrace.runtime?.autoEscalations || 0),
        deepSteps: routeTrace.runtime?.deepStepsUsed || 0,
        costUsd: Math.round((routeTrace.budget?.spentUsd || 0) * 1e6) / 1e6,
        status: result?.status || "error",
      });
    }
  }
}

function buildRecentRouteContext(store: any, sessionId: string): string {
  try {
    const evs = store?.readEvents?.(sessionId) || [];
    const picked = evs
      .filter((e: any) => e && (e.type === "user" || e.type === "answer"))
      .slice(-5, -1); // exclude the user message just emitted for this turn
    return picked
      .map(
        (e: any) =>
          `${e.type === "user" ? "User" : "Bot"}: ${String(e.text || "").replace(/\s+/g, " ").slice(0, 200)}`
      )
      .join("\n");
  } catch {
    return "";
  }
}

async function runTaskInner({
  routeTrace = { active: false },
  sessionId = "default",
  userText = "",
  userMeta = null,
  promptText,
  modelName,
  deps = {},
  control,
}: Record<string, any> = {}): Promise<{ status: string; text: string }> {
  const ctrl = control ?? createControl();
  const {
    model,
    executor,
    mcpManager = null,
    hostBridge = null,
    getChannelStatus = null,
    channelPairingActions = null,
    channelConfigActions = null,
    getRelayStatus = null,
    accountActions = null,
    selfUpdateActions = null,
    store,
    config = {},
    emit = () => {},
    autoRoute = false,
    smartRouter = false,
    enableBotTools = false,
    desktopMutex = null,
    acquireScreenLease = null,
    speakerBot = null,
    groupMeta = null,
    replyToAnchor = null,
    skipUserEvent = false,
    skipHistorySave = false,
    hopDepth = 0,
    isBotHandoff = false,
    broadcastGlobal,
    onDispatchBotTurn,
    onDispatchGroupTurn,
  } = deps;

  const speakerTag = speakerBot
    ? {
        botId: speakerBot.id,
        botName: speakerBot.title || "Bot",
        botAvatar: speakerBot.avatar || null,
      }
    : {};

  let mobileDevices = readMobileMcpDevices(null);
  let mobileAdb: ReturnType<typeof createMobileAutomationAdb> | undefined;
  let taskList: TaskProgressStep[] | null = null;
  const taskListLabel = (status?: string) => taskList
    ? taskProgressLabel(taskList, resolveEffectiveLocale(store?.readSettings?.()?.language), status)
    : undefined;
  const mobileActivity = createMobileAutomationActivity({
    fallback: resolveEffectiveLocale(store?.readSettings?.()?.language) === "zh-CN"
      ? "正在操作手机"
      : "Operating phone",
    async send(device, platform, payload) {
      if (platform === "android") {
        await (mobileAdb ??= createMobileAutomationAdb()).sendActivity(device, payload);
      } else {
        broadcastGlobal?.({ type: "mobile_automation_activity", sessionId, ...payload });
      }
    },
  });

  function emitTagged(ev: Record<string, any>): void {
    emit({ ...speakerTag, ...ev });
    if (ev.type === "thinking_summary") mobileActivity.update(ev.text);
  }

  function setStatus(status: string): void {
    emitTagged({ type: "status", status });
    if (taskList && ["running", "waiting_screen", "awaiting_approval", "awaiting_choice", "paused"].includes(status)) {
      mobileActivity.update(taskListLabel(status));
    }
    try {
      if (store?.getSession && store.getSession(sessionId)) {
        store.updateSession(sessionId, { status });
      }
    } catch {
      // ignore
    }
  }

  const turnStartedAtMs = Date.now();
  let turnHadPauseOrApproval = false;
  const prevTurnSnapshot =
    !speakerBot && !promptText && store?.getSession ? store.getSession(sessionId) || null : null;
  const prevCompletedMs = prevTurnSnapshot?.lastTurnCompletedAt
    ? Date.parse(String(prevTurnSnapshot.lastTurnCompletedAt))
    : NaN;
  const sessionIdleMs = Number.isFinite(prevCompletedMs)
    ? Math.max(0, turnStartedAtMs - prevCompletedMs)
    : undefined;

  const validClientTimeZone = sanitizeClientTimeZone(userMeta?.clientTimeZone);
  const parsedSentAt = userMeta?.sentAt ? Date.parse(String(userMeta.sentAt)) : NaN;
  const resolvedSentAt = Number.isFinite(parsedSentAt)
    ? new Date(parsedSentAt).toISOString()
    : !promptText
      ? new Date().toISOString()
      : undefined;

  let emittedUserSeq: number | null = null;
  if (!skipUserEvent) {
    const cleanMeta: Record<string, any> = {};
    if (userMeta?.replyTo && typeof userMeta.replyTo === "object") {
      cleanMeta.replyTo = {
        seq: userMeta.replyTo.seq,
        author: String(userMeta.replyTo.author || ""),
        ...(userMeta.replyTo.botId ? { botId: String(userMeta.replyTo.botId) } : {}),
        snippet: String(userMeta.replyTo.snippet || "").slice(0, 140),
      };
    }
    if (Array.isArray(userMeta?.quotes) && userMeta.quotes.length > 0) {
      cleanMeta.quotes = userMeta.quotes
        .map((q: unknown) => String(q || "").trim())
        .filter(Boolean)
        .slice(0, 6);
    }
    if (Array.isArray(userMeta?.attachments) && userMeta.attachments.length > 0) {
      cleanMeta.attachments = userMeta.attachments.slice(0, 10);
    }
    if (
      userMeta?.clientSource &&
      typeof userMeta.clientSource === "object" &&
      (userMeta.clientSource.deviceKind === "mobile" ||
        userMeta.clientSource.deviceKind === "desktop")
    ) {
      cleanMeta.clientSource = {
        deviceKind: userMeta.clientSource.deviceKind,
        ...(userMeta.clientSource.platform
          ? { platform: String(userMeta.clientSource.platform).slice(0, 32) }
          : {}),
        ...(typeof userMeta.clientSource.viaRelay === "boolean"
          ? { viaRelay: userMeta.clientSource.viaRelay }
          : {}),
      };
    }
    const cleanChannelMeta = sanitizeChannelMeta(userMeta?.channelMeta);
    if (cleanChannelMeta) {
      cleanMeta.channelMeta = cleanChannelMeta;
    }
    if (validClientTimeZone) {
      cleanMeta.clientTimeZone = validClientTimeZone;
    }
    if (resolvedSentAt) {
      cleanMeta.sentAt = resolvedSentAt;
    }
    let maxSeqBeforeEmit = -1;
    try {
      const priorEvs = store?.readEvents?.(sessionId);
      if (Array.isArray(priorEvs) && priorEvs.length > 0) {
        for (const e of priorEvs) {
          if (typeof e?.seq === "number" && e.seq > maxSeqBeforeEmit) {
            maxSeqBeforeEmit = e.seq;
          }
        }
      }
    } catch {
      // ignore
    }
    emit({ type: "user", text: userText, ...cleanMeta });
    try {
      const evs = store?.readEvents?.(sessionId);
      if (Array.isArray(evs) && evs.length > 0) {
        const lastUser = [...evs].reverse().find((e) => e.type === "user");
        if (typeof lastUser?.seq === "number" && lastUser.seq > maxSeqBeforeEmit) {
          emittedUserSeq = lastUser.seq;
        }
      }
    } catch {
      // ignore
    }
  }
  const prevSessionStatus = String(store?.getSession?.(sessionId)?.status || "");
  setStatus("running");
  emitTagged({
    type: "thinking_summary",
    text: "正在分析当前需求",
    source: "initial",
  });

  let latestUserText = userText;
  let currentUserText = userText;
  const turnCapturedSecrets: SecretRedactionPair[] = [];
  function buildTurnAndVaultRedactionPairs(): SecretRedactionPair[] {
    const pairs: SecretRedactionPair[] = [];
    const seen = new Set<string>();
    for (const pair of turnCapturedSecrets) {
      if (!pair?.value || seen.has(pair.value)) continue;
      seen.add(pair.value);
      pairs.push(pair);
    }
    for (const secret of collectVaultSecretStrings(store, config)) {
      if (typeof secret !== "string" || secret.length < 6 || seen.has(secret)) continue;
      seen.add(secret);
      pairs.push({ value: secret, replacement: "[REDACTED_SECRET]" });
    }
    return pairs;
  }
  function scrubDeepWithTurnAndVaultSecrets<T>(val: T): T {
    if (val === null || val === undefined) return val;
    const pairs = buildTurnAndVaultRedactionPairs();
    if (pairs.length === 0) return val;
    return replaceSecretDeepInMemory(val, pairs);
  }
  function scrubTurnSecretsInText(text: string): string {
    let out = String(text || "");
    if (out) {
      const pairs = buildTurnAndVaultRedactionPairs();
      if (pairs.length > 0) {
        out = createSecretPairReplacer(pairs).replaceText(out).value;
      }
    }
    return redactSensitiveTokensInText(out);
  }
  let memoryManagedInTurn = false;
  let runEnded = false;
  let activeSummaryCtrl: AbortController | null = null;
  let releaseTaskScreenLease: (() => void) | null = null;
  let inflightScreenLeasePromise: Promise<void> | null = null;

  const ensureTaskScreenLease = async (signal?: AbortSignal): Promise<void> => {
    if (releaseTaskScreenLease || typeof acquireScreenLease !== "function") {
      return;
    }
    if (inflightScreenLeasePromise) {
      return inflightScreenLeasePromise;
    }
    const effectiveSignal = signal || ctrl.signal;
    inflightScreenLeasePromise = (async () => {
      let didQueue = false;
      const release = await acquireScreenLease({
        signal: effectiveSignal,
        onQueueWait: ({ position, limit, activeCount }: any) => {
          didQueue = true;
          setStatus("waiting_screen");
          emitTagged({
            type: "screen_queue",
            status: "waiting",
            position,
            limit,
            activeCount,
          });
          emitTagged({
            type: "thinking_summary",
            text: `等待空闲屏幕（排第${position}位）`,
            source: "screen_queue",
          });
        },
        onQueueAcquired: ({ waitedMs, limit }: any) => {
          if (didQueue && !ctrl.stopped) {
            setStatus("running");
            emitTagged({
              type: "screen_queue",
              status: "acquired",
              waitedMs,
              limit,
            });
          }
        },
      });
      if (runEnded || ctrl.stopped) {
        release();
        throw new Error("execution aborted");
      }
      releaseTaskScreenLease = release;
    })().finally(() => {
      inflightScreenLeasePromise = null;
    });
    return inflightScreenLeasePromise;
  };
  let smart: Record<string, any> | null = null;
  let consecutiveErrors = 0;
  const visibleProgress = new Set<string>();
  const thinkingSummaryCache = new Map<string, string>();
  let reviewingActionLabel = false;
  let lastSummaryKey = "";
  let pendingSummaries: Array<{
    key: string;
    calls: ToolCall[];
    stepNo: number;
    candidate: string;
    markedMilestone: boolean;
    taskProgress: TaskProgressStep[] | null;
  }> = [];

  function cancelThinkingSummary() {
    pendingSummaries = [];
    activeSummaryCtrl?.abort();
    activeSummaryCtrl = null;
  }

  function resetProgress() {
    cancelThinkingSummary();
    lastSummaryKey = "";
    thinkingSummaryCache.clear();
    visibleProgress.clear();
  }

  function emitProgressChat(text: string) {
    const cleanText = scrubTurnSecretsInText(text);
    visibleProgress.add(cleanText);
    emitTagged({ type: "assistant_text", text: cleanText, interim: true, interimKind: "progress_update" });
  }

  async function reportPendingSummaries(controller: AbortController) {
    const signal = AbortSignal.any([ctrl.signal, controller.signal]);
    try {
      while (pendingSummaries.length && !signal.aborted && !runEnded && !ctrl.hasSteeredMessages()) {
        const step = pendingSummaries.shift()!;
        reviewingActionLabel = !step.candidate;
        const routing = normalizeRoutingSettings(store?.readSettings?.()?.routing);
        const scrubbedSummaryCalls = (Array.isArray(step.calls) ? step.calls : []).map((c: any) =>
          c && typeof c === "object"
            ? {
                ...c,
                args: redactToolArgsForDisplay(
                  c.name,
                  scrubDeepWithTurnAndVaultSecrets(c.args)
                ),
              }
            : c
        );
        const res = await summarizeThinkingProgress({
          model,
          userText: scrubTurnSecretsInText(latestUserText),
          candidate: scrubTurnSecretsInText(step.candidate),
          markedMilestone: step.markedMilestone,
          calls: scrubbedSummaryCalls,
          stepNo: step.stepNo,
          previousChat: scrubTurnSecretsInText([...visibleProgress].slice(-3).join("\n")),
          taskProgress: step.taskProgress && scrubDeepWithTurnAndVaultSecrets(step.taskProgress),
          cache: thinkingSummaryCache,
          config: { ...config, routing },
          signal,
        });
        if (res.usage && res.usedModel) {
          emitTagged({
            type: "usage", model: res.usedModel,
            ...(res.usedProviderId ? { providerId: res.usedProviderId } : {}),
            routeTier: "summary", routeLabel: "进度提炼",
            input: res.usage.input ?? 0, output: res.usage.output ?? 0,
            ...(res.usage.cached !== undefined ? { cached: res.usage.cached } : {}),
            ...(res.usage.thoughts ? { thoughts: res.usage.thoughts } : {}),
          });
        }
        if (signal.aborted || runEnded || ctrl.stopped || ctrl.hasSteeredMessages()) return;
        if (ctrl.isPaused?.()) continue;

        if (!taskList && lastSummaryKey === step.key && res.source === "model") {
          emitTagged({ type: "thinking_summary", text: scrubTurnSecretsInText(res.text), model: res.usedModel, source: res.source });
        }
        if (res.chat && !visibleProgress.has(scrubTurnSecretsInText(res.chat))) emitProgressChat(res.chat);
      }
    } finally {
      if (activeSummaryCtrl === controller) activeSummaryCtrl = null;
    }
  }

  function scheduleThinkingSummary(calls: ToolCall[], stepNo: number, interimText: string, isOpening: boolean) {
    if (ctrl.stopped || runEnded || ctrl.hasSteeredMessages()) return;
    const fallback = fallbackThinkingSummary(calls, stepNo);
    const text = scrubTurnSecretsInText(interimText.replace(MILESTONE_PREFIX, ""));
    const markedMilestone = !isOpening && MILESTONE_PREFIX.test(interimText);
    const candidate = isOpening || visibleProgress.has(text) ? "" : progressCandidate(text);
    if (taskList && !candidate) return;
    const key = JSON.stringify([fallback, candidate, markedMilestone, taskList]);
    if (key === lastSummaryKey) return;
    lastSummaryKey = key;
    if (!taskList) emitTagged({ type: "thinking_summary", text: fallback, source: "fallback" });

    // Replace disposable labels, but give every new public finding a decision.
    if (pendingSummaries.length && !pendingSummaries.at(-1)?.candidate) pendingSummaries.pop();
    pendingSummaries.push({ key, calls, stepNo, candidate, markedMilestone, taskProgress: taskList });
    if (activeSummaryCtrl) {
      if (!candidate || !reviewingActionLabel) return;
      activeSummaryCtrl.abort();
    }
    activeSummaryCtrl = new AbortController();
    void reportPendingSummaries(activeSummaryCtrl).catch(() => {});
  }

  try {
    const hasConfiguredWriteRoots =
      Array.isArray(config?.writeRoots) && config.writeRoots.length > 0;
    const fallbackWorkspaceBase =
      !hasConfiguredWriteRoots && store?.dataDir
        ? path.join(store.dataDir, "workspaces")
        : "";
    const rawConfiguredWriteRoots: string[] = hasConfiguredWriteRoots
      ? config.writeRoots
      : fallbackWorkspaceBase
        ? [fallbackWorkspaceBase]
        : [];
    const botWorkspaceSessionId = sanitizeBotWorkspaceId(sessionId);
    const baseWorkspaceRoot = rawConfiguredWriteRoots[0]
      ? resolveBaseWorkspaceRoot({ config, writeRoots: rawConfiguredWriteRoots })
      : "";
    const botWorkspaceRoot = rawConfiguredWriteRoots[0]
      ? resolveBotWorkspaceRoot({
          config,
          writeRoots: rawConfiguredWriteRoots,
          sessionId: botWorkspaceSessionId,
        })
      : "";
    const botWriteRoots =
      rawConfiguredWriteRoots.length > 0
        ? resolveBotWriteRoots({
            config,
            writeRoots: rawConfiguredWriteRoots,
            sessionId: botWorkspaceSessionId,
          })
        : [];
    const scopedRuntimeConfig: Record<string, any> = {
      ...config,
      dataDir: store?.dataDir || config.dataDir,
      ...(botWriteRoots.length > 0 ? { writeRoots: botWriteRoots } : {}),
      ...(baseWorkspaceRoot ? { baseWorkspaceRoot } : {}),
      ...(botWorkspaceRoot ? { botWorkspaceRoot } : {}),
      ...(botWorkspaceSessionId ? { botWorkspaceSessionId } : {}),
    };
    const getLiveKnownBotSessionIds = () =>
      collectKnownBotSessionIds(store) ?? config?.knownBotSessionIds;

    function formatContextualUserText(
      rawText: string,
      meta: any,
      includeAttachments = false,
      prevTurnHeader = ""
    ): string {
      let out = String(rawText || "");
      const effectiveMeta = meta && typeof meta === "object" ? meta : {};
      const prefixParts: string[] = [];
      const sourceHeader = formatMessageSourceHeader(effectiveMeta);
      if (sourceHeader) {
        prefixParts.push(sourceHeader);
      }
      const timeHeader = formatMessageTimeHeader(effectiveMeta);
      if (timeHeader) {
        prefixParts.push(timeHeader);
      }
      if (prevTurnHeader) {
        prefixParts.push(prevTurnHeader);
      }
      if (effectiveMeta.replyTo?.snippet) {
        prefixParts.push(
          `[Replying to (${effectiveMeta.replyTo.author || "message"}): "${effectiveMeta.replyTo.snippet}"]`
        );
      }
      if (Array.isArray(effectiveMeta.quotes) && effectiveMeta.quotes.length > 0) {
        prefixParts.push(effectiveMeta.quotes.map((q: unknown) => `> ${q}`).join("\n"));
      }
      if (
        includeAttachments &&
        Array.isArray(effectiveMeta.attachments) &&
        effectiveMeta.attachments.length > 0
      ) {
        const attDesc = effectiveMeta.attachments
          .map((a: any) => {
            if (!a) return "";
            const label = a.name || a.filename || a.path || "attachment";
            const loc = a.path || a.url || "";
            return loc ? `[Attachment: ${label} (${loc})]` : `[Attachment: ${label}]`;
          })
          .filter(Boolean);
        if (attDesc.length > 0) {
          prefixParts.push(attDesc.join("\n"));
        }
      }
      if (prefixParts.length > 0) {
        out = out ? `${prefixParts.join("\n")}\n\n${out}` : prefixParts.join("\n");
      }
      if (rawText.includes("{{vault:")) {
        const vaultRe = new RegExp(VAULT_HANDLE_RE.source, "g");
        const refs: Array<{ full: string; id: string; field?: string }> = [];
        const seenRefs = new Set<string>();
        for (const m of rawText.matchAll(vaultRe)) {
          const full = m[0];
          if (seenRefs.has(full)) continue;
          seenRefs.add(full);
          refs.push({ full, id: m[1], field: m[2] });
        }
        if (refs.length > 0) {
          const publicVault: any[] =
            store?.readVaultPublic?.() ||
            (Array.isArray(store?.readVault?.())
              ? store.readVault().map((v: any) =>
                  v && typeof v === "object" ? stripVaultItemSecret(v) : v
                )
              : null) ||
            (Array.isArray(config?.vaultItems)
              ? config.vaultItems.map((v: any) => {
                  if (!v || typeof v !== "object") return v;
                  if ("password" in v || "secretValue" in v || "extraFields" in v) {
                    return stripVaultItemSecret(v);
                  }
                  return v;
                })
              : []);
          const metaLines = refs.map(({ full, id, field }) => {
            const found = publicVault.find((it: any) => it && String(it.id || "") === id);
            if (!found) {
              return `- ${full} -> not found in Vault`;
            }
            const parts: string[] = [
              `id: ${id}`,
              `title: "${String(found.title || id)}"`,
              `kind: ${String(found.kind || found.category || "env_secret")}`,
              `status: ${String(found.status || "active")}`,
            ];
            if (found.envVarName) {
              parts.push(`envVarName: ${String(found.envVarName)}`);
            }
            if (found.subtitle) {
              parts.push(`subtitle: "${String(found.subtitle)}"`);
            }
            if (Array.isArray(found.extraFieldKeys) && found.extraFieldKeys.length > 0) {
              parts.push(`extraFieldKeys: [${found.extraFieldKeys.join(", ")}]`);
            }
            if (found.notes) {
              const noteStr = String(found.notes).trim();
              parts.push(`notes: "${noteStr.length > 100 ? `${noteStr.slice(0, 99)}…` : noteStr}"`);
            }
            if (field) {
              parts.push(`requestedField: "${field}"`);
            }
            return `- ${full} -> ${parts.join(", ")}`;
          });
          const block = `[Vault Reference Metadata (non-secret)]\n${metaLines.join("\n")}`;
          out = out ? `${out}\n\n${block}` : block;
        }
      }
      return out;
    }

    const initialMetaForPrompt =
      resolvedSentAt || validClientTimeZone
        ? {
            ...(userMeta && typeof userMeta === "object" ? userMeta : {}),
            ...(resolvedSentAt ? { sentAt: resolvedSentAt } : {}),
            ...(validClientTimeZone ? { clientTimeZone: validClientTimeZone } : {}),
          }
        : userMeta;

    const prevTurnCompletionHeader = formatPreviousTurnCompletionHeader(
      prevTurnSnapshot,
      validClientTimeZone
    );
    const hasUserAttachments = Boolean(
      Array.isArray(userMeta?.attachments) && userMeta.attachments.length > 0
    );
    const shouldIncludeAttachmentText =
      hasUserAttachments &&
      (!String(userText || "").trim() ||
        !userMeta.attachments.some(
          (a: any) =>
            a &&
            ((typeof a.path === "string" && a.path && String(userText || "").includes(a.path)) ||
              (typeof a.url === "string" && a.url && String(userText || "").includes(a.url)))
        ));
    let contextualUserText = promptText
      ? userText
      : formatContextualUserText(
          userText,
          initialMetaForPrompt,
          shouldIncludeAttachmentText,
          prevTurnCompletionHeader
        );

    const initialKnownBotIds =
      Array.isArray(userMeta?.attachments) && userMeta.attachments.length > 0
        ? getLiveKnownBotSessionIds()
        : undefined;
    const userAttachmentImages = loadVisualAttachmentImages(
      userMeta?.attachments,
      rawConfiguredWriteRoots,
      {
        sessionId: botWorkspaceSessionId,
        config: initialKnownBotIds
          ? { ...scopedRuntimeConfig, knownBotSessionIds: initialKnownBotIds }
          : scopedRuntimeConfig,
      }
    );
    const hasVisualAttachments = Boolean(
      userAttachmentImages.length > 0 ||
        (Array.isArray(userMeta?.attachments) &&
          userMeta.attachments.some((att: any) => att && att.isMedia))
    );
    let effectiveInputText = promptText || contextualUserText;

    const isScheduledRun = /^\[例行任务/.test(String(userText || ""));
    // ---- Smart Router v2 (L0/L1): model-assisted task profiling ----
    const routingSettings = normalizeRoutingSettings(store?.readSettings?.()?.routing);
    const smartCandidate = Boolean(autoRoute && smartRouter && routingSettings.smartRouter);
    smart = null;
    if (smartCandidate) {
      const routeBot = speakerBot || store?.getSession?.(sessionId) || null;
      const planCtrl = new AbortController();
      ctrl.setStepAbort(planCtrl);
      const planSignal =
        typeof AbortSignal?.any === "function"
          ? AbortSignal.any([ctrl.signal, planCtrl.signal])
          : planCtrl.signal;
      let planned: any;
      try {
        planned = await planRoute({
          sessionId,
          model,
          rawUserText: userText,
          recentContext: buildRecentRouteContext(store, sessionId),
          botId: routeBot?.id || sessionId,
          botRole: routeBot?.rolePrompt || "",
          hasAttachments: hasUserAttachments,
          isScheduledRun,
          config: { ...config, routing: routingSettings },
          signal: planSignal,
        });
      } finally {
        ctrl.setStepAbort(null);
      }
      if (planned.usage) {
        emitTagged({
          type: "usage",
          model: planned.usedModel,
          ...(planned.usedProviderId ? { providerId: planned.usedProviderId } : {}),
          routeTier: "router",
          routeLabel: "路由判断",
          input: planned.usage.input ?? 0,
          output: planned.usage.output ?? 0,
          ...(planned.usage.cached !== undefined ? { cached: planned.usage.cached } : {}),
          ...(planned.usage.thoughts ? { thoughts: planned.usage.thoughts } : {}),
        });
      }
      if (planned.plan) {
        const plan = { ...planned.plan };
        if (hasVisualAttachments) plan.needs_visual = true; // L0: image attachments require a vision-grade model
        const preset = MODE_PRESETS[routingSettings.mode] || MODE_PRESETS.balanced;
        const bias = getCategoryBias(store, plan.category);
        const resolvedTiers = resolveTierModels(config, Date.now(), routingSettings);
        const sameFastStandard = Boolean(
          resolvedTiers.fast && resolvedTiers.fast === resolvedTiers.standard
        );
        const sameStandardDeep = Boolean(
          resolvedTiers.standard && resolvedTiers.standard === resolvedTiers.deep
        );
        const decision = tierFromPlan(plan, {
          mode: routingSettings.mode,
          bias,
          hasAttachments: hasUserAttachments,
          sameFastStandard,
          thinkingLevels: routingSettings.thinkingLevels,
        });
        const runtime = createRouteRuntime();
        const hasExplicitStepPlan =
          Array.isArray(plan.step_plan) && plan.step_plan.length > 0;
        runtime.pendingDeepSteps = hasExplicitStepPlan ? 0 : decision.openWithDeepSteps;
        runtime.pendingDeepReason = "开局深度规划";
        const budget = createTurnBudget({ maxTurnUsd: routingSettings.maxTurnUsd });
        if (planned.usage && planned.usedModel) budget.add(planned.usedModel, planned.usage);
        smart = {
          plan,
          source: planned.source,
          mode: routingSettings.mode,
          bias,
          initialBaseTier: decision.baseTier,
          baseTier: decision.baseTier,
          baseThinking: decision.thinkingLevel,
          sameFastStandard,
          sameStandardDeep,
          deepCap: preset.deepCap,
          runtime,
          budget,
          captureScreen:
            plan.needs_visual &&
            !hasMacHostGuiIntent(userText) &&
            !(userAttachmentImages.length > 0 && plan.category !== "gui") &&
            !(plan.category === "creative" && !hasDesktopIntent(userText)) &&
            !(isScheduledRun && plan.category !== "gui" && !hasDesktopIntent(userText)),
        };
        Object.assign(routeTrace, {
          active: true,
          botId: routeBot?.id || sessionId,
          plan,
          planSource: planned.source,
          mode: routingSettings.mode,
          initialBaseTier: decision.baseTier,
          runtime,
          budget,
        });
        emitTagged({
          type: "route_plan",
          plan,
          source: planned.source,
          mode: routingSettings.mode,
          bias,
          baseTier: decision.baseTier,
          openWithDeepSteps: decision.openWithDeepSteps,
          latencyMs: planned.latencyMs,
        });
      }
    }

    const initialRoute = autoRoute && !smart
      ? selectRoute({
          userText: effectiveInputText,
          rawUserText: userText,
          stepNo: 1,
          consecutiveErrors: 0,
          isBotHandoff,
          hasAttachments: hasUserAttachments,
          config,
          routingSettings,
        })
      : null;

    const shouldCaptureInitialScreen = smart
      ? smart.captureScreen
      : autoRoute
        ? initialRoute!.captureInitialScreen &&
          userAttachmentImages.length === 0 &&
          !(isScheduledRun && !hasDesktopIntent(userText))
        : userAttachmentImages.length === 0 && !(isScheduledRun && !hasDesktopIntent(userText));

    const initialSettings = store?.readSettings?.() || {};
    const initialHostMode =
      initialSettings?.hostComputer?.executionMode ||
      config?.hostExecutionMode ||
      "always";

    let initialPng: Buffer | null = null;
    if (shouldCaptureInitialScreen) {
      try {
        await ensureTaskScreenLease(ctrl.signal);
        const shot: any = await withOptionalMutex(desktopMutex, true, () =>
          executor.call("/screenshot", {})
        );
        if (shot?.png_base64) {
          initialPng = Buffer.from(shot.png_base64, "base64");
        } else if (Buffer.isBuffer(shot)) {
          initialPng = shot;
        }
      } catch (err: any) {
        if (autoRoute && initialHostMode !== "off") {
          initialPng = null;
        } else {
          emitTagged({ type: "error", message: err.message });
          setStatus("error");
          return { status: "error", text: err.message };
        }
      }
    }

    let history: any[] = [];
    let preservedScheduledPrefix: any[] = [];
    const SCHEDULED_LIGHTWEIGHT_MARKER = "[System Notice: Scheduled routine lightweight context";
    if (!skipHistorySave) {
      try {
        if (store?.loadHistory) {
          const loaded = store.loadHistory(sessionId);
          if (Array.isArray(loaded)) {
            history = [...loaded];
          }
        }
      } catch {
        // ignore
      }
    }
    if (
      isScheduledRun &&
      !skipHistorySave &&
      history.length > 0 &&
      Math.round(estimateEffectiveHistoryTokens(history) * getSessionTokenScale(sessionId, store)) >
        16_000
    ) {
      let recentRealTurns = 0;
      let cutIdx = -1;
      for (let i = history.length - 1; i >= 0; i--) {
        if (isRealUserTurnStep(history[i])) {
          recentRealTurns += 1;
          if (recentRealTurns >= 2) {
            cutIdx = i;
            break;
          }
        }
      }
      if (cutIdx > 0) {
        preservedScheduledPrefix = history.slice(0, cutIdx);
        history = [
          {
            type: "user_input",
            content: [
              {
                type: "text",
                text: `${SCHEDULED_LIGHTWEIGHT_MARKER} — older interactive history omitted to avoid cold-loading stale context; retaining the most recent 2 turns.]`,
              },
            ],
          },
          {
            type: "model_output",
            content: [
              {
                type: "text",
                text: "Understood. Proceeding with the scheduled routine using recent context.",
              },
            ],
          },
          ...history.slice(cutIdx),
        ];
      }
    }
    const recentToolHistoryDetected = (() => {
      let realCount = 0;
      let startIdx = 0;
      for (let i = history.length - 1; i >= 0; i--) {
        if (isRealUserTurnStep(history[i])) {
          realCount += 1;
          if (realCount >= 2) {
            startIdx = i;
            break;
          }
        }
      }
      for (let i = startIdx; i < history.length; i++) {
        const st = history[i];
        if (st?.type === "function_call" || st?.type === "function_result") {
          return true;
        }
      }
      return (
        prevSessionStatus === "error" ||
        prevSessionStatus === "interrupted" ||
        prevSessionStatus === "max_steps" ||
        prevSessionStatus === "stopped"
      );
    })();
    if (history.length === 0) {
      sessionTokenScaleMap.delete(sessionId);
    } else if (history[history.length - 1]?.type === "user_input") {
      // Seal dangling unanswered user_input from a prior crashed/timed-out run so new turns don't re-trigger it
      history.push({
        type: "model_output",
        content: [
          {
            type: "text",
            text: "[System Notice: The previous turn was interrupted before completion. Focus on responding to the user's latest message.]",
          },
        ],
      });
    }
    const prevTurnInterrupted =
      prevSessionStatus === "error" ||
      prevSessionStatus === "interrupted" ||
      prevSessionStatus === "max_steps" ||
      prevSessionStatus === "stopped";
    const priorUnfinishedTaskList: TaskProgressStep[] | null = (() => {
      if (isScheduledRun || isBotHandoff) return null;
      let candidate = extractLatestTaskListFromHistory(history, {
        allowInterruptedResumeWrapper: prevTurnInterrupted,
      });
      if (!candidate && typeof store?.readEvents === "function") {
        try {
          const evs = store.readEvents(sessionId) || [];
          let skippedLatestUser = false;
          for (let i = evs.length - 1; i >= 0; i--) {
            const ev = evs[i];
            if (!ev) continue;
            if (ev.type === "task_progress") {
              const normalized = normalizeTaskProgressSteps(ev.steps);
              if (normalized) {
                candidate = normalized;
                break;
              }
            } else if (ev.type === "user") {
              if (!skippedLatestUser && String(ev.text || "").trim() === String(currentUserText || "").trim()) {
                skippedLatestUser = true;
                continue;
              }
              break;
            }
          }
        } catch {
          // ignore store read issues
        }
      }
      return hasIncompleteTaskSteps(candidate) ? candidate : null;
    })();
    const resumeChecklistNotice = priorUnfinishedTaskList
      ? formatResumeTaskChecklistNotice(priorUnfinishedTaskList, prevSessionStatus)
      : "";
    const userTurnPromptText = resumeChecklistNotice
      ? `${resumeChecklistNotice}\n\n${effectiveInputText}`
      : effectiveInputText;

    if (userAttachmentImages.length > 0) {
      history.push(userStep(userTurnPromptText, userAttachmentImages));
      if (initialPng != null) {
        history.push(userStep("Current desktop screen:", initialPng));
      }
    } else {
      history.push(userStep(userTurnPromptText, initialPng));
    }
    // Strip screenshots belonging to completed earlier turns while keeping all images from this active turn
    history = pruneScreenshotsOlderThanTurns(history, 1);

    const maxSteps = config?.maxSteps ?? 60;
    const rawCompression =
      initialSettings?.contextCompression &&
      typeof initialSettings.contextCompression === "object"
        ? initialSettings.contextCompression
        : {};
    let compressionRules = normalizeContextCompressionSettings(rawCompression);
    const settleMs = config?.settleMs ?? 150;
    const defaultModel = resolveUtilityModels(config, Date.now(), routingSettings).fallbackModel;
    const allTools = enableBotTools
      ? [...TOOL_DECLARATIONS, ...BOT_COLLAB_TOOL_DECLARATIONS]
      : TOOL_DECLARATIONS;
    const TRIVIAL_CHAT_CORE_TOOLS = new Set([
      "memory_manage",
      "app_knowledge",
      "web_search",
      "web_fetch",
      "vault_manage",
      "list_bots",
      "send_bot_message",
      "ask_user_choice",
      "propose_draft",
      "route_escalate",
      "custom_skill_manage",
      "self_update",
    ]);
    let fullToolsUnlocked = Boolean(
      recentToolHistoryDetected ||
        priorUnfinishedTaskList ||
        smart?.plan?.isFollowUp ||
        isBotHandoff ||
        isScheduledRun
    );
    let frozenSystemInstruction: string | null = null;
    const keepScreenshots = config?.keepScreenshots ?? DEFAULT_KEEP_SCREENSHOTS;
    const persistSessionHistory = (stepsToSave: any[], maxScreens = keepScreenshots) => {
      if (skipHistorySave || !store?.saveHistory) return;
      let mergedSteps = stepsToSave;
      if (preservedScheduledPrefix.length > 0) {
        const firstText = String(stepsToSave?.[0]?.content?.[0]?.text || "");
        if (firstText.startsWith(SCHEDULED_LIGHTWEIGHT_MARKER)) {
          mergedSteps = [...preservedScheduledPrefix, ...stepsToSave.slice(2)];
        }
      }
      store.saveHistory(sessionId, pruneScreenshots(mergedSteps, maxScreens));
    };

    persistSessionHistory(history);

    let hadUserSteer = false;
    const steerTexts: string[] = [];
    const getTurnCombinedUserText = (): string => {
      const parts: string[] = [];
      const seen = new Set<string>();
      for (const raw of [currentUserText, ...steerTexts, latestUserText]) {
        const t = String(raw || "").trim();
        if (!t || seen.has(t)) continue;
        seen.add(t);
        parts.push(t);
      }
      return parts.join("\n\n");
    };
    const buildRecentMemoryContextExcerpt = (): string => {
      if (typeof store?.readEvents !== "function") return "";
      try {
        const evs = store.readEvents(sessionId);
        if (!Array.isArray(evs) || evs.length === 0) return "";
        const prior = emittedUserSeq
          ? evs.filter((e: any) => typeof e?.seq === "number" && e.seq < emittedUserSeq)
          : evs;
        if (prior.length === 0) return "";
        let lastUser: any = null;
        let lastAnswer: any = null;
        for (let i = prior.length - 1; i >= 0; i -= 1) {
          const ev = prior[i];
          if (!lastAnswer && ev?.type === "answer" && typeof ev.text === "string" && ev.text.trim()) {
            lastAnswer = ev;
          } else if (!lastUser && ev?.type === "user" && typeof ev.text === "string" && ev.text.trim()) {
            lastUser = ev;
            if (lastAnswer) break;
          }
        }
        const chunks: string[] = [];
        if (lastUser?.text) {
          chunks.push(`User: ${String(lastUser.text).trim().slice(0, 320)}`);
        }
        if (lastAnswer?.text) {
          chunks.push(`Assistant: ${String(lastAnswer.text).trim().slice(0, 440)}`);
        }
        return scrubTurnSecretsInText(chunks.join("\n")).slice(0, 800);
      } catch {
        return "";
      }
    };
    const appendSteeredMessages = (messages: any[]): boolean => {
      if (!Array.isArray(messages) || messages.length === 0) return false;
      let hasVisualSteer = false;
      const steeredAttachments: any[] = [];
      const rawTexts: string[] = [];
      const formattedTexts: string[] = [];
      for (const m of messages) {
        const t = typeof m === "string" ? m : String(m?.text ?? "");
        const meta = typeof m === "object" && m ? m.userMeta : null;
        if (Array.isArray(meta?.attachments)) {
          if (meta.attachments.some((a: any) => a && a.isMedia)) {
            hasVisualSteer = true;
          }
          steeredAttachments.push(...meta.attachments);
        }
        if (t.trim()) rawTexts.push(t.trim());
        const formatted = formatContextualUserText(t, meta, true).trim();
        if (formatted) formattedTexts.push(formatted);
      }
      if (formattedTexts.length === 0) return false;
      hadUserSteer = true;
      for (const rt of rawTexts) {
        if (steerTexts.length < 8) steerTexts.push(rt);
      }
      const steeredKnownBotIds =
        steeredAttachments.length > 0 ? getLiveKnownBotSessionIds() : undefined;
      const steeredImages = loadVisualAttachmentImages(
        steeredAttachments,
        rawConfiguredWriteRoots,
        {
          sessionId: botWorkspaceSessionId,
          config: steeredKnownBotIds
            ? { ...scopedRuntimeConfig, knownBotSessionIds: steeredKnownBotIds }
            : scopedRuntimeConfig,
        }
      );
      if (steeredImages.length > 0) hasVisualSteer = true;
      const joined = formattedTexts.join("\n\n");
      if (rawTexts.length > 0) {
        latestUserText = rawTexts[rawTexts.length - 1];
      }
      effectiveInputText = `${effectiveInputText}\n\n${joined}`.trim();
      const steerChecklistNote =
        taskList && hasIncompleteTaskSteps(taskList)
          ? `\n${formatResumeTaskChecklistNotice(taskList, "steered")}`
          : "";
      history.push(
        userStep(
          `[The user sent new follow-up instructions while you were working. Immediately adjust based on completed progress and the new instructions below, then continue.]${steerChecklistNote}\n${joined}`,
          steeredImages.length > 0 ? steeredImages : null
        )
      );
      if (hasVisualSteer && smart) {
        smart.plan.needs_visual = true;
      }
      fullToolsUnlocked = true;
      frozenSystemInstruction = null;
      resetProgress();
      if (taskList) {
        taskList = null;
        emitTagged({ type: "task_progress", steps: [] });
      }
      persistSessionHistory(history);
      setStatus("running");
      emitTagged({
        type: "thinking_summary",
        text: "正在处理最新消息",
        source: "steered",
      });
      return true;
    };

    if (ctrl.hasSteeredMessages()) {
      appendSteeredMessages(ctrl.consumeSteeredMessages());
    }

    const countHistoryImages = (steps: any[]): number => {
      let count = 0;
      for (const s of steps) {
        if (Array.isArray(s?.content)) {
          for (const part of s.content) {
            if (part?.type === "image") count++;
          }
        }
      }
      return count;
    };

    const initialHotCache = !skipHistorySave ? getSessionHotCache(sessionId) : null;
    const initialHistTokens = initialHotCache ? estimateEffectiveHistoryTokens(history) : 0;
    let lastStepCachedTokens =
      initialHotCache && initialHistTokens >= 30_000 ? initialHotCache.cachedTokens : 0;
    let lastStepCacheTier: RouteTier | null =
      initialHotCache && initialHistTokens >= 30_000 ? initialHotCache.tier : null;
    let lastStepModel: string =
      initialHotCache && initialHistTokens >= 30_000 ? initialHotCache.model : "";
    let lastStepTier: RouteTier | null = lastStepCacheTier;
    let lastStepThinkingLevel = "";
    let lastStepToolProfile: "full" | "trimmed" | null =
      initialHotCache && initialHistTokens >= 30_000 ? (initialHotCache.toolProfile ?? null) : null;
    let lastStepCacheThinkingLevel: string =
      initialHotCache && initialHistTokens >= 30_000 ? String(initialHotCache.thinkingLevel || "") : "";
    const invalidateStepHotCache = () => {
      lastStepCachedTokens = 0;
      lastStepCacheTier = null;
      lastStepModel = "";
      lastStepTier = null;
      lastStepToolProfile = null;
      lastStepCacheThinkingLevel = "";
      if (!skipHistorySave) clearSessionHotCache(sessionId);
    };

    const maybeAutoCompressHistory = async (
      inTurnStep = false,
      activeModel = defaultModel,
      overheadTokens = 0,
      force = false,
      activeThinkingLevel?: string
    ): Promise<boolean> => {
      const summaryInvoke =
        typeof model?.summarizeTurn === "function"
          ? model.summarizeTurn.bind(model)
          : typeof model?.nextTurn === "function"
            ? model.nextTurn.bind(model)
            : null;
      const routeWindow = getModelContextWindow(activeModel);
      const activeProviders = store?.readSettings?.()?.providers || config?.providers;
      const activeProviderType = resolveProviderTypeForModel(activeModel, undefined, activeProviders);
      const providerCacheTtlMs = resolveHotCacheTtlMs(activeModel, activeProviderType);
      const isHotNow = computeHotCacheContext(
        lastStepCachedTokens,
        estimateEffectiveHistoryTokens(history)
      );
      const hasPriorHistory = history.filter(isRealUserTurnStep).length >= 2;
      const cacheState: CompressionCacheState = force
        ? "neutral"
        : resolveCompressionCacheState({
            inTurnStep,
            isHotCache: isHotNow,
            activeModel,
            hotCacheModel: lastStepModel,
            activeThinkingLevel,
            hotCacheThinkingLevel: lastStepCacheThinkingLevel,
            sessionIdleMs,
            providerCacheTtlMs,
            hasPriorHistory,
          });
      const baseEffectiveWindow =
        config?.contextWindow ||
        getEffectiveCompressionWindow(activeModel, config?.effectiveContextCeiling);
      const contextWindow =
        cacheState === "hot" && !config?.contextWindow && routeWindow > baseEffectiveWindow
          ? Math.min(routeWindow, Math.round(baseEffectiveWindow * HOT_CACHE_CEILING_MULTIPLIER))
          : Math.min(routeWindow, baseEffectiveWindow);
      // Leave reply headroom even when mid-turn hysteresis or a custom trigger approaches the limit.
      const outputReserveTokens = contextReplyReserve(contextWindow);
      const targetTriggerTokens = Math.round(
        contextWindow * (compressionRules.triggerPercent / 100)
      );

      const result = await compressContextHistory(history, compressionRules, {
        contextWindow,
        outputReserveTokens,
        overheadTokens,
        inTurnStep,
        cacheState,
        tokenScale: getSessionTokenScale(sessionId, store),
        keepScreenshots: force ? Math.min(keepScreenshots, 1) : keepScreenshots,
        force,
        summarize: summaryInvoke
          ? async (transcript, meta) => {
              const tierModels = resolveTierModels(config, Date.now(), routingSettings);
              const summaryWordCap =
                targetTriggerTokens >= 96_000
                  ? 1800
                  : targetTriggerTokens >= 48_000
                    ? 1200
                    : 800;
              const userPrompt = meta?.priorSummary
                ? `Merge and update the "Prior Summary" and "New Turns to Archive" into a single complete structured memory summary:\n\n[Prior Summary]\n${meta.priorSummary}\n\n[New Turns to Archive]\n${meta.deltaTranscript || transcript}`
                : `Compress the following earlier conversation history into a structured memory summary:\n\n${transcript}`;

              const summaryInstruction = buildPersonalAssistantSummaryInstruction(summaryWordCap, compressionRules.customInstruction);
              const summaryInputTokens = estimateTextTokens(userPrompt) + estimateTextTokens(summaryInstruction);
              const candidates = [
                tierModels.fast || config?.fastModel || defaultModel,
                tierModels.standard || defaultModel,
                activeModel,
              ];
              const [summaryModel, fallbackModel] = [...new Set(candidates)].filter(
                candidate => getModelContextWindow(candidate) > summaryInputTokens + summaryWordCap
              );
              if (!summaryModel) return "";
              const timeoutCtrl = new AbortController();
              const timer = setTimeout(() => timeoutCtrl.abort(), 12_000);
              const combinedSignal =
                ctrl.signal && typeof AbortSignal?.any === "function"
                  ? AbortSignal.any([ctrl.signal, timeoutCtrl.signal])
                  : timeoutCtrl.signal;

              try {
                const summaryRes = await summaryInvoke!({
                  sessionId,
                  model: summaryModel,
                  fallbackModel: fallbackModel || summaryModel,
                  thinkingLevel: "low",
                  timeoutMs: 12_000,
                  systemInstruction: summaryInstruction,
                  input: [userStep(userPrompt, null)],
                  tools: [],
                  signal: combinedSignal,
                });
                if (summaryRes?.usage) {
                  const summaryUsedModel = summaryRes.usedModel || summaryModel;
                  smart?.budget?.add?.(summaryUsedModel, summaryRes.usage);
                  emitTagged({
                    type: "usage",
                    model: summaryUsedModel,
                    ...(summaryRes.usedProviderId ? { providerId: summaryRes.usedProviderId } : {}),
                    routeTier: "summary",
                    routeLabel: "上下文摘要",
                    input: summaryRes.usage.input ?? 0,
                    output: summaryRes.usage.output ?? 0,
                    ...(summaryRes.usage.cached !== undefined ? { cached: summaryRes.usage.cached } : {}),
                    ...(summaryRes.usage.thoughts
                      ? { thoughts: summaryRes.usage.thoughts }
                      : {}),
                  });
                }
                return String(summaryRes?.text || "").trim();
              } finally {
                clearTimeout(timer);
              }
            }
          : undefined,
      });

      if (!result.changed) {
        // Leave mid-turn history append-only unless real compression triggers so Prompt Cache prefix stays intact.
        return false;
      }

      history = result.history;
      invalidateStepHotCache();
      persistSessionHistory(history);
      emitTagged({
        type: "context_compressed",
        strategy: result.strategy,
        mode: result.mode,
        beforeSteps: result.beforeSteps,
        afterSteps: result.afterSteps,
        beforeChars: result.beforeChars,
        afterChars: result.afterChars,
        beforeTokens: result.beforeTokens,
        afterTokens: result.afterTokens,
      });
      return true;
    };

    let shortReplyRetried = false;
    let executedToolCount = 0;
    const recentExecutedTools: string[] = [];
    let lastScreenSha1 = hashScreenshot(initialPng);
    const generatedImageEmbeds: Array<{
      url: string;
      markdown: string;
      degraded?: boolean;
      degradedReason?: string;
      fallbackNotice?: string;
    }> = [];
    const deliveredFileEmbeds: Array<{ path?: string; url?: string; markdown: string; deliveryId: string }> = [];
    const browserElementLabels = new Map<string, string>();
    let lastBrowserUrl = "";
    const approvedDraftsInTurn: Array<{ title: string; recipient: string; kind: string }> = [];
    let turnToolErrors = 0;
    const turnTraceEntries: TurnTraceEntry[] = [];
    const turnHookState = createTurnHookState();
    const operatorHooks = loadOperatorHooks(process.env,
      [...rawConfiguredWriteRoots, store?.dataDir || config.dataDir].filter(Boolean));
    const dispatchTool = async <T>(toolName: string, execute: () => T | Promise<T>): Promise<T> => {
      try {
        return await execute();
      } catch (error) {
        // A thrown exception never reaches the ordinary tool-result post hook.
        if (operatorHooks.length && !ctrl.signal.aborted) {
          await dispatchOperatorHooks(operatorHooks, "PostToolUseFailure", toolName, sessionId, ctrl.signal);
        }
        throw error;
      }
    };
    const addOperatorContext = async (toolName: string, result: any) => {
      const failed = result?.error || result?.ok === false || (typeof result?.exit_code === "number" && result.exit_code !== 0);
      const { context } = await dispatchOperatorHooks(operatorHooks,
        failed ? "PostToolUseFailure" : "PostToolUse", toolName, sessionId, ctrl.signal);
      if (!context) return result;
      return { ...result, _hook_context: scrubTurnSecretsInText(context) };
    };
    const attachPostHookDiagnostics = (
      currentStepNo: number,
      toolName: string,
      toolArgs: Record<string, any> | undefined,
      rawResult: any,
      browserMode?: string,
      skillToolAvailable = false
    ) => {
      const rawErr =
        rawResult && typeof rawResult === "object"
          ? rawResult.error
            ? String(rawResult.error)
            : rawResult.ok === false
              ? String(rawResult.message || rawResult.reason || rawResult.stderr || "failed")
              : typeof rawResult.exit_code === "number" && rawResult.exit_code !== 0
                ? String(rawResult.stderr || `exit_code=${rawResult.exit_code}`)
                : ""
          : "";
      const isOk = !rawErr;
      if (!isOk) turnToolErrors += 1;
      if (turnTraceEntries.length < 32) {
        turnTraceEntries.push({
          stepNo: currentStepNo,
          toolName,
          argKeys:
            toolArgs && typeof toolArgs === "object"
              ? Object.keys(toolArgs).slice(0, 8)
              : [],
          ok: isOk,
          ...(rawErr ? { error: rawErr.slice(0, 160) } : {}),
        });
      }
      const postHook = runPostToolHooks(
        turnHookState,
        {
          sessionId,
          toolName,
          args: toolArgs || {},
          stepNo: currentStepNo,
          browserMode,
          skillToolAvailable,
          botWorkspaceRoot,
          isExternalChannel: Boolean(userMeta?.channelMeta),
        },
        rawResult
      );
      if (
        (postHook.hint || postHook.verifyWarning) &&
        rawResult &&
        typeof rawResult === "object" &&
        !Array.isArray(rawResult)
      ) {
        return {
          ...rawResult,
          ...(postHook.hint ? { _hook_hint: scrubTurnSecretsInText(postHook.hint) } : {}),
          ...(postHook.verifyWarning
            ? { _hook_warning: scrubTurnSecretsInText(postHook.verifyWarning) }
            : {}),
        };
      }
      return rawResult;
    };

    for (let stepNo = 1; stepNo <= maxSteps; stepNo++) {
      if (ctrl.stopped) {
        setStatus("stopped");
        return { status: "stopped", text: "" };
      }

      if (ctrl.isPaused?.()) {
        turnHadPauseOrApproval = true;
      }
      const pauseState = await ctrl.waitIfPaused();
      if (pauseState === "stopped" || ctrl.stopped) {
        setStatus("stopped");
        return { status: "stopped", text: "" };
      }

      if (pauseState === "steered") {
        setStatus("running");
      }

      if (pauseState === "resumed") {
        try {
          await ensureTaskScreenLease(ctrl.signal);
          const shot: any = await withOptionalMutex(desktopMutex, true, () =>
            executor.call("/screenshot", {})
          );
          const freshPng = shot?.png_base64
            ? Buffer.from(shot.png_base64, "base64")
            : Buffer.isBuffer(shot)
              ? shot
              : null;
          lastScreenSha1 = hashScreenshot(freshPng) || lastScreenSha1;
          history.push(
            userStep(
              "The user paused and may have changed the screen. Current screen:",
              freshPng
            )
          );
        } catch (err: any) {
          emitTagged({ type: "error", message: err.message });
          setStatus("error");
          return { status: "error", text: err.message };
        }
      }

      if (ctrl.hasSteeredMessages()) {
        appendSteeredMessages(ctrl.consumeSteeredMessages());
      }

      // ---- Smart Router v2 (L2/L3): runtime escalation decision for this step ----
      const estHistTokens = estimateEffectiveHistoryTokens(history);
      const isHotCache = computeHotCacheContext(lastStepCachedTokens, estHistTokens);
      let smartEsc: any = null;
      if (smart) {
        if (
          (!isHotCache || smart.sameFastStandard) &&
          !smart.runtime.lastStepHadFailure &&
          smart.runtime.consecutiveOkSteps >= 3 &&
          smart.initialBaseTier &&
          tierRank(smart.baseTier) > tierRank(smart.initialBaseTier)
        ) {
          smart.baseTier = smart.initialBaseTier;
        }
        smartEsc = decideEscalation(smart.runtime, {
          baseTier: smart.baseTier,
          budget: smart.budget,
          deepCap: smart.deepCap,
          sameFastStandard: Boolean(smart.sameFastStandard),
          sameStandardDeep: Boolean(smart.sameStandardDeep),
          hotCacheContext: isHotCache,
          currentThinkingLevel: lastStepThinkingLevel,
          thinkingLevels: routingSettings.thinkingLevels,
        });
        if (smartEsc?.promoteBase && tierRank(smartEsc.tier) > tierRank(smart.baseTier)) {
          smart.baseTier = smartEsc.tier;
        }
        if (smartEsc?.nudge) {
          history.push(userStep(`[System Notice] ${smartEsc.nudge}`, null));
        }
        beginStep(smart.runtime);
      }

      const sanitizedForVisual = sanitizeOrphanedCalls(history);
      let currentTurnStartIdx = 0;
      for (let i = sanitizedForVisual.length - 1; i >= 0; i--) {
        if (isRealUserTurnStep(sanitizedForVisual[i])) {
          currentTurnStartIdx = i;
          break;
        }
      }
      const hasScreenInHistoryBeforeCompress = sanitizedForVisual
        .slice(currentTurnStartIdx)
        .some(
          (step) =>
            Array.isArray(step?.content) &&
            step.content.some((part: any) => part && part.type === "image")
        );

      let stepRoute: Record<string, any>;
      if (smart) {
        const plannedStep = !smartEsc
          ? resolveStepFromPlan(smart.plan, stepNo, {
              mode: smart.mode,
              hasAttachments: hasUserAttachments,
              budget: smart.budget,
              hotCacheContext: isHotCache,
              hotCacheTier: lastStepCacheTier,
              sameFastStandard: Boolean(smart.sameFastStandard),
              sameStandardDeep: Boolean(smart.sameStandardDeep),
              thinkingLevels: routingSettings.thinkingLevels,
            })
          : null;
        const tier = smartEsc?.tier || plannedStep?.tier || smart.baseTier;
        const visual =
          hasScreenInHistoryBeforeCompress || smart.plan.needs_visual || hasUserAttachments;
        const tierFloor = resolveTierMinThinking(tier, routingSettings);
        let thinkingLevel =
          smartEsc?.thinkingLevel || plannedStep?.thinkingLevel || smart.baseThinking;
        // Routine desktop screenshots & image attachments run natively on Hydrogen Med/High
        if (tier === "fast" && visual && thinkingRank(thinkingLevel) <= thinkingRank("low")) {
          thinkingLevel = hasUserAttachments
            ? "high"
            : maxThinkingLevel(thinkingLevel, tierFloor);
        }
        thinkingLevel = maxThinkingLevel(thinkingLevel, tierFloor);
        stepRoute = buildSmartRoute({
          tier,
          thinkingLevel,
          reason: smartEsc?.reason || plannedStep?.reason || smart.plan.reason || "",
          visual,
          captureInitialScreen: smart.captureScreen,
          config,
          routingSettings,
        });
        if (lastStepModel && stepRoute.model === lastStepModel && lastStepThinkingLevel) {
          const clampedThinking = clampSameModelThinking({
            prevModel: lastStepModel,
            nextModel: stepRoute.model,
            prevTier: lastStepTier || smart.baseTier,
            nextTier: stepRoute.tier,
            prevThinking: lastStepThinkingLevel,
            nextThinking: stepRoute.thinkingLevel,
            isEscalation: Boolean(smartEsc) && smart.runtime.sleepPollCount < 2,
            allowDowngrade: smart.runtime.sleepPollCount >= 2,
          });
          if (clampedThinking !== stepRoute.thinkingLevel) {
            stepRoute.thinkingLevel = clampedThinking;
            if (stepRoute.tier === "fast" && (clampedThinking === "high" || clampedThinking === "xhigh")) {
              stepRoute.timeoutMs = Math.max(stepRoute.timeoutMs || 0, 90_000);
            }
          }
        }
      } else if (autoRoute) {
        stepRoute = selectRoute({
          userText: effectiveInputText,
          rawUserText: userText,
          stepNo,
          consecutiveErrors,
          isBotHandoff,
          hasAttachments: hasUserAttachments,
          hasScreenInHistory: hasScreenInHistoryBeforeCompress,
          config,
          routingSettings,
        });
      } else {
        stepRoute = {
          tier: "standard",
          label: "默认",
          model: modelName || defaultModel,
          fallbackModel: defaultModel,
          thinkingLevel: resolveTierMinThinking("standard", routingSettings),
        };
      }

      const settings = store?.readSettings?.() || {};
      if (settings?.contextCompression && typeof settings.contextCompression === "object") {
        compressionRules = normalizeContextCompressionSettings(settings.contextCompression);
      }
      const hostExecutionMode =
        settings?.hostComputer?.executionMode ||
        config?.hostExecutionMode ||
        "always";
      const installedSkills = resolveInstalledSkillIds(settings);
      const activeMcpServerIds = resolveActiveMcpServerIds(settings);
      const activeMcpTools: any[] = [];
      const activeMcpProfiles: any[] = [];
      const mcpReadOnlyTools = new Set<string>();
      let kimiCuActive = false;
      let kimiCuRuntimeProfile: any = null;
      let mobileMcpActive = false;
      let mcpStatusNote = "";
      if (enableBotTools && hostExecutionMode !== "off" && mcpManager) {
        for (const serverId of activeMcpServerIds) {
          try {
            const tools = await mcpManager.listGeminiTools([serverId]);
            activeMcpTools.push(...tools);
            const profile = mcpManager.getServerRuntimeProfile?.(serverId);
            for (const tool of profile?.tools || []) {
              if (tool.readOnly && tool.fullName) mcpReadOnlyTools.add(tool.fullName);
            }
            if (serverId === "kimi-cu") {
              kimiCuActive = tools.length > 0;
              kimiCuRuntimeProfile = profile;
            } else if (serverId === "mobile-mcp") {
              mobileMcpActive = tools.length > 0;
            } else if (tools.length > 0) {
              activeMcpProfiles.push(
                profile || {
                  serverId,
                  serverInfo: { name: serverId },
                  capabilities: {},
                  runtimeCapabilities: null,
                  instructions: "",
                  tools: [],
                }
              );
            }
          } catch (err: any) {
            if (serverId === "kimi-cu") mcpStatusNote = err?.message || String(err);
          }
        }
      }
      const { accounts: normalizedMailList } = normalizeMailAuthStore(
        store?.readMailAuth?.() || {}
      );
      const mailAccounts = normalizedMailList
        .filter(
          (entry) =>
            entry &&
            installedSkills.includes(entry.provider) &&
            entry.enabled !== false &&
            entry.email &&
            entry.password
        )
        .map((entry) => ({
          id: entry.id,
          provider: entry.provider,
          label:
            entry.label ||
            (entry.provider === "qqmail" ? "QQ 邮箱" : "通用邮箱"),
          email: entry.email,
          inboundProtocol: String(entry.inboundProtocol || "imap").toUpperCase(),
          isDefault: Boolean(entry.isDefault),
        }));
      const sessionObj = speakerBot || store?.getSession?.(sessionId) || null;
      const browserAutomationSettings = normalizeBrowserAutomationSettings(
        settings?.browserAutomation || config?.browserAutomation
      );
      const effectiveBrowserMode = resolveEffectiveBrowserMode(
        browserAutomationSettings,
        sessionObj?.browserMode
      );
      const promptConfig = {
        ...scopedRuntimeConfig,
        routing: settings.routing || config.routing,
        providers: settings.providers || config.providers,
        enableBotTools,
        isAdminBot: Boolean(sessionObj?.isAdmin),
        deployEnv: config?.deployEnv || "local",
        // Planner fallback changes this step's tools, not the Bot's standing instructions.
        smartRouterActive: smartCandidate && typeof model?.planTurn === "function",
        hostExecutionMode,
        policy: settings.policy || config.policy,
        memorySettings: normalizeMemorySettings(settings?.memorySettings || config?.memorySettings),
        browserAutomationMode:
          config?.deployEnv === "cloud" ? "bot_computer" : effectiveBrowserMode,
        browserDebugPort: browserAutomationSettings.debugPort,
        uiLocale: resolveEffectiveLocale(settings?.language || config?.language),
        mobileMcpActive,
        kimiCuActive,
        kimiCuRuntimeProfile,
        activeMcpProfiles,
        mcpStatusNote,
        globalMemories:
          settings.globalMemories ||
          settings.privateSkills ||
          config.globalMemories ||
          config.privateSkills,
        privateSkills:
          settings.globalMemories ||
          settings.privateSkills ||
          config.globalMemories ||
          config.privateSkills,
        mailAccounts,
        vaultItems:
          store?.readVaultPublic?.() ||
          (Array.isArray(store?.readVault?.())
            ? store.readVault().map((v: any) =>
                v && typeof v === "object" ? stripVaultItemSecret(v) : v
              )
            : null) ||
          (Array.isArray(config.vaultItems)
            ? config.vaultItems.map((v: any) => {
                if (!v || typeof v !== "object") return v;
                if ("password" in v || "secretValue" in v || "extraFields" in v) {
                  return stripVaultItemSecret(v);
                }
                return v;
              })
            : []),
        installedSkills,
        customSkills: store?.listCustomSkills?.({ enabledOnly: true }) || config.customSkills || [],
        promptStoreSkills: (() => {
          const rawIds = settings?.installedPromptSkills;
          if (Array.isArray(rawIds)) {
            const installedPromptSet = new Set(
              rawIds.map((id: any) => String(id || "").trim()).filter(Boolean)
            );
            return installedPromptSet.size > 0
              ? listOfficialPromptStoreSkills().filter((s) => installedPromptSet.has(s.id))
              : [];
          }
          return Array.isArray(config.promptStoreSkills) ? config.promptStoreSkills : [];
        })(),
        skillsSummary: OFFICE_SKILLS.filter((s) => installedSkills.includes(s.id)).map((s) => ({
          id: s.id,
          name: s.name,
          accountCount: normalizedMailList.filter((a) => a.provider === s.id).length,
        })),
        botIdentity: sessionObj
          ? {
              id: sessionObj.id,
              name: sessionObj.title || "Twinkle",
              rolePrompt: sessionObj.rolePrompt || "",
              memories: Array.isArray(sessionObj.memories) ? sessionObj.memories : [],
              isGroup: Boolean(groupMeta),
              groupTitle: groupMeta?.title,
              groupMembers: groupMeta?.members,
            }
          : config.botIdentity,
      };

      const filteredBotTools = filterToolDeclarationsForSkills(allTools, installedSkills, {
        isAdminBot: Boolean(sessionObj?.isAdmin),
      });
      const allowTaskList: boolean = !speakerBot && !groupMeta && !isScheduledRun && !isBotHandoff &&
        Boolean(smart?.plan?.needs_planning || smart?.plan?.isFollowUp || taskList || priorUnfinishedTaskList ||
          !isTrivialChat(latestUserText, { hasAttachments: hasUserAttachments }));
      const rawStepTools = enableBotTools
        ? [
            ...filteredBotTools,
            ...(hostExecutionMode !== "off" ? HOST_TOOL_DECLARATIONS : []),
            ...activeMcpTools,
            ...(smart ? [ROUTE_ESCALATE_TOOL_DECLARATION] : []),
            ...(allowTaskList ? [TASK_LIST_TOOL, REPORT_PROGRESS_TOOL] : []),
          ]
        : allTools;
      const lockFullToolsForHotCache =
        isHotCache &&
        (lastStepToolProfile === "full" ||
          (lastStepToolProfile !== "trimmed" &&
            history.some((s: any) => s?.type === "function_call" || s?.type === "function_result")));
      const shouldTrimTrivialChatTools =
        enableBotTools &&
        !fullToolsUnlocked &&
        !lockFullToolsForHotCache &&
        Boolean(smart) &&
        smart?.plan?.complexity === "trivial" &&
        smart?.plan?.category === "chat" &&
        !smart?.plan?.needs_visual &&
        !hasUserAttachments;
      const stepTools = shouldTrimTrivialChatTools
        ? rawStepTools.filter((t: any) => TRIVIAL_CHAT_CORE_TOOLS.has(String(t?.name || "")))
        : rawStepTools;

      const requestedModel = autoRoute ? stepRoute.model : modelName || defaultModel;
      if (stepNo === maxSteps && maxSteps >= 4 && !ctrl.hasSteeredMessages()) {
        history.push(
          userStep(
            `[System Notice: This is step ${stepNo}/${maxSteps} (the final step allowed for this turn). Finish and respond directly to the user if ready; otherwise summarize completed work and remaining steps so the user can continue.]`,
            null
          )
        );
      }
      if (frozenSystemInstruction === null) {
        frozenSystemInstruction = buildSystemInstruction(promptConfig);
      }
      const systemInstruction = frozenSystemInstruction;
      const overheadTokens =
        estimateTextTokens(systemInstruction) +
        estimateStepTokens({ arguments: stepTools });

      await maybeAutoCompressHistory(
        stepNo > 1,
        requestedModel,
        overheadTokens,
        false,
        stepRoute?.thinkingLevel
      );
      // Keep append-only history prefix untouched until hysteresis watermark triggers (preserves Prompt Cache)
      let pruned = sanitizeOrphanedCalls(history);
      let rawEstimatedInput = overheadTokens + estimateEffectiveHistoryTokens(pruned);
      const stepCtrl = new AbortController();
      ctrl.setStepAbort(stepCtrl);
      const stepSignal =
        typeof AbortSignal?.any === "function"
          ? AbortSignal.any([ctrl.signal, stepCtrl.signal])
          : stepCtrl.signal;
      if (ctrl.hasSteeredMessages()) {
        ctrl.setStepAbort(null);
        appendSteeredMessages(ctrl.consumeSteeredMessages());
        stepNo -= 1;
        continue;
      }

      let attemptModel = requestedModel;
      const requireRouteCapacity = (destination: string) => {
        // The local compression target may be smaller than the provider's physical window.
        const capacity = getModelContextWindow(destination);
        if (rawEstimatedInput * getSessionTokenScale(sessionId, store) > capacity - contextReplyReserve(capacity)) {
          throw new Error(`压缩后的输入仍超过模型 ${destination} 的可用容量，已保留本轮任务。`);
        }
      };
      const invokeStepModel = () => {
        requireRouteCapacity(attemptModel);
        let lastStreamLabel = "";
        return model.nextTurn({
          sessionId,
          model: attemptModel,
          ...(autoRoute
            ? {
                fallbackModel: attemptModel === requestedModel ? stepRoute.fallbackModel : undefined,
                prepareFallbackInput: async (destination: string) => {
                  attemptModel = destination;
                  await maybeAutoCompressHistory(false, destination, overheadTokens);
                  pruned = sanitizeOrphanedCalls(history);
                  rawEstimatedInput = overheadTokens + estimateEffectiveHistoryTokens(pruned);
                  requireRouteCapacity(destination);
                  return pruned;
                },
                thinkingLevel: stepRoute.thinkingLevel,
                timeoutMs: stepRoute.timeoutMs,
              }
            : {}),
          systemInstruction,
          tools: stepTools,
          input: pruned,
          signal: stepSignal,
          onStreamProgress: (progress: any) => {
            if (
              ctrl.stopped ||
              stepCtrl.signal.aborted ||
              runEnded ||
              ctrl.hasSteeredMessages() ||
              taskList
            ) {
              return;
            }
            const label = formatStreamProgressSummary(progress);
            if (!label || label === lastStreamLabel) return;
            lastStreamLabel = label;
            emitTagged({ type: "thinking_summary", text: label, source: "stream" });
          },
          onRetry: ({ attempt, maxRetries }: { attempt: number; maxRetries: number }) => {
            if (ctrl.stopped || stepCtrl.signal.aborted || runEnded || ctrl.hasSteeredMessages()) {
              return;
            }
            lastStreamLabel = "";
            const isEn = resolveEffectiveLocale(store?.readSettings?.()?.language) === "en";
            const retryLabel = isEn
              ? `Network hiccup, retrying (${attempt}/${maxRetries})`
              : `网络波动，自动重试中 (${attempt}/${maxRetries})`;
            emitTagged({ type: "thinking_summary", text: retryLabel, source: "retry" });
            mobileActivity.update(retryLabel);
          },
        });
      };

      let turn: any;
      try {
        try {
          turn = await invokeStepModel();
        } catch (firstErr: any) {
          if (
            ctrl.stopped ||
            stepCtrl.signal.aborted ||
            ctrl.hasSteeredMessages() ||
            !isContextOverflowError(firstErr)
          ) {
            throw firstErr;
          }
          // Reactive context-overflow recovery: calibrate token scale, force compaction / emergency trim, then retry once.
          const emergencyWindow = Math.min(config?.contextWindow || Infinity, getModelContextWindow(attemptModel));
          updateSessionTokenScale(
            sessionId,
            rawEstimatedInput,
            Math.max(emergencyWindow, Math.round(rawEstimatedInput * 1.35))
          );
          const beforeOverflowTokens = estimateEffectiveHistoryTokens(pruned);
          const beforeOverflowChars = estimateHistoryChars(pruned);
          const compressed = await maybeAutoCompressHistory(true, attemptModel, overheadTokens, true);
          let nextPruned = sanitizeOrphanedCalls(history);
          if (!compressed || estimateEffectiveHistoryTokens(nextPruned) >= beforeOverflowTokens * 0.9) {
            const emergencyBudget = Math.max(
              1500,
              Math.min(
                Math.floor(beforeOverflowTokens * 0.55),
                Math.floor(emergencyWindow * 0.45) - overheadTokens
              )
            );
            const trimmed = trimHistoryToTokenBudget(
              pruneScreenshots(nextPruned, Math.min(keepScreenshots, 1)),
              emergencyBudget,
              { compactToolOutputChars: 600 }
            );
            if (trimmed.length < nextPruned.length || estimateEffectiveHistoryTokens(trimmed) < beforeOverflowTokens) {
              history = trimmed;
              invalidateStepHotCache();
              nextPruned = sanitizeOrphanedCalls(history);
              persistSessionHistory(history);
              emitTagged({
                type: "context_compressed",
                strategy: "trim",
                mode: "extractive-trim",
                beforeSteps: pruned.length,
                afterSteps: nextPruned.length,
                beforeChars: beforeOverflowChars,
                afterChars: estimateHistoryChars(nextPruned),
                beforeTokens: beforeOverflowTokens,
                afterTokens: estimateEffectiveHistoryTokens(nextPruned),
              });
            }
          }
          const reducedTokens = estimateEffectiveHistoryTokens(nextPruned);
          if (reducedTokens >= beforeOverflowTokens) {
            throw firstErr;
          }
          pruned = nextPruned;
          rawEstimatedInput = overheadTokens + estimateEffectiveHistoryTokens(pruned);
          turn = await invokeStepModel();
        }
      } catch (err: any) {
        if (ctrl.stopped) {
          setStatus("stopped");
          return { status: "stopped", text: "" };
        }
        if (stepCtrl.signal.aborted || ctrl.hasSteeredMessages()) {
          appendSteeredMessages(ctrl.consumeSteeredMessages());
          stepNo -= 1;
          continue;
        }
        const safeErrMsg = scrubTurnSecretsInText(formatErrorWithCause(err));
        if (!skipHistorySave) {
          history.push({
            type: "model_output",
            content: [
              {
                type: "text",
                text: `[System Notice: This turn was interrupted or timed out (${safeErrMsg}) without producing a valid reply.]`,
              },
            ],
          });
          persistSessionHistory(history);
        }
        if (smart?.runtime) {
          smart.runtime.errorsTotal = (smart.runtime.errorsTotal || 0) + 1;
        }
        emitTagged({ type: "error", message: safeErrMsg });
        setStatus("error");
        return { status: "error", text: safeErrMsg };
      } finally {
        ctrl.setStepAbort(null);
      }

      if (ctrl.stopped) {
        setStatus("stopped");
        return { status: "stopped", text: "" };
      }

      if (turn?.usage) {
        updateSessionTokenScale(sessionId, rawEstimatedInput, turn.usage.input, store, skipHistorySave);
      }

      const actualUsedModel = turn?.usedModel || requestedModel;
      lastStepModel = actualUsedModel;
      lastStepTier = stepRoute?.tier || null;
      lastStepToolProfile = shouldTrimTrivialChatTools ? "trimmed" : "full";
      lastStepCacheThinkingLevel = String(stepRoute?.thinkingLevel || "");
      if (turn?.usage) {
        lastStepCachedTokens = Number(turn.usage.cached) || 0;
        lastStepCacheTier = stepRoute?.tier || null;
        if (!skipHistorySave) {
          if (lastStepCachedTokens > 0 && lastStepCacheTier) {
            updateSessionHotCache(sessionId, {
              cachedTokens: lastStepCachedTokens,
              tier: lastStepCacheTier,
              model: actualUsedModel,
              updatedAt: Date.now(),
              providerType: resolveProviderTypeForModel(
                actualUsedModel,
                turn?.usedProviderId,
                settings?.providers || config?.providers
              ),
              toolProfile: lastStepToolProfile,
              thinkingLevel: lastStepCacheThinkingLevel,
            });
          } else {
            clearSessionHotCache(sessionId);
          }
        }
      }
      lastStepThinkingLevel = String(stepRoute?.thinkingLevel || "");

      if (smart) {
        commitStepTier(smart.runtime, stepRoute.tier, {
          usedEscalation: Boolean(smartEsc),
          thinkingLevel: stepRoute.thinkingLevel,
          model: actualUsedModel,
        });
        if (turn?.usage) smart.budget.add(actualUsedModel, turn.usage);
        const noticeLevel = smart.budget.takeNotice();
        if (noticeLevel) {
          const maxTurnCny = Math.round(smart.budget.maxTurnUsd * USD_TO_CNY * 100) / 100;
          const spentCny = Math.round(smart.budget.spentUsd * USD_TO_CNY * 100) / 100;
          emitTagged({
            type: "route_notice",
            level: noticeLevel === 2 ? "budget_exhausted" : "budget_warning",
            spentUsd: Math.round(smart.budget.spentUsd * 10000) / 10000,
            maxTurnUsd: smart.budget.maxTurnUsd,
            spentCny,
            maxTurnCny,
            text:
              noticeLevel === 2
                ? `本轮费用已达预算上限 ¥${maxTurnCny.toFixed(2)}，后续不再升级模型`
                : `本轮费用已接近预算（¥${spentCny.toFixed(2)} / ¥${maxTurnCny.toFixed(2)}），暂停深度推理升级`,
          });
        }
      }

      if (Array.isArray(turn?.thoughts)) {
        for (const thought of turn.thoughts) {
          if (thought && typeof thought === "string" && thought.trim()) {
            emitTagged({
              type: "thought",
              text: scrubTurnSecretsInText(thought),
              ...(autoRoute
                ? {
                    routeTier: stepRoute.tier,
                    routeLabel: stepRoute.label,
                    usedModel: actualUsedModel,
                  }
                : {}),
            });
          }
        }
      }

      if (turn?.usage) {
        emitTagged({
          type: "usage",
          model: actualUsedModel,
          ...(turn?.usedProviderId ? { providerId: turn.usedProviderId } : {}),
          ...(autoRoute
            ? {
                routeTier: stepRoute.tier,
                routeLabel: stepRoute.label,
                ...(stepRoute.reason ? { routeReason: stepRoute.reason } : {}),
                ...(smart
                  ? {
                      tierPath: formatTierPath(smart.runtime.tierPath, {
                        modelPath: smart.runtime.modelPath,
                      }),
                    }
                  : {}),
              }
            : {}),
          input: turn.usage.input ?? 0,
          output: turn.usage.output ?? 0,
          ...(turn.usage.cached !== undefined ? { cached: turn.usage.cached } : {}),
          ...(turn.usage.thoughts ? { thoughts: turn.usage.thoughts } : {}),
        });
      }

      if (ctrl.isPaused?.()) {
        const postModelPause = await ctrl.waitIfPaused();
        if (postModelPause === "stopped" || ctrl.stopped) {
          setStatus("stopped");
          return { status: "stopped", text: "" };
        }
        if (postModelPause === "steered" || postModelPause === "resumed") {
          setStatus("running");
        }
      }

      // If a follow-up user message arrived right as the model returned tool calls,
      // skip pushing/executing stale calls so we don't leave unpaired function_calls
      // and immediately respond to the new message with existing history intact.
      if (Array.isArray(turn?.calls) && turn.calls.length > 0 && ctrl.hasSteeredMessages()) {
        appendSteeredMessages(ctrl.consumeSteeredMessages());
        stepNo -= 1;
        continue;
      }

      if (Array.isArray(turn?.outputSteps)) {
        let stepsToPush = turn.outputSteps;
        if (turnCapturedSecrets.length > 0) {
          stepsToPush = replaceSecretDeepInMemory(stepsToPush, turnCapturedSecrets);
        }
        history.push(...stepsToPush);
      }

      if (!turn?.calls || turn.calls.length === 0) {
        if (typeof turn?.text === "string") turn.text = turn.text.replace(MILESTONE_PREFIX, "");
        if (ctrl.hasSteeredMessages()) {
          if (typeof turn?.text === "string" && turn.text.trim()) {
            emitTagged({
              type: "assistant_text",
              text: scrubTurnSecretsInText(turn.text.trim()),
              interim: true,
              interimKind: "partial_answer",
            });
          }
          appendSteeredMessages(ctrl.consumeSteeredMessages());
          continue;
        }
        const trimmedTurnText = String(turn?.text || "").trim();
        const hasPendingEmbeds =
          generatedImageEmbeds.length > 0 || deliveredFileEmbeds.length > 0;

        // Recover when a model emits neither text nor tool calls (e.g. length-truncated
        // reasoning or an empty/malformed upstream response) instead of silently finishing blank.
        if (!trimmedTurnText && !hasPendingEmbeds) {
          if (consecutiveErrors < 2 && stepNo < maxSteps) {
            consecutiveErrors += 1;
            history.push(
              userStep(
                turn?.finishReason === "length"
                  ? "[System Notice: The previous output hit the length limit and was truncated before producing visible text or tool calls. Provide a concise answer directly or issue tool calls in smaller steps.]"
                  : "[System Notice: The previous model response was empty (produced neither visible text nor tool calls). Continue executing the task using native tool calls, or provide a clear final answer to the user.]",
                null
              )
            );
            continue;
          }
          const emptyErrMessage =
            turn?.finishReason === "length"
              ? "模型输出连续触达长度上限且未返回有效内容，任务已中止，请重试或切换模型。"
              : "模型连续返回空响应（未输出文本或工具调用），任务未能继续，请重试或切换模型。";
          if (!skipHistorySave) {
            history.push({
              type: "model_output",
              content: [
                {
                  type: "text",
                  text: `[System Notice: This turn ended with an empty model response (${turn?.finishReason || "empty"}) without producing a valid reply.]`,
                },
              ],
            });
            persistSessionHistory(history);
          }
          if (smart?.runtime) {
            smart.runtime.errorsTotal = (smart.runtime.errorsTotal || 0) + 1;
          }
          emitTagged({ type: "error", message: emptyErrMessage });
          setStatus("error");
          return { status: "error", text: emptyErrMessage };
        }

        // Recover if the model accidentally echoed a pseudo `[Tool call <toolName>(...)]`
        // string as plain text instead of issuing a real native function_call.
        if (
          trimmedTurnText &&
          stepTools.length > 0 &&
          consecutiveErrors < 2 &&
          stepNo < maxSteps
        ) {
          const pseudoCallMatch = trimmedTurnText.match(/\[Tool call\s+([a-zA-Z0-9_.:-]+)\s*\(/);
          if (
            pseudoCallMatch &&
            stepTools.some((t: any) => t && t.name === pseudoCallMatch[1])
          ) {
            consecutiveErrors += 1;
            history.push(
              userStep(
                `[System Notice: You wrote "[Tool call ${pseudoCallMatch[1]}(...)]" as plain text instead of invoking the native tool. Do not print pseudo tool-call syntax; invoke "${pseudoCallMatch[1]}" via native function calling now.]`,
                null
              )
            );
            continue;
          }
        }
        // Self-check when the model spent substantial reasoning (>= 800 thoughts tokens)
        // yet emitted an ultra-terse (< 7 char) non-acknowledgment reply.
        const thoughtTokens = Number(turn?.usage?.thoughts) || 0;
        const isShortAckReply =
          /^(?:ok|okay|done|yes|no|好的|好|收到|嗯|明白|完成|已处理|已发|行|是|对)[.!。！]?$/i.test(
            trimmedTurnText
          );
        if (
          !shortReplyRetried &&
          !hasPendingEmbeds &&
          thoughtTokens >= 800 &&
          trimmedTurnText.length > 0 &&
          trimmedTurnText.length <= 6 &&
          !isShortAckReply &&
          stepNo < maxSteps
        ) {
          shortReplyRetried = true;
          history.push(
            userStep(
              `[System Notice: Your reply ("${trimmedTurnText}") after extensive reasoning was unusually brief. Expand with a clear, complete summary of your findings, result, or next step for the user.]`,
              null
            )
          );
          continue;
        }
        persistSessionHistory(history);
        let answerText = turn?.text ?? "";
        const normalizeEmbedRef = (raw?: string): string => {
          const s = String(raw || "").trim();
          if (!s) return "";
          try {
            return decodeURIComponent(s).replace(/\\/g, "/");
          } catch {
            return s.replace(/\\/g, "/");
          }
        };
        const answerHasEmbed = (embed?: { url?: string; path?: string; markdown?: string }): boolean => {
          if (!embed) return false;
          const normAnswer = normalizeEmbedRef(answerText);
          const normUrl = normalizeEmbedRef(embed.url);
          const normPath = normalizeEmbedRef(embed.path);
          const normMd = normalizeEmbedRef(embed.markdown);
          if (normUrl && (answerText.includes(String(embed.url)) || normAnswer.includes(normUrl))) {
            return true;
          }
          if (normPath && (answerText.includes(String(embed.path)) || normAnswer.includes(normPath))) {
            return true;
          }
          if (normMd && normAnswer.includes(normMd)) {
            return true;
          }
          return false;
        };
        const appendedNotices = new Set<string>();
        const appendedEmbedKeys = new Set<string>();
        for (const embed of generatedImageEmbeds) {
          const dedupKey = normalizeEmbedRef(embed?.url || embed?.markdown);
          if (
            embed?.url &&
            embed?.markdown &&
            !appendedEmbedKeys.has(dedupKey) &&
            !answerHasEmbed(embed)
          ) {
            appendedEmbedKeys.add(dedupKey);
            answerText = answerText.trim()
              ? `${answerText.trim()}\n\n${embed.markdown}`
              : embed.markdown;
          }
          if (
            embed?.degraded &&
            (embed.fallbackNotice || embed.degradedReason) &&
            !/(?:降级|fallback|degrad)/i.test(answerText)
          ) {
            const noticeLine = `> 说明：${embed.fallbackNotice || `本次图片生成已降级为大语言模型代码生成 SVG（原因：${embed.degradedReason}）`}`;
            if (!appendedNotices.has(noticeLine)) {
              appendedNotices.add(noticeLine);
              answerText = answerText.trim()
                ? `${answerText.trim()}\n\n${noticeLine}`
                : noticeLine;
            }
          }
        }
        for (const embed of deliveredFileEmbeds) {
          const dedupKey = normalizeEmbedRef(embed?.url || embed?.path || embed?.markdown);
          if (
            embed?.markdown &&
            !appendedEmbedKeys.has(dedupKey) &&
            !answerHasEmbed(embed)
          ) {
            appendedEmbedKeys.add(dedupKey);
            answerText = answerText.trim()
              ? `${answerText.trim()}\n\n${embed.markdown}`
              : embed.markdown;
          }
        }
        const effectiveReplyAnchor =
          replyToAnchor ||
          (userMeta?.replyTo && emittedUserSeq
            ? {
                seq: emittedUserSeq,
                author: "你",
                snippet: scrubTurnSecretsInText(String(currentUserText || "")).replace(/\s+/g, " ").slice(0, 72),
              }
            : null);
        resetProgress();
        const redactedAnswer = scrubTurnSecretsInText(answerText);
        emitTagged({
          type: "answer",
          text: redactedAnswer,
          ...(deliveredFileEmbeds.length
            ? { fileDeliveryIds: deliveredFileEmbeds.map(embed => embed.deliveryId) }
            : {}),
          ...(effectiveReplyAnchor ? { replyTo: effectiveReplyAnchor } : {}),
        });
        setStatus("done");
        if (!skipHistorySave && !speakerBot && store?.updateSession) {
          try {
            if (store?.getSession?.(sessionId)) {
              store.updateSession(sessionId, {
                lastTurnCompletedAt: new Date().toISOString(),
                lastTurnDurationMs: Math.max(0, Date.now() - turnStartedAtMs),
                lastTurnHadPauseOrApproval: turnHadPauseOrApproval,
                touch: false,
              });
            }
          } catch {
            // ignore turn timing persistence failure
          }
        }
        if (
          enableBotTools &&
          !memoryManagedInTurn &&
          !speakerBot &&
          !ctrl.stopped &&
          config?.autoMemoryExtract !== false &&
          typeof model?.summarizeTurn === "function"
        ) {
          const postSettings = store?.readSettings?.() || {};
          const postRouting = normalizeRoutingSettings(postSettings?.routing);
          const turnUserTextForMemory = getTurnCombinedUserText();
          const recentContextExcerpt =
            hasExplicitMemoryIntent(turnUserTextForMemory) ||
            isMemoryConfirmationReply(turnUserTextForMemory)
              ? buildRecentMemoryContextExcerpt()
              : "";
          void runPostTurnMemoryExtraction({
            store,
            model,
            sessionId,
            botSession: sessionObj,
            userText: turnUserTextForMemory,
            assistantText: redactedAnswer,
            recentContextExcerpt,
            config: {
              ...config,
              routing: postRouting,
              memorySettings: postSettings?.memorySettings,
            },
            emit: emitTagged,
            onUsage: (info) => {
              if (smart?.budget && info?.usage && info?.model) {
                smart.budget.add(info.model, info.usage);
              }
            },
            broadcastGlobal,
          }).catch(() => {});
        }
        if (
          enableBotTools &&
          !speakerBot &&
          !ctrl.stopped &&
          config?.autoExperienceReflect !== false &&
          typeof model?.summarizeTurn === "function"
        ) {
          const reflSettings = store?.readSettings?.() || {};
          if (reflSettings?.autoExperienceReflect !== false) {
            const reflRouting = normalizeRoutingSettings(reflSettings?.routing);
            void runPostTurnExperienceReflection({
              store,
              model,
              sessionId,
              botSession: sessionObj,
              traceEntries: turnTraceEntries,
              userText: latestUserText,
              steerTexts,
              assistantText: redactedAnswer,
              status: "done",
              isScheduledRun: Boolean(
                userMeta?.scheduledTaskId || String(userText || "").startsWith("[例行任务")
              ),
              executedToolCount,
              toolErrors: turnToolErrors,
              hadUserSteer,
              config: { ...config, routing: reflRouting, autoExperienceReflect: true },
              emit: emitTagged,
              onUsage: (info) => {
                if (smart?.budget && info?.usage && info?.model) {
                  smart.budget.add(info.model, info.usage);
                }
              },
              broadcastGlobal,
            }).catch(() => {});
          }
        }
        return { status: "done", text: redactedAnswer };
      }

      if (ctrl.isPaused?.()) {
        const preCallPause = await ctrl.waitIfPaused();
        if (preCallPause === "stopped" || ctrl.stopped) {
          setStatus("stopped");
          return { status: "stopped", text: "" };
        }
        if (preCallPause === "steered" || preCallPause === "resumed") {
          setStatus("running");
        }
      }

      const canPublishProgress: boolean = enableBotTools && allowTaskList && !shouldTrimTrivialChatTools;
      const calls: ToolCall[] = turn.calls;
      const isProgressCall = (call: ToolCall) =>
        call.name === TASK_LIST_TOOL.name || call.name === REPORT_PROGRESS_TOOL.name;
      const progressCalls: ToolCall[] = canPublishProgress ? calls.filter(isProgressCall) : [];
      const workCalls: ToolCall[] = progressCalls.length ? calls.filter(call => !isProgressCall(call)) : calls;
      const orderedCalls: ToolCall[] = progressCalls.length ? [...progressCalls, ...workCalls] : workCalls;
      let proposedViaTool = false;
      const interimText = typeof turn.text === "string" ? turn.text : "";
      const publicInterim = scrubTurnSecretsInText(interimText.replace(MILESTONE_PREFIX, ""));
      const isOpening = visibleProgress.size === 0;
      if (isOpening) {
        emitProgressChat(openingProgressText(publicInterim, fallbackThinkingSummary(workCalls.length ? workCalls : calls, stepNo)));
      }

      // Keep all function_result steps for this turn's parallel tool calls contiguous
      // before appending any "Current screen:" user_input steps so Chat Completions
      // providers never see a user message splitting assistant.tool_calls and tool results.
      const deferredScreenSteps: any[] = [];
      const isTruncatedTurn = turn?.finishReason === "length";
      const BATCHED_GUI_ACTIONS = new Set([
        "click",
        "double_click",
        "right_click",
        "move",
        "drag",
        "scroll",
        "type_text",
        "key",
      ]);
      let abortRemainingGuiBatch = false;
      for (let callIdx = 0; callIdx < orderedCalls.length; callIdx++) {
        const call = orderedCalls[callIdx];
        if (ctrl.stopped) {
          setStatus("stopped");
          return { status: "stopped", text: "" };
        }

        if (ctrl.isPaused?.()) {
          const midCallPause = await ctrl.waitIfPaused();
          if (midCallPause === "stopped" || ctrl.stopped) {
            setStatus("stopped");
            return { status: "stopped", text: "" };
          }
          if (midCallPause === "steered" || midCallPause === "resumed") {
            setStatus("running");
          }
        }

        if (ctrl.hasSteeredMessages()) {
          // Keep function_call / function_result strictly paired in history
          // without running remaining queued calls from before the user's new message.
          history.push(
            ...toolResultSteps(
              call,
              { error: "skipped due to user's new follow-up message" },
              null
            )
          );
          continue;
        }

        if (callIdx === progressCalls.length && !proposedViaTool) {
          scheduleThinkingSummary(workCalls, stepNo, interimText, isOpening);
        }

        if (abortRemainingGuiBatch && (BATCHED_GUI_ACTIONS.has(call.name) || isBrowserAutomationTool(call.name))) {
          const skipRes = {
            error:
              "skipped remaining batched GUI/browser action after prior failure, page change, or verification challenge",
          };
          emitTagged({
            type: "result",
            callId: call.id,
            name: call.name,
            result: skipRes,
          });
          history.push(...toolResultSteps(call, skipRes, null));
          continue;
        }

        const actionDisplayArgs = scrubDeepWithTurnAndVaultSecrets(call.args);
        if (!isProgressCall(call)) {
          emitTagged({
            type: "action",
            callId: call.id,
            name: call.name,
            args: redactToolArgsForDisplay(call.name, actionDisplayArgs),
          });
        }

        if (isTruncatedTurn || call.parseError) {
          const guardError = isTruncatedTurn
            ? `Tool call "${call.name}" was not executed because the model output hit the token limit (finish_reason=length) and arguments may be truncated. Please retry with complete arguments or split into smaller steps.`
            : `Tool call "${call.name}" was not executed: ${call.parseError}. Please re-issue with a valid JSON object.`;
          const guardResult = { error: guardError };
          consecutiveErrors += 1;
          if (smart) {
            recordToolOutcome(smart.runtime, { name: call.name, args: call.args, result: guardResult });
          }
          emitTagged({
            type: "result",
            callId: call.id,
            name: call.name,
            result: guardResult,
          });
          history.push(...toolResultSteps(call, guardResult, null));
          continue;
        }

        if (operatorHooks.length) {
          const { deny } = await dispatchOperatorHooks(operatorHooks, "PreToolUse", call.name, sessionId, ctrl.signal);
          if (ctrl.isPaused?.()) await ctrl.waitIfPaused();
          if (ctrl.stopped) {
            setStatus("stopped");
            return { status: "stopped", text: "" };
          }
          if (ctrl.hasSteeredMessages() || deny) {
            const blocked = deny
              ? { ok: false, blocked_by_hook: true, error: scrubTurnSecretsInText(deny) }
              : { error: "skipped due to user's new follow-up message" };
            emitTagged({ type: "result", callId: call.id, name: call.name, result: blocked });
            history.push(...toolResultSteps(call, blocked, null));
            if (deny) {
              consecutiveErrors += 1;
              if (smart) recordToolOutcome(smart.runtime, { name: call.name, args: call.args, result: blocked });
              if (BATCHED_GUI_ACTIONS.has(call.name) || isBrowserAutomationTool(call.name)) abortRemainingGuiBatch = true;
            }
            continue;
          }
        }

        if (call.name === REPORT_PROGRESS_TOOL.name) {
          const message = typeof call.args?.message === "string"
            ? progressCandidate(scrubTurnSecretsInText(call.args.message)) : "";
          const ok = canPublishProgress && Boolean(message);
          const result = ok ? { ok: true }
            : { ok: false, error: "A short public finding is required during an active task." };
          history.push(...toolResultSteps(call, result, null));
          if (ok) {
            if (!proposedViaTool && !isOpening && publicInterim && progressCandidate(publicInterim) !== message) {
              scheduleThinkingSummary(workCalls, stepNo, interimText, false);
            }
            proposedViaTool = true;
            scheduleThinkingSummary(workCalls, stepNo, "[milestone] " + message, false);
          }
          continue;
        }

        if (call.name === TASK_LIST_TOOL.name) {
          const draft: TaskProgressStep[] | null = canPublishProgress ? normalizeTaskProgressSteps(actionDisplayArgs?.steps) : null;
          const steps: TaskProgressStep[] | null = draft?.every(({ title, activeForm }) =>
            title === scrubTurnSecretsInText(title) && activeForm === scrubTurnSecretsInText(activeForm)) ? draft : null;
          const result = steps ? { ok: true }
            : { ok: false, error: "Use 2–8 unique tasks, with at most one active step and public progress text only." };
          history.push(...toolResultSteps(call, result, null));
          if (steps && JSON.stringify(taskList) !== JSON.stringify(steps)) {
            taskList = steps;
            emitTagged({ type: "task_progress", steps });
            mobileActivity.update(taskListLabel());
          }
          continue;
        }

        // Smart Router v2: model self-escalation request (handled host-side, no executor round-trip)
        if (call.name === "route_escalate") {
          fullToolsUnlocked = true;
          let escResult = await dispatchTool(call.name, () => smart
            ? requestEscalation(smart.runtime, call.args || {}, {
                budget: smart.budget,
                deepCap: smart.deepCap,
              })
            : { ok: false, granted: false, reason: "智能路由未启用" });
          if (operatorHooks.length) escResult = await addOperatorContext(call.name, escResult);
          emitTagged({
            type: "result",
            callId: call.id,
            name: call.name,
            result: escResult,
          });
          history.push(...toolResultSteps(call, escResult, null));
          continue;
        }

        const handleGuard = validateToolCallSecretHandles(call.name, call.args || {});
        if (!handleGuard.ok) {
          const guardErrResult = { ok: false, error: handleGuard.error };
          consecutiveErrors += 1;
          if (smart) {
            recordToolOutcome(smart.runtime, {
              name: call.name,
              args: call.args,
              result: guardErrResult,
            });
          }
          const modelGuardResult = attachPostHookDiagnostics(
            stepNo,
            call.name,
            call.args,
            guardErrResult
          );
          emitTagged({
            type: "result",
            callId: call.id,
            name: call.name,
            result: truncateForDisplay(modelGuardResult),
          });
          history.push(...toolResultSteps(call, modelGuardResult, null));
          continue;
        }

        // Handle Built-in Bot Collaboration, Interactive Choice & Image Generation Tools
        if (enableBotTools && isBotCollabTool(call.name)) {
          const preCollabHook = runPreToolHooks(turnHookState, {
            sessionId,
            toolName: call.name,
            args: call.args || {},
            stepNo,
            botWorkspaceRoot,
            isExternalChannel: Boolean(userMeta?.channelMeta),
          });
          if (preCollabHook.action === "block") {
            const blockedRes = {
              ok: false,
              error: preCollabHook.reason,
              blocked_by_hook: true,
            };
            consecutiveErrors += 1;
            if (smart) {
              recordToolOutcome(smart.runtime, { name: call.name, args: call.args, result: blockedRes });
            }
            emitTagged({
              type: "result",
              callId: call.id,
              name: call.name,
              result: truncateForDisplay(blockedRes),
            });
            history.push(...toolResultSteps(call, blockedRes, null));
            continue;
          }
          executedToolCount += 1;
          recentExecutedTools.push(call.name);
          const capturedInCall: Array<{
            vaultItem: any;
            vaultRef: string;
            secretsToRedact: Array<{ value: string; replacement: string }>;
          }> = [];
          const collabResult: any = await dispatchTool(call.name, () => runBotCollabTool(call.name, call.args, {
            store,
            model,
            executor,
            mcpManager,
            getChannelStatus,
            channelPairingActions,
            channelConfigActions,
            getRelayStatus,
            accountActions,
            selfUpdateActions,
            userMeta,
            config: promptConfig,
            userText: getTurnCombinedUserText(),
            ...(call.name === "memory_manage"
              ? { recentContextExcerpt: buildRecentMemoryContextExcerpt() }
              : {}),
            activeLlmModel: requestedModel,
            fallbackLlmModel: autoRoute ? stepRoute.fallbackModel : defaultModel,
            senderSessionId: sessionId,
            senderBot: sessionObj,
            hopDepth,
            control: ctrl,
            callId: call.id,
            emit: emitTagged,
            onSecretCaptured: (payload: {
              vaultItem: any;
              vaultRef: string;
              secretsToRedact: Array<{ value: string; replacement: string }>;
              sessionId?: string;
            }) => {
              if (payload) capturedInCall.push(payload);
            },
            onUsage: (info: { model: string; providerId?: string | null; usage: any }) => {
              if (info?.usage) {
                if (smart?.budget && info?.model) {
                  smart.budget.add(info.model, info.usage);
                }
                emitTagged({
                  type: "usage",
                  model: info.model,
                  ...(info.providerId ? { providerId: info.providerId } : {}),
                  routeTier: "subtask",
                  routeLabel: "子任务收敛",
                  input: info.usage.input ?? 0,
                  output: info.usage.output ?? 0,
                  ...(info.usage.cached !== undefined ? { cached: info.usage.cached } : {}),
                  ...(info.usage.thoughts ? { thoughts: info.usage.thoughts } : {}),
                });
              }
            },
            broadcastGlobal,
            onDispatchBotTurn,
            onDispatchGroupTurn,
          }));
          if (
            call.name === "memory_manage" &&
            collabResult?.ok === true &&
            (call.args?.action === "save" ||
              call.args?.action === "remove" ||
              call.args?.action === "toggle" ||
              call.args?.action === "patch" ||
              call.args?.action === "replace_all")
          ) {
            memoryManagedInTurn = true;
          }
          if (capturedInCall.length > 0) {
            const allPairs: SecretRedactionPair[] = [];
            const seenSecretVals = new Set<string>();
            for (const cap of capturedInCall) {
              for (const pair of cap.secretsToRedact || []) {
                if (!pair?.value || seenSecretVals.has(pair.value)) continue;
                seenSecretVals.add(pair.value);
                allPairs.push(pair);
              }
            }
            allPairs.sort((a, b) => b.value.length - a.value.length);

            const priorReplacer =
              turnCapturedSecrets.length > 0
                ? createSecretPairReplacer(turnCapturedSecrets)
                : null;
            const effectivePairs: SecretRedactionPair[] = [];
            const seenEffectiveVals = new Set<string>();
            const pushEffectivePair = (val: string, replacement: string) => {
              if (!val || seenEffectiveVals.has(val)) return;
              seenEffectiveVals.add(val);
              effectivePairs.push({ value: val, replacement });
            };
            for (const pair of allPairs) {
              pushEffectivePair(pair.value, pair.replacement);
              if (priorReplacer) {
                const candidates: string[] = [pair.value];
                if (pair.value.length >= 6) {
                  try {
                    const urlEnc = encodeURIComponent(pair.value);
                    if (urlEnc && urlEnc !== pair.value) candidates.push(urlEnc);
                  } catch {
                    // ignore
                  }
                  const jsonEsc = JSON.stringify(pair.value).slice(1, -1);
                  if (jsonEsc && jsonEsc !== pair.value) candidates.push(jsonEsc);
                }
                for (const candidate of candidates) {
                  const mangled = priorReplacer.replaceText(candidate).value;
                  if (
                    mangled !== candidate &&
                    !VAULT_HANDLE_EXACT_RE.test(mangled) &&
                    !SECRET_HANDLE_EXACT_RE.test(mangled)
                  ) {
                    pushEffectivePair(mangled, pair.replacement);
                  }
                }
              }
            }
            effectivePairs.sort((a, b) => b.value.length - a.value.length);

            for (const pair of effectivePairs) {
              if (!turnCapturedSecrets.some((t) => t.value === pair.value)) {
                turnCapturedSecrets.push(pair);
              }
            }
            if (effectivePairs.length > 0) {
              history = replaceSecretDeepInMemory(history, effectivePairs);
              latestUserText = replaceSecretDeepInMemory(latestUserText, effectivePairs);
              effectiveInputText = replaceSecretDeepInMemory(effectiveInputText, effectivePairs);
              currentUserText = replaceSecretDeepInMemory(currentUserText, effectivePairs);
              const redactedProgress = replaceSecretDeepInMemory([...visibleProgress], effectivePairs);
              visibleProgress.clear();
              for (const message of redactedProgress) visibleProgress.add(message);
              for (let i = 0; i < steerTexts.length; i++) {
                steerTexts[i] = replaceSecretDeepInMemory(steerTexts[i], effectivePairs);
              }
              for (let tcIdx = 0; tcIdx < orderedCalls.length; tcIdx++) {
                const tc = orderedCalls[tcIdx];
                if (!tc || typeof tc.args !== "object" || tc.args === null) continue;
                const isPendingVaultCapture =
                  tcIdx > callIdx &&
                  tc.name === "vault_manage" &&
                  (tc.args.action === "capture_secret" || tc.args.action === "save");
                if (isPendingVaultCapture) continue;
                tc.args = replaceSecretDeepInMemory(tc.args, effectivePairs);
              }
              pendingSummaries = replaceSecretDeepInMemory(pendingSummaries, effectivePairs);
              for (let i = 0; i < turnTraceEntries.length; i++) {
                turnTraceEntries[i] = replaceSecretDeepInMemory(turnTraceEntries[i], effectivePairs);
              }
            }
            const lastRedactRes =
              effectivePairs.length === 1
                ? store?.redactSecretInSessionFiles?.(
                    sessionId,
                    effectivePairs[0].value,
                    effectivePairs[0].replacement
                  )
                : effectivePairs.length > 1
                  ? store?.redactSecretInSessionFiles?.(sessionId, effectivePairs)
                  : null;
            for (const cap of capturedInCall) {
              broadcastGlobal?.({
                type: "session_redacted",
                sessionId,
                vaultItemId: cap.vaultItem?.id,
                token: cap.vaultRef,
                secretReplacement: cap.vaultRef,
                events: lastRedactRes?.events || store?.readEvents?.(sessionId) || [],
                ...(lastRedactRes?.session ? { session: lastRedactRes.session } : {}),
              });
            }
          }
          if (turnCapturedSecrets.length > 0 && call.args && typeof call.args === "object") {
            call.args = replaceSecretDeepInMemory(call.args, turnCapturedSecrets);
          }
          if (
            call.name === "propose_draft" ||
            call.name === "ask_user_choice" ||
            call.name === "request_credential"
          ) {
            turnHadPauseOrApproval = true;
          }
          if (
            call.name === "propose_draft" &&
            collabResult?.ok &&
            collabResult?.approved === true
          ) {
            approvedDraftsInTurn.push({
              title: String(collabResult.title || ""),
              recipient: String(collabResult.recipient || ""),
              kind: String(collabResult.kind || ""),
            });
          }
          if (smart) {
            recordToolOutcome(smart.runtime, { name: call.name, args: call.args, result: collabResult });
          }
          if (collabResult?.error) {
            consecutiveErrors += 1;
          } else {
            consecutiveErrors = 0;
            if (
              call.name === "generate_image" &&
              collabResult?.ok &&
              collabResult?.url &&
              collabResult?.markdown
            ) {
              generatedImageEmbeds.push({
                url: collabResult.url,
                markdown: collabResult.markdown,
                degraded: Boolean(collabResult.degraded),
                degradedReason: collabResult.degraded_reason || "",
                fallbackNotice: collabResult.fallback_notice || "",
              });
            } else if (
              call.name === "send_file" &&
              !ctrl.stopped &&
              collabResult?.ok &&
              collabResult?.markdown &&
              !deliveredFileEmbeds.some(embed => embed.url === collabResult.url)
            ) {
              const deliveryId = randomUUID();
              deliveredFileEmbeds.push({
                path: collabResult.path,
                url: collabResult.url,
                markdown: collabResult.markdown,
                deliveryId,
              });
              if (collabResult.caption) visibleProgress.add(scrubTurnSecretsInText(collabResult.caption));
              emitTagged({
                type: "file_delivered",
                text: scrubTurnSecretsInText(collabResult.markdown),
                ...(collabResult.caption ? { caption: scrubTurnSecretsInText(collabResult.caption) } : {}),
                deliveryId,
              });
            }
          }

          const scrubbedCollabResult = scrubDeepWithTurnAndVaultSecrets(collabResult);

          let modelCollabResult = attachPostHookDiagnostics(
            stepNo,
            call.name,
            call.args,
            scrubbedCollabResult
          );
          if (operatorHooks.length) modelCollabResult = await addOperatorContext(call.name, modelCollabResult);
          const displayCollab = truncateForDisplay(modelCollabResult);
          emitTagged({
            type: "result",
            callId: call.id,
            name: call.name,
            result: displayCollab,
          });
          history.push(...toolResultSteps(call, modelCollabResult, null));
          continue;
        }

        const liveSettings = store?.readSettings?.() || settings;
        const liveHostExecutionMode =
          scopedRuntimeConfig?.hostExecutionMode ||
          liveSettings?.hostComputer?.executionMode ||
          hostExecutionMode;
        const liveKnownBotSessionIds = getLiveKnownBotSessionIds();
        const policyConfig = {
          ...scopedRuntimeConfig,
          hostExecutionMode: liveHostExecutionMode,
          browserAutomationMode:
            config?.deployEnv === "cloud" ? "bot_computer" : effectiveBrowserMode,
          botWorkspaceRoot,
          ...(liveKnownBotSessionIds ? { knownBotSessionIds: liveKnownBotSessionIds } : {}),
          sandboxMode: config?.sandboxMode || liveSettings?.sandboxMode || "full",
          isAdminBot: Boolean(speakerBot?.isAdmin || store?.getSession?.(sessionId)?.isAdmin),
          policy: liveSettings.policy || config.policy,
          mcpReadOnlyTools,
        };
        const { decision, reason, nonBypassable } = assessToolCall(
          call.name,
          call.args,
          policyConfig
        );
        let toolResult: any;
        let screenshotBuf: Buffer | null = null;
        const useLocalBrowser =
          isBrowserAutomationTool(call.name) &&
          effectiveBrowserMode !== "bot_computer" &&
          config?.deployEnv !== "cloud";
        const needsScreenLock =
          SCREEN_REQUIRED_TOOLS.has(call.name) && !useLocalBrowser;

        let dispatched = false;
        const performApprovedCall = async (approvedByUser: boolean): Promise<{ result: any; screenshot: Buffer | null }> => {
          dispatched = true;
          executedToolCount += 1;
          recentExecutedTools.push(call.name);
          if (isHostTool(call.name)) {
            if (config?.deployEnv === "cloud" || hostBridge?.hasConnectedHost?.()) {
              if (!hostBridge) {
                return {
                  result: { ok: false, error: "当前没有可用的客户端主机桥接通道" },
                  screenshot: null,
                };
              }
              try {
                return await hostBridge.execute({
                  name: call.name,
                  args: call.args,
                  callId: call.id,
                  sessionId,
                  approved: approvedByUser || decision === "allow",
                  signal: ctrl.signal,
                  store,
                  readVault: store?.readVault,
                });
              } catch (err: any) {
                if (ctrl.stopped) throw err;
                return { result: { ok: false, error: err.message || String(err) }, screenshot: null };
              }
            }
            try {
              const hostOut = await runHostTool(call.name, call.args, {
                shellTimeoutSec: config?.shellTimeoutSec ?? 60,
                workspaceRoot: botWorkspaceRoot || config?.writeRoots?.[0],
                signal: ctrl.signal,
                store,
                readVault: store?.readVault,
              });
              const isWin = process.platform === "win32";
              const rawWorkspaceRoot = botWorkspaceRoot ? path.resolve(botWorkspaceRoot) : "";
              const normWorkspaceRoot = isWin
                ? rawWorkspaceRoot.toLowerCase()
                : rawWorkspaceRoot;
              const normWorkspacePrefix =
                normWorkspaceRoot && !normWorkspaceRoot.endsWith(path.sep)
                  ? normWorkspaceRoot + path.sep
                  : normWorkspaceRoot;
              const rawWrittenPath =
                typeof hostOut?.result?.path === "string" ? path.resolve(hostOut.result.path) : "";
              const normWrittenPath = isWin ? rawWrittenPath.toLowerCase() : rawWrittenPath;
              if (
                hostOut?.result?.ok &&
                (call.name === "host_record_screen" ||
                  (call.name === "host_write_file" &&
                    normWorkspaceRoot &&
                    normWrittenPath &&
                    (normWrittenPath === normWorkspaceRoot ||
                      normWrittenPath.startsWith(normWorkspacePrefix))))
              ) {
                broadcastGlobal?.({
                  type: "library_updated",
                  sessionId,
                });
              }
              return hostOut;
            } catch (err: any) {
              if (ctrl.stopped) throw err;
              return { result: { ok: false, error: err.message || String(err) }, screenshot: null };
            }
          }
          if (isMcpToolName(call.name)) {
            const liveSettings = store?.readSettings?.() || settings;
            const liveActiveServers = resolveActiveMcpServerIds(liveSettings);
            const liveMcpServers =
              liveSettings?.mcpServers &&
              typeof liveSettings.mcpServers === "object" &&
              !Array.isArray(liveSettings.mcpServers)
                ? (liveSettings.mcpServers as Record<string, any>)
                : {};
            const knownServerIds = [
              ...new Set([
                ...CATALOG_MCP_SERVER_IDS,
                ...liveActiveServers,
                ...Object.keys(liveMcpServers),
              ]),
            ];
            const parsedMcp = parseMcpFunctionName(call.name, knownServerIds);
            const isManagedServer =
              Boolean(parsedMcp) &&
              (isCatalogMcpServerId(parsedMcp!.serverId) ||
                Object.prototype.hasOwnProperty.call(liveMcpServers, parsedMcp!.serverId));
            if (parsedMcp && isManagedServer && !liveActiveServers.includes(parsedMcp.serverId)) {
              const errMsg =
                parsedMcp.serverId === "mobile-mcp"
                  ? "Mobile MCP skill is not enabled"
                  : `MCP server "${parsedMcp.serverId}" is not enabled`;
              return { result: { ok: false, error: errMsg }, screenshot: null };
            }
            const mcpHandleGuard = validateToolCallSecretHandles(call.name, call.args || {});
            if (!mcpHandleGuard.ok) {
              return { result: { ok: false, error: mcpHandleGuard.error }, screenshot: null };
            }
            if (!mcpManager) {
              return { result: { ok: false, error: "MCP manager is not configured" }, screenshot: null };
            }
            const mcpSecrets = [
              ...collectVaultSecretStrings(store, config),
              ...turnCapturedSecrets.map((t) => t.value),
            ];
            try {
              const isMobile = call.name.startsWith("mcp__mobile_mcp__");
              const discoversMobile = call.name === "mcp__mobile_mcp__mobile_list_available_devices";
              const device = call.args?.device;
              if (isMobile && typeof device === "string" && device) {
                mobileActivity.start(device, mobileDevices.get(device) || "android", taskListLabel());
              }
              const mcpOut = await mcpManager.callTool(call.name, call.args, {
                signal: ctrl.signal,
              });
              if (discoversMobile && mcpOut?.result?.ok) mobileDevices = readMobileMcpDevices(mcpOut.result);
              return mcpSecrets.length > 0
                ? scrubSecretValuesDeep(mcpOut, mcpSecrets)
                : mcpOut;
            } catch (err: any) {
              if (ctrl.stopped) throw err;
              const rawErr = err?.message || String(err);
              const safeErr =
                mcpSecrets.length > 0 ? scrubSecretValuesDeep(rawErr, mcpSecrets) : rawErr;
              return { result: { ok: false, error: safeErr }, screenshot: null };
            }
          }
          if (needsScreenLock) {
            await ensureTaskScreenLease(ctrl.signal);
          }
          if (
            (call.name === "run_shell" ||
              call.name === "write_file" ||
              call.name === "edit_file") &&
            botWorkspaceRoot &&
            hasConfiguredWriteRoots
          ) {
            try {
              ensureBotWorkspaceDir({
                config: scopedRuntimeConfig,
                writeRoots: rawConfiguredWriteRoots,
                sessionId: botWorkspaceSessionId,
              });
            } catch {
              // ignore uncreatable mock/custom paths
            }
          }
          const sandboxOut = await withOptionalMutex(
            desktopMutex,
            needsScreenLock,
            () =>
              runTool(call.name, call.args, executor, {
                settleMs,
                signal: ctrl.signal,
                prevScreenshotSha1: lastScreenSha1,
                store,
                readVault: store?.readVault,
                ...(useLocalBrowser
                  ? {
                      localBrowserExecutor: (
                        toolName: string,
                        toolArgs: Record<string, any>,
                        toolSignal?: AbortSignal
                      ) =>
                        getDefaultLocalChromeManager().executeTool(toolName, toolArgs, {
                          mode: effectiveBrowserMode as "local_headless" | "local_debug",
                          sessionKey: speakerBot?.id || sessionId,
                          settings: browserAutomationSettings,
                          dataDir: store?.dataDir || config?.dataDir,
                          blockedLocalPorts: [Number(config?.port) || 3230, 7300],
                          allowedFileRoots: botWorkspaceRoot ? [botWorkspaceRoot] : [],
                          signal: toolSignal,
                        }),
                    }
                  : {}),
              })
          );
          if (
            (call.name === "write_file" ||
              call.name === "edit_file" ||
              call.name === "run_shell") &&
            !sandboxOut?.result?.error
          ) {
            broadcastGlobal?.({
              type: "library_updated",
              sessionId,
            });
          }
          return sandboxOut;
        };
        const executeApprovedCall = (approvedByUser: boolean) =>
          dispatchTool(call.name, () => performApprovedCall(approvedByUser));

        const DRAFT_REUSE_ELIGIBLE_TOOLS = new Set([
          "browser_click",
          "browser_type",
          "click",
          "type_text",
          "key",
          "mail_send_message",
        ]);
        const reuseApprovedDraft =
          decision === "confirm" &&
          approvedDraftsInTurn.length > 0 &&
          (DRAFT_REUSE_ELIGIBLE_TOOLS.has(call.name) ||
            call.name.startsWith("mcp__kimi_cu__")) &&
          reason === "Action is flagged as high risk";

        if (decision === "deny") {
          toolResult = { error: `denied by policy: ${reason}` };
          screenshotBuf = null;
        } else if (decision === "confirm" && !reuseApprovedDraft) {
          turnHadPauseOrApproval = true;
          const approvalDisplayArgs = redactToolArgsForDisplay(
            call.name,
            scrubDeepWithTurnAndVaultSecrets(call.args)
          );
          const rawContextSummary = buildApprovalContextSummary(call.name, approvalDisplayArgs, {
            browserElements: browserElementLabels,
            browserUrl: lastBrowserUrl,
          });
          const contextSummary = rawContextSummary ? scrubTurnSecretsInText(rawContextSummary) : "";
          const rawEnrichedReason =
            contextSummary && !reason.includes(contextSummary)
              ? `${reason}（${contextSummary}）`
              : reason;
          const enrichedReason = scrubTurnSecretsInText(rawEnrichedReason);
          const approvalPromise = ctrl.requestApproval(call.id);

          emitTagged({
            type: "approval_request",
            callId: call.id,
            name: call.name,
            args: approvalDisplayArgs,
            reason: enrichedReason,
            ...(nonBypassable ? { nonBypassable: true } : {}),
            ...(contextSummary ? { contextSummary } : {}),
          });
          setStatus("awaiting_approval");

          const approvalReminderMs =
            typeof config?.approvalReminderMs === "number"
              ? config.approvalReminderMs
              : 120_000;
          let reminderTimer: ReturnType<typeof setTimeout> | null = null;
          if (approvalReminderMs > 0 && Number.isFinite(approvalReminderMs)) {
            reminderTimer = setTimeout(() => {
              if (runEnded || ctrl.stopped) return;
              emitTagged({
                type: "approval_reminder",
                callId: call.id,
                name: call.name,
                reason: enrichedReason,
                waitedMs: approvalReminderMs,
              });
            }, approvalReminderMs);
            reminderTimer.unref?.();
          }

          let allowed = false;
          try {
            allowed = await approvalPromise;
          } finally {
            if (reminderTimer) {
              clearTimeout(reminderTimer);
              reminderTimer = null;
            }
          }
          const approvalSuperseded = ctrl.wasApprovalSuperseded(call.id);
          emitTagged({
            type: "approval",
            callId: call.id,
            allowed: Boolean(allowed),
            ...(approvalSuperseded ? { superseded: true } : {}),
          });

          if (ctrl.stopped) {
            setStatus("stopped");
            return { status: "stopped", text: "" };
          }

          setStatus("running");

          if (!allowed) {
            toolResult = {
              error: approvalSuperseded
                ? "superseded by user's new follow-up message"
                : "the user declined this action",
              ...(approvalSuperseded ? { superseded: true } : {}),
            };
            screenshotBuf = null;
          } else {
            const runRes = await executeApprovedCall(true);
            toolResult = runRes.result;
            screenshotBuf = runRes.screenshot;
          }
        } else if (decision === "confirm" && reuseApprovedDraft) {
          const runRes = await executeApprovedCall(true);
          toolResult = runRes.result;
          screenshotBuf = runRes.screenshot;
        } else {
          const preToolHook = runPreToolHooks(turnHookState, {
            sessionId,
            toolName: call.name,
            args: call.args || {},
            stepNo,
            botWorkspaceRoot,
            isExternalChannel: Boolean(userMeta?.channelMeta),
          });
          if (preToolHook.action === "block") {
            toolResult = {
              ok: false,
              error: preToolHook.reason,
              blocked_by_hook: true,
            };
            screenshotBuf = null;
          } else {
            const runRes = await executeApprovedCall(false);
            toolResult = runRes.result;
            screenshotBuf = runRes.screenshot;
          }
        }

        if (ctrl.stopped) {
          setStatus("stopped");
          return { status: "stopped", text: "" };
        }

        if (toolResult?.error && !toolResult?.superseded && !ctrl.hasSteeredMessages()) {
          consecutiveErrors += 1;
        } else {
          consecutiveErrors = 0;
        }
        if (smart) {
          recordToolOutcome(smart.runtime, { name: call.name, args: call.args, result: toolResult, browserMode: policyConfig.browserAutomationMode });
        }
        if (isBrowserAutomationTool(call.name) && toolResult && typeof toolResult === "object") {
          if (typeof toolResult.url === "string" && toolResult.url.trim()) {
            lastBrowserUrl = toolResult.url.trim();
          }
          if (Array.isArray(toolResult.elements)) {
            browserElementLabels.clear();
            for (const el of toolResult.elements) {
              if (!el || typeof el !== "object") continue;
              const elRef = String(el.ref || "").trim();
              if (!elRef) continue;
              const textPart = String(el.name || el.text || el.label || el.placeholder || "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 48);
              const tagPart = String(el.tag || el.role || "").trim();
              const labelStr = textPart
                ? tagPart
                  ? `${textPart} (${tagPart})`
                  : textPart
                : tagPart;
              if (labelStr) {
                browserElementLabels.set(elRef, labelStr);
              }
            }
          }
        }
        if (
          ((BATCHED_GUI_ACTIONS.has(call.name) || isBrowserAutomationTool(call.name)) &&
            (toolResult?.error ||
              toolResult?.ok === false ||
              hasVerificationChallenge(call.name, toolResult))) ||
          ((call.name === "browser_click" || call.name === "browser_type") &&
            (toolResult?.switched_to_new_tab ||
              toolResult?.submitted === true ||
              toolResult?.typed?.submit === true))
        ) {
          abortRemainingGuiBatch = true;
        }

        let screenshotFile: string | undefined;
        if (screenshotBuf != null) {
          lastScreenSha1 = hashScreenshot(screenshotBuf) || lastScreenSha1;
          if (store?.saveScreenshot) {
            screenshotFile = store.saveScreenshot(
              sessionId,
              stepNo,
              screenshotBuf
            );
          }
        }

        toolResult = scrubDeepWithTurnAndVaultSecrets(toolResult);
        toolResult = attachPostHookDiagnostics(stepNo, call.name, call.args, toolResult, policyConfig.browserAutomationMode,
          stepTools.some((tool: any) => tool.name === "custom_skill_manage"));
        if (dispatched && operatorHooks.length) toolResult = await addOperatorContext(call.name, toolResult);
        const displayResult = truncateForDisplay(toolResult);
        emitTagged({
          type: "result",
          callId: call.id,
          name: call.name,
          result: displayResult,
          ...(screenshotFile ? { screenshot: screenshotFile } : {}),
        });

        const resultSteps = toolResultSteps(call, toolResult, null);
        history.push(...resultSteps);
        if (screenshotBuf != null) {
          deferredScreenSteps.push(userStep("Current screen:", screenshotBuf));
        }
      }
      if (deferredScreenSteps.length > 0) {
        history.push(...deferredScreenSteps);
      }
      if (workCalls.length === 0 && !proposedViaTool) {
        scheduleThinkingSummary(progressCalls, stepNo, interimText, isOpening);
      }

      persistSessionHistory(history);
    }

    const recentUnique = [...new Set(recentExecutedTools.slice(-8))].slice(-4);
    const progressDetail =
      executedToolCount > 0
        ? `已完成 ${executedToolCount} 次操作${recentUnique.length ? `（近期：${recentUnique.join("、")}）` : ""}。`
        : "";
    const maxStepsMessage =
      `已达到单轮最大步数上限（${maxSteps} 步），当前任务已暂停。` +
      `${progressDetail}你可以直接回复「继续」或点击下方「继续执行」让我从当前进度接续完成。`;

    if (!skipHistorySave && store?.saveHistory) {
      const lastStep = history[history.length - 1];
      if (lastStep?.type !== "model_output") {
        history.push({
          type: "model_output",
          content: [
            {
              type: "text",
              text: `[System Notice: Reached the single-turn limit of ${maxSteps} steps (${executedToolCount} tool calls executed). Paused cleanly and notified the user that they can reply "继续" to resume from current progress.]`,
            },
          ],
        });
      }
      persistSessionHistory(history);
    }

    emitTagged({
      type: "route_notice",
      level: "max_steps",
      maxSteps,
      stepsUsed: maxSteps,
      toolCount: executedToolCount,
      recentTools: recentUnique,
      text: maxStepsMessage,
    });
    setStatus("max_steps");
    return { status: "max_steps", text: maxStepsMessage };
  } finally {
    runEnded = true;
    void mobileActivity.finish();
    if (releaseTaskScreenLease) {
      try {
        releaseTaskScreenLease();
      } catch {
        // ignore
      }
      releaseTaskScreenLease = null;
    }
    try {
      (activeSummaryCtrl as AbortController | null)?.abort();
    } catch {
      // ignore
    }
  }
}
