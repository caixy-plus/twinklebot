import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inferImageMimeType } from "../model.js";
import { registerEphemeralSecret } from "../tools.js";
import {
  classifyExplicitMemoryIntentWithModel,
  findDuplicateMemory,
  hasExplicitMemoryIntent,
  isExplicitMemoryTurn,
  looksLikePoisonedToolMemory,
  looksLikeSecretMemory,
  normalizeMemoryCategory,
  normalizeMemoryText,
} from "../memory-extractor.js";
import {
  analyzeMergeFidelity,
  applyMemoryPatchOps,
  validateConsolidatedMemoryListWithReport,
} from "../memory-consolidator.js";
import { normalizeMemorySettings, type VaultItemKind, type VaultItemStatus } from "../../shared/entities.js";
import { normalizeVaultItem } from "../../store/index.js";
import { validateEnvVarName } from "../secret-resolver.js";
import { computeInitialNextRun, rescheduledOnceLabel } from "../scheduler.js";
import { describeCronExpression, resolveScheduleCronConfig } from "../../shared/cron.js";
import { buildSessionCostSummary } from "../pricing.js";
import { updateBotComputer } from "../../lib/bot-computer-updater.js";
import {
  probeBotComputerState,
  provisionBotComputer,
} from "../../lib/bot-computer-provisioner.js";
import {
  stageDeliveredFile,
  expandUserPath,
  isSensitiveFilePath,
} from "../../lib/file-attachments.js";
import {
  resolveBotWorkspaceRoot,
  scanWorkspaceFiles,
} from "../../lib/bot-workspace.js";
import { searchWeb, fetchWebPage } from "../../lib/web-search.js";
import {
  normalizeMailConfig,
  normalizeMailAuthStore,
  listMailMessages,
  readMailMessage,
  sendMailMessage,
  verifyMailConnection,
} from "../../lib/mail-client.js";
import {
  PLATFORM_SKILLS,
  OFFICE_SKILLS,
  MAIL_SKILL_IDS,
  resolveInstalledSkillIds,
  inferMailServerPreset,
} from "../../shared/skills-catalog.js";
import {
  upsertMailAccount,
  findMailAccount,
  setDefaultMailAccount,
  removeMailAccount,
} from "../../lib/mail-accounts.js";
import { MAX_BOT_HOPS, getInstalledSkillIds } from "./declarations.js";
import { resolveBotByRef } from "./collab-tools.js";
import { summarizeChannelStatusForBot } from "../../lib/channel-integrations.js";
import { createSelfUpdateActions } from "../../lib/self-update.js";
import { resolveProjectRoot } from "../../lib/project-root.js";
import {
  listKnowledgeTopics,
  readKnowledgeTopic,
  searchKnowledge,
} from "../knowledge-loader.js";
import { createAccountDirectoryActions } from "../../server/routes/relay.js";

export const UNHANDLED_BOT_TOOL = Symbol.for("twinklebot.unhandled_bot_tool");

function isPathInsideAllowedRoots(targetPath: string, roots: string[] = []) {
  if (!targetPath || typeof targetPath !== "string") return false;
  const resolved = path.resolve(targetPath);
  const base = path.basename(resolved).toLowerCase();
  if (base === ".env" || /.*auth.*\.json$/i.test(base)) return false;
  if (resolved.split(path.sep).some((seg) => seg.toLowerCase() === ".ssh")) {
    return false;
  }
  return roots.some((root) => {
    if (!root || typeof root !== "string") return false;
    const r = path.resolve(root);
    return resolved === r || resolved.startsWith(r + path.sep);
  });
}


