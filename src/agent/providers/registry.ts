import crypto from "node:crypto";
import { OPENAI_IMAGE_MODEL_PRESETS } from "../../shared/openai-image-models.js";
import type {
  BillingCurrency,
  ProviderEntry,
  ProviderType,
  RoutingSettings,
  RoutingTierRef,
  SanitizedProvider,
} from "../../shared/config.js";
import type { GeminiVertexRuntime } from "../../lib/gcp-env.js";
import { filterAndSortChatGptModels, type OpenAiOAuthManager } from "../../lib/openai-oauth.js";
import { createGeminiDriver } from "./gemini-driver.js";
import { createOpenAiCompatDriver } from "./openai-compat-driver.js";
import { createOpenAiResponsesDriver } from "./openai-responses-driver.js";

export const PROVIDER_TYPES: ProviderType[] = [
  "gemini",
  "openai",
  "deepseek",
  "minimax",
  "openai-compatible",
];

interface ProviderPreset {
  type: ProviderType;
  name: string;
  baseUrl: string;
  billingCurrency: BillingCurrency;
  models: string[];
  imageModels: string[];
}

export const DEFAULT_PROVIDER_PRESETS: Record<string, ProviderPreset> = Object.freeze({
  gemini: Object.freeze({
    type: "gemini",
    name: "Google Gemini",
    baseUrl: "",
    billingCurrency: "USD",
    models: ["gemini-4-hydrogen", "gemini-4-argon", "gemini-4-carbon"],
    imageModels: [
      "gemini-3.1-flash-image",
      "gemini-3-pro-image",
      "gemini-2.5-flash-image",
    ],
  }),
  openai: Object.freeze({
    type: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    billingCurrency: "USD",
    models: ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra"],
    imageModels: [...OPENAI_IMAGE_MODEL_PRESETS],
  }),
  deepseek: Object.freeze({
    type: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    billingCurrency: "CNY",
    models: ["deepseek-flash", "deepseek-v4-pro"],
    imageModels: [],
  }),
  minimax: Object.freeze({
    type: "minimax",
    name: "MiniMax",
    baseUrl: "https://api.minimax.cn/v1",
    billingCurrency: "CNY",
    models: ["MiniMax-M4", "MiniMax-M3.1-Flash"],
    imageModels: [],
  }),
  "openai-compatible": Object.freeze({
    type: "openai-compatible",
    name: "自定义 OpenAI 兼容",
    baseUrl: "",
    billingCurrency: "USD",
    models: [],
    imageModels: [],
  }),
});

export function defaultBillingCurrencyForType(type: ProviderType): BillingCurrency {
  return type === "deepseek" || type === "minimax" ? "CNY" : "USD";
}

export function normalizeBillingCurrency(
  raw: unknown,
  providerType: ProviderType = "openai-compatible"
): BillingCurrency {
  const s = String(raw || "").trim().toUpperCase();
  if (s === "CNY" || s === "RMB") return "CNY";
  if (s === "USD") return "USD";
  return defaultBillingCurrencyForType(providerType);
}

export function normalizeProviderEntry(raw: Record<string, any> = {}): ProviderEntry {
  const src = raw && typeof raw === "object" ? raw : {};
  const rawTypeStr = String(src.type || "").trim().toLowerCase();
  // Seamlessly migrate legacy standalone "vertex" entries into unified "gemini"
  const migratedTypeStr = rawTypeStr === "vertex" ? "gemini" : rawTypeStr;
  const type: ProviderType = PROVIDER_TYPES.includes(migratedTypeStr as ProviderType)
    ? (migratedTypeStr as ProviderType)
    : "openai-compatible";
  const preset = DEFAULT_PROVIDER_PRESETS[type];
  const id =
    typeof src.id === "string" && src.id.trim()
      ? src.id.trim()
      : `${type}-${crypto.randomUUID().slice(0, 8)}`;
  const modelsRaw = Array.isArray(src.models)
    ? src.models
    : typeof src.models === "string"
      ? src.models.split(/[\n,]/)
      : preset.models;
  const models = [
    ...new Set(modelsRaw.map((m) => String(m || "").trim()).filter(Boolean)),
  ];
  const imageModelsRaw = Array.isArray(src.imageModels)
    ? src.imageModels
    : typeof src.imageModels === "string"
      ? src.imageModels.split(/[\n,]/)
      : preset.imageModels || [];
  const imageModels = [
    ...new Set(imageModelsRaw.map((m) => String(m || "").trim()).filter(Boolean)),
  ];

  const rawName = String(src.name || "").trim();
  const effectiveName =
    rawTypeStr === "vertex" && (!rawName || /vertex/i.test(rawName))
      ? preset.name
      : rawName || preset.name;

  return {
    id,
    type,
    name: effectiveName.slice(0, 48) || preset.name,
    apiKey: String(src.apiKey || "").trim(),
    baseUrl: String(src.baseUrl ?? preset.baseUrl).trim().replace(/\/+$/, ""),
    models,
    imageModels: type === "openai" && src.authMode === "chatgpt-oauth" ? [] : imageModels,
    billingCurrency: normalizeBillingCurrency(src.billingCurrency, type),
    ...(type === "openai"
      ? { authMode: src.authMode === "chatgpt-oauth" ? ("chatgpt-oauth" as const) : ("api-key" as const) }
      : {}),
    enabled: src.enabled !== false,
  };
}

