import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import type { ServerContext } from "../context.js";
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
import {
  fetchProviderModels,
  isGeminiUsingGcpVertex,
  isOpenAiUsingChatGptOAuth,
  normalizeProvidersConfig,
  normalizeProviderEntry,
  reconcileRoutingTiers,
  resolveProviderApiKey,
  sanitizeProvidersForClient,
} from "../../agent/providers/registry.js";
import { OPENAI_API_BASE } from "../../lib/openai-oauth.js";
import {
  ROUTING_MODES,
  isValidThinkingLevelSetting,
  normalizeRoutingSettings,
  resetCategoryBiasCache,
} from "../../agent/route-stats.js";
import { normalizeGoogleBillingSettings } from "../../lib/gcp-billing.js";
import {
  VALID_BROWSER_AUTOMATION_MODES,
  normalizeBrowserAutomationSettings,
} from "../../shared/browser-automation.js";
import { classifyUnsafeShellAllowRule } from "../../shared/policy-utils.js";
import {
  isExplicitLanguagePreference,
  normalizeLanguagePreference,
} from "../../shared/i18n.js";
import { normalizeContextCompressionSettings } from "../../shared/context-compression.js";
import {
  VALID_MEMORY_AUTO_MODES,
  normalizeMemorySettings,
} from "../../shared/entities.js";
import { normalizeScreenPoolSettings } from "../../shared/screen-pool.js";

function escapeHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sendHtml(res: http.ServerResponse, status: number, html: string): true {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(html);
  return true;
}