export async function handleSystemBotTool(
  name: string,
  args: Record<string, any> = {},
  ctx: Record<string, any> = {}
) {
  const {
    store,
    model,
    executor,
    fetchImpl,
    getChannelStatus,
    userMeta,
    config = {},
    senderSessionId,
    senderBot,
    hopDepth = 0,
    control,
    callId,
    emit,
    broadcastGlobal,
    onSecretCaptured,
    onDispatchBotTurn,
    onDispatchGroupTurn,
    provisionComputerFn = provisionBotComputer,
    probeComputerFn = probeBotComputerState,
  } = ctx;

  if (!store) {
    return { error: "store unavailable for bot collaboration" };
  }
  const currentBot =
    senderBot ||
    store.getSession(senderSessionId) || {
      id: senderSessionId,
      title: "Twinkle",
      avatar: { shape: "blob", color: "black" },
    };

  switch (name) {
    case "memory_manage": {
      const action = String(args.action || "").trim();
      const selfBotId = senderBot?.id || senderSessionId;
      const callerRecord = selfBotId ? store.getSession?.(selfBotId) : null;
      const isAdminCaller = Boolean(senderBot?.isAdmin || callerRecord?.isAdmin);
      const targetBotRef = typeof args.target_bot === "string" ? args.target_bot.trim() : "";
      const allSessions = store?.listSessions?.() || [];

      let targetBotId = selfBotId;
      let botSession = callerRecord;
      if (targetBotRef) {
        if (!isAdminCaller) {
          return {
            ok: false,
            error: "仅管理员 Bot 可跨 Bot 查看或整理其他 Bot 的记忆",
          };
        }
        if (targetBotRef !== "*") {
          const resolved = resolveBotByRef(allSessions, targetBotRef);
          if (!resolved) {
            return {
              ok: false,
              error: `未找到目标 Bot「${targetBotRef}」`,
            };
          }
          botSession = resolved;
          targetBotId = resolved.id;
        }
      }

      const turnSignal: AbortSignal | undefined = ctx.signal ?? control?.signal;
      const hadBotSession = Boolean(botSession?.id);

      const readFreshMemoryState = () => {
        const freshSettings = store.readSettings?.() || {};
        const freshGlobalList = Array.isArray(freshSettings.globalMemories)
          ? [...freshSettings.globalMemories]
          : Array.isArray(freshSettings.privateSkills)
            ? [...freshSettings.privateSkills]
            : [];
        const lookupId = botSession?.id || (hadBotSession ? targetBotId : "");
        let freshBotSession = botSession;
        let deleted = false;
        if (lookupId && typeof store.getSession === "function") {
          const loaded = store.getSession(lookupId);
          if (loaded) {
            freshBotSession = loaded;
          } else {
            freshBotSession = null;
            deleted = true;
          }
        }
        const freshBotList = Array.isArray(freshBotSession?.memories)
          ? [...freshBotSession.memories]
          : [];
        return { freshSettings, freshGlobalList, freshBotSession, freshBotList, deleted };
      };

      let {
        freshGlobalList: globalList,
        freshBotSession: activeBotSession,
        freshBotList: botList,
        deleted: botDeleted,
      } = readFreshMemoryState();
      botSession = activeBotSession;

      const refreshMemoryState = () => {
        const fresh = readFreshMemoryState();
        globalList = fresh.freshGlobalList;
        botSession = fresh.freshBotSession;
        botList = fresh.freshBotList;
        botDeleted = fresh.deleted;
      };

      const slimMemory = (m: any, scopeTag?: string) => ({
        id: m.id,
        name: m.name || "",
        content: m.instruction || m.content || m.desc || "",
        category: normalizeMemoryCategory(m?.category),
        enabled: m.enabled !== false,
        ...(typeof m?.source === "string" && m.source ? { source: m.source } : {}),
        ...(typeof m?.reason === "string" && m.reason ? { reason: m.reason } : {}),
        ...(scopeTag ? { scope: scopeTag } : {}),
      });

      const EXPLICIT_MEMORY_GOVERNANCE_RE =
        /(?:(?:整理|清理|合并|去重|删除|移除|删掉|修改|更新|编辑|覆盖|重写|恢复|治理|停用|禁用|启用|关闭|打开|切换).{0,16}(?:记忆|规则|规范|偏好|备份)|(?:记忆|规则|规范|偏好|备份).{0,16}(?:整理|清理|合并|去重|删除|移除|删掉|修改|更新|编辑|覆盖|重写|恢复|治理|停用|禁用|启用|关闭|打开|切换)|全局记忆|长期记忆|专属记忆|记忆库|记忆备份|\b(?:consolidat(?:e|ion)|clean(?:\s+up)?|merge|dedup(?:licate)?|delete|remove|update|edit|overwrite|rewrite|restore|toggle|enable|disable)\b.{0,32}\b(?:memor(?:y|ies)|rule|rules|preference|preferences|backup)\b|\b(?:memor(?:y|ies)|rule|rules|preference|preferences|backup)\b.{0,32}\b(?:consolidat(?:e|ion)|clean(?:\s+up)?|merge|dedup(?:licate)?|delete|remove|update|edit|overwrite|rewrite|restore|toggle|enable|disable)\b|\b(?:global|bot|long-term)\s+memor(?:y|ies)\b)/i;

      const evaluateMemoryWriteGate = async (
        writeAction: "save" | "patch" | "replace_all" | "remove" | "toggle"
      ): Promise<{
        allowed: boolean;
        effectiveTrigger: "explicit" | "auto";
        blockedResult?: Record<string, any>;
      }> => {
        const liveSettings = store.readSettings?.() || {};
        const memorySettings = normalizeMemorySettings(liveSettings.memorySettings);
        const turnUserText = typeof ctx.userText === "string" ? ctx.userText.trim() : "";
        const recentContextExcerpt =
          typeof ctx.recentContextExcerpt === "string" ? ctx.recentContextExcerpt.trim() : "";
        const skippedResult = () => ({
          ok: false,
          skipped: true,
          reason: "auto_memory_disabled",
          error:
            "当前自动记忆策略为「仅明确要求时记住」，未检测到明确记住或整理指令，已跳过本次自动写入。如需保存，请明确说「记住/写入记忆」，或在「设置 → 通用 → 全局记忆」切换为「严格自动提炼」。",
        });

        if (args.trigger === "auto") {
          if (memorySettings.autoMode === "explicit_only") {
            return { allowed: false, effectiveTrigger: "auto", blockedResult: skippedResult() };
          }
          return { allowed: true, effectiveTrigger: "auto" };
        }

        const layer1Explicit =
          turnUserText.length > 0 &&
          (isExplicitMemoryTurn(turnUserText, recentContextExcerpt) ||
            (writeAction !== "save" && EXPLICIT_MEMORY_GOVERNANCE_RE.test(turnUserText)));

        let effectiveTrigger: "explicit" | "auto";
        if (layer1Explicit) {
          effectiveTrigger = "explicit";
        } else if (
          (args.trigger === "explicit" || writeAction !== "save") &&
          memorySettings.autoMode === "explicit_only" &&
          ctx.model &&
          typeof ctx.model.summarizeTurn === "function"
        ) {
          const semanticExplicit = await classifyExplicitMemoryIntentWithModel({
            model: ctx.model,
            userText: turnUserText,
            recentContextExcerpt,
            config: ctx.config || {},
            signal: turnSignal,
          });
          effectiveTrigger = semanticExplicit ? "explicit" : "auto";
        } else {
          effectiveTrigger = "auto";
        }

        if (effectiveTrigger === "auto" && memorySettings.autoMode === "explicit_only") {
          return { allowed: false, effectiveTrigger: "auto", blockedResult: skippedResult() };
        }
        return { allowed: true, effectiveTrigger };
      };

      const findInList = (list: any[], query: unknown) => {
        const needle = String(query || "").trim().toLowerCase();
        if (!needle) return -1;
        const exactId = list.findIndex((m) => String(m.id || "").toLowerCase() === needle);
        if (exactId >= 0) return exactId;
        const exactName = list.findIndex(
          (m) => String(m.name || "").trim().toLowerCase() === needle
        );
        if (exactName >= 0) return exactName;
        return list.findIndex((m) => {
          const hay = `${m.name || ""} ${m.instruction || m.content || m.desc || ""}`.toLowerCase();
          return hay.includes(needle);
        });
      };

      const persistTargetList = (targetScope: string, nextList: any[]) => {
        if (targetScope === "bot" && botSession) {
          const updatedSession = store.updateSession?.(botSession.id, {
            memories: nextList,
            touch: false,
          });
          broadcastGlobal?.({
            type: "session_updated",
            sessionId: botSession.id,
            session: updatedSession || { ...botSession, memories: nextList },
          });
        } else {
          store.writeSettings?.({
            globalMemories: nextList,
            privateSkills: [],
          });
          broadcastGlobal?.({ type: "skills_updated" });
        }
      };

      if (action === "list") {
        if (targetBotRef === "*" || (args.scope === "all" && isAdminCaller && !targetBotRef)) {
          const singleBots = allSessions
            .filter((s: any) => s && s.type !== "group")
            .map((b: any) => ({
              id: b.id,
              title: b.title || b.id,
              isAdmin: Boolean(b.isAdmin),
              rolePromptExcerpt: String(b.rolePrompt || "").slice(0, 800),
              memories: (Array.isArray(b.memories) ? b.memories : []).map((m: any) =>
                slimMemory(m, "bot")
              ),
            }));
          return {
            ok: true,
            action: "list",
            scope: "all",
            globalMemories: globalList.map((m) => slimMemory(m, "global")),
            bots: singleBots,
          };
        }

        const botMapped = botList.map((m) => slimMemory(m, "bot"));
        const globalMapped = globalList.map((m) => slimMemory(m, "global"));
        const combined =
          args.scope === "bot"
            ? botMapped
            : args.scope === "global"
              ? globalMapped
              : [...botMapped, ...globalMapped];
        return {
          ok: true,
          action: "list",
          botId: botSession?.id || targetBotId,
          botName: botSession?.title || currentBot.title,
          botMemories: botMapped,
          globalMemories: globalMapped,
          memories: combined,
        };
      }

      if (action === "backup") {
        if (botDeleted && args.scope !== "global" && (args.scope === "bot" || hadBotSession)) {
          return {
            ok: false,
            error: `目标 Bot（${targetBotId}）已不存在，无法备份其专属记忆`,
          };
        }
        const targetScope: "bot" | "global" =
          args.scope === "global" ? "global" : botSession ? "bot" : "global";
        const sourceList = targetScope === "bot" ? botList : globalList;
        const backup = store.saveMemoryBackup?.({
          scope: targetScope,
          sessionId: targetScope === "bot" ? botSession?.id : "",
          botName: targetScope === "bot" ? botSession?.title : "",
          reason: typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : "manual",
          memories: sourceList,
        });
        return {
          ok: true,
          action: "backup",
          scope: targetScope,
          backup,
        };
      }

      if (action === "list_backups") {
        const scopeFilter =
          args.scope === "bot" ? "bot" : args.scope === "global" ? "global" : undefined;
        const backups =
          store.listMemoryBackups?.({
            ...(scopeFilter ? { scope: scopeFilter } : {}),
            ...(targetBotRef && targetBotRef !== "*" && botSession ? { sessionId: botSession.id } : {}),
            limit: 15,
          }) || [];
        return {
          ok: true,
          action: "list_backups",
          backups,
        };
      }

      if (action === "restore") {
        const backupId = typeof args.backup_id === "string" ? args.backup_id.trim() : "";
        if (!backupId) {
          return { ok: false, error: "请提供要恢复的 backup_id（可先调用 action: 'list_backups' 查看）" };
        }
        const snap = store.getMemoryBackup?.(backupId);
        if (!snap) {
          return { ok: false, error: `未找到记忆备份「${backupId}」` };
        }
        if (snap.scope === "bot") {
          const targetSess = snap.sessionId ? store.getSession?.(snap.sessionId) : null;
          if (!targetSess) {
            return { ok: false, error: `备份对应的 Bot（${snap.sessionId}）已不存在` };
          }
          if (!isAdminCaller && targetSess.id !== selfBotId) {
            return { ok: false, error: "仅管理员 Bot 可恢复其他 Bot 的记忆备份" };
          }
          const preRestoreBackup = store.saveMemoryBackup?.({
            scope: "bot",
            sessionId: targetSess.id,
            botName: targetSess.title || "",
            reason: `pre-restore:${snap.id}`,
            memories: Array.isArray(targetSess.memories) ? targetSess.memories : [],
          });
          const restored = Array.isArray(snap.memories) ? snap.memories : [];
          const updatedSession = store.updateSession?.(targetSess.id, {
            memories: restored,
            touch: false,
          });
          broadcastGlobal?.({
            type: "session_updated",
            sessionId: targetSess.id,
            session: updatedSession || { ...targetSess, memories: restored },
          });
          return {
            ok: true,
            action: "restore",
            scope: "bot",
            sessionId: targetSess.id,
            botName: targetSess.title || "",
            restoredFrom: snap.id,
            preRestoreBackupId: preRestoreBackup?.id,
            count: restored.length,
            memories: restored.map((m: any) => slimMemory(m, "bot")),
          };
        }
        const preRestoreBackup = store.saveMemoryBackup?.({
          scope: "global",
          reason: `pre-restore:${snap.id}`,
          memories: globalList,
        });
        const restoredGlobal = Array.isArray(snap.memories) ? snap.memories : [];
        persistTargetList("global", restoredGlobal);
        return {
          ok: true,
          action: "restore",
          scope: "global",
          restoredFrom: snap.id,
          preRestoreBackupId: preRestoreBackup?.id,
          count: restoredGlobal.length,
          memories: restoredGlobal.map((m: any) => slimMemory(m, "global")),
        };
      }

      if (action === "patch") {
        const rawOps =
          args.ops && typeof args.ops === "object" && !Array.isArray(args.ops)
            ? args.ops
            : {
                ...(Array.isArray(args.merges) ? { merges: args.merges } : {}),
                ...(Array.isArray(args.removals) ? { removals: args.removals } : {}),
                ...(Array.isArray(args.recategorizations)
                  ? { recategorizations: args.recategorizations }
                  : {}),
                ...(Array.isArray(args.updates) ? { updates: args.updates } : {}),
              };
        const hasAnyOp =
          Array.isArray(rawOps.merges) ||
          Array.isArray(rawOps.removals) ||
          Array.isArray(rawOps.recategorizations) ||
          Array.isArray(rawOps.updates);
        if (!hasAnyOp) {
          return {
            ok: false,
            error: "patch 需要提供 ops（至少包含 merges / removals / recategorizations / updates 之一）",
          };
        }
        const patchGate = await evaluateMemoryWriteGate("patch");
        if (turnSignal?.aborted) {
          return { ok: false, aborted: true, error: "Turn aborted before memory mutation" };
        }
        if (!patchGate.allowed) {
          return patchGate.blockedResult;
        }
        refreshMemoryState();
        if (botDeleted && args.scope !== "global" && (args.scope === "bot" || hadBotSession)) {
          return {
            ok: false,
            error: `目标 Bot（${targetBotId}）已不存在，已跳过记忆修改`,
          };
        }
        const targetScope: "bot" | "global" =
          args.scope === "global" ? "global" : botSession ? "bot" : "global";
        const prevList = targetScope === "bot" ? botList : globalList;
        const backup = store.saveMemoryBackup?.({
          scope: targetScope,
          sessionId: targetScope === "bot" ? botSession?.id : "",
          botName: targetScope === "bot" ? botSession?.title : "",
          reason:
            typeof args.reason === "string" && args.reason.trim()
              ? args.reason.trim()
              : "pre-patch",
          memories: prevList,
        });

        const patchRes = applyMemoryPatchOps(prevList, rawOps, {
          allowEntityDrop: args.allow_entity_drop === true,
        });
        if (!patchRes.ok) {
          return {
            ok: false,
            action: "patch",
            blockedByFidelityGuard: true,
            scope: targetScope,
            backupId: backup?.id,
            missingTokens: patchRes.missingTokens || [],
            beforeChars: patchRes.beforeChars ?? 0,
            afterChars: patchRes.afterChars ?? 0,
            shrinkPercent: patchRes.shrinkPercent ?? 0,
            error: patchRes.error,
          };
        }

        const nextMemories = patchRes.memories || [];
        persistTargetList(targetScope, nextMemories);
        return {
          ok: true,
          action: "patch",
          scope: targetScope,
          ...(targetScope === "bot" && botSession
            ? { sessionId: botSession.id, botName: botSession.title || "" }
            : {}),
          backupId: backup?.id,
          beforeCount: prevList.length,
          afterCount: nextMemories.length,
          appliedOps: patchRes.appliedOps,
          diffs: patchRes.diffs || [],
          warnings: patchRes.warnings || [],
          dropped: patchRes.dropped || [],
          memories: nextMemories.map((m) => slimMemory(m, targetScope)),
        };
      }

      if (action === "replace_all") {
        if (!Array.isArray(args.memories)) {
          return { ok: false, error: "replace_all 需要提供完整的 memories 数组" };
        }
        const replaceGate = await evaluateMemoryWriteGate("replace_all");
        if (turnSignal?.aborted) {
          return { ok: false, aborted: true, error: "Turn aborted before memory mutation" };
        }
        if (!replaceGate.allowed) {
          return replaceGate.blockedResult;
        }
        refreshMemoryState();
        if (botDeleted && args.scope !== "global" && (args.scope === "bot" || hadBotSession)) {
          return {
            ok: false,
            error: `目标 Bot（${targetBotId}）已不存在，已跳过记忆覆盖`,
          };
        }
        const targetScope: "bot" | "global" =
          args.scope === "global" ? "global" : botSession ? "bot" : "global";
        const prevList = targetScope === "bot" ? botList : globalList;
        const backup = store.saveMemoryBackup?.({
          scope: targetScope,
          sessionId: targetScope === "bot" ? botSession?.id : "",
          botName: targetScope === "bot" ? botSession?.title : "",
          reason:
            typeof args.reason === "string" && args.reason.trim()
              ? args.reason.trim()
              : "pre-replace_all",
          memories: prevList,
        });

        const { memories: sanitized, dropped } = validateConsolidatedMemoryListWithReport(
          args.memories,
          prevList
        );
        const normalizedPrev = prevList.map((m: any, idx: number) => ({
          id: String(m?.id || `prev-${idx}`),
          name: String(m?.name || "").trim(),
          content: String(m?.content || m?.instruction || m?.desc || "").trim(),
          category: normalizeMemoryCategory(m?.category),
          enabled: m?.enabled !== false,
        }));
        if (normalizedPrev.length > 0 && args.allow_entity_drop !== true) {
          const combinedAfterText = sanitized.map((m) => `${m.name} ${m.content}`).join("\n");
          const fidelity = analyzeMergeFidelity(normalizedPrev, combinedAfterText);
          const emptiedAll = sanitized.length === 0;
          const severeShrinkWithDrop =
            sanitized.length < normalizedPrev.length &&
            fidelity.beforeChars >= 80 &&
            fidelity.shrinkPercent >= 60;
          if (fidelity.isLossy || emptiedAll || severeShrinkWithDrop) {
            const errorMsg = emptiedAll
              ? `检测到 replace_all 会清空全部原有记忆（共 ${normalizedPrev.length} 条），底层防丢护栏已拦截本次覆盖。若主人明确确认要全部清空，可传 allow_entity_drop: true。`
              : fidelity.missingTokens.length > 0
                ? `检测到整理结果遗漏了原有关键实体/账号/名单（${fidelity.missingTokens.slice(0, 6).join(", ")}），底层防丢护栏已拦截本次覆盖。请保留全部关键实体后重试；若主人明确确认要删除，可传 allow_entity_drop: true。`
                : `检测到整理结果大幅缩减了原有记忆（${normalizedPrev.length} → ${sanitized.length} 条，缩减 ${fidelity.shrinkPercent}%，${fidelity.beforeChars} → ${fidelity.afterChars} 字），底层防丢护栏已拦截本次覆盖。请保留核心细节后重试；若主人明确确认要删除，可传 allow_entity_drop: true。`;
            return {
              ok: false,
              action: "replace_all",
              blockedByFidelityGuard: true,
              scope: targetScope,
              backupId: backup?.id,
              missingTokens: fidelity.missingTokens,
              beforeChars: fidelity.beforeChars,
              afterChars: fidelity.afterChars,
              shrinkPercent: fidelity.shrinkPercent,
              error: errorMsg,
            };
          }
        }

        persistTargetList(targetScope, sanitized);
        return {
          ok: true,
          action: "replace_all",
          scope: targetScope,
          ...(targetScope === "bot" && botSession
            ? { sessionId: botSession.id, botName: botSession.title || "" }
            : {}),
          backupId: backup?.id,
          beforeCount: prevList.length,
          afterCount: sanitized.length,
          dropped,
          memories: sanitized.map((m) => slimMemory(m, targetScope)),
        };
      }

      if (action === "save") {
        const rawContent = String(args.content || args.instruction || "").trim();
        if (!rawContent) {
          return { ok: false, error: "请提供要保存的记忆内容（content）" };
        }
        const saveGate = await evaluateMemoryWriteGate("save");
        if (turnSignal?.aborted) {
          return { ok: false, aborted: true, error: "Turn aborted before memory mutation" };
        }
        if (!saveGate.allowed) {
          return saveGate.blockedResult;
        }
        refreshMemoryState();
        if (botDeleted && args.scope !== "global" && (args.scope === "bot" || hadBotSession)) {
          return {
            ok: false,
            error: `目标 Bot（${targetBotId}）已不存在，已跳过记忆保存`,
          };
        }
        const targetScope =
          args.scope === "global"
            ? "global"
            : args.scope === "bot"
              ? botSession
                ? "bot"
                : "global"
              : botSession
                ? "bot"
                : "global";
        const activeList = targetScope === "bot" ? botList : globalList;
        const effectiveTrigger = saveGate.effectiveTrigger;
        const rawReason =
          typeof args.reason === "string"
            ? args.reason.replace(/\s+/g, " ").trim().slice(0, 120)
            : "";
        const resolvedReason =
          rawReason ||
          (effectiveTrigger === "explicit" ? "用户明确要求记住" : "自动提炼长期偏好");
        const rawName =
          String(args.name || "").trim() ||
          rawContent.replace(/\s+/g, " ").slice(0, 18);
        if (
          looksLikeSecretMemory(rawContent) ||
          looksLikeSecretMemory(rawName) ||
          looksLikePoisonedToolMemory(rawContent) ||
          looksLikePoisonedToolMemory(rawName)
        ) {
          return {
            ok: false,
            blocked: true,
            error: "禁止将密钥、凭据或破坏内置工具的规则写入记忆。",
          };
        }

        let resolvedTargetIdx = args.memory
          ? findInList(activeList, args.memory)
          : activeList.findIndex(
              (m) => String(m.name || "").trim().toLowerCase() === rawName.toLowerCase()
            );

        // Server-side deduplication against existing memories in both bot & global scope.
        // For explicit saves that expand an existing target memory with meaningful new details,
        // update the matched entry in place instead of silently dropping the refinement.
        if (resolvedTargetIdx < 0 && !args.memory) {
          const dupInTarget = findDuplicateMemory(activeList, rawContent);
          const dupInOther =
            !dupInTarget && targetScope === "bot"
              ? findDuplicateMemory(globalList, rawContent)
              : null;
          const dup = dupInTarget || dupInOther;
          if (dup) {
            const dupIdx = dupInTarget ? activeList.indexOf(dupInTarget) : -1;
            const dupText =
              typeof dupInTarget === "string"
                ? dupInTarget
                : dupInTarget?.instruction || dupInTarget?.content || dupInTarget?.desc || "";
            const normCand = normalizeMemoryText(rawContent);
            const normExist = normalizeMemoryText(dupText);
            if (
              effectiveTrigger === "explicit" &&
              dupIdx >= 0 &&
              normCand.includes(normExist) &&
              normCand.length >= normExist.length + 8
            ) {
              resolvedTargetIdx = dupIdx;
            } else {
              return {
                ok: true,
                action: "save",
                deduplicated: true,
                scope: dupInTarget ? targetScope : "global",
                memory: slimMemory(dup, dupInTarget ? targetScope : "global"),
                totalCount: activeList.length,
              };
            }
          }
        }

        const nextCategory =
          args.category !== undefined ? normalizeMemoryCategory(args.category) : undefined;

        let savedItem: any;
        let created = false;
        if (resolvedTargetIdx >= 0) {
          const prev = activeList[resolvedTargetIdx];
          const { desc: _d, instruction: _i, ...restPrev } = prev || {};
          savedItem = {
            ...restPrev,
            name: rawName || prev.name,
            content: rawContent,
            category: nextCategory || normalizeMemoryCategory(prev?.category),
            enabled: args.enabled !== undefined ? Boolean(args.enabled) : prev.enabled !== false,
            ...(effectiveTrigger === "explicit" ? { source: "explicit" } : {}),
            reason: rawReason || prev?.reason || resolvedReason,
            updatedAt: new Date().toISOString(),
          };
          activeList[resolvedTargetIdx] = savedItem;
        } else {
          created = true;
          savedItem = {
            id: `mem-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: rawName,
            content: rawContent,
            category: nextCategory || "general",
            enabled: args.enabled !== false,
            source: effectiveTrigger,
            reason: resolvedReason,
            updatedAt: new Date().toISOString(),
          };
          activeList.unshift(savedItem);
        }

        persistTargetList(targetScope, activeList);
        return {
          ok: true,
          action: "save",
          scope: targetScope,
          trigger: effectiveTrigger,
          created,
          ...(!created ? { updated: true } : {}),
          memory: slimMemory(savedItem, targetScope),
          totalCount: activeList.length,
        };
      }

      if (action === "remove" || action === "toggle") {
        const manageGate = await evaluateMemoryWriteGate(action);
        if (turnSignal?.aborted) {
          return { ok: false, aborted: true, error: "Turn aborted before memory mutation" };
        }
        if (!manageGate.allowed) {
          return manageGate.blockedResult;
        }
        refreshMemoryState();
        if (botDeleted && args.scope !== "global" && (args.scope === "bot" || hadBotSession)) {
          return {
            ok: false,
            error: `目标 Bot（${targetBotId}）已不存在，已跳过记忆操作`,
          };
        }
        const selector = args.memory || args.name || args.content || "";
        const resolveTarget = () => {
          if (args.scope === "bot") {
            return { scope: "bot", list: botList, idx: findInList(botList, selector) };
          }
          if (args.scope === "global") {
            return { scope: "global", list: globalList, idx: findInList(globalList, selector) };
          }
          const bIdx = findInList(botList, selector);
          if (bIdx >= 0) return { scope: "bot", list: botList, idx: bIdx };
          return { scope: "global", list: globalList, idx: findInList(globalList, selector) };
        };

        const { scope: hitScope, list: hitList, idx } = resolveTarget();
        if (idx < 0) {
          return {
            ok: false,
            error: selector
              ? `未找到匹配的记忆「${selector}」`
              : "请通过 memory 指定要操作的记忆（标题、关键词或 ID）",
          };
        }

        if (action === "remove") {
          const backup = store.saveMemoryBackup?.({
            scope: hitScope === "bot" ? "bot" : "global",
            sessionId: hitScope === "bot" ? botSession?.id : "",
            botName: hitScope === "bot" ? botSession?.title : "",
            reason: "pre-remove",
            memories: [...hitList],
          });
          const [removed] = hitList.splice(idx, 1);
          persistTargetList(hitScope, hitList);
          return {
            ok: true,
            action: "remove",
            scope: hitScope,
            ...(backup?.id ? { backupId: backup.id } : {}),
            removed: slimMemory(removed, hitScope),
            totalCount: hitList.length,
          };
        }

        const prev = hitList[idx];
        const nextEnabled =
          args.enabled !== undefined ? Boolean(args.enabled) : prev.enabled === false;
        const updated = { ...prev, enabled: nextEnabled };
        hitList[idx] = updated;
        persistTargetList(hitScope, hitList);
        return {
          ok: true,
          action: "toggle",
          scope: hitScope,
          memory: slimMemory(updated, hitScope),
        };
      }

      return { ok: false, error: `unknown action: ${action}` };
    }

    case "schedule_manage": {
      const action = String(args.action || "").trim();
      const allSessions = store?.listSessions?.() || [];
      let targetSession: any = null;
      if (args.target_bot && String(args.target_bot).trim()) {
        targetSession = resolveBotByRef(allSessions, args.target_bot);
        if (!targetSession) {
          return {
            ok: false,
            error: `未找到目标 Bot「${args.target_bot}」`,
          };
        }
      } else {
        const selfId = senderBot?.id || senderSessionId;
        targetSession =
          (selfId && store?.getSession?.(selfId)) ||
          senderBot || {
            id: selfId || "default",
            title: senderBot?.title || "当前 Bot",
          };
      }

      const targetBotId = targetSession.id;
      const targetBotName = targetSession.title || "Bot";
      const allSchedules = Array.isArray(store?.readSchedules?.())
        ? [...store.readSchedules()]
        : [];

      const slimSchedule = (s: any) => {
        const owner = allSessions.find((b: any) => b.id === s.sessionId);
        return {
          id: s.id,
          sessionId: s.sessionId,
          botName: owner?.title || (s.sessionId === targetBotId ? targetBotName : s.sessionId),
          title: s.title || "",
          scheduleLabel: s.scheduleLabel || "每天 10:00",
          repeat: s.repeat || "daily",
          ...(s.cron ? { cron: s.cron } : {}),
          ...(s.intervalDays ? { intervalDays: s.intervalDays, anchorAt: s.anchorAt || null } : {}),
          prompt: s.prompt || "",
          nextRunAt: s.nextRunAt || null,
          lastRunAt: s.lastRunAt || null,
          enabled: s.enabled !== false,
        };
      };

      const findScheduleIdx = (selector: unknown) => {
        const needle = String(selector || "").trim().toLowerCase();
        if (!needle) return -1;
        // Prefer matching within targetBotId first, then across all schedules
        const matchInScope = (onlyTargetBot: boolean) =>
          allSchedules.findIndex((s) => {
            if (!s) return false;
            if (onlyTargetBot && s.sessionId !== targetBotId) return false;
            if (String(s.id || "").toLowerCase() === needle) return true;
            if (String(s.title || "").trim().toLowerCase() === needle) return true;
            const hay = `${s.title || ""} ${s.scheduleLabel || ""} ${s.prompt || ""}`.toLowerCase();
            return hay.includes(needle);
          });
        const ownIdx = matchInScope(true);
        return ownIdx >= 0 ? ownIdx : matchInScope(false);
      };

      const persistSchedules = (nextList: any[]) => {
        store?.writeSchedules?.(nextList);
        broadcastGlobal?.({
          type: "schedules_updated",
          sessionId: targetBotId,
        });
      };

      if (action === "list") {
        const callerIsAdmin = Boolean(
          senderBot?.isAdmin || (senderSessionId && store?.getSession?.(senderSessionId)?.isAdmin)
        );
        if (args.scope === "all") {
          if (!callerIsAdmin) {
            return {
              ok: false,
              error: '权限不足：仅管理员 Bot 可查看全盘例行任务（scope: "all"）。',
            };
          }
          const scopedAll = allSchedules.filter(Boolean).map(slimSchedule);
          return {
            ok: true,
            action: "list",
            scope: "all",
            count: scopedAll.length,
            schedules: scopedAll,
            allSchedulesCount: scopedAll.length,
          };
        }
        const botSchedules = allSchedules
          .filter((s) => s && s.sessionId === targetBotId)
          .map(slimSchedule);
        return {
          ok: true,
          action: "list",
          botId: targetBotId,
          botName: targetBotName,
          count: botSchedules.length,
          schedules: botSchedules,
          allSchedulesCount: allSchedules.length,
        };
      }

      if (action === "create") {
        const title = String(args.title || "").trim();
        const prompt = String(args.prompt || "").trim();
        if (!title || !prompt) {
          return {
            ok: false,
            error: "创建例行任务需要提供 title（任务名称）与 prompt（到点执行的指令）",
          };
        }
        const rawIntervalDays = Number(args.interval_days);
        const intervalDays =
          args.interval_days !== undefined &&
          Number.isInteger(rawIntervalDays) &&
          rawIntervalDays >= 2 &&
          rawIntervalDays <= 365
            ? rawIntervalDays
            : undefined;
        const rawCron = typeof args.cron === "string" ? args.cron.trim() : "";
        const validRepeats = ["daily", "hourly", "weekly", "cron", "once"];
        const repeat = validRepeats.includes(args.repeat)
          ? args.repeat
          : rawCron
            ? "cron"
            : "daily";
        const defaultLabel = intervalDays
          ? `每 ${intervalDays} 天 ${args.time || "10:00"}`
          : repeat === "cron"
            ? ""
            : repeat === "hourly"
              ? "每小时"
              : repeat === "weekly"
                ? `每周 ${args.time || "10:00"}`
                : repeat === "once"
                  ? args.time
                    ? `单次 ${args.time}`
                    : "单次执行"
                  : `每天 ${args.time || "10:00"}`;
        const resolvedCron = resolveScheduleCronConfig({
          repeat,
          rawCron,
          scheduleLabel: args.schedule_label ?? defaultLabel,
          time: args.time,
        });
        if (!resolvedCron.ok) {
          return { ok: false, error: resolvedCron.error };
        }
        const normalizedCron = resolvedCron.cron;
        const scheduleLabel =
          String(args.schedule_label || "").trim() ||
          (intervalDays
            ? defaultLabel
            : repeat === "cron"
              ? describeCronExpression(normalizedCron)
              : defaultLabel);
        const nextRunAt = computeInitialNextRun({
          repeat,
          scheduleLabel,
          time: args.time,
          delayMinutes: args.delay_minutes,
          cron: normalizedCron,
          ...(intervalDays ? { intervalDays } : {}),
        });

        const item = {
          id: crypto.randomUUID(),
          sessionId: targetBotId,
          title,
          scheduleLabel,
          repeat,
          ...(normalizedCron ? { cron: normalizedCron } : {}),
          ...(intervalDays ? { intervalDays, anchorAt: nextRunAt } : {}),
          prompt,
          nextRunAt,
          enabled: args.enabled !== false,
          createdAt: new Date().toISOString(),
        };
        allSchedules.unshift(item);
        persistSchedules(allSchedules);
        return {
          ok: true,
          action: "create",
          schedule: slimSchedule(item),
        };
      }

      if (action === "update" || action === "toggle" || action === "remove") {
        const selector = args.schedule || args.title || "";
        const idx = findScheduleIdx(selector);
        if (idx < 0) {
          return {
            ok: false,
            error: selector
              ? `未找到匹配的例行任务「${selector}」`
              : "请通过 schedule 参数指定要操作的例行任务（ID、名称或关键词）",
          };
        }

        if (action === "remove") {
          const [removed] = allSchedules.splice(idx, 1);
          persistSchedules(allSchedules);
          return {
            ok: true,
            action: "remove",
            removed: slimSchedule(removed),
          };
        }

        const prev = allSchedules[idx];
        if (action === "toggle") {
          const nextEnabled =
            args.enabled !== undefined ? Boolean(args.enabled) : prev.enabled === false;
          const updated = { ...prev, enabled: nextEnabled };
          allSchedules[idx] = updated;
          persistSchedules(allSchedules);
          return {
            ok: true,
            action: "toggle",
            schedule: slimSchedule(updated),
          };
        }

        const validRepeats = ["daily", "hourly", "weekly", "cron", "once"];
        const hasCronArg = typeof args.cron === "string" && args.cron.trim().length > 0;
        const nextRepeat = validRepeats.includes(args.repeat)
          ? args.repeat
          : hasCronArg
            ? "cron"
            : prev.repeat || "daily";
        const rawIntervalDays =
          args.interval_days !== undefined ? Number(args.interval_days) : Number(prev.intervalDays);
        const intervalDays =
          Number.isInteger(rawIntervalDays) && rawIntervalDays >= 2 && rawIntervalDays <= 365
            ? rawIntervalDays
            : undefined;
        const shouldRecomputeNextRun =
          args.time !== undefined ||
          args.delay_minutes !== undefined ||
          args.schedule_label !== undefined ||
          args.repeat !== undefined ||
          args.cron !== undefined ||
          args.interval_days !== undefined;
        const resolvedCron = resolveScheduleCronConfig({
          repeat: nextRepeat,
          rawCron: args.cron,
          fallbackCron: prev.cron,
          scheduleLabel:
            args.schedule_label !== undefined ? args.schedule_label : prev.scheduleLabel,
          time: args.time,
          preserveFallbackPreset: !shouldRecomputeNextRun && nextRepeat === (prev.repeat || "daily"),
        });
        if (!resolvedCron.ok) {
          return { ok: false, error: resolvedCron.error };
        }
        const normalizedCron = resolvedCron.cron;
        const nextLabel =
          args.schedule_label !== undefined
            ? String(args.schedule_label).trim() ||
              (normalizedCron ? describeCronExpression(normalizedCron) : prev.scheduleLabel)
            : nextRepeat === "cron" && (args.cron !== undefined || prev.repeat !== "cron")
              ? describeCronExpression(normalizedCron)
              : args.time
                ? nextRepeat === "daily"
                  ? `每天 ${args.time}`
                  : prev.scheduleLabel
                : prev.scheduleLabel;
        const nextRunAt = shouldRecomputeNextRun
          ? computeInitialNextRun({
              repeat: nextRepeat,
              scheduleLabel: nextLabel,
              time: args.time,
              delayMinutes: args.delay_minutes,
              cron: normalizedCron,
              ...(intervalDays ? { intervalDays } : {}),
            })
          : prev.nextRunAt;

        const updated: Record<string, any> = {
          ...prev,
          ...(args.title ? { title: String(args.title).trim() } : {}),
          ...(args.prompt ? { prompt: String(args.prompt).trim() } : {}),
          repeat: nextRepeat,
          scheduleLabel: nextRepeat === "once" && args.schedule_label === undefined && shouldRecomputeNextRun
            ? rescheduledOnceLabel(nextLabel, args.time || nextRunAt)
            : nextLabel,
          nextRunAt,
          ...(args.enabled !== undefined ? { enabled: Boolean(args.enabled) } : {}),
        };
        if (intervalDays) {
          updated.intervalDays = intervalDays;
          updated.anchorAt =
            args.interval_days !== undefined || args.time !== undefined || !prev.anchorAt
              ? nextRunAt
              : prev.anchorAt;
        } else {
          delete updated.intervalDays;
          delete updated.anchorAt;
        }
        if (normalizedCron) {
          updated.cron = normalizedCron;
        } else {
          delete updated.cron;
        }
        allSchedules[idx] = updated;
        persistSchedules(allSchedules);
        return {
          ok: true,
          action: "update",
          schedule: slimSchedule(updated),
        };
      }

      return { ok: false, error: `unknown action: ${action}` };
    }

    case "workspace_search": {
      const action = String(args.action || "").trim();
      const allSessions = store?.listSessions?.() || [];
      const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 40);

      if (action === "search") {
        const q = String(args.query || "").trim();
        const found = store?.search?.(q) || { bots: [], messages: [] };
        return {
          ok: true,
          action: "search",
          query: q,
          bots: (found.bots || []).slice(0, limit).map((b: any) => ({
            id: b.id,
            name: b.title,
            type: b.type || "dm",
            rolePrompt: b.rolePrompt || "",
            status: b.status || "idle",
          })),
          messages: (found.messages || []).slice(0, limit),
        };
      }

      if (action === "read_exchange") {
        const selfId = senderBot?.id || senderSessionId;
        let exchangeId = String(args.exchange_id || "").trim();
        let peerBot: any = null;
        if (!exchangeId && args.peer_bot) {
          peerBot = resolveBotByRef(allSessions, args.peer_bot);
          if (!peerBot) {
            return { ok: false, error: `未找到目标 Bot「${args.peer_bot}」` };
          }
          if (selfId && store?.pairExchangeId) {
            exchangeId = store.pairExchangeId(selfId, peerBot.id);
          }
        }
        if (!exchangeId) {
          return {
            ok: false,
            error: "请提供 peer_bot（对方 Bot 名称或 ID）或 exchange_id",
          };
        }
        const ex = store?.getExchange?.(exchangeId);
        if (!ex) {
          return {
            ok: true,
            action: "read_exchange",
            exchangeId,
            messages: [],
            note: "当前尚无该跨 Bot 交接记录",
          };
        }
        return {
          ok: true,
          action: "read_exchange",
          exchangeId: ex.id,
          updatedAt: ex.updatedAt,
          participants: ex.participants || [],
          messages: (ex.messages || []).slice(-limit),
        };
      }

      if (action === "recent_messages") {
        const targetRef = args.peer_bot || senderBot?.id || senderSessionId;
        const target =
          allSessions.find((s: any) => s.id === targetRef) ||
          resolveBotByRef(allSessions, targetRef);
        if (!target) {
          return {
            ok: false,
            error: `未找到会话或 Bot「${targetRef || ""}」`,
          };
        }
        const evs = (store?.readEvents?.(target.id) || []).filter(
          (e: any) => e && (e.type === "user" || e.type === "answer" || e.type === "bot_exchange")
        );
        return {
          ok: true,
          action: "recent_messages",
          botId: target.id,
          botName: target.title,
          messages: evs.slice(-limit).map((e: any) => ({
            seq: e.seq,
            type: e.type,
            botName: e.botName || (e.type === "user" ? "用户" : target.title),
            text: e.text || e.lastText || "",
            at: e.at,
          })),
        };
      }

      return { ok: false, error: `unknown workspace_search action: ${action}` };
    }

    case "library_manage": {
      const action = String(args.action || "").trim();
      const targetBotId = String(senderSessionId || senderBot?.id || "").trim() || "default";
      const targetBotName = senderBot?.title || "Bot";
      const workspaceRoot = resolveBotWorkspaceRoot({
        config,
        sessionId: targetBotId === "default" ? "" : targetBotId,
        fallbackDir: path.join(os.tmpdir(), "twinklebot-workspace"),
      });

      if (action === "save_note") {
        const rawTitle = String(args.title || "").trim();
        const rawContent = String(args.content || "").trim();
        if (!rawTitle || !rawContent) {
          return {
            ok: false,
            error: "save_note 需要提供 title（笔记标题）与 content（Markdown 内容）",
          };
        }
        const notesDir = path.join(workspaceRoot, "saved-notes");
        fs.mkdirSync(notesDir, { recursive: true });
        const safeSlug = rawTitle
          .slice(0, 48)
          .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]+/g, "_")
          .replace(/^_+|_+$/g, "");
        const fileName = `${Date.now()}_${safeSlug || "note"}.md`;
        const destPath = path.join(notesDir, fileName);
        const fullMd = rawContent.startsWith("#")
          ? rawContent
          : `# ${rawTitle}\n\n${rawContent}\n`;
        fs.writeFileSync(destPath, fullMd, "utf8");
        const url = `/api/workspace/file?path=${encodeURIComponent(destPath)}`;
        broadcastGlobal?.({
          type: "library_updated",
          sessionId: targetBotId,
        });
        return {
          ok: true,
          action: "save_note",
          title: rawTitle,
          name: fileName,
          path: destPath,
          url,
          attachmentLine: `[文件附件: ${fileName} · 路径: ${destPath}]`,
          botName: targetBotName,
          workspaceRoot,
        };
      }

      if (action === "list") {
        const filter = ["all", "media", "file"].includes(args.filter)
          ? args.filter
          : "all";
        const screenshots = (store?.listScreenshots?.(targetBotId) || []).map((s: any) => ({
          name: `桌面截图 ${s.file}`,
          type: "media",
          size: s.size,
          mtime: s.mtime,
          url: s.url,
          source: "screen",
        }));
        const workspaceFiles = scanWorkspaceFiles(workspaceRoot, 40);

        const combined = [...screenshots, ...workspaceFiles].filter((item) =>
          filter === "all" ? true : item.type === filter
        );
        return {
          ok: true,
          action: "list",
          filter,
          workspaceRoot,
          count: combined.length,
          items: combined,
        };
      }

      return { ok: false, error: `unknown library_manage action: ${action}` };
    }

    case "vault_manage": {
      const action = String(args.action || "").trim();
      const items = Array.isArray(store?.readVault?.())
        ? [...store.readVault()]
        : [];

      const VALID_KINDS = new Set<VaultItemKind>([
        "api_key",
        "token",
        "login",
        "ssh_key",
        "env_secret",
        "contact",
        "note",
      ]);

      const deriveEnvVarFromTitle = (titleStr: string): string | undefined => {
        const cleaned = titleStr
          .trim()
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .replace(/^[0-9]+/, "");
        if (!cleaned) return undefined;
        const check = validateEnvVarName(cleaned);
        return check.ok ? check.name : undefined;
      };

      const parseOptionalEnvVarName = (
        rawArg: unknown
      ): { ok: true; value?: string } | { ok: false; error: string } => {
        if (rawArg === undefined || rawArg === null) return { ok: true, value: undefined };
        if (typeof rawArg !== "string") {
          return { ok: false, error: "env_var_name must be a string" };
        }
        const trimmed = rawArg.trim();
        if (!trimmed) return { ok: true, value: "" };
        const check = validateEnvVarName(trimmed);
        if (!check.ok) return { ok: false, error: check.error };
        return { ok: true, value: check.name };
      };

      const sanitizeExtraFields = (
        raw: unknown
      ): { ok: true; fields?: Record<string, string> } | { ok: false; error: string } => {
        if (raw === undefined || raw === null) return { ok: true, fields: undefined };
        if (typeof raw !== "object" || Array.isArray(raw)) {
          return { ok: false, error: "extra_fields must be a key-value object of strings" };
        }
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          const key = String(k || "").trim();
          if (!key) continue;
          if (typeof v !== "string") {
            return { ok: false, error: `extra_fields["${key}"] must be a string` };
          }
          if (v.length > 0) clean[key] = v;
        }
        return {
          ok: true,
          fields: Object.keys(clean).length > 0 ? clean : undefined,
        };
      };

      const slimVaultItem = (v: any) => {
        const normalized = normalizeVaultItem(v) || v || {};
        const primarySecret =
          typeof normalized.secretValue === "string" && normalized.secretValue.length > 0
            ? normalized.secretValue
            : typeof normalized.password === "string" && normalized.password.length > 0
              ? normalized.password
              : "";
        const extraFieldKeys =
          normalized.extraFields && typeof normalized.extraFields === "object"
            ? Object.keys(normalized.extraFields).filter(
                (k) =>
                  typeof normalized.extraFields[k] === "string" &&
                  normalized.extraFields[k].length > 0
              )
            : [];
        const hasPassword = primarySecret.length > 0;
        const hasSecret = hasPassword || extraFieldKeys.length > 0;
        const itemId = normalized.id || v?.id;
        return {
          id: itemId,
          kind: normalized.kind || "contact",
          category: normalized.category || "contact",
          status: normalized.status || "active",
          ...(normalized.origin ? { origin: normalized.origin } : {}),
          ...(normalized.envVarName ? { envVarName: normalized.envVarName } : {}),
          title: normalized.title || "",
          subtitle: normalized.subtitle || "",
          notes: normalized.notes || "",
          hasPassword,
          hasSecret,
          ...(extraFieldKeys.length > 0 ? { extraFieldKeys } : {}),
          ...(itemId ? { vault_ref: `{{vault:${itemId}}}` } : {}),
        };
      };

      const findVaultIdx = (selector: string) => {
        const needle = String(selector || "").trim().toLowerCase();
        if (!needle) return -1;
        const exactId = items.findIndex((v) => String(v.id || "").toLowerCase() === needle);
        if (exactId >= 0) return exactId;
        const exactTitle = items.findIndex(
          (v) => String(v.title || "").trim().toLowerCase() === needle
        );
        if (exactTitle >= 0) return exactTitle;
        return items.findIndex((v) => {
          const hay = `${v.title || ""} ${v.subtitle || ""} ${v.notes || ""} ${v.envVarName || ""}`.toLowerCase();
          return hay.includes(needle);
        });
      };

      const persistVault = (nextItems: any[]) => {
        store?.writeVault?.(nextItems);
        broadcastGlobal?.({ type: "vault_updated" });
      };

      if (action === "list") {
        return {
          ok: true,
          action: "list",
          count: items.length,
          items: items.map(slimVaultItem),
        };
      }

      if (action === "get_secret") {
        const selector = args.item || args.title || args.subtitle || "";
        const idx = findVaultIdx(selector);
        if (idx < 0) {
          return {
            ok: false,
            error: selector
              ? `未找到匹配的保险箱条目「${selector}」`
              : "请通过 item 指定要读取密码句柄的保险箱条目（ID、标题或账号）",
          };
        }
        const entry = items[idx];
        const primarySecret =
          typeof entry.secretValue === "string" && entry.secretValue.length > 0
            ? entry.secretValue
            : typeof entry.password === "string" && entry.password.length > 0
              ? entry.password
              : "";
        if (!primarySecret) {
          return {
            ok: false,
            error: `保险箱条目「${entry.title || entry.id}」未保存密码；如需用户输入请调用 request_credential`,
            item: slimVaultItem(entry),
          };
        }
        const secretRef = registerEphemeralSecret(primarySecret);
        const vaultRef = `{{vault:${entry.id}}}`;
        return {
          ok: true,
          action: "get_secret",
          item: slimVaultItem(entry),
          secret_ref: secretRef,
          vault_ref: vaultRef,
          usage_hint:
            "Use `vault_ref` (`{{vault:...}}`) in `run_shell`/`host_run_shell` (`secret_refs`) or pass `secret_ref` / `vault_ref` directly as the `text` argument of `browser_type` or OS-level `type_text` ONLY. Never pass handles to unsupported tools, URLs, or echo secrets.",
        };
      }

      if (action === "capture_secret") {
        const rawSecretArg =
          args.secret_value !== undefined
            ? args.secret_value
            : args.secretValue !== undefined
              ? args.secretValue
              : args.password;
        if (rawSecretArg !== undefined && rawSecretArg !== null && typeof rawSecretArg !== "string") {
          return { ok: false, error: "secret_value must be a string" };
        }
        const rawSecret = typeof rawSecretArg === "string" ? rawSecretArg : "";
        const hasPrimarySecret = rawSecret.trim().length > 0;

        const extraRes = sanitizeExtraFields(
          args.extra_fields !== undefined ? args.extra_fields : args.extraFields
        );
        if (!extraRes.ok) {
          return { ok: false, error: extraRes.error };
        }
        const extraFields = extraRes.fields;

        if (!hasPrimarySecret && !extraFields) {
          return {
            ok: false,
            error: "capture_secret requires a non-empty secret_value or extra_fields",
          };
        }

        const envRes = parseOptionalEnvVarName(
          args.env_var_name !== undefined ? args.env_var_name : args.envVarName
        );
        if (!envRes.ok) {
          return { ok: false, error: envRes.error };
        }

        const rawKind = typeof args.kind === "string" ? args.kind.trim() : "";
        const kind: VaultItemKind = VALID_KINDS.has(rawKind as VaultItemKind)
          ? (rawKind as VaultItemKind)
          : hasPrimarySecret && rawSecret.trim().startsWith("-----BEGIN ")
            ? "ssh_key"
            : "api_key";
        const status: VaultItemStatus = args.status === "active" ? "active" : "staging";
        const rawTitle = typeof args.title === "string" ? args.title.trim() : "";
        const rawSubtitle = typeof args.subtitle === "string" ? args.subtitle.trim() : "";
        const rawNotes = typeof args.notes === "string" ? args.notes.trim() : "";
        const stagingCount = items.filter((v) => v?.status === "staging").length;
        const effectiveTitle = rawTitle || `临时密钥 #${stagingCount + 1}`;
        const effectiveEnvVarName =
          envRes.value && envRes.value.length > 0
            ? envRes.value
            : envRes.value === ""
              ? undefined
              : deriveEnvVarFromTitle(rawTitle);

        const id = `sec_${crypto.randomBytes(6).toString("hex")}`;
        const now = new Date().toISOString();
        const created = normalizeVaultItem({
          id,
          kind,
          status,
          origin: "chat_auto_capture",
          sourceSessionId: senderSessionId || senderBot?.id || undefined,
          title: effectiveTitle,
          subtitle: rawSubtitle,
          ...(effectiveEnvVarName ? { envVarName: effectiveEnvVarName } : {}),
          notes: rawNotes,
          ...(hasPrimarySecret ? { secretValue: rawSecret, password: rawSecret } : {}),
          ...(extraFields ? { extraFields } : {}),
          createdAt: now,
          updatedAt: now,
        })!;

        items.unshift(created);
        persistVault(items);

        const vaultRef = `{{vault:${created.id}}}`;
        const secretsToRedact: Array<{ value: string; replacement: string }> = [];
        const seenValues = new Set<string>();
        const pushSecretRedact = (val: string, replacement: string) => {
          if (!val || seenValues.has(val)) return;
          seenValues.add(val);
          secretsToRedact.push({ value: val, replacement });
        };
        if (hasPrimarySecret) {
          pushSecretRedact(rawSecret, vaultRef);
          const trimmed = rawSecret.trim();
          if (trimmed && trimmed !== rawSecret) {
            pushSecretRedact(trimmed, vaultRef);
          }
        }
        if (extraFields) {
          for (const [k, v] of Object.entries(extraFields)) {
            pushSecretRedact(v, `{{vault:${created.id}.${k}}}`);
          }
        }
        secretsToRedact.sort((a, b) => b.value.length - a.value.length);

        if (typeof onSecretCaptured === "function") {
          await onSecretCaptured({
            vaultItem: slimVaultItem(created),
            vaultRef,
            secretsToRedact,
            sessionId: senderSessionId,
          });
        }

        return {
          ok: true,
          action: "capture_secret",
          id: created.id,
          kind: created.kind,
          status: created.status,
          title: created.title,
          ...(created.envVarName ? { envVarName: created.envVarName } : {}),
          vault_ref: vaultRef,
          item: slimVaultItem(created),
          usage_hint:
            "Secret encrypted & staged in Vault and redacted from session history. Pass `vault_ref` (`{{vault:...}}`) to `run_shell`/`host_run_shell` (`secret_refs`) or `browser_type`/`type_text`, and call `vault_manage(action: 'promote', item)` when promoting to active.",
        };
      }

      if (action === "promote") {
        const selector = args.item || args.title || args.subtitle || "";
        const idx = findVaultIdx(selector);
        if (idx < 0) {
          return {
            ok: false,
            error: selector
              ? `未找到匹配的保险箱条目「${selector}」`
              : "请通过 item 指定要转正的保险箱条目（ID、标题或账号）",
          };
        }
        const envRes = parseOptionalEnvVarName(
          args.env_var_name !== undefined ? args.env_var_name : args.envVarName
        );
        if (!envRes.ok) {
          return { ok: false, error: envRes.error };
        }
        const prev = items[idx];
        const rawKind = typeof args.kind === "string" ? args.kind.trim() : "";
        const nextKind: VaultItemKind | undefined = VALID_KINDS.has(rawKind as VaultItemKind)
          ? (rawKind as VaultItemKind)
          : prev.kind;
        const nextTitle =
          typeof args.title === "string" && args.title.trim() ? args.title.trim() : prev.title;
        const nextSubtitle =
          args.subtitle !== undefined ? String(args.subtitle || "").trim() : prev.subtitle;
        const nextNotes =
          args.notes !== undefined ? String(args.notes || "").trim() : prev.notes;
        const nextEnvVarName =
          envRes.value === undefined
            ? prev.envVarName
            : envRes.value === ""
              ? undefined
              : envRes.value;

        const updated = normalizeVaultItem({
          ...prev,
          kind: nextKind,
          status: "active",
          title: nextTitle,
          subtitle: nextSubtitle,
          notes: nextNotes,
          envVarName: nextEnvVarName,
          updatedAt: new Date().toISOString(),
        })!;
        items[idx] = updated;
        persistVault(items);
        return {
          ok: true,
          action: "promote",
          id: updated.id,
          kind: updated.kind,
          status: "active",
          ...(updated.envVarName ? { envVarName: updated.envVarName } : {}),
          vault_ref: `{{vault:${updated.id}}}`,
          item: slimVaultItem(updated),
        };
      }

      if (action === "save") {
        const rawTitle = String(args.title || "").trim();
        const rawSubtitle = String(args.subtitle || "").trim();
        const rawNotes = String(args.notes || "").trim();
        if (!rawTitle && !rawSubtitle && !args.item) {
          return {
            ok: false,
            error: "save 需要提供 title（名称）或 subtitle（邮箱/账号标识）",
          };
        }
        const envRes = parseOptionalEnvVarName(
          args.env_var_name !== undefined ? args.env_var_name : args.envVarName
        );
        if (!envRes.ok) {
          return { ok: false, error: envRes.error };
        }
        const extraRes = sanitizeExtraFields(
          args.extra_fields !== undefined ? args.extra_fields : args.extraFields
        );
        if (!extraRes.ok) {
          return { ok: false, error: extraRes.error };
        }
        const rawSecretArg =
          args.secret_value !== undefined
            ? args.secret_value
            : args.secretValue !== undefined
              ? args.secretValue
              : args.password;
        if (rawSecretArg !== undefined && rawSecretArg !== null && typeof rawSecretArg !== "string") {
          return { ok: false, error: "secret_value must be a string" };
        }
        const rawKind = typeof args.kind === "string" ? args.kind.trim() : "";
        const validKind = VALID_KINDS.has(rawKind as VaultItemKind)
          ? (rawKind as VaultItemKind)
          : undefined;
        const category = ["contact", "account", "credential", "login", "note"].includes(
          args.category
        )
          ? args.category
          : "contact";
        const hitIdx = args.item
          ? findVaultIdx(args.item)
          : items.findIndex(
              (v) =>
                (rawTitle &&
                  String(v.title || "").trim().toLowerCase() === rawTitle.toLowerCase()) ||
                (rawSubtitle &&
                  String(v.subtitle || "").trim().toLowerCase() === rawSubtitle.toLowerCase())
            );

        let saved;
        let created = false;
        const now = new Date().toISOString();
        if (hitIdx >= 0) {
          const prev = items[hitIdx];
          const nextEnvVarName =
            envRes.value === undefined
              ? prev.envVarName
              : envRes.value === ""
                ? undefined
                : envRes.value;
          saved = normalizeVaultItem({
            ...prev,
            ...(validKind ? { kind: validKind } : {}),
            ...(args.status === "staging" || args.status === "active"
              ? { status: args.status }
              : {}),
            category: args.category ? category : prev.category || "contact",
            title: rawTitle || prev.title,
            subtitle: rawSubtitle || prev.subtitle || "",
            notes: args.notes !== undefined ? rawNotes : prev.notes || "",
            envVarName: nextEnvVarName,
            ...(typeof rawSecretArg === "string" && rawSecretArg.length > 0
              ? { secretValue: rawSecretArg, password: rawSecretArg }
              : {}),
            ...(extraRes.fields
              ? { extraFields: { ...(prev.extraFields || {}), ...extraRes.fields } }
              : {}),
            updatedAt: now,
          })!;
          items[hitIdx] = saved;
        } else {
          if (!rawTitle && !rawSubtitle) {
            return {
              ok: false,
              error: "save 需要提供 title（名称）或 subtitle（邮箱/账号标识）",
            };
          }
          created = true;
          saved = normalizeVaultItem({
            id: `v-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            ...(validKind ? { kind: validKind } : {}),
            status: args.status === "staging" ? "staging" : "active",
            category,
            title: rawTitle || rawSubtitle,
            subtitle: rawSubtitle,
            notes: rawNotes,
            ...(envRes.value ? { envVarName: envRes.value } : {}),
            ...(typeof rawSecretArg === "string" && rawSecretArg.length > 0
              ? { secretValue: rawSecretArg, password: rawSecretArg }
              : {}),
            ...(extraRes.fields ? { extraFields: extraRes.fields } : {}),
            createdAt: now,
            updatedAt: now,
          })!;
          items.unshift(saved);
        }
        persistVault(items);

        const vaultRef = `{{vault:${saved.id}}}`;
        const rawSecret = typeof rawSecretArg === "string" ? rawSecretArg : "";
        const hasPrimarySecret = rawSecret.length > 0;
        if (hasPrimarySecret || extraRes.fields) {
          const secretsToRedact: Array<{ value: string; replacement: string }> = [];
          const seenValues = new Set<string>();
          const pushSecretRedact = (val: string, replacement: string) => {
            if (!val || seenValues.has(val)) return;
            seenValues.add(val);
            secretsToRedact.push({ value: val, replacement });
          };
          if (hasPrimarySecret) {
            pushSecretRedact(rawSecret, vaultRef);
            const trimmed = rawSecret.trim();
            if (trimmed && trimmed !== rawSecret) {
              pushSecretRedact(trimmed, vaultRef);
            }
          }
          if (extraRes.fields) {
            for (const [k, v] of Object.entries(extraRes.fields)) {
              pushSecretRedact(v, `{{vault:${saved.id}.${k}}}`);
            }
          }
          secretsToRedact.sort((a, b) => b.value.length - a.value.length);
          if (secretsToRedact.length > 0 && typeof onSecretCaptured === "function") {
            await onSecretCaptured({
              vaultItem: slimVaultItem(saved),
              vaultRef,
              secretsToRedact,
              sessionId: senderSessionId,
            });
          }
        }

        return {
          ok: true,
          action: "save",
          created,
          vault_ref: vaultRef,
          item: slimVaultItem(saved),
          totalCount: items.length,
        };
      }

      if (action === "remove") {
        const selector = args.item || args.title || args.subtitle || "";
        const idx = findVaultIdx(selector);
        if (idx < 0) {
          return {
            ok: false,
            error: selector
              ? `未找到匹配的保险箱条目「${selector}」`
              : "请通过 item 指定要删除的条目（ID、标题或邮箱）",
          };
        }
        const [removed] = items.splice(idx, 1);
        persistVault(items);
        return {
          ok: true,
          action: "remove",
          removed: slimVaultItem(removed),
          totalCount: items.length,
        };
      }

      return { ok: false, error: `unknown vault_manage action: ${action}` };
    }

    case "system_diagnostics": {
      const action = String(args.action || "status").trim();
      const executor = ctx.executor || null;
      const mcpManager = ctx.mcpManager || null;
      const updateBotComputerFn = ctx.updateBotComputerFn || updateBotComputer;

      if (action === "reconnect_mcp") {
        const serverId = String(args.server_id || "kimi-cu").trim() || "kimi-cu";
        if (!mcpManager || typeof mcpManager.reconnectServer !== "function") {
          return { ok: false, error: "MCP manager is not configured" };
        }
        const st = await mcpManager.reconnectServer(serverId);
        return {
          ok: Boolean(st?.connected),
          action: "reconnect_mcp",
          server: st,
        };
      }

      if (action === "update_bot_computer") {
        const callerIsAdmin = Boolean(
          senderBot?.isAdmin || (senderSessionId && store?.getSession?.(senderSessionId)?.isAdmin)
        );
        if (!callerIsAdmin) {
          return {
            ok: false,
            action: "update_bot_computer",
            error: "权限不足：仅管理员 Bot 有权初始化或更新 Bot 电脑环境。",
          };
        }
        try {
          const upd = await updateBotComputerFn({
            executor,
            executorToken: config?.executorToken || "",
          });
          broadcastGlobal?.({
            type: "computer_status_updated",
            state: "ready",
            online: true,
          });
          return {
            ok: true,
            action: "update_bot_computer",
            ...upd,
          };
        } catch (err: any) {
          return {
            ok: false,
            action: "update_bot_computer",
            error: err?.message || String(err),
          };
        }
      }

      if (action === "status") {
        const startMs = Date.now();
        let botComputerOnline = true;
        let botComputerError = "";
        if (executor?.health) {
          try {
            await executor.health();
            botComputerOnline = true;
          } catch (err: any) {
            botComputerOnline = false;
            botComputerError = err?.message || "unreachable";
          }
        }
        const botComputerLatencyMs = Date.now() - startMs;

        const settings = store?.readSettings?.() || {};
        const hostExecutionMode =
          settings?.hostComputer?.executionMode || config.hostExecutionMode || "always";
        const installedSkills = getInstalledSkillIds(store);
        let mcpStatus: any = null;
        if (mcpManager && typeof mcpManager.getServerStatus === "function") {
          try {
            mcpStatus = await mcpManager.getServerStatus("kimi-cu", {
              connect: installedSkills.includes("kimi-cu"),
            });
          } catch (err: any) {
            mcpStatus = {
              serverId: "kimi-cu",
              connected: false,
              error: err?.message || String(err),
            };
          }
        }

        const selfId = senderBot?.id || senderSessionId;
        const sessionObj = selfId ? store?.getSession?.(selfId) : null;
        const usageSummary = sessionObj
          ? buildSessionCostSummary(sessionObj, {
              readEvents: () => store?.readEvents?.(selfId) || [],
              defaultModel: config.defaultModel || "gemini-4-argon",
            })
          : null;

        const channels = summarizeChannelStatusForBot(
          typeof getChannelStatus === "function" ? getChannelStatus() : null
        );
        const relay =
          typeof ctx.getRelayStatus === "function" ? ctx.getRelayStatus() : null;

        return {
          ok: true,
          action: "status",
          runtimeInfo: {
            dataDir: store?.dataDir || config?.dataDir || "",
            logDir:
              process.env.TWINKLEBOT_LOG_DIR ||
              (store?.dataDir ? path.join(store.dataDir, "logs") : ""),
            coreBuild: process.env.TWINKLEBOT_CORE_BUILD || config?.coreBuild || "",
            webBuild: process.env.TWINKLEBOT_WEB_BUILD || config?.webBuild || "",
            appVersion: config?.appVersion || "",
          },
          botComputer: {
            online: botComputerOnline,
            latencyMs: botComputerLatencyMs,
            screen: config.screen || { width: 1440, height: 900 },
            ...(botComputerError ? { error: botComputerError } : {}),
          },
          hostComputer: {
            hostname: os.hostname(),
            platform: `${process.platform}/${process.arch}`,
            release: os.release(),
            executionMode: hostExecutionMode,
          },
          kimiCuSkill: {
            addedInSkillsStore: installedSkills.includes("kimi-cu"),
            ...(mcpStatus ? { mcpStatus } : {}),
          },
          channels,
          ...(relay ? { relay } : {}),
          sessionUsage: usageSummary,
        };
      }

      return { ok: false, error: `unknown system_diagnostics action: ${action}` };
    }

    case "computer_provision": {
      const action = String(args.action || "probe").trim();
      const deployEnv = config?.deployEnv || "local";
      const callerIsAdmin = Boolean(
        senderBot?.isAdmin || (senderSessionId && store?.getSession?.(senderSessionId)?.isAdmin)
      );

      if (action === "probe" || action === "verify") {
        const probed = await probeComputerFn({
          deployEnv,
          executor,
          store,
        });
        return { ok: true, action, ...probed };
      }

      if (action === "install") {
        if (deployEnv === "local" && !callerIsAdmin) {
          return {
            ok: false,
            action,
            error: "权限不足：仅管理员 Bot 有权初始化或创建 Bot 电脑环境。",
          };
        }
        const res = await provisionComputerFn({
          deployEnv,
          store,
          executor,
          executorToken: config?.executorToken || "",
          onProgress: (msg: string) => {
            broadcastGlobal?.({
              type: "computer_status_updated",
              state: "creating",
              detail: msg,
            });
          },
        });
        broadcastGlobal?.({
          type: "computer_status_updated",
          state: res.state,
          online: Boolean(res.online),
          provider: res.provider,
          detail: res.detail || res.error || "",
        });
        return res;
      }

      return { ok: false, error: `unknown computer_provision action: ${action}` };
    }

    case "account_manage": {
      const action = String(args.action || "list").trim();
      const callerIsAdmin = Boolean(
        senderBot?.isAdmin || (senderSessionId && store?.getSession?.(senderSessionId)?.isAdmin)
      );
      const accountActions =
        ctx.accountActions ||
        createAccountDirectoryActions({
          store,
          fetchImpl: fetchImpl || globalThis.fetch,
          broadcastEvent: broadcastGlobal,
        });

      if (action === "list") {
        const accounts = accountActions.list({ includeSecrets: false });
        return {
          ok: true,
          action: "list",
          accounts,
          note: "仅返回脱敏账号列表；切换当前账号需由用户在界面手动操作。",
        };
      }

      if (!callerIsAdmin) {
        return {
          ok: false,
          action,
          error: "权限不足：仅管理员 Bot 有权配置、测试或移除云端/本地远程账号。",
        };
      }

      if (action === "test") {
        const res = await accountActions.testAccount(
          String(args.account_id || args.name || args.base_url || "").trim()
        );
        return { action: "test", ...res };
      }

      if (action === "remove") {
        if (userMeta?.channelMeta) {
          return {
            ok: false,
            action: "remove",
            error: "出于安全限制，删除远程账号仅允许在 TwinkleBot App 内由主人直接操作。",
          };
        }
        const res = accountActions.remove(
          String(args.account_id || args.name || args.base_url || "").trim()
        );
        return { action: "remove", ...res };
      }

      if (action === "upsert") {
        const res = await accountActions.upsert({
          id: args.account_id,
          name: args.name,
          baseUrl: args.base_url,
          authToken: args.auth_token,
          inviteUri: args.invite_uri,
          preferredRoute: args.preferred_route,
          probe: args.probe !== false,
        });
        if (!res.ok) return { action: "upsert", ...res };
        return {
          action: "upsert",
          ...res,
          manualSwitchOnly: true,
          note: `已配置账号「${res.account?.name || ""}」。不会自动切换工作区，请用户手动在左下角账号菜单或手机账号面板点击切换。`,
        };
      }

      return { ok: false, error: `unknown account_manage action: ${action}` };
    }

    case "self_update": {
      const action = String(args.action || "check").trim();
      const callerIsAdmin = Boolean(
        senderBot?.isAdmin || (senderSessionId && store?.getSession?.(senderSessionId)?.isAdmin)
      );
      const rootDir = resolveProjectRoot(path.dirname(fileURLToPath(import.meta.url)));
      const selfUpdate =
        ctx.selfUpdateActions ||
        createSelfUpdateActions({
          projectRoot: rootDir,
          publicDir: path.join(rootDir, "public"),
          appVersion: String(config?.appVersion || "1.0.0"),
          fetchImpl: fetchImpl || globalThis.fetch,
        });

      if (action === "status") {
        return await selfUpdate.status();
      }
      if (action === "check") {
        return await selfUpdate.check({ force: args.force !== false });
      }
      if (action === "apply") {
        if (!callerIsAdmin) {
          return {
            ok: false,
            action: "apply",
            error: "权限不足：仅管理员 Bot 有权执行自我更新（apply）。",
          };
        }
        return await selfUpdate.apply({ force: Boolean(args.force) });
      }
      if (action === "rollback") {
        if (!callerIsAdmin) {
          return {
            ok: false,
            action: "rollback",
            error: "权限不足：仅管理员 Bot 有权执行版本回滚（rollback）。",
          };
        }
        const rbMode = args.rollback_mode === "builtin" ? "builtin" : "previous";
        return await selfUpdate.rollback({
          mode: rbMode,
          reason: typeof args.reason === "string" ? args.reason : undefined,
        });
      }
      return { ok: false, error: `unknown self_update action: ${action}` };
    }

    case "app_knowledge": {
      const action = String(args.action || "list").trim();
      if (action === "list") {
        return {
          ok: true,
          action: "list",
          topics: listKnowledgeTopics(),
        };
      }
      if (action === "search") {
        const res = searchKnowledge(String(args.query || ""), {
          limit: typeof args.limit === "number" ? args.limit : 3,
        });
        return {
          action: "search",
          ...res,
        };
      }
      if (action === "read") {
        const res = readKnowledgeTopic(String(args.topic || ""), {
          section: typeof args.section === "string" ? args.section : undefined,
        });
        return {
          action: "read",
          ...res,
        };
      }
      return { ok: false, error: `unknown app_knowledge action: ${action}` };
    }

    default:
      return UNHANDLED_BOT_TOOL;
  }
}