export function isOpenAiUsingChatGptOAuth(
  provider: ProviderEntry | null | undefined
): boolean {
  return Boolean(provider && provider.type === "openai" && provider.authMode === "chatgpt-oauth");
}

export function parseApiKeyEnvRef(rawValue = ""): string | null {
  const s = String(rawValue || "").trim();
  if (!s) return null;
  if (s.startsWith("env:") || s.startsWith("$")) {
    const explicitMatch = s.match(/^(?:env:|\$\{?)([A-Za-z_][A-Za-z0-9_]*)\}?$/);
    return explicitMatch ? explicitMatch[1] : null;
  }
  if (/^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(s)) {
    return s;
  }
  return null;
}

export function resolveProviderApiKey(
  rawValue = "",
  env: Record<string, string | undefined> = process.env
): string {
  const s = String(rawValue || "").trim();
  if (!s) return "";
  const envName = parseApiKeyEnvRef(s);
  if (envName) {
    return String(env?.[envName] || "").trim();
  }
  return s;
}

export function isGeminiUsingGcpVertex(
  provider: ProviderEntry | null | undefined,
  env: Record<string, string | undefined> = process.env,
  geminiVertexRuntime?: GeminiVertexRuntime | null
): boolean {
  if (!provider || provider.type !== "gemini") return false;
  if (!geminiVertexRuntime?.vertexActive) return false;
  const resolvedKey = resolveProviderApiKey(provider.apiKey, env);
  return !resolvedKey;
}

export function isProviderUsable(
  provider: ProviderEntry | null | undefined,
  env: Record<string, string | undefined> = process.env,
  geminiVertexRuntime?: GeminiVertexRuntime | null,
  openAiOAuth?: Pick<OpenAiOAuthManager, "hasConnectedAccount"> | null
): boolean {
  if (!provider || provider.enabled === false) return false;
  const hasModels = Array.isArray(provider.models) && provider.models.length > 0;
  const hasImageModels =
    Array.isArray(provider.imageModels) && provider.imageModels.length > 0;
  if (!hasModels && !hasImageModels) return false;
  if (isGeminiUsingGcpVertex(provider, env, geminiVertexRuntime)) {
    return true;
  }
  if (isOpenAiUsingChatGptOAuth(provider)) {
    return Boolean(openAiOAuth?.hasConnectedAccount?.(provider.id));
  }
  const resolvedKey = resolveProviderApiKey(provider.apiKey, env);
  if (provider.type === "openai-compatible") {
    return Boolean(resolvedKey || provider.baseUrl);
  }
  return Boolean(resolvedKey);
}

export interface FallbackEnvOptions {
  geminiApiKey?: string;
  geminiVertexRuntime?: GeminiVertexRuntime | null;
}

export function normalizeProvidersConfig(
  rawProviders: unknown,
  fallbackEnv: string | FallbackEnvOptions = ""
): ProviderEntry[] {
  const list = Array.isArray(rawProviders)
    ? rawProviders.map((p) => normalizeProviderEntry(p))
    : [];
  const envOpts: FallbackEnvOptions =
    typeof fallbackEnv === "string"
      ? { geminiApiKey: fallbackEnv }
      : fallbackEnv && typeof fallbackEnv === "object"
        ? fallbackEnv
        : {};
  if (list.length === 0) {
    if (envOpts.geminiVertexRuntime?.vertexActive) {
      return [
        normalizeProviderEntry({
          id: "gemini-default",
          type: "gemini",
          name: "Google Gemini",
          apiKey: "",
          models: DEFAULT_PROVIDER_PRESETS.gemini.models,
          imageModels: [],
          enabled: true,
        }),
      ];
    }
    if (envOpts.geminiApiKey) {
      return [
        normalizeProviderEntry({
          id: "gemini-default",
          type: "gemini",
          name: "Google Gemini",
          apiKey: envOpts.geminiApiKey,
          models: DEFAULT_PROVIDER_PRESETS.gemini.models,
          enabled: true,
        }),
      ];
    }
  }
  return list;
}

