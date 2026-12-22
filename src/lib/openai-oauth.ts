import crypto from "node:crypto";
import path from "node:path";
import { createLocalCrypto } from "./local-crypto.js";
import type { SanitizedChatGptOAuthStatus } from "../shared/config.js";

export const OPENAI_AUTHORIZE_ENDPOINT = "https://auth.openai.com/api/accounts/authorize";
export const OPENAI_TOKEN_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/token";
export const OPENAI_REVOKE_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/revoke";
export const OPENAI_API_BASE = "https://api.openai.com/v1";
export const OPENAI_DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const OPENAI_OAUTH_SCOPE =
  "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const OPENAI_PLAN_USAGE_SCOPE = "chatgpt.tokens.use.direct";
export const DEFAULT_CHATGPT_OAUTH_MODELS = [
  "gpt-6-luna",
  "gpt-6.1-terra",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
];

const PENDING_FLOW_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_FLOWS = 20;
const TOKEN_REFRESH_BUFFER_MS = 120 * 1000;
const EXCLUDED_MODEL_RE =
  /(?:embed|embedding|whisper|tts|transcribe|realtime|moderation|dall-e|sora|babbage|davinci|gpt-image|chatgpt-image|audio|search-preview|computer-use-preview)/i;

export interface ChatGptOAuthAccount {
  providerId: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  scope: string;
  grantedPlanUsage: boolean;
  expiresAt: number;
  updatedAt: number;
  email?: string;
  name?: string;
  sub?: string;
  planType?: string;
  lastError?: string;
}

interface StoredOAuthState {
  hostId: string;
  accounts: Record<string, ChatGptOAuthAccount>;
}

interface PendingAuthFlow {
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  providerId: string;
  displayName?: string;
  requestedClientId: string;
  createdAt: number;
}

export interface FlowCallbackResult {
  state: string;
  providerId: string;
  status: "pending" | "connected" | "error";
  error?: string;
  models?: string[];
  updatedAt: number;
}

function base64UrlEncode(buf: Buffer): string {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function decodeJwtPayload(jwtToken: unknown): Record<string, any> | null {
  if (typeof jwtToken !== "string" || !jwtToken.trim()) return null;
  const parts = jwtToken.trim().split(".");
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = Buffer.from(padded, "base64").toString("utf-8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function normalizeLoopbackRedirectUri(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.hostname === "localhost" || parsed.hostname === "::1" || parsed.hostname === "[::1]") {
    parsed.hostname = "127.0.0.1";
  }
  return parsed.toString();
}

function extractScopesList(rawScope: unknown, accessToken?: string): string[] {
  if (typeof rawScope === "string" && rawScope.trim()) {
    return rawScope.trim().split(/\s+/).filter(Boolean);
  }
  const atPayload = decodeJwtPayload(accessToken);
  if (atPayload) {
    if (typeof atPayload.scope === "string" && atPayload.scope.trim()) {
      return atPayload.scope.trim().split(/\s+/).filter(Boolean);
    }
    if (Array.isArray(atPayload.scp)) {
      return atPayload.scp.map((x: unknown) => String(x || "").trim()).filter(Boolean);
    }
  }
  return [];
}

export function normalizeAgentHostId(raw?: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) {
    return `urn:uuid:${crypto.randomUUID()}`;
  }
  if (/^(?:urn:|did:)/i.test(trimmed)) {
    return trimmed;
  }
  return `urn:uuid:${trimmed}`;
}

function isRealIssuedClientId(val: unknown): val is string {
  return typeof val === "string" && Boolean(val.trim()) && val.trim() !== OPENAI_DYNAMIC_CLIENT_ID;
}

const DATED_SNAPSHOT_RE = /(?:-\d{4}-\d{2}-\d{2}|-\d{4})$/;