function renderOAuthCallbackHtml(ok: boolean, title: string, detail: string): string {
  const badgeColor = ok ? "#16a34a" : "#dc2626";
  const badgeText = ok ? "✓" : "✕";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
  .card { max-width: 460px; width: 100%; background: #1e293b; border: 1px solid rgba(148,163,184,0.2); border-radius: 16px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.35); text-align: center; }
  .badge { width: 48px; height: 48px; line-height: 48px; border-radius: 999px; margin: 0 auto 14px; font-size: 24px; font-weight: 700; color: #fff; background: ${badgeColor}; }
  h1 { font-size: 18px; margin: 0 0 10px; }
  p { font-size: 14px; line-height: 1.55; color: #cbd5e1; margin: 0 0 16px; word-break: break-word; }
  .hint { font-size: 12px; color: #94a3b8; }
</style>
</head>
<body>
  <div class="card">
    <div class="badge">${badgeText}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
    <div class="hint">${ok ? "您可以关闭此页面返回 TwinkleBot / You may close this tab and return to TwinkleBot." : "请关闭此页面并在 TwinkleBot 中重试 / Please close this tab and retry in TwinkleBot."}</div>
  </div>
  ${ok ? `<script>setTimeout(function(){try{window.close();}catch(e){}}, 1200);</script>` : ""}
</body>
</html>`;
}

export async function handleSettingsProvidersRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  pathname: string,
  method: string,
  ctx: ServerContext
): Promise<boolean> {
        // GET /api/config
        if (method === "GET" && pathname === "/api/config") {
          const settings = ctx.getMergedSettings();
          return sendJson(res, 200, {
            novncUrl: ctx.finalConfig.novncUrl,
            models: ctx.finalConfig.models,
            imageModels: [
              ctx.finalConfig.imageModel,
              ctx.finalConfig.proImageModel,
              ctx.finalConfig.fallbackImageModel,
            ].filter(Boolean),
            model: settings.model,
            screen: ctx.finalConfig.screen,
            writeRoots: ctx.finalConfig.writeRoots,
            autoRouter: true,
          });
        }

        // GET /api/settings
        if (method === "GET" && pathname === "/api/settings") {
          return sendJson(res, 200, ctx.getMergedSettings());
        }

        // Providers & Onboarding CRUD
        if (pathname === "/api/providers") {
          if (method === "GET") {
            const merged = ctx.getMergedSettings();
            return sendJson(res, 200, {
              ok: true,
              providers: merged.providers,
              routingTiers: merged.routing?.tiers || {},
              onboardingRequired: merged.onboardingRequired,
            });
          }
          if (method === "POST") {
            let body;
            try {
              body = await parseJsonBody(req);
            } catch {
              return sendJson(res, 400, { error: "invalid json" });
            }
            if (!body || typeof body !== "object" || Array.isArray(body)) {
              return sendJson(res, 400, { error: "invalid payload" });
            }
            if (String(body.type || "").trim().toLowerCase() === "vertex") {
              return sendJson(res, 400, {
                error:
                  "独立 Vertex AI 供应商已合并至 Google Gemini；仅在 GCP 云服务器部署且配置 GOOGLE_GENAI_USE_VERTEXAI=true 时自动启用，当前环境请使用 Google Gemini",
              });
            }
            const existingList = ctx.resolveRawProviders();
            const existing = body.id
              ? existingList.find((p) => p.id === String(body.id).trim())
              : null;
            const incomingKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
            const nextEntry = normalizeProviderEntry({
              ...(existing || {}),
              ...body,
              apiKey: incomingKey || existing?.apiKey || "",
            });
            const chatGptOAuth = isOpenAiUsingChatGptOAuth(nextEntry);
            const resolvedKey = resolveProviderApiKey(nextEntry.apiKey);
            const gcpVertex = isGeminiUsingGcpVertex(
              nextEntry,
              process.env,
              ctx.geminiVertexRuntime
            );
            if (chatGptOAuth) {
              if (!ctx.openAiOAuth?.hasConnectedAccount?.(nextEntry.id)) {
                return sendJson(res, 400, {
                  error: "尚未完成 ChatGPT 账号授权，请先点击登录授权",
                });
              }
            } else if (!resolvedKey && !gcpVertex && nextEntry.type !== "openai-compatible") {
              return sendJson(res, 400, {
                error:
                  nextEntry.type === "gemini" && ctx.geminiVertexRuntime?.blockedReason
                    ? ctx.geminiVertexRuntime.blockedReason
                    : "API Key 不能为空",
              });
            }
            if (nextEntry.type === "openai-compatible" && !nextEntry.baseUrl) {
              return sendJson(res, 400, { error: "自定义模型必须填写 Base URL" });
            }
            const nextList = existing
              ? existingList.map((p) => (p.id === nextEntry.id ? nextEntry : p))
              : [...existingList, nextEntry];
            const rawRouting = normalizeRoutingSettings(ctx.store?.readSettings?.()?.routing);
            const { routing: nextRouting, autoAssigned } = reconcileRoutingTiers(
              nextList,
              rawRouting,
              process.env,
              ctx.geminiVertexRuntime,
              ctx.openAiOAuth
            );
            ctx.store?.writeSettings?.({ providers: nextList, routing: nextRouting });
            const merged = ctx.getMergedSettings();
            ctx.runner?.broadcastGlobal?.({ type: "settings_updated" });
            return sendJson(res, 200, {
              ok: true,
              provider: sanitizeProvidersForClient(
                [nextEntry],
                process.env,
                ctx.geminiVertexRuntime,
                ctx.openAiOAuth
              )[0],
              autoAssignedTiers: autoAssigned,
              ...merged,
            });
          }
        }

        if (method === "POST" && pathname === "/api/providers/test") {
          let body;
          try {
            body = await parseJsonBody(req);
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            return sendJson(res, 400, { error: "invalid payload" });
          }
          const existingList = ctx.resolveRawProviders();
          const existing = body.id
            ? existingList.find((p) => p.id === String(body.id).trim())
            : null;
          const incomingKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
          const testResult = await ctx.testProviderFn(
            {
              ...(existing || {}),
              ...body,
              apiKey: incomingKey || existing?.apiKey || "",
            },
            {
              geminiVertexRuntime: ctx.geminiVertexRuntime,
              openAiOAuth: ctx.openAiOAuth,
            }
          );
          return sendJson(res, 200, testResult);
        }

        if (method === "POST" && pathname === "/api/providers/models") {
          let body: any;
          try {
            body = await parseJsonBody(req);
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            return sendJson(res, 400, { error: "invalid payload" });
          }
          const existingList = ctx.resolveRawProviders();
          const targetId = body.id ? String(body.id).trim() : "";
          const existing = targetId
            ? existingList.find((p) => p.id === targetId)
            : null;
          const incomingKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
          const incomingBaseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
          const result = await fetchProviderModels(
            {
              ...(existing || {}),
              ...body,
              id: existing?.id || targetId || undefined,
              apiKey: incomingKey || existing?.apiKey || "",
              baseUrl: incomingBaseUrl || existing?.baseUrl || "",
            },
            {
              geminiVertexRuntime: ctx.geminiVertexRuntime,
              openAiOAuth: ctx.openAiOAuth,
            }
          );

          if (result.ok && body.save === true && existing) {
            const nextList = existingList.map((p) =>
              p.id === existing.id
                ? normalizeProviderEntry({
                    ...p,
                    models: result.models.length > 0 ? result.models : p.models,
                    ...(Array.isArray(result.imageModels) && result.imageModels.length > 0
                      ? { imageModels: result.imageModels }
                      : {}),
                  })
                : p
            );
            const rawRouting = normalizeRoutingSettings(ctx.store?.readSettings?.()?.routing);
            const { routing: nextRouting } = reconcileRoutingTiers(
              nextList,
              rawRouting,
              process.env,
              ctx.geminiVertexRuntime,
              ctx.openAiOAuth
            );
            ctx.store?.writeSettings?.({ providers: nextList, routing: nextRouting });
            ctx.runner?.broadcastGlobal?.({ type: "settings_updated" });
          }

          return sendJson(res, 200, {
            ok: result.ok,
            ...(existing ? { providerId: existing.id } : {}),
            models: result.models,
            ...(result.imageModels ? { imageModels: result.imageModels } : {}),
            source: result.source,
            ...(result.warning ? { warning: result.warning } : {}),
            ...(result.error ? { error: result.error } : {}),
            ...(result.upstreamStatus ? { upstreamStatus: result.upstreamStatus } : {}),
          });
        }

        // OpenAI "Sign in with ChatGPT" (SIWC) OAuth routes (must precede /api/providers/:id)
        if (method === "POST" && pathname === "/api/providers/openai-oauth/start") {
          if (!ctx.openAiOAuth) {
            return sendJson(res, 500, { error: "OpenAI OAuth manager is not initialized" });
          }
          let body: any = {};
          try {
            body = await parseJsonBody(req);
          } catch {
            body = {};
          }
          const providerId = String(body?.providerId || "").trim() || "openai-chatgpt";
          const displayName = String(body?.name || "").trim() || undefined;
          const addr = ctx.server?.address?.();
          const listenPort =
            typeof addr === "object" && addr && typeof addr.port === "number"
              ? addr.port
              : Number(ctx.finalConfig?.port || 3230);
          const redirectUri = `http://127.0.0.1:${listenPort}/api/providers/openai-oauth/callback`;
          const started = ctx.openAiOAuth.startAuthorization({
            providerId,
            redirectUri,
            agentNameHint: "TwinkleBot",
            displayName,
          });
          return sendJson(res, 200, { ok: true, ...started });
        }

        if (method === "GET" && pathname === "/api/providers/openai-oauth/callback") {
          if (!ctx.openAiOAuth) {
            return sendHtml(
              res,
              500,
              renderOAuthCallbackHtml(false, "授权失败 / Authorization Failed", "OpenAI OAuth manager unavailable.")
            );
          }
          const code = url.searchParams.get("code") || undefined;
          const state = url.searchParams.get("state") || undefined;
          const clientId = url.searchParams.get("client_id") || undefined;
          const issuedClientId = url.searchParams.get("issued_client_id") || undefined;
          const error = url.searchParams.get("error") || undefined;
          const errorDescription = url.searchParams.get("error_description") || undefined;
          try {
            const result = await ctx.openAiOAuth.handleCallback({
              code,
              state,
              clientId,
              issuedClientId,
              error,
              errorDescription,
            });
            const existingList = ctx.resolveRawProviders();
            const existing = existingList.find((p) => p.id === result.providerId);
            const nextEntry = normalizeProviderEntry({
              ...(existing || {}),
              id: result.providerId,
              type: "openai",
              name: existing?.name || result.displayName || "OpenAI (ChatGPT)",
              apiKey: "",
              baseUrl: existing?.baseUrl || OPENAI_API_BASE,
              models:
                existing?.models && existing.models.length > 0
                  ? existing.models
                  : result.models,
              imageModels: existing?.imageModels || [],
              billingCurrency: existing?.billingCurrency || "USD",
              authMode: "chatgpt-oauth",
              enabled: true,
            });
            const nextList = existing
              ? existingList.map((p) => (p.id === nextEntry.id ? nextEntry : p))
              : [...existingList, nextEntry];
            const rawRouting = normalizeRoutingSettings(ctx.store?.readSettings?.()?.routing);
            const { routing: nextRouting } = reconcileRoutingTiers(
              nextList,
              rawRouting,
              process.env,
              ctx.geminiVertexRuntime,
              ctx.openAiOAuth
            );
            ctx.store?.writeSettings?.({ providers: nextList, routing: nextRouting });
            try {
              ctx.runner?.broadcastGlobal?.({ type: "settings_updated" });
              ctx.runner?.broadcastGlobal?.({
                type: "openai_oauth_updated",
                ok: true,
                providerId: result.providerId,
                account: result.account,
                models: result.models,
              });
            } catch {}
            const who = result.account?.email ? `（${result.account.email}）` : "";
            return sendHtml(
              res,
              200,
              renderOAuthCallbackHtml(
                true,
                "ChatGPT 授权成功 / ChatGPT Connected",
                `已成功接入 OpenAI 订阅授权${who}，可用模型已同步。`
              )
            );
          } catch (err: any) {
            const errMsg = err?.message || "ChatGPT 授权失败";
            try {
              ctx.runner?.broadcastGlobal?.({
                type: "openai_oauth_updated",
                ok: false,
                error: errMsg,
              });
            } catch {}
            return sendHtml(
              res,
              400,
              renderOAuthCallbackHtml(false, "ChatGPT 授权失败 / Authorization Failed", errMsg)
            );
          }
        }

        if (method === "GET" && pathname === "/api/providers/openai-oauth/status") {
          if (!ctx.openAiOAuth) {
            return sendJson(res, 500, { error: "OpenAI OAuth manager is not initialized" });
          }
          const providerId = String(url.searchParams.get("providerId") || "").trim() || "openai-chatgpt";
          const state = String(url.searchParams.get("state") || "").trim();
          return sendJson(res, 200, {
            ok: true,
            providerId,
            oauth: ctx.openAiOAuth.getSanitizedAccount(providerId),
            flow: state ? ctx.openAiOAuth.getFlowResult(state) : null,
          });
        }

        if (method === "POST" && pathname === "/api/providers/openai-oauth/models") {
          if (!ctx.openAiOAuth) {
            return sendJson(res, 500, { error: "OpenAI OAuth manager is not initialized" });
          }
          let body: any = {};
          try {
            body = await parseJsonBody(req);
          } catch {
            body = {};
          }
          const providerId = String(body?.providerId || "").trim() || "openai-chatgpt";
          if (!ctx.openAiOAuth.hasConnectedAccount(providerId)) {
            return sendJson(res, 400, { error: "尚未完成 ChatGPT 账号授权" });
          }
          const detailed = await ctx.openAiOAuth.fetchAvailableModelsDetailed(providerId);
          const models = detailed.models;
          if (body?.save !== false) {
            const existingList = ctx.resolveRawProviders();
            const existing = existingList.find((p) => p.id === providerId);
            if (existing) {
              const nextList = existingList.map((p) =>
                p.id === providerId ? { ...p, models } : p
              );
              const rawRouting = normalizeRoutingSettings(ctx.store?.readSettings?.()?.routing);
              const { routing: nextRouting } = reconcileRoutingTiers(
                nextList,
                rawRouting,
                process.env,
                ctx.geminiVertexRuntime,
                ctx.openAiOAuth
              );
              ctx.store?.writeSettings?.({ providers: nextList, routing: nextRouting });
              ctx.runner?.broadcastGlobal?.({ type: "settings_updated" });
            }
          }
          return sendJson(res, 200, {
            ok: true,
            providerId,
            models,
            source: detailed.source,
            ...(detailed.error ? { warning: detailed.error } : {}),
            ...(detailed.status ? { upstreamStatus: detailed.status } : {}),
          });
        }

        if (method === "POST" && pathname === "/api/providers/openai-oauth/disconnect") {
          if (!ctx.openAiOAuth) {
            return sendJson(res, 500, { error: "OpenAI OAuth manager is not initialized" });
          }
          let body: any = {};
          try {
            body = await parseJsonBody(req);
          } catch {
            body = {};
          }
          const providerId = String(body?.providerId || "").trim() || "openai-chatgpt";
          await ctx.openAiOAuth.disconnect(providerId);
          const existingList = ctx.resolveRawProviders();
          const rawRouting = normalizeRoutingSettings(ctx.store?.readSettings?.()?.routing);
          const { routing: nextRouting } = reconcileRoutingTiers(
            existingList,
            rawRouting,
            process.env,
            ctx.geminiVertexRuntime,
            ctx.openAiOAuth
          );
          ctx.store?.writeSettings?.({ providers: existingList, routing: nextRouting });
          const merged = ctx.getMergedSettings();
          ctx.runner?.broadcastGlobal?.({ type: "settings_updated" });
          ctx.runner?.broadcastGlobal?.({
            type: "openai_oauth_updated",
            ok: true,
            disconnected: true,
            providerId,
          });
          return sendJson(res, 200, { ok: true, ...merged });
        }

        const providerItemMatch = pathname.match(/^\/api\/providers\/([^/]+)$/);
        if (providerItemMatch && method === "PATCH") {
          const targetId = decodeURIComponent(providerItemMatch[1]);
          let body;
          try {
            body = await parseJsonBody(req);
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            return sendJson(res, 400, { error: "invalid payload" });
          }
          const existingList = ctx.resolveRawProviders();
          const existing = existingList.find((p) => p.id === targetId);
          if (!existing) {
            return sendJson(res, 404, { error: "provider not found" });
          }
          const nextEntry = normalizeProviderEntry({
            ...existing,
            ...body,
            id: existing.id,
            apiKey:
              typeof body.apiKey === "string" && body.apiKey.trim()
                ? body.apiKey.trim()
                : existing.apiKey,
            enabled:
              typeof body.enabled === "boolean"
                ? body.enabled
                : existing.enabled !== false,
          });
          const nextList = existingList.map((p) =>
            p.id === targetId ? nextEntry : p
          );
          const rawRouting = normalizeRoutingSettings(ctx.store?.readSettings?.()?.routing);
          const { routing: nextRouting, autoAssigned } = reconcileRoutingTiers(
            nextList,
            rawRouting,
            process.env,
            ctx.geminiVertexRuntime,
            ctx.openAiOAuth
          );
          ctx.store?.writeSettings?.({ providers: nextList, routing: nextRouting });
          const merged = ctx.getMergedSettings();
          ctx.runner?.broadcastGlobal?.({ type: "settings_updated" });
          return sendJson(res, 200, {
            ok: true,
            provider: sanitizeProvidersForClient(
              [nextEntry],
              process.env,
              ctx.geminiVertexRuntime,
              ctx.openAiOAuth
            )[0],
            autoAssignedTiers: autoAssigned,
            ...merged,
          });
        }

        if (providerItemMatch && method === "DELETE") {
          const targetId = decodeURIComponent(providerItemMatch[1]);
          const existingList = ctx.resolveRawProviders();
          const nextList = existingList.filter((p) => p.id !== targetId);
          if (nextList.length === existingList.length) {
            return sendJson(res, 404, { error: "provider not found" });
          }
          await ctx.openAiOAuth?.disconnect?.(targetId);
          const rawRouting = normalizeRoutingSettings(ctx.store?.readSettings?.()?.routing);
          if (rawRouting.tiers) {
            for (const tierKey of ["fast", "medium", "advanced", "image"]) {
              if (rawRouting.tiers[tierKey]?.providerId === targetId) {
                delete rawRouting.tiers[tierKey];
              }
            }
          }
          const { routing: nextRouting, autoAssigned } = reconcileRoutingTiers(
            nextList,
            rawRouting,
            process.env,
            ctx.geminiVertexRuntime,
            ctx.openAiOAuth
          );
          const rawBilling = ctx.store?.readSettings?.()?.providerBilling;
          const nextBilling =
            rawBilling && typeof rawBilling === "object"
              ? { ...rawBilling }
              : undefined;
          if (nextBilling) delete nextBilling[targetId];
          ctx.store?.writeSettings?.({
            providers: nextList,
            routing: nextRouting,
            ...(nextBilling ? { providerBilling: nextBilling } : {}),
          });
          const merged = ctx.getMergedSettings();
          ctx.runner?.broadcastGlobal?.({ type: "settings_updated" });
          ctx.broadcastEvent?.({ type: "billing_updated" });
          return sendJson(res, 200, {
            ok: true,
            autoAssignedTiers: autoAssigned,
            ...merged,
          });
        }

        if (method === "POST" && pathname === "/api/onboarding/complete") {
          let body;
          try {
            body = await parseJsonBody(req);
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            return sendJson(res, 400, { error: "invalid payload" });
          }
          let nextList = ctx.resolveRawProviders();
          if (body.provider && typeof body.provider === "object") {
            if (String(body.provider.type || "").trim().toLowerCase() === "vertex") {
              return sendJson(res, 400, {
                error:
                  "独立 Vertex AI 供应商已合并至 Google Gemini；当前环境请选择 Google Gemini",
              });
            }
            const existing = body.provider.id
              ? nextList.find((p) => p.id === String(body.provider.id).trim())
              : null;
            const incomingKey =
              typeof body.provider.apiKey === "string" ? body.provider.apiKey.trim() : "";
            const entry = normalizeProviderEntry({
              ...(existing || {}),
              ...body.provider,
              apiKey: incomingKey || existing?.apiKey || "",
              enabled: true,
            });
            const chatGptOAuth = isOpenAiUsingChatGptOAuth(entry);
            const resolvedKey = resolveProviderApiKey(entry.apiKey);
            const gcpVertex = isGeminiUsingGcpVertex(
              entry,
              process.env,
              ctx.geminiVertexRuntime
            );
            if (chatGptOAuth) {
              if (!ctx.openAiOAuth?.hasConnectedAccount?.(entry.id)) {
                return sendJson(res, 400, {
                  error: "尚未完成 ChatGPT 账号授权，请先点击登录授权",
                });
              }
            } else if (!resolvedKey && !gcpVertex && entry.type !== "openai-compatible") {
              return sendJson(res, 400, {
                error:
                  entry.type === "gemini" && ctx.geminiVertexRuntime?.blockedReason
                    ? ctx.geminiVertexRuntime.blockedReason
                    : "API Key 不能为空",
              });
            }
            if (entry.models.length === 0) {
              return sendJson(res, 400, { error: "请至少配置一个可用模型" });
            }
            nextList = existing
              ? nextList.map((p) => (p.id === entry.id ? entry : p))
              : [...nextList, entry];
          }
          if (!ctx.hasUsableProviderConfig(nextList)) {
            return sendJson(res, 400, { error: "请先完成至少一个可用的模型供应商配置" });
          }
          const curRouting = ctx.store?.readSettings?.()?.routing || {};
          const nextRouting = normalizeRoutingSettings({
            ...curRouting,
            ...(body.tiers ? { tiers: body.tiers } : {}),
          });
          ctx.store?.writeSettings?.({
            providers: nextList,
            routing: nextRouting,
            onboardingCompleted: true,
          });
          const merged = ctx.getMergedSettings();
          ctx.runner?.broadcastGlobal?.({ type: "settings_updated" });
          return sendJson(res, 200, { ok: true, ...merged });
        }


        if (method === "POST" && pathname === "/api/settings") {
          let body;
          try {
            body = await parseJsonBody(req);
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }

          if (!body || typeof body !== "object") {
            return sendJson(res, 400, { error: "invalid settings payload" });
          }

          // Preserve backward-compatible validation when `model` is passed or when body has no recognized keys
          const hasExtendedKeys = [
            "language",
            "theme",
            "accentMode",
            "spellcheckEnabled",
            "profile",
            "voice",
            "autoExpandScreen",
            "hostComputer",
            "mcpServers",
            "policy",
            "globalMemories",
            "privateSkills",
            "memorySettings",
            "autoExperienceReflect",
            "connectedApps",
            "routing",
            "contextCompression",
            "screenPool",
            "browserAutomation",
          ].some((k) => k in body);

          if ("model" in body || !hasExtendedKeys) {
            if (
              typeof body.model !== "string" ||
              !ctx.finalConfig.models.includes(body.model)
            ) {
              return sendJson(res, 400, { error: "invalid model" });
            }
          }

          const patch: Record<string, any> = {};
          if (typeof body.model === "string") patch.model = body.model;
          if ("language" in body) {
            if (!isExplicitLanguagePreference(body.language)) {
              return sendJson(res, 400, { error: "invalid language (expected system | zh-CN | en)" });
            }
            patch.language = normalizeLanguagePreference(body.language);
          }
          if (typeof body.theme === "string") patch.theme = body.theme;
          if (typeof body.accentMode === "string") patch.accentMode = body.accentMode;
          if (typeof body.spellcheckEnabled === "boolean") {
            patch.spellcheckEnabled = body.spellcheckEnabled;
          }
          if (body.profile && typeof body.profile === "object") {
            const cur = ctx.getMergedSettings().profile;
            const nextName =
              typeof body.profile.name === "string"
                ? body.profile.name.trim().slice(0, 32)
                : "";
            patch.profile = {
              name: nextName || cur.name,
              color: VALID_PROFILE_COLORS.has(body.profile.color)
                ? body.profile.color
                : cur.color,
            };
          }
          if (body.voice && typeof body.voice === "object") patch.voice = body.voice;
          if (typeof body.autoExpandScreen === "boolean") {
            patch.autoExpandScreen = body.autoExpandScreen;
          }
          if ("hostComputer" in body) {
            if (
              !body.hostComputer ||
              typeof body.hostComputer !== "object" ||
              !VALID_HOST_EXEC_MODES.has(body.hostComputer.executionMode)
            ) {
              return sendJson(res, 400, {
                error: "invalid hostComputer.executionMode",
              });
            }
            patch.hostComputer = {
              executionMode: body.hostComputer.executionMode,
            };
            if (body.hostComputer.executionMode === "off") {
              await ctx.activeMcpManager?.closeAll?.();
            }
          }
          if ("mcpServers" in body) {
            const incoming =
              body.mcpServers?.mcpServers &&
              typeof body.mcpServers.mcpServers === "object"
                ? body.mcpServers.mcpServers
                : body.mcpServers;
            if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
              return sendJson(res, 400, { error: "invalid mcpServers payload" });
            }
            for (const [srvId, srvCfg] of Object.entries(incoming as Record<string, any>)) {
              if (
                !srvCfg ||
                typeof srvCfg !== "object" ||
                typeof srvCfg.command !== "string" ||
                !srvCfg.command.trim()
              ) {
                return sendJson(res, 400, {
                  error: `MCP 服务 ${srvId} 缺少有效的 command`,
                });
              }
            }
            patch.mcpServers = ctx.sanitizeMcpServersMap(incoming);
          }
          if (body.policy && typeof body.policy === "object" && !Array.isArray(body.policy)) {
            if (Array.isArray(body.policy.allowRules)) {
              for (const rule of body.policy.allowRules) {
                const verdict = classifyUnsafeShellAllowRule(rule);
                if (verdict.unsafe) {
                  const error =
                    verdict.reason === "wildcard"
                      ? "Shell 工具（run_shell / host_run_shell）不允许保存空匹配或通配符 * 的自动允许规则，请指定具体命令"
                      : verdict.reason === "catastrophic"
                        ? "该命令涉及系统根目录、主目录或磁盘破坏操作，不允许设为自动允许规则"
                        : "删除、提权等危险命令不允许按泛化命令名（如 rm、sudo）自动放行；如需放行请填写包含具体路径的完整命令，或每次手动确认";
                  return sendJson(res, 400, { error });
                }
              }
            }
            const curPolicy = ctx.getMergedSettings().policy || DEFAULT_POLICY;
            patch.policy = {
              ...curPolicy,
              ...(typeof body.policy.autoAudit === "boolean"
                ? { autoAudit: body.policy.autoAudit }
                : {}),
              ...(Array.isArray(body.policy.askRules) ? { askRules: body.policy.askRules } : {}),
              ...(Array.isArray(body.policy.allowRules)
                ? { allowRules: body.policy.allowRules }
                : {}),
            };
          }
          if (Array.isArray(body.globalMemories)) {
            patch.globalMemories = body.globalMemories;
            patch.privateSkills = [];
          } else if (Array.isArray(body.privateSkills)) {
            patch.globalMemories = body.privateSkills;
            patch.privateSkills = [];
          }
          if ("routing" in body) {
            const r = body.routing;
            if (!r || typeof r !== "object" || Array.isArray(r)) {
              return sendJson(res, 400, { error: "invalid routing payload" });
            }
            if (r.mode !== undefined && !ROUTING_MODES.includes(r.mode)) {
              return sendJson(res, 400, { error: "invalid routing.mode" });
            }
            if (r.maxTurnUsd !== undefined) {
              const v = Number(r.maxTurnUsd);
              if (r.maxTurnUsd !== 0 && (!Number.isFinite(v) || v < 0.05 || v > 10)) {
                return sendJson(res, 400, { error: "routing.maxTurnUsd must be 0 (unlimited) or between 0.05 and 10" });
              }
            }
            if (r.thinkingLevels !== undefined) {
              const tl = r.thinkingLevels;
              if (!tl || typeof tl !== "object" || Array.isArray(tl)) {
                return sendJson(res, 400, { error: "invalid routing.thinkingLevels payload" });
              }
              for (const slot of ["fast", "medium", "advanced", "summary"] as const) {
                if (tl[slot] !== undefined && !isValidThinkingLevelSetting(tl[slot])) {
                  return sendJson(res, 400, { error: `invalid routing.thinkingLevels.${slot}` });
                }
              }
            }
            const cur = ctx.getMergedSettings().routing;
            const mergedThinkingLevels = r.thinkingLevels
              ? { ...(cur?.thinkingLevels || {}), ...r.thinkingLevels }
              : cur?.thinkingLevels;
            patch.routing = normalizeRoutingSettings({
              ...cur,
              ...r,
              ...(mergedThinkingLevels ? { thinkingLevels: mergedThinkingLevels } : {}),
            });
          }
          if ("contextCompression" in body) {
            const c = body.contextCompression;
            if (!c || typeof c !== "object" || Array.isArray(c)) {
              return sendJson(res, 400, { error: "invalid contextCompression payload" });
            }
            const cur = ctx.getMergedSettings().contextCompression;
            patch.contextCompression = normalizeContextCompressionSettings({
              ...cur,
              ...c,
            });
          }
          if ("screenPool" in body) {
            const sp = body.screenPool;
            if (!sp || typeof sp !== "object" || Array.isArray(sp)) {
              return sendJson(res, 400, { error: "invalid screenPool payload" });
            }
            const mergedCur = ctx.getMergedSettings().screenPool;
            const normalizedSp = normalizeScreenPoolSettings(
              { ...mergedCur, ...sp },
              mergedCur?.budget
            );
            patch.screenPool = {
              mode: normalizedSp.mode,
              maxConcurrentScreens: normalizedSp.maxConcurrentScreens,
            };
          }
          if ("browserAutomation" in body) {
            const ba = body.browserAutomation;
            if (!ba || typeof ba !== "object" || Array.isArray(ba)) {
              return sendJson(res, 400, { error: "invalid browserAutomation payload" });
            }
            if (
              ba.mode !== undefined &&
              !VALID_BROWSER_AUTOMATION_MODES.includes(ba.mode)
            ) {
              return sendJson(res, 400, { error: "invalid browserAutomation.mode" });
            }
            const curBa = ctx.getMergedSettings().browserAutomation;
            patch.browserAutomation = normalizeBrowserAutomationSettings({
              ...curBa,
              ...ba,
            });
          }
          if ("memorySettings" in body) {
            const ms = body.memorySettings;
            if (!ms || typeof ms !== "object" || Array.isArray(ms)) {
              return sendJson(res, 400, { error: "invalid memorySettings payload" });
            }
            if (
              ms.autoMode !== undefined &&
              !(VALID_MEMORY_AUTO_MODES as readonly string[]).includes(ms.autoMode)
            ) {
              return sendJson(res, 400, { error: "invalid memorySettings.autoMode" });
            }
            const curMs = ctx.getMergedSettings().memorySettings;
            patch.memorySettings = normalizeMemorySettings({
              ...curMs,
              ...ms,
            });
          }
          if ("autoExperienceReflect" in body) {
            if (typeof body.autoExperienceReflect !== "boolean") {
              return sendJson(res, 400, {
                error: "invalid autoExperienceReflect (expected boolean)",
              });
            }
            patch.autoExperienceReflect = body.autoExperienceReflect;
          }

          const saved = ctx.store?.writeSettings?.(patch) || patch;
          if (patch.screenPool) {
            ctx.runner?.reconcileScreenPool?.();
            if (ctx.executor?.call) {
              Promise.resolve(
                ctx.executor.call(
                  "/displays/config",
                  { max_concurrent_screens: patch.screenPool.maxConcurrentScreens },
                  { skipWake: true }
                )
              ).catch(() => {});
            }
          }
          const merged = ctx.getMergedSettings();
          try {
            ctx.runner?.broadcastGlobal?.({ type: "settings_updated" });
          } catch {}
          return sendJson(res, 200, {
            ...merged,
            ...(ctx.store?.writeSettings ? {} : saved),
            connectedApps: merged.connectedApps,
          });
        }

  return false;
}