export function maskSecretTail(secret = ""): string {
  const s = String(secret || "").trim();
  if (!s) return "";
  if (s.length <= 4) return "••••";
  return `••••${s.slice(-4)}`;
}

export function sanitizeProvidersForClient(
  providers: ProviderEntry[] = [],
  env: Record<string, string | undefined> = process.env,
  geminiVertexRuntime?: GeminiVertexRuntime | null,
  openAiOAuth?: Pick<OpenAiOAuthManager, "getSanitizedAccount"> | null
): SanitizedProvider[] {
  return (Array.isArray(providers) ? providers : []).map((p) => {
    const clean: any = { ...p };
    const key = clean.apiKey || "";
    delete clean.apiKey;
    const envName = parseApiKeyEnvRef(key);
    const resolvedKey = resolveProviderApiKey(key, env);
    const gcpVertex = isGeminiUsingGcpVertex(p, env, geminiVertexRuntime);
    const chatGptOAuth = isOpenAiUsingChatGptOAuth(p);
    const oauthStatus = chatGptOAuth
      ? openAiOAuth?.getSanitizedAccount?.(p.id) || { connected: false }
      : undefined;
    return {
      ...clean,
      hasApiKey: chatGptOAuth ? Boolean(oauthStatus?.connected) : Boolean(resolvedKey),
      apiKeySource: chatGptOAuth ? "" : envName ? "env" : key ? "literal" : "",
      ...(envName && !chatGptOAuth ? { apiKeyEnvName: envName } : {}),
      ...(p.type === "gemini"
        ? {
            authMode: gcpVertex ? ("gcp-vertex" as const) : ("ai-studio" as const),
            ...(gcpVertex && geminiVertexRuntime
              ? {
                  gcpVertexLabel: `GCP Vertex AI · ${geminiVertexRuntime.project} (${geminiVertexRuntime.location})`,
                }
              : {}),
          }
        : p.type === "openai"
          ? {
              authMode: chatGptOAuth ? ("chatgpt-oauth" as const) : ("api-key" as const),
              ...(chatGptOAuth ? { chatgptOauth: oauthStatus } : {}),
            }
          : {}),
      maskedApiKey: gcpVertex
        ? "GCP 服务账号 (ADC)"
        : chatGptOAuth
          ? oauthStatus?.connected
            ? oauthStatus.email
              ? `ChatGPT (${oauthStatus.email})`
              : "ChatGPT OAuth"
            : ""
          : envName
            ? resolvedKey
              ? `ENV:${envName} (${maskSecretTail(resolvedKey)})`
              : `ENV:${envName} (未设置)`
            : maskSecretTail(resolvedKey),
    };
  });
}