function rankModelId(id: string): number {
  const s = id.toLowerCase();
  const gptMatch = /^gpt-(\d+)(?:\.(\d+))?(.*)$/.exec(s);
  if (gptMatch) {
    const major = Number(gptMatch[1] || 0);
    const minor = Number(gptMatch[2] || 0);
    const tail = String(gptMatch[3] || "");
    // Higher major/minor version sorts first (lower score)
    const genBase = 10_000 - major * 1_000 - minor * 50;
    let tierPenalty = 5;
    if (/-astra\b/.test(tail)) tierPenalty = 0;
    else if (/-sol\b/.test(tail)) tierPenalty = 1;
    else if (/-terra\b/.test(tail)) tierPenalty = 2;
    else if (/-luna\b/.test(tail)) tierPenalty = 3;
    else if (/-pro\b|-codex\b|-cyber\b/.test(tail)) tierPenalty = 12;
    else if (/-mini\b|-nano\b/.test(tail)) tierPenalty = 6;
    return genBase + tierPenalty;
  }
  if (/^gpt-4o/.test(s)) return 8_500;
  const oMatch = /^o(\d+)(.*)$/.exec(s);
  if (oMatch) {
    return 9_000 - Number(oMatch[1] || 0) * 50 + (/-mini\b/.test(oMatch[2] || "") ? 5 : 0);
  }
  if (/codex/.test(s)) return 9_500;
  return 10_000;
}

export function filterAndSortChatGptModels(rawModels: any[]): string[] {
  if (!Array.isArray(rawModels) || rawModels.length === 0) return [];
  const hasVisibilityField = rawModels.some(
    (m) => m && typeof m === "object" && typeof m.visibility === "string"
  );
  const picked: string[] = [];
  const seen = new Set<string>();

  for (const item of rawModels) {
    const id =
      typeof item === "string"
        ? item.trim()
        : String(item?.id || item?.slug || "").trim();
    if (!id || seen.has(id)) continue;
    if (
      hasVisibilityField &&
      item &&
      typeof item === "object" &&
      item.visibility &&
      item.visibility !== "list"
    ) {
      continue;
    }
    if (EXCLUDED_MODEL_RE.test(id)) continue;
    if (!/^(?:gpt-|o\d|codex|chatgpt-)/i.test(id)) continue;
    seen.add(id);
    picked.push(id);
  }

  const undated = picked.filter((id) => !DATED_SNAPSHOT_RE.test(id));
  const pool = undated.length > 0 ? undated : picked;
  pool.sort((a, b) => rankModelId(a) - rankModelId(b) || a.localeCompare(b));
  return pool.slice(0, 16);
}

export interface CreateOpenAiOAuthManagerOptions {
  dataDir: string;
  fetchImpl?: typeof fetch;
}

