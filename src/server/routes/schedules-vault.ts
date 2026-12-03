import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import type { ServerContext } from "../context.js";
import type { VaultItemKind, VaultItemOrigin, VaultItemStatus } from "../../shared/entities.js";
import { normalizeVaultItem, stripVaultItemSecret } from "../../store/index.js";
import { validateEnvVarName } from "../../agent/secret-resolver.js";
import {
  DEFAULT_POLICY,
  DEFAULT_PRIVATE_SKILLS,
  FALLBACK_HTML,
  MIME_TYPES,
  SCREENSHOT_FILE_REGEX,
  UUID_REGEX,
  VALID_HOST_EXEC_MODES,
  VALID_PROFILE_COLORS,
  isInsideAllowedRoots,
  parseJsonBody,
  scanWorkspaceFiles,
  sendJson,
} from "../http-utils.js";
import { computeInitialNextRun, rescheduledOnceLabel } from "../../agent/scheduler.js";
import { optimizeScheduleContrastive } from "../../agent/schedule-optimizer.js";
import { describeCronExpression, resolveScheduleCronConfig } from "../../shared/cron.js";

const VALID_VAULT_KINDS = new Set<VaultItemKind>([
  "api_key",
  "token",
  "login",
  "ssh_key",
  "env_secret",
  "contact",
  "note",
]);

const VALID_VAULT_ORIGINS = new Set<VaultItemOrigin>([
  "manual",
  "composer_inline",
  "chat_auto_capture",
  "credential_card",
]);

function broadcastVaultUpdated(ctx: ServerContext) {
  if (typeof ctx.broadcastEvent === "function") {
    ctx.broadcastEvent({ type: "vault_updated" });
  } else {
    ctx.runner?.broadcastGlobal?.({ type: "vault_updated" });
  }
}