export interface CreateDriverOptions {
  env?: Record<string, string | undefined>;
  geminiVertexRuntime?: GeminiVertexRuntime | null;
  openAiOAuth?: Pick<
    OpenAiOAuthManager,
    "hasConnectedAccount" | "getSanitizedAccount" | "getValidAccessToken"
  > | null;
  client?: any;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function createDriverForProvider(
  provider: ProviderEntry,
  opts: CreateDriverOptions = {}
) {
  if (!provider) {
    throw new Error("Provider configuration is required");
  }
  const resolvedApiKey = resolveProviderApiKey(provider.apiKey, opts.env);
  if (provider.type === "gemini") {
    if (isGeminiUsingGcpVertex(provider, opts.env, opts.geminiVertexRuntime)) {
      return createGeminiDriver({
        vertexai: true,
        project: opts.geminiVertexRuntime!.project,
        location: opts.geminiVertexRuntime!.location,
        baseUrl: provider.baseUrl || undefined,
        client: opts.client,
        timeoutMs: opts.timeoutMs,
      });
    }
    return createGeminiDriver({
      vertexai: false,
      apiKey: resolvedApiKey,
      baseUrl: provider.baseUrl || undefined,
      client: opts.client,
      timeoutMs: opts.timeoutMs,
    });
  }
  if (isOpenAiUsingChatGptOAuth(provider)) {
    if (!opts.openAiOAuth) {
      throw new Error("ChatGPT OAuth 授权管理器未初始化");
    }
    const oAuth = opts.openAiOAuth;
    return createOpenAiResponsesDriver({
      getAccessToken: (tokenOpts) => oAuth.getValidAccessToken(provider.id, tokenOpts),
      baseUrl: provider.baseUrl || DEFAULT_PROVIDER_PRESETS.openai.baseUrl,
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.timeoutMs,
    });
  }
  return createOpenAiCompatDriver({
    apiKey: resolvedApiKey,
    baseUrl: provider.baseUrl || DEFAULT_PROVIDER_PRESETS[provider.type]?.baseUrl,
    providerType: provider.type,
    providerId: provider.id,
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.timeoutMs,
  });
}

export interface TestProviderConnectionResult {
  ok: boolean;
  latencyMs: number;
  model?: string;
  error?: string;
}

export async function testProviderConnection(
  rawProvider: Record<string, any> = {},
  opts: CreateDriverOptions = {}
): Promise<TestProviderConnectionResult> {
  if (String(rawProvider.type || "").trim().toLowerCase() === "vertex") {
    return {
      ok: false,
      latencyMs: 0,
      error:
        "独立 Vertex AI 供应商已合并至 Google Gemini；仅在 GCP 云服务器部署且设置 GOOGLE_GENAI_USE_VERTEXAI=true 时自动启用，本地与非 GCP 环境请使用 Google Gemini (GEMINI_API_KEY)",
    };
  }
  const provider = normalizeProviderEntry(rawProvider);
  if (isOpenAiUsingChatGptOAuth(provider)) {
    if (!opts.openAiOAuth?.hasConnectedAccount?.(provider.id)) {
      return {
        ok: false,
        latencyMs: 0,
        error: "尚未完成 ChatGPT 账号授权，请先点击登录授权",
      };
    }
  } else {
    const envName = parseApiKeyEnvRef(provider.apiKey);
    const resolvedApiKey = resolveProviderApiKey(provider.apiKey, opts.env);
    if (envName && !resolvedApiKey) {
      return {
        ok: false,
        latencyMs: 0,
        error: `环境变量 ${envName} 未设置或为空`,
      };
    }
    const gcpVertex = isGeminiUsingGcpVertex(
      provider,
      opts.env,
      opts.geminiVertexRuntime
    );
    if (!resolvedApiKey && !gcpVertex && provider.type !== "openai-compatible") {
      if (provider.type === "gemini" && opts.geminiVertexRuntime?.blockedReason) {
        return {
          ok: false,
          latencyMs: 0,
          error: opts.geminiVertexRuntime.blockedReason,
        };
      }
      return { ok: false, latencyMs: 0, error: "API Key 不能为空" };
    }
  }
  if (provider.type === "openai-compatible" && !provider.baseUrl) {
    return { ok: false, latencyMs: 0, error: "自定义兼容接口必须填写 Base URL" };
  }
  const targetModel =
    String(rawProvider.model || "").trim() ||
    provider.models[0] ||
    DEFAULT_PROVIDER_PRESETS[provider.type]?.models?.[0] ||
    "";
  if (!targetModel) {
    return { ok: false, latencyMs: 0, error: "请至少填写一个模型名称用于连通性测试" };
  }

  const startedAt = Date.now();
  try {
    const driver = createDriverForProvider(provider, opts);
    const turn = await driver.nextTurn({
      model: targetModel,
      thinkingLevel: "low",
      timeoutMs: opts.timeoutMs || 15_000,
      systemInstruction: "Reply with OK.",
      input: [{ type: "user_input", content: [{ type: "text", text: "ping" }] }],
    });
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      model: turn?.usedModel || targetModel,
    };
  } catch (err: any) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      model: targetModel,
      error: err?.message || "连接测试失败",
    };
  }
}

export interface FetchProviderModelsResult {
  ok: boolean;
  models: string[];
  imageModels?: string[];
  source: "remote" | "fallback";
  upstreamStatus?: number;
  warning?: string;
  error?: string;
}

function buildModelsListUrl(rawBaseUrl: string): string {
  const clean = String(rawBaseUrl || "")
    .trim()
    .replace(/\/+(?:chat\/completions|responses)\/?$/i, "")
    .replace(/\/+$/, "");
  return `${clean}/models`;
}