export function createOpenAiOAuthManager({
  dataDir,
  fetchImpl = globalThis.fetch,
}: CreateOpenAiOAuthManagerOptions) {
  const storeFile = path.join(dataDir, "openai-oauth.json");
  const localCrypto = createLocalCrypto(dataDir);
  const pendingFlows = new Map<string, PendingAuthFlow>();
  const flowResults = new Map<string, FlowCallbackResult>();
  const refreshLocks = new Map<string, Promise<string>>();

  function readStore(): StoredOAuthState {
    const raw = localCrypto.readEncryptedJsonFile<Partial<StoredOAuthState>>(storeFile, {});
    const hostId =
      typeof raw?.hostId === "string" && raw.hostId.trim() ? raw.hostId.trim() : "";
    const accounts =
      raw?.accounts && typeof raw.accounts === "object" && !Array.isArray(raw.accounts)
        ? { ...raw.accounts }
        : {};
    return { hostId, accounts };
  }

  function writeStore(next: StoredOAuthState): void {
    localCrypto.writeEncryptedJsonFile(storeFile, next);
  }

  function ensureHostId(): string {
    const cur = readStore();
    if (cur.hostId) {
      const normalized = normalizeAgentHostId(cur.hostId);
      if (normalized !== cur.hostId) {
        writeStore({ ...cur, hostId: normalized });
      }
      return normalized;
    }
    const created = normalizeAgentHostId();
    writeStore({ ...cur, hostId: created });
    return created;
  }

  function pruneFlows(): void {
    const now = Date.now();
    for (const [k, v] of pendingFlows) {
      if (now - v.createdAt > PENDING_FLOW_TTL_MS) {
        pendingFlows.delete(k);
      }
    }
    for (const [k, v] of flowResults) {
      if (now - v.updatedAt > PENDING_FLOW_TTL_MS) {
        flowResults.delete(k);
      }
    }
    while (pendingFlows.size > MAX_PENDING_FLOWS) {
      const oldestKey = pendingFlows.keys().next().value;
      if (!oldestKey) break;
      pendingFlows.delete(oldestKey);
    }
  }

  function getSanitizedAccount(providerId: string): SanitizedChatGptOAuthStatus {
    const pid = String(providerId || "").trim();
    if (!pid) return { connected: false };
    const acc = readStore().accounts[pid];
    if (!acc) return { connected: false };
    const connected = Boolean((acc.accessToken || acc.refreshToken) && acc.grantedPlanUsage !== false);
    return {
      connected,
      ...(acc.email ? { email: acc.email } : {}),
      ...(acc.name ? { name: acc.name } : {}),
      ...(acc.planType ? { planType: acc.planType } : {}),
      ...(acc.clientId ? { clientId: acc.clientId } : {}),
      grantedPlanUsage: Boolean(acc.grantedPlanUsage),
      ...(acc.expiresAt ? { expiresAt: acc.expiresAt } : {}),
      ...(acc.updatedAt ? { updatedAt: acc.updatedAt } : {}),
      ...(acc.lastError ? { lastError: acc.lastError } : {}),
    };
  }

  function hasConnectedAccount(providerId: string): boolean {
    return getSanitizedAccount(providerId).connected;
  }

  function getFlowResult(state: string): FlowCallbackResult | null {
    pruneFlows();
    return flowResults.get(String(state || "").trim()) || null;
  }

  function startAuthorization({
    providerId = "openai-chatgpt",
    redirectUri,
    agentNameHint = "TwinkleBot",
    displayName,
  }: {
    providerId?: string;
    redirectUri: string;
    agentNameHint?: string;
    displayName?: string;
  }) {
    pruneFlows();
    const pid = String(providerId || "").trim() || "openai-chatgpt";
    const resolvedDisplayName = String(displayName || "").trim() || undefined;
    const normalizedRedirect = normalizeLoopbackRedirectUri(redirectUri);
    const hostId = ensureHostId();
    const existingAccount = readStore().accounts[pid];
    const requestedClientId = isRealIssuedClientId(existingAccount?.clientId)
      ? existingAccount.clientId.trim()
      : OPENAI_DYNAMIC_CLIENT_ID;

    const state = base64UrlEncode(crypto.randomBytes(24));
    const nonce = base64UrlEncode(crypto.randomBytes(24));
    const codeVerifier = base64UrlEncode(crypto.randomBytes(32));
    const codeChallenge = base64UrlEncode(
      crypto.createHash("sha256").update(codeVerifier).digest()
    );

    pendingFlows.set(state, {
      state,
      nonce,
      codeVerifier,
      redirectUri: normalizedRedirect,
      providerId: pid,
      ...(resolvedDisplayName ? { displayName: resolvedDisplayName } : {}),
      requestedClientId,
      createdAt: Date.now(),
    });
    flowResults.set(state, {
      state,
      providerId: pid,
      status: "pending",
      updatedAt: Date.now(),
    });

    const authUrl = new URL(OPENAI_AUTHORIZE_ENDPOINT);
    authUrl.searchParams.set("client_id", requestedClientId);
    authUrl.searchParams.set("redirect_uri", normalizedRedirect);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", OPENAI_OAUTH_SCOPE);
    authUrl.searchParams.set("resource", OPENAI_API_BASE);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("nonce", nonce);
    authUrl.searchParams.set("ext_agent_host_id", hostId);
    if (requestedClientId === OPENAI_DYNAMIC_CLIENT_ID) {
      authUrl.searchParams.set("agent_name_hint", String(agentNameHint || "TwinkleBot").trim());
    }

    return {
      state,
      authorizeUrl: authUrl.toString(),
      redirectUri: normalizedRedirect,
      providerId: pid,
      hostId,
    };
  }

  async function postTokenForm(params: Record<string, string>): Promise<Record<string, any>> {
    const body = new URLSearchParams(params).toString();
    const res = await fetchImpl(OPENAI_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
    });
    const rawText = await res.text();
    let parsed: any = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const msg =
        parsed?.error_description ||
        parsed?.error?.message ||
        parsed?.error ||
        rawText ||
        `OAuth token request failed (${res.status})`;
      const err: any = new Error(String(msg));
      err.status = res.status;
      throw err;
    }
    return parsed || {};
  }

  async function fetchAvailableModelsDetailed(providerId: string): Promise<{
    models: string[];
    source: "remote" | "fallback";
    status?: number;
    error?: string;
    rawCount?: number;
  }> {
    const pid = String(providerId || "").trim();
    if (!pid || !hasConnectedAccount(pid)) {
      return {
        models: [...DEFAULT_CHATGPT_OAUTH_MODELS],
        source: "fallback",
        error: "not_connected",
      };
    }

    const requestModels = async (token: string) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25_000);
      try {
        return await fetchImpl(`${OPENAI_API_BASE}/models`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      let token = await getValidAccessToken(pid);
      let res = await requestModels(token);
      if (res.status === 401) {
        token = await getValidAccessToken(pid, { forceRefresh: true });
        res = await requestModels(token);
      }
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        let parsedErr: any = null;
        try {
          parsedErr = errBody ? JSON.parse(errBody) : null;
        } catch {
          parsedErr = null;
        }
        const reason =
          parsedErr?.error?.message ||
          parsedErr?.detail ||
          parsedErr?.message ||
          errBody.slice(0, 180) ||
          `HTTP ${res.status}`;
        return {
          models: [...DEFAULT_CHATGPT_OAUTH_MODELS],
          source: "fallback",
          status: res.status,
          error: String(reason),
        };
      }
      const json: any = await res.json();
      const rawList = Array.isArray(json?.data)
        ? json.data
        : Array.isArray(json?.models)
          ? json.models
          : [];
      const filtered = filterAndSortChatGptModels(rawList);
      if (filtered.length > 0) {
        return {
          models: filtered,
          source: "remote",
          status: res.status,
          rawCount: rawList.length,
        };
      }
      return {
        models: [...DEFAULT_CHATGPT_OAUTH_MODELS],
        source: "fallback",
        status: res.status,
        rawCount: rawList.length,
        error: "no_eligible_models",
      };
    } catch (err: any) {
      return {
        models: [...DEFAULT_CHATGPT_OAUTH_MODELS],
        source: "fallback",
        error: String(err?.message || err || "fetch_failed"),
      };
    }
  }

  async function fetchAvailableModels(providerId: string): Promise<string[]> {
    const detailed = await fetchAvailableModelsDetailed(providerId);
    return detailed.models;
  }

  async function handleCallback({
    code,
    state,
    clientId,
    issuedClientId,
    error,
    errorDescription,
  }: {
    code?: string;
    state?: string;
    clientId?: string;
    issuedClientId?: string;
    error?: string;
    errorDescription?: string;
  }) {
    pruneFlows();
    const stateKey = String(state || "").trim();
    const pending = stateKey ? pendingFlows.get(stateKey) : undefined;
    if (!pending) {
      throw new Error("OAuth 授权状态无效或已过期，请返回 TwinkleBot 重新点击登录。");
    }
    pendingFlows.delete(stateKey);

    const recordError = (msg: string) => {
      flowResults.set(stateKey, {
        state: stateKey,
        providerId: pending.providerId,
        status: "error",
        error: msg,
        updatedAt: Date.now(),
      });
    };

    if (error) {
      const msg = String(errorDescription || error || "ChatGPT 授权被取消或拒绝");
      recordError(msg);
      throw new Error(msg);
    }

    const authCode = String(code || "").trim();
    if (!authCode) {
      const msg = "回调缺少授权码 (code)，请重试。";
      recordError(msg);
      throw new Error(msg);
    }

    const callbackIssuedId = isRealIssuedClientId(issuedClientId)
      ? issuedClientId.trim()
      : isRealIssuedClientId(clientId)
        ? clientId.trim()
        : "";
    const exchangeClientId = callbackIssuedId || pending.requestedClientId;

    let tokenJson: Record<string, any>;
    try {
      tokenJson = await postTokenForm({
        grant_type: "authorization_code",
        client_id: exchangeClientId,
        code: authCode,
        code_verifier: pending.codeVerifier,
        redirect_uri: pending.redirectUri,
        resource: OPENAI_API_BASE,
      });
    } catch (err: any) {
      const msg = err?.message || "换取 ChatGPT 访问令牌失败";
      recordError(msg);
      throw new Error(msg);
    }

    const accessToken = String(tokenJson.access_token || "").trim();
    if (!accessToken) {
      const msg = "OpenAI 未返回 access_token，请重试。";
      recordError(msg);
      throw new Error(msg);
    }

    const idToken = typeof tokenJson.id_token === "string" ? tokenJson.id_token.trim() : "";
    const idPayload = decodeJwtPayload(idToken);
    if (idPayload?.nonce && idPayload.nonce !== pending.nonce) {
      const msg = "OIDC nonce 校验失败，已拒绝本次登录响应。";
      recordError(msg);
      throw new Error(msg);
    }

    const grantedScopes = extractScopesList(tokenJson.scope, accessToken);
    const grantedPlanUsage = grantedScopes.includes(OPENAI_PLAN_USAGE_SCOPE);
    if (!grantedPlanUsage) {
      const msg =
        "未授予 ChatGPT 订阅额度使用权限（chatgpt.tokens.use.direct）。请确认账号已开通 ChatGPT Plus/Pro，并在授权确认页勾选允许使用订阅额度。";
      recordError(msg);
      throw new Error(msg);
    }

    const tokenIssuedId = isRealIssuedClientId(tokenJson.issued_client_id)
      ? tokenJson.issued_client_id.trim()
      : isRealIssuedClientId(tokenJson.client_id)
        ? tokenJson.client_id.trim()
        : "";
    const persistedClientId =
      tokenIssuedId ||
      callbackIssuedId ||
      (isRealIssuedClientId(pending.requestedClientId) ? pending.requestedClientId : "");

    const atPayload = decodeJwtPayload(accessToken);
    const authClaim =
      (idPayload?.["https://openai.com/auth"] as Record<string, any> | undefined) ||
      (atPayload?.["https://openai.com/auth"] as Record<string, any> | undefined);

    const expiresInSec = Number(tokenJson.expires_in || 3600);
    const now = Date.now();
    const account: ChatGptOAuthAccount = {
      providerId: pending.providerId,
      clientId: persistedClientId,
      accessToken,
      refreshToken: String(tokenJson.refresh_token || "").trim(),
      ...(idToken ? { idToken } : {}),
      scope: grantedScopes.join(" "),
      grantedPlanUsage: true,
      expiresAt: now + (Number.isFinite(expiresInSec) && expiresInSec > 0 ? expiresInSec : 3600) * 1000,
      updatedAt: now,
      ...(idPayload?.email ? { email: String(idPayload.email) } : {}),
      ...(idPayload?.name ? { name: String(idPayload.name) } : {}),
      ...(idPayload?.sub ? { sub: String(idPayload.sub) } : {}),
      ...(authClaim?.chatgpt_plan_type ? { planType: String(authClaim.chatgpt_plan_type) } : {}),
    };

    const store = readStore();
    writeStore({
      hostId: store.hostId || ensureHostId(),
      accounts: {
        ...store.accounts,
        [pending.providerId]: account,
      },
    });

    const models = await fetchAvailableModels(pending.providerId);
    flowResults.set(stateKey, {
      state: stateKey,
      providerId: pending.providerId,
      status: "connected",
      models,
      updatedAt: Date.now(),
    });

    return {
      providerId: pending.providerId,
      displayName: pending.displayName,
      account: getSanitizedAccount(pending.providerId),
      models,
    };
  }

  async function refreshAccountToken(providerId: string): Promise<string> {
    const pid = String(providerId || "").trim();
    const store = readStore();
    const acc = store.accounts[pid];
    if (!acc) {
      throw new Error("尚未连接 ChatGPT 账号，请先完成登录授权。");
    }
    if (!acc.refreshToken) {
      throw new Error("ChatGPT 授权已过期且缺少 refresh_token，请重新登录。");
    }
    const clientIdForRefresh = isRealIssuedClientId(acc.clientId)
      ? acc.clientId
      : OPENAI_DYNAMIC_CLIENT_ID;

    try {
      const tokenJson = await postTokenForm({
        grant_type: "refresh_token",
        client_id: clientIdForRefresh,
        refresh_token: acc.refreshToken,
        resource: OPENAI_API_BASE,
      });
      const nextAccess = String(tokenJson.access_token || "").trim();
      if (!nextAccess) {
        throw new Error("OpenAI 刷新令牌响应缺少 access_token");
      }
      const nextRefresh = String(tokenJson.refresh_token || "").trim() || acc.refreshToken;
      const nextClientId = isRealIssuedClientId(tokenJson.issued_client_id)
        ? tokenJson.issued_client_id.trim()
        : isRealIssuedClientId(tokenJson.client_id)
          ? tokenJson.client_id.trim()
          : acc.clientId;
      const expiresInSec = Number(tokenJson.expires_in || 3600);
      const nextScope = extractScopesList(tokenJson.scope, nextAccess);

      const latest = readStore();
      const currentAcc = latest.accounts[pid];
      if (!currentAcc || currentAcc.refreshToken !== acc.refreshToken) {
        throw new Error("ChatGPT 账号状态已变更，请重新登录授权。");
      }
      const updatedAcc: ChatGptOAuthAccount = {
        ...currentAcc,
        clientId: nextClientId,
        accessToken: nextAccess,
        refreshToken: nextRefresh,
        ...(typeof tokenJson.id_token === "string" && tokenJson.id_token.trim()
          ? { idToken: tokenJson.id_token.trim() }
          : {}),
        ...(nextScope.length > 0 ? { scope: nextScope.join(" ") } : {}),
        expiresAt:
          Date.now() + (Number.isFinite(expiresInSec) && expiresInSec > 0 ? expiresInSec : 3600) * 1000,
        updatedAt: Date.now(),
        lastError: undefined,
      };
      delete updatedAcc.lastError;
      writeStore({
        hostId: latest.hostId || ensureHostId(),
        accounts: {
          ...latest.accounts,
          [pid]: updatedAcc,
        },
      });
      return nextAccess;
    } catch (err: any) {
      const msg = `ChatGPT OAuth 令牌刷新失败，请重新登录授权：${err?.message || "unknown error"}`;
      const latest = readStore();
      if (latest.accounts[pid] && latest.accounts[pid].refreshToken === acc.refreshToken) {
        writeStore({
          hostId: latest.hostId || ensureHostId(),
          accounts: {
            ...latest.accounts,
            [pid]: {
              ...latest.accounts[pid],
              lastError: msg,
              updatedAt: Date.now(),
            },
          },
        });
      }
      throw new Error(msg);
    }
  }

  async function getValidAccessToken(
    providerId: string,
    { forceRefresh = false }: { forceRefresh?: boolean } = {}
  ): Promise<string> {
    const pid = String(providerId || "").trim();
    const acc = readStore().accounts[pid];
    if (!acc) {
      throw new Error("尚未连接 ChatGPT 账号，请先完成登录授权。");
    }
    if (acc.grantedPlanUsage === false) {
      throw new Error("该 ChatGPT 授权未包含订阅额度权限，请重新登录并勾选授权。");
    }
    if (
      !forceRefresh &&
      acc.accessToken &&
      acc.expiresAt - Date.now() > TOKEN_REFRESH_BUFFER_MS
    ) {
      return acc.accessToken;
    }

    const inflight = refreshLocks.get(pid);
    if (inflight) return inflight;

    const promise = refreshAccountToken(pid).finally(() => {
      if (refreshLocks.get(pid) === promise) {
        refreshLocks.delete(pid);
      }
    });
    refreshLocks.set(pid, promise);
    return promise;
  }

  async function disconnect(providerId: string): Promise<void> {
    const pid = String(providerId || "").trim();
    if (!pid) return;
    const store = readStore();
    const acc = store.accounts[pid];
    if (!acc) return;

    const tokenToRevoke = acc.refreshToken || acc.accessToken;
    if (tokenToRevoke) {
      try {
        const params: Record<string, string> = { token: tokenToRevoke };
        if (isRealIssuedClientId(acc.clientId)) {
          params.client_id = acc.clientId;
        }
        await fetchImpl(OPENAI_REVOKE_ENDPOINT, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams(params).toString(),
        });
      } catch {
        // Best-effort revocation; always remove local credentials below
      }
    }

    const latest = readStore();
    if (latest.accounts[pid]) {
      const nextAccounts = { ...latest.accounts };
      delete nextAccounts[pid];
      writeStore({
        hostId: latest.hostId,
        accounts: nextAccounts,
      });
    }
  }

  return {
    startAuthorization,
    handleCallback,
    getValidAccessToken,
    fetchAvailableModels,
    fetchAvailableModelsDetailed,
    disconnect,
    hasConnectedAccount,
    getSanitizedAccount,
    getFlowResult,
  };
}

export type OpenAiOAuthManager = ReturnType<typeof createOpenAiOAuthManager>;