function sanitizeExtraFieldsInput(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || "").trim();
    if (key && typeof v === "string" && v.length > 0) {
      entries.push([key, v]);
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function deriveEnvVarNameFromTitle(title: string): string | undefined {
  const ascii = title
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase()
    .slice(0, 64);
  if (!ascii) return undefined;
  const check = validateEnvVarName(ascii);
  return check.ok ? check.name : undefined;
}

export async function handleSchedulesVaultRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  pathname: string,
  method: string,
  ctx: ServerContext
): Promise<boolean> {
        if (method === "GET" && pathname === "/api/mcp/status") {
          const serverId = url.searchParams.get("server") || "kimi-cu";
          const connect = url.searchParams.get("connect") !== "false";
          const st = await ctx.activeMcpManager.getServerStatus(serverId, { connect });
          return sendJson(res, 200, st);
        }

        // POST /api/mcp/reconnect
        if (method === "POST" && pathname === "/api/mcp/reconnect") {
          let body: Record<string, any> = {};
          try {
            body = await parseJsonBody(req);
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }
          const serverId = String(body?.serverId || "kimi-cu").trim() || "kimi-cu";
          const st = await ctx.activeMcpManager.reconnectServer(serverId);
          return sendJson(res, 200, st);
        }



        // GET / POST / PATCH / DELETE /api/schedules
        if (pathname === "/api/schedules") {
          if (method === "GET") {
            return sendJson(res, 200, {
              schedules: ctx.store?.readSchedules?.() || [],
            });
          }
          if (method === "POST") {
            let body;
            try {
              body = await parseJsonBody(req);
            } catch {
              return sendJson(res, 400, { error: "invalid json" });
            }
            if (!body?.sessionId || !body?.title || !body?.prompt) {
              return sendJson(res, 400, {
                error: "sessionId, title, and prompt are required",
              });
            }
            const list = ctx.store?.readSchedules?.() || [];
            const rawCron = typeof body.cron === "string" ? body.cron.trim() : "";
            const repeat = body.repeat || (rawCron ? "cron" : "daily");
            const resolvedCron = resolveScheduleCronConfig({
              repeat,
              rawCron,
              scheduleLabel: body.scheduleLabel,
              time: body.time,
            });
            if (!resolvedCron.ok) {
              return sendJson(res, 400, { error: resolvedCron.error });
            }
            const normalizedCron = resolvedCron.cron;
            const scheduleLabel =
              String(body.scheduleLabel || "").trim() ||
              (normalizedCron
                ? describeCronExpression(normalizedCron)
                : repeat === "once"
                  ? "单次执行"
                  : "每天 10:00");
            const item = {
              id: crypto.randomUUID(),
              sessionId: body.sessionId,
              title: String(body.title).trim(),
              scheduleLabel,
              repeat,
              ...(normalizedCron ? { cron: normalizedCron } : {}),
              prompt: String(body.prompt).trim(),
              nextRunAt:
                body.nextRunAt ||
                computeInitialNextRun({
                  repeat,
                  scheduleLabel,
                  time: body.time,
                  delayMinutes: body.delayMinutes,
                  cron: normalizedCron,
                }),
              enabled: body.enabled !== false,
              createdAt: new Date().toISOString(),
            };
            list.unshift(item);
            ctx.store?.writeSchedules?.(list);
            ctx.runner?.broadcastGlobal?.({
              type: "schedules_updated",
              sessionId: item.sessionId,
            });
            return sendJson(res, 201, item);
          }
        }

        const scheduleIdMatch = pathname.match(/^\/api\/schedules\/([^/]+)$/);
        if (scheduleIdMatch) {
          const sid = scheduleIdMatch[1];
          const list = ctx.store?.readSchedules?.() || [];
          const idx = list.findIndex((x: any) => x.id === sid);
          if (idx === -1) {
            return sendJson(res, 404, { error: "schedule not found" });
          }
          if (method === "PATCH") {
            let body;
            try {
              body = await parseJsonBody(req);
            } catch {
              return sendJson(res, 400, { error: "invalid json" });
            }
            const prev = list[idx];
            const nextRepeat = String(
              body?.repeat !== undefined ? body.repeat : body?.cron ? "cron" : prev.repeat || "daily"
            ).trim();
            const prevNextMs = prev.nextRunAt ? Date.parse(prev.nextRunAt) : NaN;
            const enablingStale =
              body?.enabled === true &&
              prev.enabled === false &&
              (Number.isNaN(prevNextMs) || prevNextMs <= Date.now());
            const timingChanged =
              body?.repeat !== undefined ||
              body?.cron !== undefined ||
              body?.scheduleLabel !== undefined ||
              body?.time !== undefined ||
              body?.delayMinutes !== undefined ||
              enablingStale;
            const resolvedCron = resolveScheduleCronConfig({
              repeat: nextRepeat,
              rawCron: body?.cron,
              fallbackCron: prev.cron,
              scheduleLabel:
                body?.scheduleLabel !== undefined ? body.scheduleLabel : prev.scheduleLabel,
              time: body?.time,
              preserveFallbackPreset: !timingChanged && nextRepeat === (prev.repeat || "daily"),
            });
            if (!resolvedCron.ok) {
              return sendJson(res, 400, { error: resolvedCron.error });
            }
            const normalizedCron = resolvedCron.cron;
            const nextLabel =
              body?.scheduleLabel !== undefined
                ? String(body.scheduleLabel).trim() ||
                  (normalizedCron
                    ? describeCronExpression(normalizedCron)
                    : prev.scheduleLabel || "每天 10:00")
                : nextRepeat === "cron" &&
                    (body?.cron !== undefined || prev.repeat !== "cron") &&
                    (!prev.scheduleLabel || prev.scheduleLabel === "每天 10:00")
                  ? describeCronExpression(normalizedCron)
                  : prev.scheduleLabel;
            const nextRunAt =
              body?.nextRunAt !== undefined
                ? body.nextRunAt
                : timingChanged
                  ? computeInitialNextRun({
                      repeat: nextRepeat,
                      scheduleLabel: nextLabel,
                      time: body?.time,
                      delayMinutes: body?.delayMinutes,
                      cron: normalizedCron,
                    })
                  : prev.nextRunAt;

            const updated: Record<string, any> = {
              ...prev,
              ...body,
              id: sid,
              repeat: nextRepeat,
              scheduleLabel: nextRepeat === "once" && body?.scheduleLabel === undefined &&
                (body?.nextRunAt || timingChanged)
                ? rescheduledOnceLabel(nextLabel, body?.nextRunAt || body?.time || nextRunAt)
                : nextLabel,
              nextRunAt,
            };
            if (normalizedCron) {
              updated.cron = normalizedCron;
            } else {
              delete updated.cron;
            }
            list[idx] = updated;
            ctx.store?.writeSchedules?.(list);
            ctx.runner?.broadcastGlobal?.({
              type: "schedules_updated",
              sessionId: list[idx].sessionId,
            });
            return sendJson(res, 200, list[idx]);
          }
          if (method === "DELETE") {
            const removed = list[idx];
            list.splice(idx, 1);
            ctx.store?.writeSchedules?.(list);
            ctx.runner?.broadcastGlobal?.({
              type: "schedules_updated",
              sessionId: removed?.sessionId,
            });
            return sendJson(res, 200, { ok: true });
          }
        }

        // POST /api/schedules/:id/optimize · POST /api/schedules/:id/apply-optimization (Phase H4-B)
        const scheduleOptimizeMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/optimize$/);
        if (method === "POST" && scheduleOptimizeMatch) {
          const sid = decodeURIComponent(scheduleOptimizeMatch[1]);
          const list = ctx.store?.readSchedules?.() || [];
          const schedule = list.find((x: any) => x && x.id === sid);
          if (!schedule) {
            return sendJson(res, 404, { error: "schedule not found" });
          }
          let body: any = {};
          try {
            body = await parseJsonBody(req);
          } catch {
            // allow empty POST body
          }
          const settings = ctx.store?.readSettings?.() || {};
          const botSession = schedule.sessionId
            ? ctx.store?.getSession?.(schedule.sessionId)
            : null;
          const optRes = await optimizeScheduleContrastive({
            schedule,
            botSession,
            store: ctx.store,
            model: ctx.model,
            executor: ctx.executor,
            config: {
              ...(ctx.finalConfig || {}),
              routing: settings.routing || ctx.finalConfig?.routing,
            },
            mode: body?.mode === "deterministic" ? "deterministic" : "llm",
          });
          if (!optRes.ok) {
            return sendJson(res, optRes.statusCode || 400, { error: optRes.error });
          }
          return sendJson(res, 200, optRes);
        }

        const scheduleApplyOptMatch = pathname.match(
          /^\/api\/schedules\/([^/]+)\/apply-optimization$/
        );
        if (method === "POST" && scheduleApplyOptMatch) {
          const sid = decodeURIComponent(scheduleApplyOptMatch[1]);
          const list = ctx.store?.readSchedules?.() || [];
          const idx = list.findIndex((x: any) => x && x.id === sid);
          if (idx === -1) {
            return sendJson(res, 404, { error: "schedule not found" });
          }
          let body: any;
          try {
            body = await parseJsonBody(req);
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }
          const nextPrompt = String(body?.optimizedPrompt || "").trim();
          if (!nextPrompt) {
            return sendJson(res, 400, { error: "optimizedPrompt is required" });
          }
          const updated = {
            ...list[idx],
            prompt: nextPrompt,
            lastOptimizedAt: new Date().toISOString(),
          };
          list[idx] = updated;
          ctx.store?.writeSchedules?.(list);
          ctx.runner?.broadcastGlobal?.({
            type: "schedules_updated",
            sessionId: updated.sessionId,
          });

          let savedSkill: any = null;
          if (body?.saveAsSkill && body?.draftSkill && ctx.store?.saveCustomSkill) {
            const ds = body.draftSkill;
            const botSession = updated.sessionId
              ? ctx.store?.getSession?.(updated.sessionId)
              : null;
            savedSkill = ctx.store.saveCustomSkill({
              ...(ds.id ? { id: ds.id } : {}),
              mode: "create",
              name: ds.name || updated.title,
              description: ds.description || updated.title,
              instructions: ds.instructions || nextPrompt,
              scope: updated.sessionId || "global",
              createdBy: "bot",
              createdByBotId: updated.sessionId || "",
              createdByBotName: botSession?.title || "",
            });
            if (savedSkill && ds.scriptName && ds.scriptContent && ctx.store?.saveCustomSkillScript) {
              ctx.store.saveCustomSkillScript(savedSkill.id, ds.scriptName, ds.scriptContent);
            }
            ctx.broadcastSkillsUpdated();
          }

          return sendJson(res, 200, {
            ok: true,
            schedule: updated,
            ...(savedSkill ? { skill: savedSkill } : {}),
          });
        }

        // GET / POST /api/vault
        if (pathname === "/api/vault") {
          if (method === "GET") {
            let items =
              ctx.store?.readVaultPublic?.() ||
              (ctx.store?.readVault?.() || []).map(stripVaultItemSecret);
            const statusFilter = url.searchParams.get("status");
            if (statusFilter === "staging" || statusFilter === "active") {
              items = items.filter((x: any) => x.status === statusFilter);
            }
            return sendJson(res, 200, { items });
          }
          if (method === "POST") {
            let body: Record<string, any>;
            try {
              body = await parseJsonBody(req);
            } catch {
              return sendJson(res, 400, { error: "invalid json" });
            }
            if (!body?.title) {
              return sendJson(res, 400, { error: "title is required" });
            }
            if (
              body.envVarName !== undefined &&
              body.envVarName !== null &&
              typeof body.envVarName !== "string"
            ) {
              return sendJson(res, 400, { error: "envVarName must be a string" });
            }
            if (typeof body.envVarName === "string" && body.envVarName.trim()) {
              const envCheck = validateEnvVarName(body.envVarName.trim());
              if (!envCheck.ok) {
                return sendJson(res, 400, { error: envCheck.error });
              }
            }

            const items = ctx.store?.readVault?.() || [];
            const incomingId = typeof body.id === "string" ? body.id.trim() : "";
            const hasIncomingSecret =
              body.secretValue !== undefined || body.password !== undefined;
            const rawSecretInput =
              body.secretValue !== undefined ? body.secretValue : body.password;
            const normalizedSecret =
              rawSecretInput === null || rawSecretInput === ""
                ? undefined
                : typeof rawSecretInput === "string"
                  ? rawSecretInput
                  : undefined;
            const incomingExtraFields =
              body.extraFields !== undefined
                ? sanitizeExtraFieldsInput(body.extraFields)
                : undefined;

            if (incomingId) {
              const idx = items.findIndex((x: any) => x.id === incomingId);
              if (idx !== -1) {
                const updated: Record<string, any> = {
                  ...items[idx],
                  ...(typeof body.kind === "string" &&
                  VALID_VAULT_KINDS.has(body.kind as VaultItemKind)
                    ? { kind: body.kind }
                    : {}),
                  ...(body.status === "staging" || body.status === "active"
                    ? { status: body.status }
                    : {}),
                  category: body.category || items[idx].category || "contact",
                  title: String(body.title).trim(),
                  subtitle:
                    body.subtitle !== undefined
                      ? String(body.subtitle || "").trim()
                      : items[idx].subtitle || "",
                  notes:
                    body.notes !== undefined
                      ? String(body.notes || "").trim()
                      : items[idx].notes || "",
                  updatedAt: new Date().toISOString(),
                };
                if (body.envVarName !== undefined) {
                  const trimmedEnv = String(body.envVarName || "").trim();
                  if (trimmedEnv) {
                    updated.envVarName = trimmedEnv;
                  } else {
                    delete updated.envVarName;
                  }
                }
                if (hasIncomingSecret) {
                  if (normalizedSecret) {
                    updated.secretValue = normalizedSecret;
                    updated.password = normalizedSecret;
                  } else {
                    delete updated.secretValue;
                    delete updated.password;
                  }
                }
                if (body.extraFields !== undefined) {
                  if (incomingExtraFields) {
                    updated.extraFields = incomingExtraFields;
                  } else {
                    delete updated.extraFields;
                  }
                }
                const normUpdated = normalizeVaultItem(updated) || updated;
                items[idx] = normUpdated;
                ctx.store?.writeVault?.(items);
                broadcastVaultUpdated(ctx);
                return sendJson(res, 200, stripVaultItemSecret(normUpdated));
              }
            }

            const nowIso = new Date().toISOString();
            const rawCreated: Record<string, any> = {
              id: incomingId || `sec_${crypto.randomBytes(6).toString("hex")}`,
              ...(typeof body.kind === "string" &&
              VALID_VAULT_KINDS.has(body.kind as VaultItemKind)
                ? { kind: body.kind }
                : {}),
              category:
                typeof body.category === "string" && body.category.trim()
                  ? body.category.trim()
                  : undefined,
              status: body.status === "staging" ? "staging" : "active",
              origin:
                typeof body.origin === "string" &&
                VALID_VAULT_ORIGINS.has(body.origin as VaultItemOrigin)
                  ? body.origin
                  : "manual",
              ...(typeof body.sourceSessionId === "string" && body.sourceSessionId.trim()
                ? { sourceSessionId: body.sourceSessionId.trim() }
                : {}),
              title: String(body.title).trim(),
              subtitle: String(body.subtitle || "").trim(),
              ...(typeof body.envVarName === "string" && body.envVarName.trim()
                ? { envVarName: body.envVarName.trim() }
                : {}),
              notes: String(body.notes || "").trim(),
              ...(normalizedSecret
                ? { secretValue: normalizedSecret, password: normalizedSecret }
                : {}),
              ...(incomingExtraFields ? { extraFields: incomingExtraFields } : {}),
              createdAt: nowIso,
              updatedAt: nowIso,
            };
            const created = normalizeVaultItem(rawCreated) || rawCreated;
            items.unshift(created);
            ctx.store?.writeVault?.(items);
            broadcastVaultUpdated(ctx);
            return sendJson(res, 201, stripVaultItemSecret(created));
          }
        }

        // POST /api/vault/stage (MUST precede /api/vault/:id)
        if (method === "POST" && pathname === "/api/vault/stage") {
          let body: Record<string, any>;
          try {
            body = await parseJsonBody(req);
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }

          const rawSecret =
            typeof body?.secretValue === "string" && body.secretValue.length > 0
              ? body.secretValue
              : typeof body?.password === "string" && body.password.length > 0
                ? body.password
                : "";
          const extraFields = sanitizeExtraFieldsInput(body?.extraFields);
          if (!rawSecret && !extraFields) {
            return sendJson(res, 400, {
              error: "secretValue or extraFields is required",
            });
          }

          if (
            body?.envVarName !== undefined &&
            body.envVarName !== null &&
            typeof body.envVarName !== "string"
          ) {
            return sendJson(res, 400, { error: "envVarName must be a string" });
          }

          let envVarName: string | undefined;
          if (typeof body?.envVarName === "string" && body.envVarName.trim()) {
            const envCheck = validateEnvVarName(body.envVarName.trim());
            if (!envCheck.ok) {
              return sendJson(res, 400, { error: envCheck.error });
            }
            envVarName = envCheck.name;
          }

          const items = ctx.store?.readVault?.() || [];
          const stagingCount = items.filter((x: any) => x?.status === "staging").length;
          const title =
            String(body?.title || "").trim() || `临时密钥 #${stagingCount + 1}`;
          if (!envVarName && typeof body?.title === "string" && body.title.trim()) {
            envVarName = deriveEnvVarNameFromTitle(body.title.trim());
          }

          const kind: VaultItemKind =
            typeof body?.kind === "string" &&
            VALID_VAULT_KINDS.has(body.kind as VaultItemKind)
              ? (body.kind as VaultItemKind)
              : "api_key";
          const status: VaultItemStatus =
            body?.status === "active" ? "active" : "staging";
          const origin: VaultItemOrigin =
            typeof body?.origin === "string" &&
            VALID_VAULT_ORIGINS.has(body.origin as VaultItemOrigin)
              ? (body.origin as VaultItemOrigin)
              : "composer_inline";

          const nowIso = new Date().toISOString();
          const id = `sec_${crypto.randomBytes(6).toString("hex")}`;
          const created = normalizeVaultItem({
            id,
            kind,
            ...(typeof body?.category === "string" && body.category.trim()
              ? { category: body.category.trim() }
              : {}),
            status,
            origin,
            ...(typeof body?.sourceSessionId === "string" && body.sourceSessionId.trim()
              ? { sourceSessionId: body.sourceSessionId.trim() }
              : {}),
            title,
            subtitle: String(body?.subtitle || "").trim(),
            ...(envVarName ? { envVarName } : {}),
            notes: String(body?.notes || "").trim(),
            ...(rawSecret ? { secretValue: rawSecret, password: rawSecret } : {}),
            ...(extraFields ? { extraFields } : {}),
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          if (!created) {
            return sendJson(res, 400, { error: "invalid vault item" });
          }
          items.unshift(created);
          ctx.store?.writeVault?.(items);
          broadcastVaultUpdated(ctx);

          const publicItem = stripVaultItemSecret(created);
          return sendJson(res, 201, {
            ...publicItem,
            item: publicItem,
            token: `{{vault:${publicItem.id}}}`,
            id: publicItem.id,
            envVarName: publicItem.envVarName,
            envVar: publicItem.envVarName,
          });
        }

        // DELETE /api/vault/staging (MUST precede /api/vault/:id)
        if (method === "DELETE" && pathname === "/api/vault/staging") {
          const items = ctx.store?.readVault?.() || [];
          const remaining = items.filter((x: any) => x?.status !== "staging");
          const removedCount = items.length - remaining.length;
          ctx.store?.writeVault?.(remaining);
          broadcastVaultUpdated(ctx);
          return sendJson(res, 200, { ok: true, removedCount });
        }

        // POST /api/vault/:id/promote
        const vaultPromoteMatch = pathname.match(/^\/api\/vault\/([^/]+)\/promote$/);
        if (method === "POST" && vaultPromoteMatch) {
          const vid = decodeURIComponent(vaultPromoteMatch[1]);
          let body: Record<string, any> = {};
          try {
            body = await parseJsonBody(req);
          } catch {
            body = {};
          }
          const items = ctx.store?.readVault?.() || [];
          const idx = items.findIndex((x: any) => x.id === vid);
          if (idx === -1) {
            return sendJson(res, 404, { error: "vault item not found" });
          }

          if (
            body?.envVarName !== undefined &&
            body.envVarName !== null &&
            typeof body.envVarName !== "string"
          ) {
            return sendJson(res, 400, { error: "envVarName must be a string" });
          }
          if (body?.envVarName !== undefined && String(body.envVarName || "").trim()) {
            const envCheck = validateEnvVarName(String(body.envVarName).trim());
            if (!envCheck.ok) {
              return sendJson(res, 400, { error: envCheck.error });
            }
          }

          const prev = items[idx];
          const nextCandidate: Record<string, any> = {
            ...prev,
            status: "active",
            ...(typeof body?.kind === "string" &&
            VALID_VAULT_KINDS.has(body.kind as VaultItemKind)
              ? { kind: body.kind }
              : {}),
            ...(typeof body?.category === "string" && body.category.trim()
              ? { category: body.category.trim() }
              : {}),
            ...(body?.title !== undefined && String(body.title).trim()
              ? { title: String(body.title).trim() }
              : {}),
            ...(body?.subtitle !== undefined
              ? { subtitle: String(body.subtitle || "").trim() }
              : {}),
            ...(body?.notes !== undefined
              ? { notes: String(body.notes || "").trim() }
              : {}),
            updatedAt: new Date().toISOString(),
          };
          if (body?.envVarName !== undefined) {
            const trimmedEnv = String(body.envVarName || "").trim();
            if (trimmedEnv) nextCandidate.envVarName = trimmedEnv;
            else delete nextCandidate.envVarName;
          }
          const updated = normalizeVaultItem(nextCandidate) || nextCandidate;
          items[idx] = updated;
          ctx.store?.writeVault?.(items);
          broadcastVaultUpdated(ctx);

          const publicItem = stripVaultItemSecret(updated);
          return sendJson(res, 200, {
            ...publicItem,
            item: publicItem,
          });
        }

        const vaultRevealMatch = pathname.match(/^\/api\/vault\/([^/]+)\/reveal$/);
        if (method === "POST" && vaultRevealMatch) {
          const vid = decodeURIComponent(vaultRevealMatch[1]);
          const items = ctx.store?.readVault?.() || [];
          const found = items.find((x: any) => x.id === vid);
          if (!found) {
            return sendJson(res, 404, { error: "vault item not found" });
          }
          const secretValue =
            typeof found.secretValue === "string" && found.secretValue.length > 0
              ? found.secretValue
              : typeof found.password === "string"
                ? found.password
                : "";
          const extraFields =
            found.extraFields &&
            typeof found.extraFields === "object" &&
            Object.keys(found.extraFields).length > 0
              ? found.extraFields
              : undefined;
          const hasPassword = secretValue.length > 0;
          const hasSecret = hasPassword || Boolean(extraFields);
          return sendJson(res, 200, {
            id: found.id,
            hasPassword,
            hasSecret,
            password: secretValue,
            secretValue,
            ...(extraFields ? { extraFields } : {}),
          });
        }

        const vaultIdMatch = pathname.match(/^\/api\/vault\/([^/]+)$/);
        if (method === "PATCH" && vaultIdMatch) {
          const vid = decodeURIComponent(vaultIdMatch[1]);
          let body: Record<string, any>;
          try {
            body = await parseJsonBody(req);
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }
          const items = ctx.store?.readVault?.() || [];
          const idx = items.findIndex((x: any) => x.id === vid);
          if (idx === -1) {
            return sendJson(res, 404, { error: "vault item not found" });
          }
          const nextTitle =
            body?.title !== undefined ? String(body.title).trim() : String(items[idx].title || "").trim();
          if (!nextTitle) {
            return sendJson(res, 400, { error: "title is required" });
          }
          if (
            body?.envVarName !== undefined &&
            body.envVarName !== null &&
            typeof body.envVarName !== "string"
          ) {
            return sendJson(res, 400, { error: "envVarName must be a string" });
          }
          if (typeof body?.envVarName === "string" && body.envVarName.trim()) {
            const envCheck = validateEnvVarName(body.envVarName.trim());
            if (!envCheck.ok) {
              return sendJson(res, 400, { error: envCheck.error });
            }
          }

          const updated: Record<string, any> = {
            ...items[idx],
            ...(typeof body?.kind === "string" &&
            VALID_VAULT_KINDS.has(body.kind as VaultItemKind)
              ? { kind: body.kind }
              : {}),
            ...(body?.status === "staging" || body?.status === "active"
              ? { status: body.status }
              : {}),
            category: body?.category || items[idx].category || "contact",
            title: nextTitle,
            subtitle:
              body?.subtitle !== undefined
                ? String(body.subtitle || "").trim()
                : items[idx].subtitle || "",
            notes:
              body?.notes !== undefined
                ? String(body.notes || "").trim()
                : items[idx].notes || "",
            updatedAt: new Date().toISOString(),
          };
          if (body?.envVarName !== undefined) {
            const trimmedEnv = String(body.envVarName || "").trim();
            if (trimmedEnv) {
              updated.envVarName = trimmedEnv;
            } else {
              delete updated.envVarName;
            }
          }
          const hasIncomingSecret =
            body?.secretValue !== undefined || body?.password !== undefined;
          if (hasIncomingSecret) {
            const rawSecret =
              body?.secretValue !== undefined ? body.secretValue : body?.password;
            if (typeof rawSecret === "string" && rawSecret.length > 0) {
              updated.secretValue = rawSecret;
              updated.password = rawSecret;
            } else {
              delete updated.secretValue;
              delete updated.password;
            }
          }
          if (body?.extraFields !== undefined) {
            const cleanExtra = sanitizeExtraFieldsInput(body.extraFields);
            if (cleanExtra) {
              updated.extraFields = cleanExtra;
            } else {
              delete updated.extraFields;
            }
          }
          const normUpdated = normalizeVaultItem(updated) || updated;
          items[idx] = normUpdated;
          ctx.store?.writeVault?.(items);
          broadcastVaultUpdated(ctx);
          return sendJson(res, 200, stripVaultItemSecret(normUpdated));
        }

        if (method === "DELETE" && vaultIdMatch) {
          const vid = decodeURIComponent(vaultIdMatch[1]);
          const items = (ctx.store?.readVault?.() || []).filter((x: any) => x.id !== vid);
          ctx.store?.writeVault?.(items);
          broadcastVaultUpdated(ctx);
          return sendJson(res, 200, { ok: true });
        }

  return false;
}