function rankDeepSeekModel(id: string): number {
  const s = id.toLowerCase();
  if (s === "deepseek-flash") return 1;
  if (s === "deepseek-v4-pro") return 2;
  const verMatch = /^deepseek-v(\d+)(?:\.(\d+))?(.*)$/.exec(s);
  if (verMatch) {
    const major = Number(verMatch[1] || 0);
    const minor = Number(verMatch[2] || 0);
    const tail = verMatch[3] || "";
    const flashBoost = /flash/.test(tail) ? 0 : /pro/.test(tail) ? 1 : 2;
    return 1_000 - major * 100 - minor * 10 + flashBoost;
  }
  if (/flash/.test(s)) return 1_200;
  if (/pro/.test(s)) return 1_300;
  if (s === "deepseek-chat") return 2_000;
  if (s === "deepseek-reasoner") return 2_100;
  return 3_000;
}

function rankGeminiModel(id: string): number {
  const s = id.toLowerCase();
  const verMatch = /^gemini-(\d+)(?:\.(\d+))?(.*)$/.exec(s);
  if (verMatch) {
    const major = Number(verMatch[1] || 0);
    const minor = Number(verMatch[2] || 0);
    const tail = verMatch[3] || "";
    let tierRank = 5;
    if (/hydrogen|flash-lite|nano/.test(tail)) tierRank = 1;
    else if (/argon|flash/.test(tail)) tierRank = 2;
    else if (/carbon|pro/.test(tail)) tierRank = 3;
    else if (/neon|ultra/.test(tail)) tierRank = 4;
    if (/exp|preview/.test(tail)) tierRank += 10;
    return 10_000 - major * 1_000 - minor * 50 + tierRank;
  }
  return 20_000;
}

function filterAndSortDeepSeekModels(rawList: any[]): string[] {
  const EXCLUDE_DS = /(?:embed|rerank|ocr|whisper|tts|audio)/i;
  const seen = new Set<string>();
  const picked: string[] = [];
  for (const item of rawList) {
    const id = typeof item === "string" ? item.trim() : String(item?.id || item?.slug || "").trim();
    if (!id || seen.has(id)) continue;
    if (EXCLUDE_DS.test(id)) continue;
    seen.add(id);
    picked.push(id);
  }
  picked.sort((a, b) => rankDeepSeekModel(a) - rankDeepSeekModel(b) || a.localeCompare(b));
  return picked.slice(0, 24);
}

function rankMiniMaxModel(id: string): number {
  const s = id.toLowerCase();
  if (s === "minimax-m4") return 1;
  if (s === "minimax-m3.1-flash") return 2;
  if (s === "minimax-m3") return 3;
  const verMatch = /^minimax-m(\d+)(?:\.(\d+))?(.*)$/.exec(s);
  if (verMatch) {
    const major = Number(verMatch[1] || 0);
    const minor = Number(verMatch[2] || 0);
    const tail = verMatch[3] || "";
    const fastBoost = /flash|highspeed|lightning/.test(tail) ? 0 : 1;
    return 1_000 - major * 100 - minor * 10 + fastBoost;
  }
  return 5_000;
}

function filterAndSortMiniMaxModels(rawList: any[]): string[] {
  // Only language models are usable through the OpenAI-compatible chat endpoint;
  // image / video / speech / embedding models use different protocols.
  const TEXT_MODEL = /^minimax-m\d/i;
  const seen = new Set<string>();
  const picked: string[] = [];
  for (const item of rawList) {
    const id = typeof item === "string" ? item.trim() : String(item?.id || item?.slug || "").trim();
    if (!id || seen.has(id)) continue;
    if (!TEXT_MODEL.test(id)) continue;
    seen.add(id);
    picked.push(id);
  }
  picked.sort((a, b) => rankMiniMaxModel(a) - rankMiniMaxModel(b) || a.localeCompare(b));
  return picked.slice(0, 24);
}

/**
 * MiniMax documents no guaranteed `/models` listing endpoint, so fall back to the
 * curated in-app model list instead of failing the refresh outright.
 */
function minimaxPresetFallback(
  provider: ProviderEntry,
  extra: { upstreamStatus?: number; error?: string } = {}
): FetchProviderModelsResult | null {
  if (provider.type !== "minimax") return null;
  return {
    ok: true,
    models: [...DEFAULT_PROVIDER_PRESETS.minimax.models],
    source: "fallback",
    ...(extra.upstreamStatus ? { upstreamStatus: extra.upstreamStatus } : {}),
    ...(extra.error
      ? { warning: `模型列表接口不可用，已回退到内置模型（${extra.error}）` }
      : {}),
  };
}

function filterGenericCompatModels(rawList: any[]): string[] {
  const EXCLUDE_COMPAT = /(?:embed|embedding|whisper|tts|moderation|rerank)/i;
  const seen = new Set<string>();
  const allIds: string[] = [];
  for (const item of rawList) {
    const id = typeof item === "string" ? item.trim() : String(item?.id || item?.slug || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    allIds.push(id);
  }
  const chatOnly = allIds.filter((id) => !EXCLUDE_COMPAT.test(id));
  return (chatOnly.length > 0 ? chatOnly : allIds).slice(0, 40);
}

/**
 * Queries the provider's remote model listing endpoint (DeepSeek / OpenAI /
 * OpenAI-Compatible `/models` or Gemini AI Studio `v1beta/models`).
 */
export async function fetchProviderModels(
  rawProvider: Partial<ProviderEntry> & { id?: string } = {},
  opts: {
    env?: Record<string, string | undefined>;
    geminiVertexRuntime?: GeminiVertexRuntime | null;
    openAiOAuth?: OpenAiOAuthManager | null;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<FetchProviderModelsResult> {
  const fetchFn = opts.fetchImpl || globalThis.fetch;
  const timeoutMs = Math.max(2_000, Number(opts.timeoutMs || 25_000));
  const provider = normalizeProviderEntry({
    ...rawProvider,
    id: rawProvider.id || rawProvider.type || "tmp-models",
    models: Array.isArray(rawProvider.models) ? rawProvider.models : [],
  });

  if (provider.type === "openai" && provider.authMode === "chatgpt-oauth") {
    if (!opts.openAiOAuth) {
      return {
        ok: false,
        models: [],
        source: "fallback",
        error: "OpenAI OAuth manager is not initialized",
      };
    }
    const targetPid = String(rawProvider.id || provider.id || "openai-chatgpt").trim() || "openai-chatgpt";
    if (!opts.openAiOAuth.hasConnectedAccount(targetPid)) {
      return {
        ok: false,
        models: [],
        source: "fallback",
        error: "尚未完成 ChatGPT 账号授权",
      };
    }
    const detailed = await opts.openAiOAuth.fetchAvailableModelsDetailed(targetPid);
    return {
      ok: true,
      models: detailed.models,
      source: detailed.source,
      ...(detailed.status ? { upstreamStatus: detailed.status } : {}),
      ...(detailed.error ? { warning: detailed.error } : {}),
    };
  }

  const envName = parseApiKeyEnvRef(provider.apiKey);
  const resolvedApiKey = resolveProviderApiKey(provider.apiKey, opts.env);
  if (envName && !resolvedApiKey) {
    return {
      ok: false,
      models: [],
      source: "fallback",
      error: `环境变量 ${envName} 未设置或为空`,
    };
  }

  if (provider.type === "gemini") {
    const gcpVertex = isGeminiUsingGcpVertex(provider, opts.env, opts.geminiVertexRuntime);
    if (!resolvedApiKey) {
      return {
        ok: false,
        models: [],
        source: "fallback",
        error: gcpVertex
          ? "Vertex AI (ADC) 模式暂不支持自动拉取列表，请手动填写模型"
          : "API Key 不能为空",
      };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(resolvedApiKey)}&pageSize=100`,
        {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: ctrl.signal,
        }
      );
      if (!res.ok) {
        const bodyText = await res.text().catch(() => "");
        let parsed: any = null;
        try {
          parsed = bodyText ? JSON.parse(bodyText) : null;
        } catch {
          parsed = null;
        }
        return {
          ok: false,
          models: [],
          source: "fallback",
          upstreamStatus: res.status,
          error: String(
            parsed?.error?.message || parsed?.message || bodyText.slice(0, 180) || `HTTP ${res.status}`
          ),
        };
      }
      const json: any = await res.json();
      const rawModels = Array.isArray(json?.models) ? json.models : [];
      const EXCLUDE_GEMINI = /(?:embedding|aqa|tts|audio|live|robotics|computer-use|learnlm|gemma|bison|gecko)/i;
      const textIds: string[] = [];
      const imageIds: string[] = [];
      const seenText = new Set<string>();
      const seenImg = new Set<string>();

      for (const item of rawModels) {
        const rawName = String(item?.name || item?.id || "").trim();
        const id = rawName.replace(/^models\//i, "").trim();
        if (!id || EXCLUDE_GEMINI.test(id)) continue;
        const methods = Array.isArray(item?.supportedGenerationMethods)
          ? item.supportedGenerationMethods.map((m: any) => String(m || "").trim())
          : null;
        if (methods && !methods.includes("generateContent") && !/-image/i.test(id)) {
          continue;
        }
        if (!methods && !/^gemini-/i.test(id)) continue;
        if (/-image\b|imagen-/i.test(id)) {
          if (!seenImg.has(id)) {
            seenImg.add(id);
            imageIds.push(id);
          }
        } else if (/^gemini-/i.test(id) && !seenText.has(id)) {
          seenText.add(id);
          textIds.push(id);
        }
      }
      textIds.sort((a, b) => rankGeminiModel(a) - rankGeminiModel(b) || a.localeCompare(b));
      imageIds.sort((a, b) => rankGeminiModel(a) - rankGeminiModel(b) || a.localeCompare(b));
      if (textIds.length === 0 && imageIds.length === 0) {
        return {
          ok: false,
          models: [],
          source: "fallback",
          upstreamStatus: res.status,
          error: "接口未返回可用模型",
        };
      }
      return {
        ok: true,
        models: textIds.slice(0, 16),
        ...(imageIds.length > 0 ? { imageModels: imageIds.slice(0, 8) } : {}),
        source: "remote",
        upstreamStatus: res.status,
      };
    } catch (err: any) {
      return {
        ok: false,
        models: [],
        source: "fallback",
        error: String(err?.message || err || "获取模型列表失败"),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (!resolvedApiKey && provider.type !== "openai-compatible") {
    return { ok: false, models: [], source: "fallback", error: "API Key 不能为空" };
  }
  const baseUrl = provider.baseUrl || DEFAULT_PROVIDER_PRESETS[provider.type]?.baseUrl || "";
  if (!baseUrl) {
    return {
      ok: false,
      models: [],
      source: "fallback",
      error: "请先填写 Base URL 后再刷新模型列表",
    };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (resolvedApiKey) {
      headers.Authorization = `Bearer ${resolvedApiKey}`;
    }
    const res = await fetchFn(buildModelsListUrl(baseUrl), {
      method: "GET",
      headers,
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      let parsed: any = null;
      try {
        parsed = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        parsed = null;
      }
      const upstreamError = String(
        parsed?.error?.message ||
          parsed?.detail ||
          parsed?.message ||
          parsed?.base_resp?.status_msg ||
          bodyText.slice(0, 180) ||
          `HTTP ${res.status}`
      );
      const presetFallback = minimaxPresetFallback(provider, {
        upstreamStatus: res.status,
        error: upstreamError,
      });
      if (presetFallback) return presetFallback;
      return {
        ok: false,
        models: [],
        source: "fallback",
        upstreamStatus: res.status,
        error: upstreamError,
      };
    }
    const json: any = await res.json();
    const rawList = Array.isArray(json?.data)
      ? json.data
      : Array.isArray(json?.models)
        ? json.models
        : [];
    const models =
      provider.type === "openai"
        ? filterAndSortChatGptModels(rawList)
        : provider.type === "deepseek"
          ? filterAndSortDeepSeekModels(rawList)
          : provider.type === "minimax"
            ? filterAndSortMiniMaxModels(rawList)
            : filterGenericCompatModels(rawList);
    const imageModels = provider.type === "openai"
      ? [...new Set<string>(rawList
          .map((item: any) => String(typeof item === "string" ? item : item?.id || item?.slug || "").trim())
          .filter((id: string) => /^gpt-image-(?:[2-9]|[1-9]\d+)(?:[.-]|$)/i.test(id) &&
            !/-\d{4}-\d{2}-\d{2}$/.test(id)))].sort()
      : [];
    if (models.length === 0 && imageModels.length === 0) {
      const upstreamError = Number(json?.base_resp?.status_code)
        ? String(json?.base_resp?.status_msg || "接口返回业务错误")
        : "接口未返回可用模型";
      const presetFallback = minimaxPresetFallback(provider, {
        upstreamStatus: res.status,
        error: upstreamError,
      });
      if (presetFallback) return presetFallback;
      return {
        ok: false,
        models: [],
        source: "fallback",
        upstreamStatus: res.status,
        error: upstreamError,
      };
    }
    return {
      ok: true,
      models,
      ...(imageModels.length > 0 ? { imageModels } : {}),
      source: "remote",
      upstreamStatus: res.status,
    };
  } catch (err: any) {
    const upstreamError = String(err?.message || err || "获取模型列表失败");
    const presetFallback = minimaxPresetFallback(provider, { error: upstreamError });
    if (presetFallback) return presetFallback;
    return {
      ok: false,
      models: [],
      source: "fallback",
      error: upstreamError,
    };
  } finally {
    clearTimeout(timer);
  }
}

function pickTierCandidate(
  candidates: RoutingTierRef[],
  tierKey: "fast" | "medium" | "advanced"
): RoutingTierRef | null {
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0];
  const patterns: Record<"fast" | "medium" | "advanced", RegExp[]> = {
    fast: [/hydrogen/i, /^minimax-m3\.1-flash/i, /flash/i, /\bluna\b|gpt-6(?:\.\d+)?-luna/i, /gpt-5[^a-z0-9]*(mini|nano)/i, /mini/i, /nano/i, /lite/i, /haiku/i, /fast/i],
    medium: [/argon/i, /^minimax-m3$/i, /chat/i, /sonnet/i, /\bsol\b|gpt-6(?:\.\d+)?-sol/i, /\bterra\b|gpt-6(?:\.\d+)?-terra/i, /gpt-5(?!.*(mini|nano|pro|codex))/i, /gpt-4o(?!-mini)/i, /pro(?!-image)/i],
    advanced: [/carbon/i, /^minimax-m4/i, /reasoner/i, /\bastra\b|gpt-6(?:\.\d+)?-astra/i, /gpt-5.*(?:pro|codex)/i, /\bo[134]-/i, /opus/i, /ultra/i, /thinking/i, /pro/i],
  };
  for (const re of patterns[tierKey] || []) {
    const hit = candidates.find((c) => re.test(c.model));
    if (hit) return hit;
  }
  if (tierKey === "fast") return candidates[0];
  if (tierKey === "advanced") return candidates[candidates.length - 1];
  return candidates[Math.min(1, candidates.length - 1)];
}

export function reconcileRoutingTiers(
  providers: ProviderEntry[] = [],
  rawRouting: Partial<RoutingSettings> | Record<string, any> = {},
  env: Record<string, string | undefined> = process.env,
  geminiVertexRuntime?: GeminiVertexRuntime | null,
  openAiOAuth?: Pick<OpenAiOAuthManager, "hasConnectedAccount"> | null
): { routing: RoutingSettings; autoAssigned: boolean } {
  const usable = (Array.isArray(providers) ? providers : []).filter((p) =>
    isProviderUsable(p, env, geminiVertexRuntime, openAiOAuth)
  );
  const candidates: RoutingTierRef[] = [];
  for (const p of usable) {
    for (const m of p.models || []) {
      if (m) candidates.push({ providerId: p.id, model: m });
    }
  }
  const baseRouting: Record<string, any> =
    rawRouting && typeof rawRouting === "object" && !Array.isArray(rawRouting)
      ? { ...rawRouting }
      : {};
  const prevTiers =
    baseRouting.tiers && typeof baseRouting.tiers === "object"
      ? baseRouting.tiers
      : {};
  const nextTiers: NonNullable<RoutingSettings["tiers"]> = {};
  let autoAssigned = false;

  for (const tierKey of ["fast", "medium", "advanced"] as const) {
    const cur = prevTiers[tierKey];
    const stillValid =
      cur &&
      cur.providerId &&
      cur.model &&
      candidates.some(
        (c) => c.providerId === cur.providerId && c.model === cur.model
      );
    if (stillValid) {
      nextTiers[tierKey] = { providerId: cur.providerId, model: cur.model };
    } else {
      const picked = pickTierCandidate(candidates, tierKey);
      if (picked) {
        nextTiers[tierKey] = { ...picked };
        autoAssigned = true;
      }
    }
  }

  if (prevTiers.image?.providerId && prevTiers.image?.model) {
    const imgProviderOk = usable.some(
      (p) =>
        p.id === prevTiers.image.providerId &&
        !isOpenAiUsingChatGptOAuth(p) &&
        ((p.imageModels || []).includes(prevTiers.image.model) ||
          (p.models || []).includes(prevTiers.image.model))
    );
    if (imgProviderOk) {
      nextTiers.image = {
        providerId: prevTiers.image.providerId,
        model: prevTiers.image.model,
      };
    }
  }

  return {
    routing: { ...baseRouting, tiers: nextTiers } as RoutingSettings,
    autoAssigned,
  };
}
