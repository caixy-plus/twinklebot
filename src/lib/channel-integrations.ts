import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import * as lark from "@larksuiteoapi/node-sdk";
import { Api as GrammyApi, InputFile } from "grammy";
import { isSafePublicWebUrl } from "./web-search.js";

export type ChannelSkillId = "feishu-bot" | "telegram-bot";
export type ChannelApprovalMode = "channel_and_app" | "app_only";
export type TelegramConnectionMode = "polling" | "webhook";
export type FeishuConnectionMode = "websocket" | "webhook";
export type FeishuDomain = "feishu" | "lark";

export interface ChannelPendingPairing {
  code: string;
  chatId: string;
  senderId: string;
  senderName?: string;
  createdAt: string;
}

export interface ChannelApprovedChat {
  chatId: string;
  senderId?: string;
  senderName?: string;
  approvedAt: string;
  enabled: boolean;
}

export interface TelegramChannelAccount {
  id: string;
  label: string;
  enabled: boolean;
  connectionMode: TelegramConnectionMode;
  botToken: string;
  webhookSecret: string;
  apiBaseUrl: string;
  proxy: string;
  defaultSessionId: string;
  requirePairing: boolean;
  allowedSenderIds: string[];
  approvedChats: ChannelApprovedChat[];
  pendingPairings: ChannelPendingPairing[];
  approvalMode: ChannelApprovalMode;
  updatedAt?: string;
}

export type TelegramChannelConfig = TelegramChannelAccount;

export interface FeishuChannelAccount {
  id: string;
  label: string;
  enabled: boolean;
  connectionMode: FeishuConnectionMode;
  domain: FeishuDomain;
  apiBaseUrl: string;
  appId: string;
  appSecret: string;
  verificationToken: string;
  encryptKey: string;
  defaultSessionId: string;
  requirePairing: boolean;
  allowedSenderIds: string[];
  approvedChats: ChannelApprovedChat[];
  pendingPairings: ChannelPendingPairing[];
  approvalMode: ChannelApprovalMode;
  updatedAt?: string;
}

export type FeishuChannelConfig = FeishuChannelAccount;

export interface ChannelsAuthStore {
  "telegram-bot": TelegramChannelAccount;
  "feishu-bot": FeishuChannelAccount;
  telegramAccounts: TelegramChannelAccount[];
  feishuAccounts: FeishuChannelAccount[];
  _tgMirrorSig?: string;
  _fsMirrorSig?: string;
}

export const DEFAULT_TELEGRAM_API_BASE = "https://api.telegram.org";
export const DEFAULT_FEISHU_API_BASE = "https://open.feishu.cn";
export const DEFAULT_LARK_API_BASE = "https://open.larksuite.com";
export const DEFAULT_FEISHU_ACCOUNT_ID = "fs_default";
export const DEFAULT_TELEGRAM_ACCOUNT_ID = "tg_default";

export const FEISHU_REACTION_TYPING = "Typing";
export const FEISHU_REACTION_FAILURE = "CrossMark";
export const TG_REACTION_TYPING = "👀";
export const TG_REACTION_FAILURE = "❌";

export function createChannelAccountId(channel: ChannelSkillId): string {
  const prefix = channel === "feishu-bot" ? "fs" : "tg";
  return `${prefix}_${crypto.randomBytes(4).toString("hex")}`;
}

export function sanitizeAccountId(raw: unknown, fallback: string): string {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = crypto.createHash("sha256").update(a, "utf8").digest();
  const hb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

function cleanSecretInput(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (!s) return "";
  // Guard against accidental submission of UI masked placeholders (e.g. "••••••••" or "******")
  if (/^[•*·]+$/.test(s)) return "";
  return s;
}

export function parseWhitelistIds(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw.map((x) => String(x || ""))
    : typeof raw === "string"
      ? raw.split(/[\s,;，；]+/)
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const clean = item.trim().slice(0, 128);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function sanitizeChannelApiBaseUrl(raw: unknown, fallback = ""): string {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) return fallback;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") {
      return fallback;
    }
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const isLoopback = host === "127.0.0.1" || host === "localhost";
    // Only allow public HTTPS endpoints (or explicit local loopback for self-hosted Bot API proxy / tests)
    if (u.protocol === "https:" && isSafePublicWebUrl(u.toString())) {
      return u.toString().replace(/\/+$/, "");
    }
    if (isLoopback) {
      return u.toString().replace(/\/+$/, "");
    }
  } catch {
    // ignore invalid custom URL
  }
  return fallback;
}

export function sanitizeTelegramProxyUrl(raw: unknown, fallback = ""): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    const proto = u.protocol.toLowerCase();
    if (
      proto !== "http:" &&
      proto !== "https:" &&
      proto !== "socks5:" &&
      proto !== "socks5h:"
    ) {
      return fallback;
    }
    if (!u.hostname) return fallback;
    u.pathname = "";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return fallback;
  }
}

export function redactProxyUrlForDisplay(proxyUrl: string): string {
  const clean = String(proxyUrl || "").trim();
  if (!clean) return "";
  try {
    const u = new URL(clean);
    if (!u.username && !u.password) {
      return `${u.protocol}//${u.host}`;
    }
    const user = decodeURIComponent(u.username || "");
    const auth = u.password ? `${user}:••••@` : `${user}@`;
    return `${u.protocol}//${auth}${u.host}`;
  } catch {
    return "";
  }
}

function normalizePendingPairings(raw: unknown): ChannelPendingPairing[] {
  if (!Array.isArray(raw)) return [];
  const out: ChannelPendingPairing[] = [];
  const seenCodes = new Set<string>();
  const seenChats = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const code = String((item as any).code || "").trim();
    const chatId = String((item as any).chatId || "").trim().slice(0, 128);
    if (!code || !chatId || seenCodes.has(code) || seenChats.has(chatId)) continue;
    seenCodes.add(code);
    seenChats.add(chatId);
    const senderId = String((item as any).senderId || chatId).trim().slice(0, 128);
    const senderName = String((item as any).senderName || "").trim().slice(0, 128);
    const createdAt =
      typeof (item as any).createdAt === "string" && (item as any).createdAt
        ? (item as any).createdAt
        : new Date().toISOString();
    out.push({
      code,
      chatId,
      senderId,
      ...(senderName && senderName !== senderId ? { senderName } : {}),
      createdAt,
    });
  }
  return out;
}

function normalizeApprovedChats(raw: unknown): ChannelApprovedChat[] {
  if (!Array.isArray(raw)) return [];
  const out: ChannelApprovedChat[] = [];
  const seenChats = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const chatId = String((item as any).chatId || "").trim().slice(0, 128);
    if (!chatId || seenChats.has(chatId)) continue;
    seenChats.add(chatId);
    const senderId = String((item as any).senderId || "").trim().slice(0, 128);
    const senderName = String((item as any).senderName || "").trim().slice(0, 128);
    const approvedAt =
      typeof (item as any).approvedAt === "string" && (item as any).approvedAt
        ? (item as any).approvedAt
        : new Date().toISOString();
    out.push({
      chatId,
      ...(senderId ? { senderId } : {}),
      ...(senderName ? { senderName } : {}),
      approvedAt,
      enabled: (item as any).enabled !== false,
    });
  }
  return out;
}

export function normalizeTelegramChannelConfig(
  raw: unknown,
  existing?: Partial<TelegramChannelAccount>
): TelegramChannelAccount {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as any) : {};
  const prev = existing || {};
  const incomingToken = cleanSecretInput(src.botToken);
  const incomingSecret = cleanSecretInput(src.webhookSecret);
  const proxyRaw =
    src.clearProxy === true
      ? ""
      : src.proxy !== undefined
        ? src.proxy
        : prev.proxy;
  const sanitizedProxy =
    typeof proxyRaw === "string" && proxyRaw.includes("••••") && prev.proxy
      ? String(prev.proxy)
      : sanitizeTelegramProxyUrl(proxyRaw, String(prev.proxy || ""));
  return {
    id: sanitizeAccountId(src.id !== undefined ? src.id : prev.id, DEFAULT_TELEGRAM_ACCOUNT_ID),
    label:
      typeof src.label === "string"
        ? src.label.trim().slice(0, 80)
        : String(prev.label || ""),
    enabled:
      typeof src.enabled === "boolean" ? src.enabled : Boolean(prev.enabled),
    connectionMode:
      src.connectionMode === "webhook" || src.connectionMode === "polling"
        ? src.connectionMode
        : prev.connectionMode === "webhook"
          ? "webhook"
          : "polling",
    botToken:
      src.clearBotToken === true
        ? ""
        : incomingToken || String(prev.botToken || ""),
    webhookSecret:
      src.clearWebhookSecret === true
        ? ""
        : incomingSecret || String(prev.webhookSecret || ""),
    apiBaseUrl: sanitizeChannelApiBaseUrl(
      src.apiBaseUrl !== undefined ? src.apiBaseUrl : prev.apiBaseUrl,
      DEFAULT_TELEGRAM_API_BASE
    ),
    proxy: sanitizedProxy,
    defaultSessionId:
      typeof src.defaultSessionId === "string"
        ? src.defaultSessionId.trim().slice(0, 128)
        : String(prev.defaultSessionId || ""),
    requirePairing:
      typeof src.requirePairing === "boolean"
        ? src.requirePairing
        : typeof prev.requirePairing === "boolean"
          ? prev.requirePairing
          : true,
    allowedSenderIds:
      src.allowedSenderIds !== undefined
        ? parseWhitelistIds(src.allowedSenderIds)
        : parseWhitelistIds(prev.allowedSenderIds),
    approvedChats:
      src.approvedChats !== undefined
        ? normalizeApprovedChats(src.approvedChats)
        : normalizeApprovedChats(prev.approvedChats),
    pendingPairings:
      src.pendingPairings !== undefined
        ? normalizePendingPairings(src.pendingPairings)
        : normalizePendingPairings(prev.pendingPairings),
    approvalMode:
      src.approvalMode === "app_only" || src.approvalMode === "channel_and_app"
        ? src.approvalMode
        : prev.approvalMode === "app_only"
          ? "app_only"
          : "channel_and_app",
    updatedAt:
      typeof src.updatedAt === "string"
        ? src.updatedAt
        : prev.updatedAt || undefined,
  };
}

export function normalizeFeishuChannelConfig(
  raw: unknown,
  existing?: Partial<FeishuChannelAccount>
): FeishuChannelAccount {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as any) : {};
  const prev = existing || {};
  const domain: FeishuDomain =
    src.domain === "lark" || src.domain === "feishu"
      ? src.domain
      : prev.domain === "lark"
        ? "lark"
        : "feishu";
  const incomingSecret = cleanSecretInput(src.appSecret);
  const incomingVerify = cleanSecretInput(src.verificationToken);
  const incomingEncrypt = cleanSecretInput(src.encryptKey);
  return {
    id: sanitizeAccountId(src.id !== undefined ? src.id : prev.id, DEFAULT_FEISHU_ACCOUNT_ID),
    label:
      typeof src.label === "string"
        ? src.label.trim().slice(0, 80)
        : String(prev.label || ""),
    enabled:
      typeof src.enabled === "boolean" ? src.enabled : Boolean(prev.enabled),
    connectionMode:
      src.connectionMode === "webhook" || src.connectionMode === "websocket"
        ? src.connectionMode
        : prev.connectionMode === "webhook"
          ? "webhook"
          : "websocket",
    domain,
    apiBaseUrl: sanitizeChannelApiBaseUrl(
      src.apiBaseUrl !== undefined ? src.apiBaseUrl : prev.apiBaseUrl,
      ""
    ),
    appId:
      typeof src.appId === "string"
        ? src.appId.trim().slice(0, 128)
        : String(prev.appId || ""),
    appSecret:
      src.clearAppSecret === true
        ? ""
        : incomingSecret || String(prev.appSecret || ""),
    verificationToken:
      src.clearVerificationToken === true
        ? ""
        : incomingVerify || String(prev.verificationToken || ""),
    encryptKey:
      src.clearEncryptKey === true
        ? ""
        : incomingEncrypt || String(prev.encryptKey || ""),
    defaultSessionId:
      typeof src.defaultSessionId === "string"
        ? src.defaultSessionId.trim().slice(0, 128)
        : String(prev.defaultSessionId || ""),
    requirePairing:
      typeof src.requirePairing === "boolean"
        ? src.requirePairing
        : typeof prev.requirePairing === "boolean"
          ? prev.requirePairing
          : true,
    allowedSenderIds:
      src.allowedSenderIds !== undefined
        ? parseWhitelistIds(src.allowedSenderIds)
        : parseWhitelistIds(prev.allowedSenderIds),
    approvedChats:
      src.approvedChats !== undefined
        ? normalizeApprovedChats(src.approvedChats)
        : normalizeApprovedChats(prev.approvedChats),
    pendingPairings:
      src.pendingPairings !== undefined
        ? normalizePendingPairings(src.pendingPairings)
        : normalizePendingPairings(prev.pendingPairings),
    approvalMode:
      src.approvalMode === "app_only" || src.approvalMode === "channel_and_app"
        ? src.approvalMode
        : prev.approvalMode === "app_only"
          ? "app_only"
          : "channel_and_app",
    updatedAt:
      typeof src.updatedAt === "string"
        ? src.updatedAt
        : prev.updatedAt || undefined,
  };
}

function mirrorSignature(obj: unknown): string {
  try {
    return crypto
      .createHash("sha256")
      .update(JSON.stringify(obj || {}), "utf8")
      .digest("hex")
      .slice(0, 12);
  } catch {
    return "";
  }
}

function hasMeaningfulLegacyTelegramData(raw: any): boolean {
  if (!raw || typeof raw !== "object") return false;
  return Boolean(
    raw.enabled ||
      raw.botToken ||
      raw.webhookSecret ||
      raw.proxy ||
      raw.defaultSessionId ||
      (Array.isArray(raw.allowedSenderIds) && raw.allowedSenderIds.length > 0) ||
      (Array.isArray(raw.approvedChats) && raw.approvedChats.length > 0) ||
      (Array.isArray(raw.pendingPairings) && raw.pendingPairings.length > 0) ||
      raw.updatedAt
  );
}

function hasMeaningfulLegacyFeishuData(raw: any): boolean {
  if (!raw || typeof raw !== "object") return false;
  return Boolean(
    raw.enabled ||
      raw.appId ||
      raw.appSecret ||
      raw.verificationToken ||
      raw.encryptKey ||
      raw.defaultSessionId ||
      (Array.isArray(raw.allowedSenderIds) && raw.allowedSenderIds.length > 0) ||
      (Array.isArray(raw.approvedChats) && raw.approvedChats.length > 0) ||
      (Array.isArray(raw.pendingPairings) && raw.pendingPairings.length > 0) ||
      raw.updatedAt
  );
}

export function normalizeChannelsAuthStore(raw: unknown): ChannelsAuthStore {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as any) : {};

  let telegramAccounts: TelegramChannelAccount[];
  if (Array.isArray(src.telegramAccounts)) {
    const seen = new Set<string>();
    telegramAccounts = [];
    for (const item of src.telegramAccounts) {
      const acct = normalizeTelegramChannelConfig(item);
      if (seen.has(acct.id)) continue;
      seen.add(acct.id);
      telegramAccounts.push(acct);
    }
    if (
      telegramAccounts.length > 0 &&
      src["telegram-bot"] &&
      typeof src["telegram-bot"] === "object" &&
      typeof src._tgMirrorSig === "string"
    ) {
      const normalizedLegacy = normalizeTelegramChannelConfig(src["telegram-bot"], {
        id: telegramAccounts[0].id,
      });
      if (
        mirrorSignature(normalizedLegacy) !== src._tgMirrorSig &&
        mirrorSignature(telegramAccounts[0]) === src._tgMirrorSig
      ) {
        telegramAccounts[0] = normalizedLegacy;
      }
    }
  } else if (hasMeaningfulLegacyTelegramData(src["telegram-bot"])) {
    telegramAccounts = [
      normalizeTelegramChannelConfig(src["telegram-bot"], { id: DEFAULT_TELEGRAM_ACCOUNT_ID }),
    ];
  } else {
    telegramAccounts = [];
  }

  let feishuAccounts: FeishuChannelAccount[];
  if (Array.isArray(src.feishuAccounts)) {
    const seen = new Set<string>();
    feishuAccounts = [];
    for (const item of src.feishuAccounts) {
      const acct = normalizeFeishuChannelConfig(item);
      if (seen.has(acct.id)) continue;
      seen.add(acct.id);
      feishuAccounts.push(acct);
    }
    if (
      feishuAccounts.length > 0 &&
      src["feishu-bot"] &&
      typeof src["feishu-bot"] === "object" &&
      typeof src._fsMirrorSig === "string"
    ) {
      const normalizedLegacy = normalizeFeishuChannelConfig(src["feishu-bot"], {
        id: feishuAccounts[0].id,
      });
      if (
        mirrorSignature(normalizedLegacy) !== src._fsMirrorSig &&
        mirrorSignature(feishuAccounts[0]) === src._fsMirrorSig
      ) {
        feishuAccounts[0] = normalizedLegacy;
      }
    }
  } else if (hasMeaningfulLegacyFeishuData(src["feishu-bot"])) {
    feishuAccounts = [
      normalizeFeishuChannelConfig(src["feishu-bot"], { id: DEFAULT_FEISHU_ACCOUNT_ID }),
    ];
  } else {
    feishuAccounts = [];
  }

  const primaryTg =
    telegramAccounts[0] || normalizeTelegramChannelConfig({ id: DEFAULT_TELEGRAM_ACCOUNT_ID });
  const primaryFs =
    feishuAccounts[0] || normalizeFeishuChannelConfig({ id: DEFAULT_FEISHU_ACCOUNT_ID });

  return {
    "telegram-bot": primaryTg,
    "feishu-bot": primaryFs,
    telegramAccounts,
    feishuAccounts,
    _tgMirrorSig: mirrorSignature(primaryTg),
    _fsMirrorSig: mirrorSignature(primaryFs),
  };
}

export function sanitizeTelegramChannelConfig(cfg: TelegramChannelAccount) {
  return {
    id: cfg.id,
    label: cfg.label,
    enabled: cfg.enabled,
    connectionMode: cfg.connectionMode,
    hasBotToken: Boolean(cfg.botToken),
    hasWebhookSecret: Boolean(cfg.webhookSecret),
    apiBaseUrl: cfg.apiBaseUrl,
    proxy: redactProxyUrlForDisplay(cfg.proxy),
    hasProxy: Boolean(cfg.proxy),
    defaultSessionId: cfg.defaultSessionId,
    requirePairing: cfg.requirePairing !== false,
    allowedSenderIds: [...cfg.allowedSenderIds],
    approvedChats: cfg.approvedChats.map((c) => ({ ...c })),
    pendingPairings: cfg.pendingPairings.map((p) => ({ ...p })),
    approvalMode: cfg.approvalMode,
    configured: Boolean(cfg.botToken),
    updatedAt: cfg.updatedAt || null,
  };
}

export function sanitizeFeishuChannelConfig(cfg: FeishuChannelAccount) {
  return {
    id: cfg.id,
    label: cfg.label,
    enabled: cfg.enabled,
    connectionMode: cfg.connectionMode,
    domain: cfg.domain,
    apiBaseUrl: cfg.apiBaseUrl,
    appId: cfg.appId,
    hasAppSecret: Boolean(cfg.appSecret),
    hasVerificationToken: Boolean(cfg.verificationToken),
    hasEncryptKey: Boolean(cfg.encryptKey),
    defaultSessionId: cfg.defaultSessionId,
    requirePairing: cfg.requirePairing !== false,
    allowedSenderIds: [...cfg.allowedSenderIds],
    approvedChats: cfg.approvedChats.map((c) => ({ ...c })),
    pendingPairings: cfg.pendingPairings.map((p) => ({ ...p })),
    approvalMode: cfg.approvalMode,
    configured: Boolean(cfg.appId && cfg.appSecret),
    updatedAt: cfg.updatedAt || null,
  };
}

export interface SanitizedChannelMeta {
  channel: ChannelSkillId;
  accountId?: string;
  accountLabel?: string;
  chatId?: string;
  senderId?: string;
  senderName?: string;
}

export function sanitizeChannelMeta(raw: unknown): SanitizedChannelMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const cm = raw as Record<string, any>;
  if (cm.channel !== "feishu-bot" && cm.channel !== "telegram-bot") return null;
  const trimCap = (val: unknown, maxLen: number): string | undefined => {
    const s = String(val ?? "").trim();
    return s ? s.slice(0, maxLen) : undefined;
  };
  const accountId = trimCap(cm.accountId, 64);
  const accountLabel = trimCap(cm.accountLabel, 80);
  const chatId = trimCap(cm.chatId, 120);
  const senderId = trimCap(cm.senderId, 120);
  const senderName = trimCap(cm.senderName, 80);
  return {
    channel: cm.channel,
    ...(accountId ? { accountId } : {}),
    ...(accountLabel ? { accountLabel } : {}),
    ...(chatId ? { chatId } : {}),
    ...(senderId ? { senderId } : {}),
    ...(senderName ? { senderName } : {}),
  };
}

export interface SanitizedClientSource {
  deviceKind: "mobile" | "desktop";
  platform?: string;
  viaRelay?: boolean;
}

export function sanitizeClientSource(raw: unknown): SanitizedClientSource | null {
  if (!raw || typeof raw !== "object") return null;
  const cs = raw as Record<string, any>;
  if (cs.deviceKind !== "mobile" && cs.deviceKind !== "desktop") return null;
  const platform = String(cs.platform ?? "").trim().slice(0, 32);
  return {
    deviceKind: cs.deviceKind,
    ...(platform ? { platform } : {}),
    ...(typeof cs.viaRelay === "boolean" ? { viaRelay: cs.viaRelay } : {}),
  };
}

export function formatClientSourceHeader(clientSource: unknown): string {
  const cs = sanitizeClientSource(clientSource);
  if (!cs) return "";
  const p = (cs.platform || "").toLowerCase();
  const relaySuffix =
    cs.viaRelay === true
      ? " · 云端中继"
      : cs.viaRelay === false && cs.deviceKind === "mobile"
        ? " · 局域网直连"
        : "";
  if (cs.deviceKind === "mobile") {
    if (p === "ios-web") return `[消息来源：TwinkleBot 手机网页端（iOS）${relaySuffix}]`;
    if (p === "android-web") return `[消息来源：TwinkleBot 手机网页端（Android）${relaySuffix}]`;
    if (p === "mobile-web" || p === "web") return `[消息来源：TwinkleBot 手机网页端${relaySuffix}]`;
    if (p === "ios") return `[消息来源：TwinkleBot 手机端（iOS）${relaySuffix}]`;
    if (p === "android") return `[消息来源：TwinkleBot 手机端（Android）${relaySuffix}]`;
    return `[消息来源：TwinkleBot 手机端${relaySuffix}]`;
  }
  const desktopRelaySuffix = cs.viaRelay === true ? " · 云端中继" : "";
  if (p === "web") return `[消息来源：TwinkleBot 桌面网页端${desktopRelaySuffix}]`;
  if (p === "darwin" || p === "macos") return `[消息来源：TwinkleBot 桌面端（macOS）${desktopRelaySuffix}]`;
  if (p === "win32" || p === "windows") return `[消息来源：TwinkleBot 桌面端（Windows）${desktopRelaySuffix}]`;
  if (p === "linux") return `[消息来源：TwinkleBot 桌面端（Linux）${desktopRelaySuffix}]`;
  return `[消息来源：TwinkleBot 桌面端${desktopRelaySuffix}]`;
}

export function formatChannelSourceHeader(channelMeta: unknown): string {
  const cm = sanitizeChannelMeta(channelMeta);
  if (!cm) return "";
  const platformName = cm.channel === "feishu-bot" ? "飞书机器人" : "Telegram 机器人";
  const botLabel = cm.accountLabel ? `「${cm.accountLabel}」` : "";
  const senderLabel =
    cm.senderName && cm.senderId && cm.senderName !== cm.senderId
      ? `${cm.senderName} (${cm.senderId})`
      : cm.senderName || cm.senderId || cm.chatId || "未知用户";
  return `[消息来源：${platformName}${botLabel} · 发送者：${senderLabel}]`;
}

export function formatMessageSourceHeader(meta: unknown): string {
  if (!meta || typeof meta !== "object") return "";
  const m = meta as Record<string, any>;
  const channelHeader = formatChannelSourceHeader(m.channelMeta);
  if (channelHeader) return channelHeader;
  return formatClientSourceHeader(m.clientSource);
}

/**
 * Validate a client-reported IANA timezone name (e.g. "Asia/Shanghai").
 * Invalid or non-IANA strings are rejected so callers fall back to server timezone.
 */
export function sanitizeClientTimeZone(tz: unknown): string | undefined {
  if (typeof tz !== "string") return undefined;
  const trimmed = tz.trim().slice(0, 64);
  if (!trimmed || trimmed.includes(" ")) return undefined;
  // Require canonical IANA zone shape ("UTC", "GMT", "Area/Location", "Area/Region/Location")
  if (!/^[A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+)*$/.test(trimmed)) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return trimmed;
  } catch {
    return undefined;
  }
}

/**
 * Format an instant as "YYYY-MM-DD HH:mm:ss ±HH:MM" in the specified IANA timezone
 * (falling back to the server's local timezone if timeZone is absent or invalid).
 */
export function formatLocalTimestampWithOffset(
  dateInput?: Date | string | number | null,
  timeZone?: unknown
): string {
  let date =
    dateInput instanceof Date
      ? dateInput
      : dateInput !== undefined && dateInput !== null && dateInput !== ""
        ? new Date(dateInput)
        : new Date();
  if (Number.isNaN(date.getTime())) {
    date = new Date();
  }

  const serverTz = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  })();
  const resolvedTz = sanitizeClientTimeZone(timeZone) || serverTz;

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: resolvedTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.create(null) as Record<string, string>;
  for (const p of formatter.formatToParts(date)) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }

  const y = parts.year || "1970";
  const m = parts.month || "01";
  const d = parts.day || "01";
  const hh = parts.hour === "24" ? "00" : parts.hour || "00";
  const mm = parts.minute || "00";
  const ss = parts.second || "00";

  const wallUtcMs = Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss));
  const instantSecMs = Math.floor(date.getTime() / 1000) * 1000;
  const offsetMin = Math.round((wallUtcMs - instantSecMs) / 60000);
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const offH = String(Math.floor(absMin / 60)).padStart(2, "0");
  const offM = String(absMin % 60).padStart(2, "0");

  return `${y}-${m}-${d} ${hh}:${mm}:${ss} ${sign}${offH}:${offM}`;
}

/**
 * Format an LLM-only hidden send timestamp header: "[发送时间：YYYY-MM-DD HH:mm:ss ±HH:MM]".
 * Returns "" unless meta carries a valid server-anchored timestamp (sentAt or event at).
 */
export function formatMessageTimeHeader(meta: unknown): string {
  if (!meta || typeof meta !== "object") return "";
  const m = meta as Record<string, any>;
  const rawTs = m.sentAt || m.at;
  if (!rawTs) return "";
  const parsed = new Date(rawTs);
  if (Number.isNaN(parsed.getTime())) return "";
  return `[发送时间：${formatLocalTimestampWithOffset(parsed, m.clientTimeZone)}]`;
}

function summarizeSingleAccountForBot(
  id: ChannelSkillId,
  cfg: Record<string, any>,
  rt: Record<string, any>
) {
  const allowedSenderIds = Array.isArray(cfg.allowedSenderIds)
    ? cfg.allowedSenderIds.map((v: any) => String(v))
    : [];
  const approvedChats = Array.isArray(cfg.approvedChats)
    ? cfg.approvedChats.map((c: any) => ({
        chatId: String(c.chatId || ""),
        ...(c.senderId ? { senderId: String(c.senderId) } : {}),
        ...(c.senderName ? { senderName: String(c.senderName) } : {}),
        approvedAt: String(c.approvedAt || ""),
        enabled: c.enabled !== false,
      }))
    : [];
  const pendingPairings = Array.isArray(cfg.pendingPairings)
    ? cfg.pendingPairings.map((p: any) => ({
        code: String(p.code || ""),
        chatId: String(p.chatId || ""),
        senderId: String(p.senderId || ""),
        ...(p.senderName ? { senderName: String(p.senderName) } : {}),
        createdAt: String(p.createdAt || ""),
      }))
    : [];
  const rawRejected =
    rt.lastRejectedSender && typeof rt.lastRejectedSender === "object"
      ? {
          senderId: String(rt.lastRejectedSender.senderId || ""),
          chatId: String(rt.lastRejectedSender.chatId || ""),
          ...(rt.lastRejectedSender.senderName
            ? { senderName: String(rt.lastRejectedSender.senderName) }
            : {}),
          at: String(rt.lastRejectedSender.at || ""),
        }
      : null;
  return {
    id: String(cfg.id || ""),
    label: String(cfg.label || ""),
    configured: Boolean(cfg.configured),
    enabled: Boolean(cfg.enabled),
    connectionMode: String(cfg.connectionMode || rt.mode || ""),
    ...(id === "feishu-bot"
      ? {
          domain: String(cfg.domain || "feishu"),
          appId: String(cfg.appId || ""),
        }
      : {}),
    defaultSessionId: String(cfg.defaultSessionId || ""),
    requirePairing: cfg.requirePairing !== false,
    allowedSenderIds,
    allowedSenderCount: allowedSenderIds.length,
    approvedChats,
    pendingPairings,
    connected: Boolean(rt.connected),
    status: String(rt.status || "stopped"),
    botName: String(rt.botName || ""),
    lastEventAt: rt.lastEventAt ? String(rt.lastEventAt) : null,
    lastError: rt.lastError ? String(rt.lastError) : null,
    lastSendError: rt.lastSendError ? String(rt.lastSendError) : null,
    lastRejectedSender: rawRejected,
  };
}

export function summarizeChannelStatusForBot(
  rawStatus: Record<string, any> | null | undefined
): Record<string, any> {
  if (!rawStatus || typeof rawStatus !== "object") return {};
  const out: Record<string, any> = {};
  for (const id of ["feishu-bot", "telegram-bot"] as const) {
    const entry = rawStatus[id];
    if (!entry || typeof entry !== "object") continue;
    const rawAccounts = Array.isArray(entry.accounts) && entry.accounts.length > 0
      ? entry.accounts
      : [{ config: entry.config, runtime: entry.runtime }];
    const accounts = rawAccounts.map((a: any) =>
      summarizeSingleAccountForBot(
        id,
        a?.config && typeof a.config === "object" ? a.config : {},
        a?.runtime && typeof a.runtime === "object" ? a.runtime : {}
      )
    );
    const primary = accounts[0] || summarizeSingleAccountForBot(id, {}, {});
    const pendingPairingCount = accounts.reduce(
      (sum: number, a: any) => sum + (a.pendingPairings?.length || 0),
      0
    );
    out[id] = {
      ...primary,
      configured: accounts.some((a: any) => a.configured),
      connected: accounts.some((a: any) => a.connected),
      accountCount: accounts.length,
      pendingPairingCount,
      accounts,
    };
  }
  return out;
}

export function generatePairingCode(existingCodes: Set<string> = new Set()): string {
  for (let i = 0; i < 64; i++) {
    const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
    if (!existingCodes.has(code)) return code;
  }
  return String(Date.now() % 1_000_000).padStart(6, "0");
}

export function checkChatAuthorization(
  acct: Pick<FeishuChannelAccount, "approvedChats" | "allowedSenderIds">,
  senderId: string,
  chatId: string
): "approved" | "suspended" | "unapproved" {
  const cleanChat = String(chatId || "").trim();
  const cleanSender = String(senderId || "").trim();
  const approvedList = Array.isArray(acct.approvedChats) ? acct.approvedChats : [];
  const matched = approvedList.find(
    (c) =>
      (cleanChat && c.chatId === cleanChat) ||
      (cleanSender && (c.chatId === cleanSender || c.senderId === cleanSender))
  );
  if (matched) {
    return matched.enabled !== false ? "approved" : "suspended";
  }
  if (isSenderAllowed(acct.allowedSenderIds || [], [cleanSender, cleanChat])) {
    return "approved";
  }
  return "unapproved";
}

export function resolveFeishuApiBase(cfg: Pick<FeishuChannelConfig, "domain" | "apiBaseUrl">): string {
  if (cfg.apiBaseUrl) return cfg.apiBaseUrl.replace(/\/+$/, "");
  return cfg.domain === "lark" ? DEFAULT_LARK_API_BASE : DEFAULT_FEISHU_API_BASE;
}

export function resolveFeishuSdkDomain(
  cfg: Pick<FeishuChannelConfig, "domain" | "apiBaseUrl">
): string | lark.Domain {
  if (cfg.apiBaseUrl) return cfg.apiBaseUrl.replace(/\/+$/, "");
  return cfg.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
}

/**
 * Adapts a custom `fetch` implementation (e.g. unit-test mocks) to `@larksuiteoapi/node-sdk`'s
 * `HttpInstance` interface. In production (`fetchImpl === fetch`), we return `undefined` so the
 * official Lark SDK uses its built-in HTTP stack directly.
 */
export function createLarkHttpInstance(fetchImpl?: typeof fetch): any {
  if (!fetchImpl || fetchImpl === fetch) return undefined;
  const doRequest = async (opts: Record<string, any> = {}) => {
    const method = String(opts.method || "GET").toUpperCase();
    let targetUrl = String(opts.url || "");
    if (opts.params && typeof opts.params === "object") {
      const u = new URL(targetUrl);
      for (const [k, v] of Object.entries(opts.params)) {
        if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
      }
      targetUrl = u.toString();
    }
    const headers: Record<string, string> = {};
    if (opts.headers && typeof opts.headers === "object") {
      for (const [k, v] of Object.entries(opts.headers)) {
        if (v !== undefined && v !== null) headers[k] = String(v);
      }
    }
    let body: string | undefined;
    if (opts.data !== undefined && method !== "GET" && method !== "HEAD") {
      if (typeof opts.data === "string") {
        body = opts.data;
      } else {
        body = JSON.stringify(opts.data);
        if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
          headers["Content-Type"] = "application/json; charset=utf-8";
        }
      }
    }
    const resp = await fetchImpl(targetUrl, { method, headers, body });
    const parsed = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const err: any = new Error(parsed?.msg || `Request failed with status code ${resp.status}`);
      err.response = { status: resp.status, data: parsed, headers: Object.fromEntries(resp.headers.entries()) };
      throw err;
    }
    if (opts.$return_headers) {
      return { resp: parsed, headers: Object.fromEntries(resp.headers.entries()) };
    }
    return parsed;
  };
  return {
    request: doRequest,
    get: (url: string, opts: any = {}) => doRequest({ ...opts, url, method: "GET" }),
    delete: (url: string, opts: any = {}) => doRequest({ ...opts, url, method: "DELETE" }),
    head: (url: string, opts: any = {}) => doRequest({ ...opts, url, method: "HEAD" }),
    options: (url: string, opts: any = {}) => doRequest({ ...opts, url, method: "OPTIONS" }),
    post: (url: string, data?: any, opts: any = {}) => doRequest({ ...opts, url, data, method: "POST" }),
    put: (url: string, data?: any, opts: any = {}) => doRequest({ ...opts, url, data, method: "PUT" }),
    patch: (url: string, data?: any, opts: any = {}) => doRequest({ ...opts, url, data, method: "PATCH" }),
  };
}

export function createLarkClient(
  cfg: Pick<FeishuChannelConfig, "appId" | "appSecret" | "domain" | "apiBaseUrl">,
  fetchImpl: typeof fetch = fetch
): lark.Client {
  return new lark.Client({
    appId: cfg.appId,
    appSecret: cfg.appSecret,
    appType: lark.AppType.SelfBuild,
    domain: resolveFeishuSdkDomain(cfg),
    loggerLevel: lark.LoggerLevel.error,
    httpInstance: createLarkHttpInstance(fetchImpl),
  });
}

const MAX_PROXY_HANDSHAKE_BYTES = 64 * 1024;
const MAX_PROXIED_RESPONSE_BYTES = 50 * 1024 * 1024;

function readSocketBytes(
  socket: net.Socket,
  predicate: (buf: Buffer) => boolean,
  signal?: AbortSignal | null,
  timeoutMs = 15_000,
  maxBytes = MAX_PROXY_HANDSHAKE_BYTES
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let acc: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let settled = false;
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onErr);
      socket.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
    };
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onData = (chunk: Buffer) => {
      if (acc.length + chunk.length > maxBytes) {
        try {
          socket.destroy();
        } catch {}
        finishErr(new Error(`Proxy handshake response exceeded ${maxBytes} bytes`));
        return;
      }
      acc = Buffer.concat([acc, chunk]);
      if (predicate(acc)) {
        settled = true;
        cleanup();
        resolve(acc);
      }
    };
    const onErr = (err: Error) => finishErr(err);
    const onClose = () => finishErr(new Error("Proxy socket closed unexpectedly"));
    const onAbort = () => {
      try {
        socket.destroy();
      } catch {}
      finishErr(new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      try {
        socket.destroy();
      } catch {}
      finishErr(new Error("Proxy handshake timed out"));
    }, timeoutMs);
    timer.unref?.();
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("data", onData);
    socket.once("error", onErr);
    socket.once("close", onClose);
  });
}

function readExactBytes(
  socket: net.Socket,
  count: number,
  signal?: AbortSignal | null
): Promise<{ data: Buffer; extra: Buffer }> {
  return readSocketBytes(socket, (b) => b.length >= count, signal).then((buf) => ({
    data: buf.subarray(0, count),
    extra: buf.subarray(count),
  }));
}

async function openProxyTunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal | null
): Promise<net.Socket> {
  const proto = proxy.protocol.toLowerCase();
  const proxyHost = proxy.hostname.replace(/^\[|\]$/g, "");
  const defaultPort = proto === "https:" ? 443 : proto === "http:" ? 80 : 1080;
  const proxyPort = Number(proxy.port || defaultPort);

  const socket: net.Socket =
    proto === "https:"
      ? tls.connect({ host: proxyHost, port: proxyPort, servername: proxyHost })
      : net.connect({ host: proxyHost, port: proxyPort });

  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error) => {
      socket.off("connect", onReady);
      socket.off("secureConnect", onReady);
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    };
    const onReady = () => {
      socket.off("error", onErr);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => {
      try {
        socket.destroy();
      } catch {}
      onErr(new Error("Aborted"));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("error", onErr);
    socket.once(proto === "https:" ? "secureConnect" : "connect", onReady);
  });

  const user = decodeURIComponent(proxy.username || "");
  const pass = decodeURIComponent(proxy.password || "");

  if (proto === "socks5:" || proto === "socks5h:") {
    const hasAuth = Boolean(user || pass);
    socket.write(
      hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00])
    );
    const greet = await readExactBytes(socket, 2, signal);
    if (greet.data[0] !== 0x05) {
      socket.destroy();
      throw new Error("Invalid SOCKS5 greeting version");
    }
    const authMethod = greet.data[1];
    if (authMethod === 0x02) {
      const uBuf = Buffer.from(user, "utf8").subarray(0, 255);
      const pBuf = Buffer.from(pass, "utf8").subarray(0, 255);
      socket.write(
        Buffer.concat([
          Buffer.from([0x01, uBuf.length]),
          uBuf,
          Buffer.from([pBuf.length]),
          pBuf,
        ])
      );
      const authRes = await readExactBytes(socket, 2, signal);
      if (authRes.data[1] !== 0x00) {
        socket.destroy();
        throw new Error("SOCKS5 username/password authentication failed");
      }
    } else if (authMethod !== 0x00) {
      socket.destroy();
      throw new Error(`Unsupported SOCKS5 auth method: ${authMethod}`);
    }

    const hostBuf = Buffer.from(targetHost, "utf8");
    if (hostBuf.length > 255) {
      socket.destroy();
      throw new Error("Target hostname exceeds SOCKS5 limit");
    }
    const portBuf = Buffer.allocUnsafe(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(
      Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
        hostBuf,
        portBuf,
      ])
    );

    const head = await readSocketBytes(
      socket,
      (buf) => {
        if (buf.length < 4) return false;
        const atyp = buf[3];
        if (atyp === 0x01) return buf.length >= 10;
        if (atyp === 0x04) return buf.length >= 22;
        if (atyp === 0x03) {
          if (buf.length < 5) return false;
          return buf.length >= 7 + buf[4];
        }
        return true;
      },
      signal
    );
    if (head[1] !== 0x00) {
      socket.destroy();
      throw new Error(`SOCKS5 CONNECT failed (reply ${head[1]})`);
    }
    const atyp = head[3];
    const replyLen =
      atyp === 0x01 ? 10 : atyp === 0x04 ? 22 : atyp === 0x03 ? 7 + head[4] : 4;
    const extra = head.subarray(replyLen);
    if (extra.length > 0) socket.unshift(extra);
    return socket;
  }

  // HTTP/HTTPS CONNECT tunnel
  const connectHost = targetHost.includes(":") ? `[${targetHost}]` : targetHost;
  const connectTarget = `${connectHost}:${targetPort}`;
  const headerLines = [
    `CONNECT ${connectTarget} HTTP/1.1`,
    `Host: ${connectTarget}`,
  ];
  if (user || pass) {
    const creds = Buffer.from(`${user}:${pass}`, "utf8").toString("base64");
    headerLines.push(`Proxy-Authorization: Basic ${creds}`);
  }
  headerLines.push("Connection: keep-alive", "", "");
  socket.write(headerLines.join("\r\n"));

  const headerBuf = await readSocketBytes(
    socket,
    (buf) => buf.indexOf("\r\n\r\n") !== -1,
    signal
  );
  const splitIdx = headerBuf.indexOf("\r\n\r\n");
  const statusLine = headerBuf.subarray(0, splitIdx).toString("latin1").split("\r\n")[0] || "";
  const statusMatch = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
  const code = statusMatch ? Number(statusMatch[1]) : 0;
  if (code < 200 || code >= 300) {
    socket.destroy();
    throw new Error(`Proxy CONNECT failed (${statusLine || "unknown response"})`);
  }
  const extra = headerBuf.subarray(splitIdx + 4);
  if (extra.length > 0) socket.unshift(extra);
  return socket;
}

/**
 * Bridges polyfilled AbortSignal objects (e.g. grammy's `abort-controller` polyfill)
 * to a native `globalThis.AbortSignal` so Electron's WebIDL checks on `fetch`/`Request` succeed.
 */
function normalizeRequestInitSignal(init?: RequestInit): {
  init: RequestInit | undefined;
  cleanup: () => void;
} {
  const rawSignal = init?.signal as any;
  if (
    !rawSignal ||
    (typeof globalThis.AbortSignal !== "undefined" &&
      rawSignal instanceof globalThis.AbortSignal)
  ) {
    return { init, cleanup: () => {} };
  }
  const ctrl = new globalThis.AbortController();
  const onAbort = () => {
    if (!ctrl.signal.aborted) {
      ctrl.abort(rawSignal.reason);
    }
  };
  if (rawSignal.aborted) {
    onAbort();
  } else if (typeof rawSignal.addEventListener === "function") {
    rawSignal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    init: { ...(init || {}), signal: ctrl.signal },
    cleanup: () => {
      if (typeof rawSignal.removeEventListener === "function") {
        rawSignal.removeEventListener("abort", onAbort);
      }
    },
  };
}

function wrapFetchWithNativeAbortSignal(targetFetch: typeof fetch): typeof fetch {
  return (async (input: any, init?: RequestInit): Promise<Response> => {
    const { init: safeInit, cleanup } = normalizeRequestInitSignal(init);
    try {
      return await targetFetch(input, safeInit);
    } finally {
      cleanup();
    }
  }) as typeof fetch;
}

export function createProxiedFetch(
  proxyUrl: string,
  baseFetch: typeof fetch = fetch
): typeof fetch {
  const cleanProxy = sanitizeTelegramProxyUrl(proxyUrl);
  if (!cleanProxy) return baseFetch;
  const parsedProxy = new URL(cleanProxy);

  const proxied = (async (input: any, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const targetUrl = new URL(req.url);
    if (targetUrl.protocol !== "https:" && targetUrl.protocol !== "http:") {
      throw new Error(`Unsupported target protocol: ${targetUrl.protocol}`);
    }
    const targetHost = targetUrl.hostname.replace(/^\[|\]$/g, "");
    const targetPort = Number(targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80));
    const method = (req.method || "GET").toUpperCase();
    const bodyBuf =
      method !== "GET" && method !== "HEAD" && req.body
        ? Buffer.from(await req.arrayBuffer())
        : undefined;

    const reqHeaders: Record<string, string> = {};
    req.headers.forEach((value, key) => {
      reqHeaders[key] = value;
    });
    if (bodyBuf && !reqHeaders["content-length"]) {
      reqHeaders["content-length"] = String(bodyBuf.length);
    }

    const proxyProto = parsedProxy.protocol.toLowerCase();
    const isDirectHttpProxy =
      (proxyProto === "http:" || proxyProto === "https:") && targetUrl.protocol === "http:";

    if (isDirectHttpProxy) {
      const proxyHost = parsedProxy.hostname.replace(/^\[|\]$/g, "");
      const proxyPort = Number(parsedProxy.port || (proxyProto === "https:" ? 443 : 80));
      const user = decodeURIComponent(parsedProxy.username || "");
      const pass = decodeURIComponent(parsedProxy.password || "");
      const headers = {
        ...reqHeaders,
        host: targetUrl.host,
        ...(user || pass
          ? {
              "proxy-authorization": `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`,
            }
          : {}),
      };
      const transport = proxyProto === "https:" ? https : http;
      return await new Promise<Response>((resolve, reject) => {
        let settled = false;
        const rejectOnce = (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        const clientReq = transport.request(
          {
            hostname: proxyHost,
            port: proxyPort,
            method,
            path: targetUrl.toString(),
            headers,
            agent: false,
            signal: init?.signal || undefined,
          },
          (res) => {
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            res.on("data", (c: Buffer) => {
              if (settled) return;
              totalBytes += c.length;
              if (totalBytes > MAX_PROXIED_RESPONSE_BYTES) {
                try {
                  res.destroy();
                  clientReq.destroy();
                } catch {}
                rejectOnce(
                  new Error(`Proxied response exceeded ${MAX_PROXIED_RESPONSE_BYTES} bytes`)
                );
                return;
              }
              chunks.push(c);
            });
            res.on("end", () => {
              if (settled) return;
              settled = true;
              const status = res.statusCode || 200;
              const buf = Buffer.concat(chunks);
              const outHeaders = new Headers();
              for (const [k, v] of Object.entries(res.headers)) {
                if (Array.isArray(v)) {
                  for (const item of v) outHeaders.append(k, item);
                } else if (v !== undefined) {
                  outHeaders.set(k, v);
                }
              }
              const bodyAllowed = status !== 204 && status !== 304 && status !== 205;
              resolve(
                new Response(bodyAllowed ? buf : null, {
                  status,
                  statusText: res.statusMessage || "",
                  headers: outHeaders,
                })
              );
            });
            res.on("error", rejectOnce);
          }
        );
        clientReq.on("error", rejectOnce);
        if (bodyBuf) clientReq.write(bodyBuf);
        clientReq.end();
      });
    }

    const tunnel = await openProxyTunnel(parsedProxy, targetHost, targetPort, init?.signal);
    const wrappedStream: net.Socket =
      targetUrl.protocol === "https:"
        ? tls.connect({ socket: tunnel, servername: targetHost })
        : tunnel;

    const transport = targetUrl.protocol === "https:" ? https : http;
    return await new Promise<Response>((resolve, reject) => {
      let settled = false;
      const rejectOnce = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const clientReq = transport.request(
        {
          hostname: targetHost,
          port: targetPort,
          method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: reqHeaders,
          agent: false,
          createConnection: () => wrappedStream,
          signal: init?.signal || undefined,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on("data", (c: Buffer) => {
            if (settled) return;
            totalBytes += c.length;
            if (totalBytes > MAX_PROXIED_RESPONSE_BYTES) {
              try {
                res.destroy();
                clientReq.destroy();
              } catch {}
              rejectOnce(
                new Error(`Proxied response exceeded ${MAX_PROXIED_RESPONSE_BYTES} bytes`)
              );
              return;
            }
            chunks.push(c);
          });
          res.on("end", () => {
            if (settled) return;
            settled = true;
            const status = res.statusCode || 200;
            const buf = Buffer.concat(chunks);
            const outHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) {
                for (const item of v) outHeaders.append(k, item);
              } else if (v !== undefined) {
                outHeaders.set(k, v);
              }
            }
            const bodyAllowed = status !== 204 && status !== 304 && status !== 205;
            resolve(
              new Response(bodyAllowed ? buf : null, {
                status,
                statusText: res.statusMessage || "",
                headers: outHeaders,
              })
            );
          });
          res.on("error", rejectOnce);
        }
      );
      clientReq.on("error", rejectOnce);
      if (bodyBuf) clientReq.write(bodyBuf);
      clientReq.end();
    });
  }) as typeof fetch;

  return wrapFetchWithNativeAbortSignal(proxied);
}

export function createTelegramFetch(
  cfg: Partial<Pick<TelegramChannelConfig, "proxy">>,
  fetchImpl: typeof fetch = fetch
): typeof fetch {
  if (fetchImpl === fetch && cfg.proxy) {
    return createProxiedFetch(cfg.proxy, fetchImpl);
  }
  return wrapFetchWithNativeAbortSignal(fetchImpl);
}

export function createTelegramApi(
  cfg: Pick<TelegramChannelConfig, "botToken" | "apiBaseUrl"> & { proxy?: string },
  fetchImpl: typeof fetch = fetch,
  opts?: { timeoutSeconds?: number }
): GrammyApi {
  const base = sanitizeChannelApiBaseUrl(cfg.apiBaseUrl, DEFAULT_TELEGRAM_API_BASE);
  const resolvedFetch = createTelegramFetch(cfg, fetchImpl);
  return new GrammyApi(cfg.botToken, {
    apiRoot: base,
    fetch: resolvedFetch as any,
    timeoutSeconds: opts?.timeoutSeconds ?? 35,
    baseFetchConfig: {},
  });
}

export function isSenderAllowed(
  allowedSenderIds: string[],
  candidateIds: Array<string | number | null | undefined>
): boolean {
  if (!Array.isArray(allowedSenderIds) || allowedSenderIds.length === 0) {
    return false;
  }
  const allowSet = new Set(allowedSenderIds.map((s) => String(s).trim()).filter(Boolean));
  if (allowSet.has("*")) return true;
  for (const cid of candidateIds) {
    const val = String(cid ?? "").trim();
    if (val && allowSet.has(val)) return true;
  }
  return false;
}

export function parseApprovalCommand(text: string): boolean | null {
  const norm = String(text || "").trim().toLowerCase();
  if (!norm) return null;
  if (
    norm === "/approve" ||
    norm === "approve" ||
    norm === "允许" ||
    norm === "同意" ||
    norm === "批准" ||
    norm === "确认" ||
    norm === "yes" ||
    norm === "y"
  ) {
    return true;
  }
  if (
    norm === "/deny" ||
    norm === "deny" ||
    norm === "拒绝" ||
    norm === "不同意" ||
    norm === "取消" ||
    norm === "no" ||
    norm === "n"
  ) {
    return false;
  }
  return null;
}

export function chunkChannelText(text: string, maxLen = 3800): string[] {
  const clean = String(text || "").trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const chunks: string[] = [];
  let remaining = clean;
  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf("\n", maxLen);
    if (splitIdx < Math.floor(maxLen * 0.5)) splitIdx = maxLen;
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Decrypts Feishu / Lark AES-256-CBC encrypted webhook event payload.
 * Spec: key = SHA256(encryptKey), payload = base64(iv[16] + ciphertext), PKCS7 padded UTF-8 JSON.
 */
export function decryptFeishuEvent(encryptedBase64: string, encryptKey: string): Record<string, any> {
  if (!encryptKey) {
    throw new Error("Feishu event is encrypted but encryptKey is not configured");
  }
  const key = crypto.createHash("sha256").update(encryptKey, "utf8").digest();
  const rawBuf = Buffer.from(String(encryptedBase64 || ""), "base64");
  if (rawBuf.length < 32) {
    throw new Error("Invalid Feishu encrypted payload");
  }
  const iv = rawBuf.subarray(0, 16);
  const cipherData = rawBuf.subarray(16);
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
  const decrypted = Buffer.concat([decipher.update(cipherData), decipher.final()]).toString("utf8");
  return JSON.parse(decrypted);
}

/**
 * Minimal zero-dependency Protocol Buffers codec for Feishu / Lark WebSocket Long Connection (`pbbp2.Frame`).
 * Official schema (`@larksuiteoapi/node-sdk` `ws-client/proto-buf/pbbp2.proto`):
 *   Header: 1=key (string), 2=value (string)
 *   Frame:  1=SeqID (uint64), 2=LogID (uint64), 3=service (int32), 4=method (int32: 0=CONTROL, 1=DATA),
 *           5=headers (repeated Header), 6=payloadEncoding (string), 7=payloadType (string),
 *           8=payload (bytes), 9=LogIDNew (string)
 */
export interface FeishuPbHeader {
  key: string;
  value: string;
}

export interface FeishuPbFrame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: FeishuPbHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Buffer;
  logIdNew?: string;
}

function encodeVarint(val: bigint | number): Buffer {
  let n = typeof val === "bigint" ? val : BigInt(Math.max(0, Math.trunc(val)));
  if (n < 0n) n = BigInt.asUintN(64, n);
  const bytes: number[] = [];
  while (n >= 0x80n) {
    bytes.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function readVarint(buf: Buffer, offset: number): { value: bigint; nextOffset: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
    if (shift > 70n) {
      throw new Error("Feishu pbbp2 varint overflow");
    }
  }
  throw new Error("Unexpected EOF reading Feishu pbbp2 varint");
}

function encodeTag(fieldNumber: number, wireType: number): Buffer {
  return encodeVarint((fieldNumber << 3) | wireType);
}

function encodeBytesField(fieldNumber: number, data: Buffer): Buffer {
  return Buffer.concat([encodeTag(fieldNumber, 2), encodeVarint(data.length), data]);
}

function encodeStringField(fieldNumber: number, str: string): Buffer {
  return encodeBytesField(fieldNumber, Buffer.from(str, "utf8"));
}

export function encodeFeishuPbFrame(frame: FeishuPbFrame): Buffer {
  const parts: Buffer[] = [
    Buffer.concat([encodeTag(1, 0), encodeVarint(frame.seqId)]),
    Buffer.concat([encodeTag(2, 0), encodeVarint(frame.logId)]),
    Buffer.concat([encodeTag(3, 0), encodeVarint(frame.service)]),
    Buffer.concat([encodeTag(4, 0), encodeVarint(frame.method)]),
  ];
  for (const h of frame.headers || []) {
    const hBuf = Buffer.concat([
      encodeStringField(1, String(h.key || "")),
      encodeStringField(2, String(h.value || "")),
    ]);
    parts.push(encodeBytesField(5, hBuf));
  }
  if (frame.payloadEncoding) {
    parts.push(encodeStringField(6, frame.payloadEncoding));
  }
  if (frame.payloadType) {
    parts.push(encodeStringField(7, frame.payloadType));
  }
  if (frame.payload && frame.payload.length > 0) {
    parts.push(encodeBytesField(8, frame.payload));
  }
  if (frame.logIdNew) {
    parts.push(encodeStringField(9, frame.logIdNew));
  }
  return Buffer.concat(parts);
}

function skipUnknownField(buf: Buffer, offset: number, wireType: number): number {
  if (wireType === 0) return readVarint(buf, offset).nextOffset;
  if (wireType === 1) {
    if (offset + 8 > buf.length) throw new Error("EOF in fixed64");
    return offset + 8;
  }
  if (wireType === 2) {
    const { value: len, nextOffset } = readVarint(buf, offset);
    const end = nextOffset + Number(len);
    if (end > buf.length) throw new Error("EOF in length-delimited field");
    return end;
  }
  if (wireType === 5) {
    if (offset + 4 > buf.length) throw new Error("EOF in fixed32");
    return offset + 4;
  }
  throw new Error(`Unsupported protobuf wireType ${wireType}`);
}

function decodeFeishuPbHeader(buf: Buffer): FeishuPbHeader {
  let pos = 0;
  let key = "";
  let value = "";
  while (pos < buf.length) {
    const { value: tag, nextOffset } = readVarint(buf, pos);
    pos = nextOffset;
    const fieldNo = Number(tag >> 3n);
    const wireType = Number(tag & 0x07n);
    if (wireType === 2 && (fieldNo === 1 || fieldNo === 2)) {
      const { value: len, nextOffset: dataStart } = readVarint(buf, pos);
      const dataEnd = dataStart + Number(len);
      if (dataEnd > buf.length) throw new Error("EOF in Feishu header string");
      const str = buf.subarray(dataStart, dataEnd).toString("utf8");
      if (fieldNo === 1) key = str;
      else value = str;
      pos = dataEnd;
    } else {
      pos = skipUnknownField(buf, pos, wireType);
    }
  }
  return { key, value };
}

export function decodeFeishuPbFrame(buf: Buffer): FeishuPbFrame {
  let pos = 0;
  const out: FeishuPbFrame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
  };
  while (pos < buf.length) {
    const { value: tag, nextOffset } = readVarint(buf, pos);
    pos = nextOffset;
    const fieldNo = Number(tag >> 3n);
    const wireType = Number(tag & 0x07n);
    if (wireType === 0 && (fieldNo >= 1 && fieldNo <= 4)) {
      const { value, nextOffset: afterVar } = readVarint(buf, pos);
      pos = afterVar;
      if (fieldNo === 1) out.seqId = value;
      else if (fieldNo === 2) out.logId = value;
      else if (fieldNo === 3) out.service = Number(BigInt.asIntN(32, value));
      else if (fieldNo === 4) out.method = Number(BigInt.asIntN(32, value));
    } else if (wireType === 2 && fieldNo >= 5 && fieldNo <= 9) {
      const { value: len, nextOffset: dataStart } = readVarint(buf, pos);
      const dataEnd = dataStart + Number(len);
      if (dataEnd > buf.length) throw new Error("EOF in Feishu frame bytes");
      const slice = Buffer.from(buf.subarray(dataStart, dataEnd));
      pos = dataEnd;
      if (fieldNo === 5) out.headers.push(decodeFeishuPbHeader(slice));
      else if (fieldNo === 6) out.payloadEncoding = slice.toString("utf8");
      else if (fieldNo === 7) out.payloadType = slice.toString("utf8");
      else if (fieldNo === 8) out.payload = slice;
      else if (fieldNo === 9) out.logIdNew = slice.toString("utf8");
    } else {
      pos = skipUnknownField(buf, pos, wireType);
    }
  }
  return out;
}

const RASTER_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const RASTER_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);
const MAX_INBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_INBOUND_IMAGES_PER_MSG = 6;

const MIME_TO_IMAGE_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const EXT_TO_IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export interface ChannelInboundMediaRef {
  type: "image";
  channel: ChannelSkillId;
  sourceKind: "photo" | "document" | "animation" | "image" | "post_image";
  fileId?: string;
  fileUniqueId?: string;
  imageKey?: string;
  messageId?: string;
  fileName?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  fileSize?: number;
}

export interface ChannelInboundAttachment {
  type: "image";
  name: string;
  path: string;
  size: number;
  mimeType: string;
  isMedia: true;
  url: string;
  width?: number;
  height?: number;
  fileId?: string;
  imageKey?: string;
}

export interface ParsedInboundChannelMessage {
  channel: ChannelSkillId;
  accountId?: string;
  eventId: string;
  messageId?: string;
  chatType?: string;
  chatId: string;
  senderId: string;
  senderName: string;
  text: string;
  mediaRefs?: ChannelInboundMediaRef[];
  attachments?: ChannelInboundAttachment[];
}

function renderFeishuPostParagraph(elements: unknown): string {
  if (!Array.isArray(elements)) return "";
  const parts: string[] = [];
  for (const el of elements) {
    if (!el || typeof el !== "object") continue;
    const node = el as Record<string, any>;
    const tag = String(node.tag || "").toLowerCase();
    if (tag === "text") {
      if (typeof node.text === "string") parts.push(node.text);
    } else if (tag === "a") {
      const label = typeof node.text === "string" ? node.text : "";
      const href = typeof node.href === "string" ? node.href : "";
      if (label && href && !label.includes(href)) {
        parts.push(`${label} (${href})`);
      } else {
        parts.push(label || href);
      }
    } else if (tag === "at") {
      const uname = String(node.user_name || node.user_id || "").trim();
      if (uname) parts.push(`@${uname}`);
    } else if (tag === "code_block" || tag === "code") {
      const codeText = String(node.text || node.content || "");
      if (codeText) parts.push(codeText);
    }
  }
  return parts.join("");
}

function findFeishuPostBody(parsed: Record<string, any>): Record<string, any> | null {
  const directPost =
    typeof parsed.title === "string" || Array.isArray(parsed.content) ? parsed : null;
  const localized =
    directPost ||
    parsed.zh_cn ||
    parsed.en_us ||
    parsed.ja_jp ||
    Object.values(parsed).find(
      (v: any) =>
        v &&
        typeof v === "object" &&
        (typeof v.title === "string" || Array.isArray(v.content))
    );
  return localized && typeof localized === "object" ? (localized as Record<string, any>) : null;
}

export function extractFeishuMessageText(
  contentRaw: unknown,
  messageType = "text"
): string {
  if (typeof contentRaw !== "string") return "";
  const rawTrimmed = contentRaw.trim();
  if (!rawTrimmed) return "";
  let text = "";
  try {
    const parsed = JSON.parse(rawTrimmed);
    if (typeof parsed === "string") {
      text = parsed;
    } else if (parsed && typeof parsed === "object") {
      if (typeof parsed.text === "string" && messageType !== "post") {
        text = parsed.text;
      } else {
        const localized = findFeishuPostBody(parsed);
        if (localized) {
          const lines: string[] = [];
          if (typeof localized.title === "string" && localized.title.trim()) {
            lines.push(localized.title.trim());
          }
          if (Array.isArray(localized.content)) {
            for (const para of localized.content) {
              const line = renderFeishuPostParagraph(para).trim();
              if (line) lines.push(line);
            }
          }
          text = lines.join("\n");
        } else if (typeof parsed.text === "string") {
          text = parsed.text;
        }
      }
    }
  } catch {
    text = rawTrimmed;
  }
  return String(text || "").replace(/@_user_\d+\s*/g, "").trim();
}

export function extractFeishuImageRefs(
  contentRaw: unknown,
  messageType = "text",
  messageId?: string
): ChannelInboundMediaRef[] {
  if (typeof contentRaw !== "string") return [];
  const rawTrimmed = contentRaw.trim();
  if (!rawTrimmed) return [];
  let parsed: any;
  try {
    parsed = JSON.parse(rawTrimmed);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];

  const refs: ChannelInboundMediaRef[] = [];
  const seenKeys = new Set<string>();
  const pushImageKey = (
    rawKey: unknown,
    sourceKind: "image" | "post_image"
  ) => {
    if (refs.length >= MAX_INBOUND_IMAGES_PER_MSG) return;
    const imageKey = String(rawKey || "").trim();
    if (!imageKey || seenKeys.has(imageKey)) return;
    seenKeys.add(imageKey);
    refs.push({
      type: "image",
      channel: "feishu-bot",
      sourceKind,
      imageKey,
      ...(messageId ? { messageId } : {}),
    });
  };

  if (messageType === "image") {
    pushImageKey(parsed.image_key, "image");
    return refs;
  }

  if (messageType === "post") {
    const localized = findFeishuPostBody(parsed);
    if (localized && Array.isArray(localized.content)) {
      for (const para of localized.content) {
        if (!Array.isArray(para)) continue;
        for (const el of para) {
          if (!el || typeof el !== "object") continue;
          const node = el as Record<string, any>;
          if (String(node.tag || "").toLowerCase() === "img") {
            pushImageKey(node.image_key, "post_image");
          }
        }
      }
    }
  }
  return refs;
}

function isRasterDocOrMime(fileName = "", mimeType = ""): boolean {
  const mime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (RASTER_IMAGE_MIMES.has(mime)) return true;
  if (mime.startsWith("image/") && mime !== "image/svg+xml") return true;
  const ext = path.extname(String(fileName || "")).toLowerCase();
  return RASTER_IMAGE_EXTS.has(ext);
}

function extractTelegramImageRefs(msg: Record<string, any>): ChannelInboundMediaRef[] {
  const refs: ChannelInboundMediaRef[] = [];
  const seenFileIds = new Set<string>();
  const pushRef = (ref: ChannelInboundMediaRef) => {
    if (refs.length >= MAX_INBOUND_IMAGES_PER_MSG) return;
    const fid = String(ref.fileId || "").trim();
    if (!fid || seenFileIds.has(fid)) return;
    seenFileIds.add(fid);
    refs.push(ref);
  };

  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    let best: any = null;
    let bestScore = -1;
    let bestSize = -1;
    for (const p of msg.photo) {
      if (!p || typeof p !== "object" || !String(p.file_id || "").trim()) continue;
      const w = Number(p.width) || 0;
      const h = Number(p.height) || 0;
      const area = w * h;
      const fsize = Number(p.file_size) || 0;
      if (area > bestScore || (area === bestScore && fsize >= bestSize)) {
        best = p;
        bestScore = area;
        bestSize = fsize;
      }
    }
    if (best) {
      pushRef({
        type: "image",
        channel: "telegram-bot",
        sourceKind: "photo",
        fileId: String(best.file_id).trim(),
        ...(best.file_unique_id ? { fileUniqueId: String(best.file_unique_id).trim() } : {}),
        ...(Number.isFinite(Number(best.width)) && Number(best.width) > 0
          ? { width: Number(best.width) }
          : {}),
        ...(Number.isFinite(Number(best.height)) && Number(best.height) > 0
          ? { height: Number(best.height) }
          : {}),
        ...(Number.isFinite(Number(best.file_size)) && Number(best.file_size) > 0
          ? { fileSize: Number(best.file_size) }
          : {}),
      });
    }
  }

  const anim = msg.animation;
  if (anim && typeof anim === "object") {
    const animFileId = String(anim.file_id || "").trim();
    const animMime = String(anim.mime_type || "").trim().toLowerCase();
    const animName = String(anim.file_name || "").trim();
    if (animFileId && isRasterDocOrMime(animName, animMime)) {
      pushRef({
        type: "image",
        channel: "telegram-bot",
        sourceKind: "animation",
        fileId: animFileId,
        ...(anim.file_unique_id ? { fileUniqueId: String(anim.file_unique_id).trim() } : {}),
        ...(animName ? { fileName: animName } : {}),
        ...(animMime ? { mimeType: animMime } : {}),
        ...(Number(anim.width) > 0 ? { width: Number(anim.width) } : {}),
        ...(Number(anim.height) > 0 ? { height: Number(anim.height) } : {}),
        ...(Number(anim.file_size) > 0 ? { fileSize: Number(anim.file_size) } : {}),
      });
    } else {
      const thumb = anim.thumbnail || anim.thumb;
      const thumbId = String(thumb?.file_id || "").trim();
      if (thumbId) {
        pushRef({
          type: "image",
          channel: "telegram-bot",
          sourceKind: "animation",
          fileId: thumbId,
          ...(thumb.file_unique_id ? { fileUniqueId: String(thumb.file_unique_id).trim() } : {}),
          mimeType: "image/jpeg",
          ...(Number(thumb.width) > 0 ? { width: Number(thumb.width) } : {}),
          ...(Number(thumb.height) > 0 ? { height: Number(thumb.height) } : {}),
          ...(Number(thumb.file_size) > 0 ? { fileSize: Number(thumb.file_size) } : {}),
        });
      }
    }
  }

  const doc = msg.document;
  if (doc && typeof doc === "object") {
    const docId = String(doc.file_id || "").trim();
    const docMime = String(doc.mime_type || "").trim().toLowerCase();
    const docName = String(doc.file_name || "").trim();
    // Skip document if it duplicates an already-captured animation file_id
    if (docId && !seenFileIds.has(docId) && isRasterDocOrMime(docName, docMime)) {
      pushRef({
        type: "image",
        channel: "telegram-bot",
        sourceKind: "document",
        fileId: docId,
        ...(doc.file_unique_id ? { fileUniqueId: String(doc.file_unique_id).trim() } : {}),
        ...(docName ? { fileName: docName } : {}),
        ...(docMime ? { mimeType: docMime } : {}),
        ...(Number(doc.file_size) > 0 ? { fileSize: Number(doc.file_size) } : {}),
      });
    }
  }

  return refs;
}

export function parseTelegramUpdate(update: any): ParsedInboundChannelMessage | null {
  if (!update || typeof update !== "object") return null;
  const msg = update.message || update.edited_message;
  if (!msg || typeof msg !== "object") return null;
  const text = String(msg.text || msg.caption || "").trim();
  const mediaRefs = extractTelegramImageRefs(msg);
  if (!text && mediaRefs.length === 0) return null;
  const chatId = String(msg.chat?.id ?? "").trim();
  const senderId = String(msg.from?.id ?? chatId).trim();
  if (!chatId) return null;
  const firstName = String(msg.from?.first_name || "").trim();
  const lastName = String(msg.from?.last_name || "").trim();
  const username = String(msg.from?.username || "").trim();
  const senderName =
    [firstName, lastName].filter(Boolean).join(" ") || username || senderId;
  const eventId = `tg:${update.update_id ?? msg.message_id ?? Date.now()}`;
  const messageId =
    msg.message_id !== undefined && msg.message_id !== null
      ? String(msg.message_id)
      : undefined;
  const chatType =
    typeof msg.chat?.type === "string" && msg.chat.type ? msg.chat.type : undefined;
  return {
    channel: "telegram-bot",
    eventId,
    ...(messageId ? { messageId } : {}),
    ...(chatType ? { chatType } : {}),
    chatId,
    senderId,
    senderName,
    text,
    ...(mediaRefs.length > 0 ? { mediaRefs } : {}),
  };
}

export interface ParseFeishuPayloadOptions {
  requireVerificationToken?: boolean;
  requireEncryptionIfConfigured?: boolean;
}

export function parseFeishuWebhookPayload(
  rawBody: any,
  cfg: Pick<FeishuChannelConfig, "verificationToken" | "encryptKey">,
  opts: ParseFeishuPayloadOptions = {}
):
  | { kind: "challenge"; challenge: string }
  | { kind: "message"; message: ParsedInboundChannelMessage }
  | { kind: "ignore" } {
  const requireEncryption = opts.requireEncryptionIfConfigured !== false;
  let payload = rawBody;
  const hasEncryptedEnvelope = Boolean(
    payload && typeof payload.encrypt === "string" && payload.encrypt.trim()
  );
  if (cfg.encryptKey && requireEncryption && !hasEncryptedEnvelope) {
    throw new Error("Feishu encryptKey is configured; unencrypted webhook payload rejected");
  }
  if (hasEncryptedEnvelope) {
    payload = decryptFeishuEvent(payload.encrypt, cfg.encryptKey);
  }
  if (!payload || typeof payload !== "object") return { kind: "ignore" };

  const token = String(payload.token || payload.header?.token || "").trim();
  if (opts.requireVerificationToken && !cfg.verificationToken) {
    throw new Error("Feishu verificationToken is not configured");
  }
  if (cfg.verificationToken && !timingSafeEqualStr(token, cfg.verificationToken)) {
    throw new Error("invalid Feishu verification token");
  }

  if (payload.type === "url_verification" && typeof payload.challenge === "string") {
    return { kind: "challenge", challenge: payload.challenge };
  }

  const eventType = String(payload.header?.event_type || payload.event?.type || "");
  if (eventType !== "im.message.receive_v1") {
    return { kind: "ignore" };
  }

  const msg = payload.event?.message;
  const sender = payload.event?.sender;
  if (!msg || typeof msg !== "object") return { kind: "ignore" };
  const chatId = String(msg.chat_id || "").trim();
  const senderId = String(
    sender?.sender_id?.open_id ||
      sender?.sender_id?.user_id ||
      sender?.sender_id?.union_id ||
      chatId
  ).trim();
  if (!chatId) return { kind: "ignore" };

  const messageId =
    typeof msg.message_id === "string" && msg.message_id ? msg.message_id : undefined;
  const messageType = String(msg.message_type || msg.msg_type || "text").trim();
  const text = extractFeishuMessageText(msg.content, messageType);
  const mediaRefs = extractFeishuImageRefs(msg.content, messageType, messageId);
  if (!text && mediaRefs.length === 0) return { kind: "ignore" };

  const eventId = `fs:${String(payload.header?.event_id || msg.message_id || Date.now())}`;
  const chatType =
    typeof msg.chat_type === "string" && msg.chat_type ? msg.chat_type : undefined;
  return {
    kind: "message",
    message: {
      channel: "feishu-bot",
      eventId,
      ...(messageId ? { messageId } : {}),
      ...(chatType ? { chatType } : {}),
      chatId,
      senderId,
      senderName: senderId,
      text,
      ...(mediaRefs.length > 0 ? { mediaRefs } : {}),
    },
  };
}

export function parseFeishuSdkMessageEvent(data: any): ParsedInboundChannelMessage | null {
  if (!data || typeof data !== "object") return null;
  const msg = data.message;
  const sender = data.sender;
  if (!msg || typeof msg !== "object") return null;
  const chatId = String(msg.chat_id || "").trim();
  const senderId = String(
    sender?.sender_id?.open_id ||
      sender?.sender_id?.user_id ||
      sender?.sender_id?.union_id ||
      chatId
  ).trim();
  if (!chatId) return null;

  const messageId =
    typeof msg.message_id === "string" && msg.message_id ? msg.message_id : undefined;
  const messageType = String(msg.message_type || msg.msg_type || "text").trim();
  const text = extractFeishuMessageText(msg.content, messageType);
  const mediaRefs = extractFeishuImageRefs(msg.content, messageType, messageId);
  if (!text && mediaRefs.length === 0) return null;

  const eventId = `fs:${String(data.event_id || msg.message_id || Date.now())}`;
  const chatType =
    typeof msg.chat_type === "string" && msg.chat_type ? msg.chat_type : undefined;
  return {
    channel: "feishu-bot",
    eventId,
    ...(messageId ? { messageId } : {}),
    ...(chatType ? { chatType } : {}),
    chatId,
    senderId,
    senderName: senderId,
    text,
    ...(mediaRefs.length > 0 ? { mediaRefs } : {}),
  };
}

export async function testTelegramChannel(
  cfg: Pick<TelegramChannelConfig, "botToken" | "apiBaseUrl"> & { proxy?: string },
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; botId?: number; botUsername?: string; botName?: string; error?: string }> {
  if (!cfg.botToken) {
    return { ok: false, error: "请先填写 Telegram Bot Token" };
  }
  try {
    const api = createTelegramApi(cfg, fetchImpl);
    const me = await api.getMe();
    return {
      ok: true,
      botId: me.id,
      botUsername: me.username || "",
      botName: me.first_name || me.username || "Telegram Bot",
    };
  } catch (err: any) {
    const innerMsg = (err?.error as any)?.description || (err?.error as any)?.message;
    const rawMsg =
      err?.description ||
      (innerMsg && err?.message ? `${err.message} (${innerMsg})` : err?.message) ||
      String(err);
    return {
      ok: false,
      error: String(rawMsg).replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[REDACTED]"),
    };
  }
}

export function redactSensitiveTokensInText(text = ""): string {
  const s = String(text || "");
  if (!s) return "";
  return s
    .replace(/\bbot\d{6,14}:[A-Za-z0-9_-]{25,}\b/g, "bot[REDACTED]")
    .replace(/\b\d{8,14}:[A-Za-z0-9_-]{30,}\b/g, "[REDACTED_TG_TOKEN]")
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, "sk-[REDACTED]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GH_TOKEN]")
    .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED_GOOGLE_KEY]")
    .replace(/\b(?:vless|vmess|trojan|ss|ssr|hysteria2?|tuic|socks5h?):\/\/[^\s"'`<>]+/gi, "[REDACTED_PROXY_URI]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*\b/gi, "$1[REDACTED]")
    .replace(
      /([?&](?:token|access_token|api_key|apikey|secret|key|auth|password|pwd)=)[^&\s"'`<>]{6,}/gi,
      "$1[REDACTED]"
    )
    .replace(
      /("(?:apiKey|api_key|appSecret|app_secret|botToken|bot_token|accessToken|refreshToken|clientSecret|relayToken|password|passwd|privateKey|private_key)"\s*:\s*")[^"]{6,}(")/gi,
      "$1[REDACTED]$2"
    )
    .replace(
      /(\b(?:API_KEY|ACCESS_TOKEN|BOT_TOKEN|APP_SECRET|CLIENT_SECRET|RELAY_TOKEN|PRIVATE_KEY|PASSWORD)\s*=\s*["']?)[^\s"'`]{8,}/gi,
      "$1[REDACTED]"
    );
}

function detectRasterImageFromBuffer(
  buf: Buffer,
  contentType = "",
  fileNameHint = ""
): { ext: string; mimeType: string } | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: ".png", mimeType: "image/png" };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: ".jpg", mimeType: "image/jpeg" };
  }
  if (buf.length >= 6 && (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return { ext: ".gif", mimeType: "image/gif" };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: ".webp", mimeType: "image/webp" };
  }
  const mime = String(contentType || "").split(";")[0].trim().toLowerCase();
  const mimeExt = MIME_TO_IMAGE_EXT[mime];
  if (mimeExt) {
    return { ext: mimeExt, mimeType: EXT_TO_IMAGE_MIME[mimeExt] || "image/png" };
  }
  const hintExt = path.extname(String(fileNameHint || "")).toLowerCase();
  if (RASTER_IMAGE_EXTS.has(hintExt)) {
    return { ext: hintExt === ".jpeg" ? ".jpg" : hintExt, mimeType: EXT_TO_IMAGE_MIME[hintExt] || "image/png" };
  }
  return null;
}

function readRasterImageDimensions(buf: Buffer): { width: number; height: number } | null {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;
  // PNG IHDR
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf.subarray(12, 16).toString("ascii") === "IHDR"
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  // GIF
  if (
    buf.length >= 10 &&
    (buf.subarray(0, 6).toString("ascii") === "GIF87a" ||
      buf.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  // WEBP (VP8 / VP8L / VP8X)
  if (
    buf.length >= 30 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && buf.length >= 30) {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const b0 = buf[21];
      const b1 = buf[22];
      const b2 = buf[23];
      const b3 = buf[24];
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }
  // JPEG SOF0/SOF1/SOF2
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buf[offset + 1];
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        offset += 2;
        continue;
      }
      if (offset + 4 > buf.length) break;
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2 || offset + 2 + segLen > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 9 <= buf.length) {
          const height = buf.readUInt16BE(offset + 5);
          const width = buf.readUInt16BE(offset + 7);
          return width > 0 && height > 0 ? { width, height } : null;
        }
      }
      offset += 2 + segLen;
    }
  }
  return null;
}

async function readResponseBufferWithLimit(
  resp: Response,
  maxBytes: number
): Promise<Buffer> {
  const lenHeader = Number(resp.headers.get("content-length") || "");
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    throw new Error(`Inbound image exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit (${lenHeader} bytes)`);
  }
  const ab = await resp.arrayBuffer();
  const buf = Buffer.from(ab);
  if (buf.length === 0) {
    throw new Error("Inbound image response body is empty");
  }
  if (buf.length > maxBytes) {
    throw new Error(`Inbound image exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit (${buf.length} bytes)`);
  }
  return buf;
}

function sanitizeInboundFileSlug(rawName: string): string {
  const clean = String(rawName || "image")
    .trim()
    .slice(0, 48)
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return clean || "image";
}

function saveInboundImageBuffer({
  buffer,
  destDir,
  baseName,
  ext,
  mimeType,
  width,
  height,
  fileId,
  imageKey,
}: {
  buffer: Buffer;
  destDir: string;
  baseName: string;
  ext: string;
  mimeType: string;
  width?: number;
  height?: number;
  fileId?: string;
  imageKey?: string;
}): ChannelInboundAttachment {
  fs.mkdirSync(destDir, { recursive: true });
  const normalizedExt = RASTER_IMAGE_EXTS.has(ext.toLowerCase()) ? ext.toLowerCase() : ".png";
  const safeBase = sanitizeInboundFileSlug(path.basename(baseName, path.extname(baseName)));
  const uniqueName = `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${safeBase}${normalizedExt}`;
  const destPath = path.join(destDir, uniqueName);
  const resolvedDest = path.resolve(destPath);
  const resolvedRoot = path.resolve(destDir);
  if (!resolvedDest.startsWith(resolvedRoot + path.sep)) {
    throw new Error("Invalid inbound image destination path");
  }
  fs.writeFileSync(resolvedDest, buffer);
  const displayName = `${safeBase}${normalizedExt}`;
  return {
    type: "image",
    name: displayName,
    path: resolvedDest,
    size: buffer.length,
    mimeType,
    isMedia: true,
    url: `/api/workspace/file?path=${encodeURIComponent(resolvedDest)}`,
    ...(width && width > 0 ? { width } : {}),
    ...(height && height > 0 ? { height } : {}),
    ...(fileId ? { fileId } : {}),
    ...(imageKey ? { imageKey } : {}),
  };
}

export async function downloadTelegramMediaFile(
  cfg: Pick<TelegramChannelConfig, "botToken" | "apiBaseUrl"> & { proxy?: string },
  mediaRef: ChannelInboundMediaRef,
  opts: {
    destDir: string;
    fetchImpl?: typeof fetch;
    maxBytes?: number;
    timeoutMs?: number;
  }
): Promise<ChannelInboundAttachment> {
  if (!cfg.botToken) {
    throw new Error("Telegram botToken is not configured");
  }
  const fileId = String(mediaRef?.fileId || "").trim();
  if (!fileId) {
    throw new Error("Telegram mediaRef missing fileId");
  }
  const fetchImpl = opts.fetchImpl || fetch;
  const maxBytes = opts.maxBytes ?? MAX_INBOUND_IMAGE_BYTES;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  try {
    const api = createTelegramApi(cfg, fetchImpl, {
      timeoutSeconds: Math.max(10, Math.ceil(timeoutMs / 1000)),
    });
    const fileInfo: any = await runWithTelegramRetry(2, () => api.getFile(fileId));
    const rawFilePath = String(fileInfo?.file_path || "").trim().replace(/^\/+/, "");
    if (!rawFilePath || rawFilePath.includes("..")) {
      throw new Error(`Invalid Telegram file_path for fileId=${fileId}`);
    }
    const base = sanitizeChannelApiBaseUrl(cfg.apiBaseUrl, DEFAULT_TELEGRAM_API_BASE);
    const downloadUrl = `${base}/file/bot${cfg.botToken}/${rawFilePath}`;
    const resolvedFetch = createTelegramFetch(cfg, fetchImpl);
    const ctrl = new globalThis.AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error("Telegram media download timed out")), timeoutMs);
    timer.unref?.();
    let resp: Response;
    try {
      resp = await resolvedFetch(downloadUrl, { method: "GET", signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) {
      throw new Error(`Telegram file download failed (HTTP ${resp.status})`);
    }
    const buf = await readResponseBufferWithLimit(resp, maxBytes);
    const contentType = String(resp.headers.get("content-type") || "");
    const detected = detectRasterImageFromBuffer(
      buf,
      contentType || mediaRef.mimeType || "",
      mediaRef.fileName || rawFilePath
    );
    if (!detected) {
      throw new Error(
        `Unsupported or non-image Telegram media (${contentType || path.extname(rawFilePath) || "unknown"})`
      );
    }
    const dims = readRasterImageDimensions(buf);
    const width = mediaRef.width || dims?.width;
    const height = mediaRef.height || dims?.height;
    const baseName = mediaRef.fileName || path.basename(rawFilePath) || `tg_${mediaRef.sourceKind || "photo"}`;
    return saveInboundImageBuffer({
      buffer: buf,
      destDir: opts.destDir,
      baseName,
      ext: detected.ext,
      mimeType: detected.mimeType,
      width,
      height,
      fileId,
    });
  } catch (err: any) {
    const safeMsg = redactSensitiveTokensInText(err?.description || err?.message || String(err));
    throw new Error(safeMsg);
  }
}

export async function downloadFeishuMessageImage(
  cfg: Pick<FeishuChannelConfig, "appId" | "appSecret" | "domain" | "apiBaseUrl">,
  mediaRef: ChannelInboundMediaRef,
  opts: {
    destDir: string;
    fetchImpl?: typeof fetch;
    maxBytes?: number;
    timeoutMs?: number;
  }
): Promise<ChannelInboundAttachment> {
  if (!cfg.appId || !cfg.appSecret) {
    throw new Error("Feishu appId/appSecret is not configured");
  }
  const imageKey = String(mediaRef?.imageKey || "").trim();
  if (!imageKey) {
    throw new Error("Feishu mediaRef missing imageKey");
  }
  const fetchImpl = opts.fetchImpl || fetch;
  const safeFetch = wrapFetchWithNativeAbortSignal(fetchImpl);
  const maxBytes = opts.maxBytes ?? MAX_INBOUND_IMAGE_BYTES;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  try {
    const { token } = await fetchFeishuTenantAccessToken(cfg, fetchImpl);
    const base = resolveFeishuApiBase(cfg);
    const messageId = String(mediaRef?.messageId || "").trim();
    const downloadUrl = messageId
      ? `${base}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(imageKey)}?type=image`
      : `${base}/open-apis/im/v1/images/${encodeURIComponent(imageKey)}`;

    const ctrl = new globalThis.AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error("Feishu media download timed out")), timeoutMs);
    timer.unref?.();
    let resp: Response;
    try {
      resp = await safeFetch(downloadUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const contentType = String(resp.headers.get("content-type") || "").toLowerCase();
    if (!resp.ok || contentType.includes("application/json")) {
      const errJson: any = await resp.json().catch(() => null);
      if (errJson && (errJson.code !== undefined || errJson.msg)) {
        throw new Error(formatFeishuApiError(errJson.code, errJson.msg, resp.status));
      }
      if (!resp.ok) {
        throw new Error(`Feishu image download failed (HTTP ${resp.status})`);
      }
      throw new Error("Feishu image download returned JSON instead of image binary");
    }

    const buf = await readResponseBufferWithLimit(resp, maxBytes);
    const detected = detectRasterImageFromBuffer(
      buf,
      contentType,
      mediaRef.fileName || `${imageKey}.png`
    );
    if (!detected) {
      throw new Error(`Unsupported or non-image Feishu resource (${contentType || "unknown"})`);
    }
    const dims = readRasterImageDimensions(buf);
    const width = mediaRef.width || dims?.width;
    const height = mediaRef.height || dims?.height;
    return saveInboundImageBuffer({
      buffer: buf,
      destDir: opts.destDir,
      baseName: `feishu_${imageKey}`,
      ext: detected.ext,
      mimeType: detected.mimeType,
      width,
      height,
      imageKey,
    });
  } catch (err: any) {
    const safeMsg = redactSensitiveTokensInText(err?.message || String(err));
    throw new Error(safeMsg);
  }
}

function isRasterChannelImage(filePath: string, mimeType = ""): boolean {
  const ext = path.extname(filePath).toLowerCase();
  const mime = String(mimeType || "").toLowerCase();
  return RASTER_IMAGE_EXTS.has(ext) || RASTER_IMAGE_MIMES.has(mime);
}

function resolveFeishuFileType(
  fileName: string
): "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream" {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".opus") return "opus";
  if (ext === ".mp4") return "mp4";
  if (ext === ".pdf") return "pdf";
  if (ext === ".doc" || ext === ".docx") return "doc";
  if (ext === ".xls" || ext === ".xlsx") return "xls";
  if (ext === ".ppt" || ext === ".pptx") return "ppt";
  return "stream";
}

export interface ChannelOutboundMedia {
  filePath: string;
  name?: string;
  mimeType?: string;
  isMedia?: boolean;
  caption?: string;
}

function isTransientTelegramError(err: any): { transient: boolean; retryAfterMs?: number } {
  const errorCode = Number(err?.error_code ?? err?.error?.error_code ?? err?.status ?? 0);
  if (errorCode === 429) {
    const retryAfterSec = Number(err?.parameters?.retry_after ?? err?.error?.parameters?.retry_after ?? 1);
    return {
      transient: true,
      retryAfterMs: Math.min(5000, Math.max(250, retryAfterSec * 1000)),
    };
  }
  if (errorCode === 400 || errorCode === 401 || errorCode === 403 || errorCode === 404 || errorCode === 413) {
    return { transient: false };
  }
  if (errorCode >= 500 && errorCode < 600) {
    return { transient: true };
  }
  const inner = err?.error ?? err?.cause;
  if (err?.name === "HttpError" || inner) {
    const innerCode = String(inner?.code || "");
    if (/^(ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|UND_ERR_)/i.test(innerCode)) {
      return { transient: true };
    }
    const innerMsg = String(inner?.message || inner || "");
    if (/fetch failed|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|UND_ERR|AbortError|timeout|NetworkError|socket hang up/i.test(innerMsg)) {
      return { transient: true };
    }
    if (err?.name === "HttpError" && /Network request for .+ failed/i.test(String(err?.message || ""))) {
      return { transient: true };
    }
  }
  const msg = String(err?.description || err?.message || err || "");
  if (
    /fetch failed|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|UND_ERR|AbortError|timeout|NetworkError|socket hang up|Network request for .+ failed/i.test(
      msg
    )
  ) {
    return { transient: true };
  }
  return { transient: false };
}

function sleepDelayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function runWithTelegramRetry<T>(
  maxAttempts: number,
  fn: () => Promise<T>
): Promise<T> {
  let lastErr: any;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err: any) {
      lastErr = err;
      if (attempt >= maxAttempts) break;
      const check = isTransientTelegramError(err);
      if (!check.transient) break;
      const waitMs = check.retryAfterMs ?? (attempt === 1 ? 250 : 750);
      await sleepDelayMs(waitMs);
    }
  }
  throw lastErr;
}

export async function sendTelegramMessage(
  cfg: Pick<TelegramChannelConfig, "botToken" | "apiBaseUrl"> & { proxy?: string },
  chatId: string,
  text: string,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  if (!cfg.botToken || !chatId) return;
  const api = createTelegramApi(cfg, fetchImpl);
  const chunks = chunkChannelText(text, 3900);
  for (const chunk of chunks) {
    await runWithTelegramRetry(3, () => api.sendMessage(chatId, chunk));
  }
}

export async function sendTelegramMedia(
  cfg: Pick<TelegramChannelConfig, "botToken" | "apiBaseUrl"> & { proxy?: string },
  chatId: string,
  media: ChannelOutboundMedia,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  if (!cfg.botToken || !chatId || !media?.filePath) return;
  if (!fs.existsSync(media.filePath) || !fs.statSync(media.filePath).isFile()) {
    throw new Error(`Telegram media file not found: ${media.filePath}`);
  }
  const size = fs.statSync(media.filePath).size;
  if (size <= 0 || size > 50 * 1024 * 1024) {
    throw new Error(`Telegram media file exceeds 50MB limit (${size} bytes)`);
  }
  const fileName =
    String(media.name || path.basename(media.filePath) || "file")
      .trim()
      .replace(/[\r\n"]/g, "_") || "file";
  const fileBuffer = fs.readFileSync(media.filePath);
  const uploadTimeoutSeconds = Math.min(180, Math.max(60, Math.ceil(size / (20 * 1024)) + 30));
  const api = createTelegramApi(cfg, fetchImpl, { timeoutSeconds: uploadTimeoutSeconds });
  const caption = media.caption ? String(media.caption).trim().slice(0, 1024) : undefined;
  let sendAsPhoto =
    isRasterChannelImage(media.filePath, media.mimeType) && size <= 10 * 1024 * 1024;
  await runWithTelegramRetry(2, async () => {
    const inputFile = new InputFile(fileBuffer, fileName);
    if (sendAsPhoto) {
      try {
        await api.sendPhoto(chatId, inputFile, caption ? { caption } : undefined);
        return;
      } catch (err: any) {
        const msg = String(err?.description || err?.message || err || "");
        if (/PHOTO_INVALID_DIMENSIONS|IMAGE_PROCESS_FAILED|PHOTO_SAVE_FILE_INVALID|PHOTO_EXT_INVALID/i.test(msg)) {
          sendAsPhoto = false;
          await api.sendDocument(
            chatId,
            new InputFile(fileBuffer, fileName),
            caption ? { caption } : undefined
          );
          return;
        }
        throw err;
      }
    }
    await api.sendDocument(chatId, inputFile, caption ? { caption } : undefined);
  });
}

export async function setTelegramMessageReaction(
  cfg: Pick<TelegramChannelConfig, "botToken" | "apiBaseUrl"> & { proxy?: string },
  chatId: string,
  messageId: string,
  emoji: string | null,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const numMsg = Number(messageId);
  if (!cfg.botToken || !chatId || !Number.isFinite(numMsg) || numMsg <= 0) return;
  try {
    const api = createTelegramApi(cfg, fetchImpl);
    await api.setMessageReaction(
      chatId,
      numMsg,
      emoji ? [{ type: "emoji", emoji: emoji as any }] : []
    );
  } catch {
    // Best-effort reaction: never fail a turn if reaction permission is missing or unsupported
  }
}

export function formatFeishuApiError(
  code: unknown,
  msg: unknown,
  httpStatus?: number
): string {
  const numCode = typeof code === "number" ? code : Number(code);
  const rawMsg = String(msg || "").trim();
  if (numCode === 21001) {
    return "飞书平台策略拦截（code 21001：Access denied due to platform policy）。请确认：1) 应用创建在飞书「企业/团队组织」账号下（个人版或豆包关联账号会被平台拦截）；2) 已在飞书开放平台创建版本并发布生效；3) 企业安全策略 / IP 白名单未拦截当前网络出口。";
  }
  if (numCode === 10014 || numCode === 1000040345) {
    return `飞书 App ID 或 App Secret 无效（code ${numCode}），请核对凭据及飞书/Lark 区域选择。`;
  }
  if (rawMsg) {
    return Number.isFinite(numCode) && numCode > 0 ? `${rawMsg} (code ${numCode})` : rawMsg;
  }
  return `Feishu API failed (HTTP ${httpStatus ?? 0})`;
}

function extractLarkErrorInfo(err: any): { code?: number; msg?: string; status?: number } {
  const respData = err?.response?.data;
  const status = err?.response?.status;
  const msg = String(respData?.msg || err?.msg || err?.message || "").trim();
  let code =
    typeof respData?.code === "number"
      ? respData.code
      : typeof err?.code === "number"
        ? err.code
        : undefined;
  if (code === undefined && msg) {
    const m = msg.match(/\bcode\s*[:=]\s*(\d+)\b/i);
    if (m) code = Number(m[1]);
  }
  return { code, msg, status };
}

export async function fetchFeishuTenantAccessToken(
  cfg: Pick<FeishuChannelConfig, "appId" | "appSecret" | "domain" | "apiBaseUrl">,
  fetchImpl: typeof fetch = fetch
): Promise<{ token: string; expireSec: number }> {
  if (!cfg.appId || !cfg.appSecret) {
    throw new Error("请先填写飞书 App ID 和 App Secret");
  }
  const client = createLarkClient(cfg, fetchImpl);
  let data: any;
  try {
    data = await client.auth.v3.tenantAccessToken.internal({
      data: {
        app_id: cfg.appId,
        app_secret: cfg.appSecret,
      },
    });
  } catch (rawErr: any) {
    const info = extractLarkErrorInfo(rawErr);
    const err: any = new Error(formatFeishuApiError(info.code, info.msg, info.status));
    if (info.code !== undefined) err.feishuCode = info.code;
    throw err;
  }
  if (data?.code !== 0 || !data?.tenant_access_token) {
    const err: any = new Error(formatFeishuApiError(data?.code, data?.msg, 200));
    if (data?.code !== undefined) err.feishuCode = Number(data.code);
    throw err;
  }
  return {
    token: String(data.tenant_access_token),
    expireSec: Math.max(60, Number(data.expire) || 7200),
  };
}

export async function probeFeishuWsEndpoint(
  cfg: Pick<FeishuChannelConfig, "appId" | "appSecret" | "domain" | "apiBaseUrl">,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; wsUrl?: string; pingIntervalSec?: number; error?: string; code?: number }> {
  const base = resolveFeishuApiBase(cfg);
  const resp = await fetchImpl(`${base}/callback/ws/endpoint`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8", locale: "zh" },
    body: JSON.stringify({ AppID: cfg.appId, AppSecret: cfg.appSecret }),
  });
  const data: any = await resp.json().catch(() => ({}));
  const wsUrl = String(data?.data?.URL || data?.URL || "").trim();
  if (!resp.ok || !wsUrl) {
    return {
      ok: false,
      code: typeof data?.code === "number" ? data.code : undefined,
      error: formatFeishuApiError(data?.code, data?.msg, resp.status),
    };
  }
  const rawPing = Number(
    data?.data?.ClientConfig?.PingInterval ?? data?.ClientConfig?.PingInterval ?? 90
  );
  return {
    ok: true,
    wsUrl,
    pingIntervalSec: Math.max(15, Math.min(300, Number.isFinite(rawPing) ? rawPing : 90)),
  };
}

export async function testFeishuChannel(
  cfg: Pick<FeishuChannelConfig, "appId" | "appSecret" | "domain" | "apiBaseUrl"> & {
    connectionMode?: FeishuConnectionMode;
  },
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; botName?: string; openId?: string; warning?: string; error?: string }> {
  try {
    const { token } = await fetchFeishuTenantAccessToken(cfg, fetchImpl);
    const client = createLarkClient(cfg, fetchImpl);
    let botName = `Feishu App (${cfg.appId})`;
    let openId = "";
    let warning = "";

    try {
      const infoData: any = await client.request({
        url: "/open-apis/bot/v3/info",
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (infoData?.code === 0 && infoData?.bot) {
        botName = infoData.bot.app_name || "Feishu Bot";
        openId = infoData.bot.open_id || "";
      } else if (typeof infoData?.code === "number" && infoData.code !== 0) {
        warning = `鉴权成功，但读取机器人信息返回 code ${infoData.code}（请确认已在飞书应用后台开启「机器人」能力并发布版本）`;
      }
    } catch (infoErr: any) {
      const info = extractLarkErrorInfo(infoErr);
      if (info.code) {
        warning = `鉴权成功，但读取机器人信息返回 code ${info.code}（请确认已在飞书应用后台开启「机器人」能力并发布版本）`;
      }
    }

    if (cfg.connectionMode === "websocket") {
      const wsProbe = await probeFeishuWsEndpoint(cfg, fetchImpl).catch((e: any) => ({
        ok: false,
        error: e?.message || String(e),
      }));
      if (!wsProbe.ok) {
        return {
          ok: false,
          error: `鉴权成功，但飞书长连接（WebSocket）入口校验失败：${wsProbe.error}`,
        };
      }
    }

    return {
      ok: true,
      botName,
      ...(openId ? { openId } : {}),
      ...(warning ? { warning } : {}),
    };
  } catch (err: any) {
    if (err?.feishuCode === 21001 && cfg.connectionMode === "websocket") {
      const wsProbe = await probeFeishuWsEndpoint(cfg, fetchImpl).catch(() => ({ ok: false }));
      if (wsProbe.ok) {
        return {
          ok: false,
          error: `App ID / App Secret 正确且飞书长连接入口可通，但获取发消息凭据 tenant_access_token 被飞书拦截：${err.message}`,
        };
      }
    }
    return {
      ok: false,
      error: err?.message || String(err),
    };
  }
}

export async function sendFeishuMessage(
  cfg: Pick<FeishuChannelConfig, "appId" | "appSecret" | "domain" | "apiBaseUrl">,
  chatId: string,
  text: string,
  fetchImpl: typeof fetch = fetch,
  clientOverride?: lark.Client
): Promise<void> {
  if (!cfg.appId || !cfg.appSecret || !chatId) return;
  const client = clientOverride || createLarkClient(cfg, fetchImpl);
  const chunks = chunkChannelText(text, 3500);
  for (const chunk of chunks) {
    let data: any;
    try {
      data = await client.im.v1.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: chatId,
          msg_type: "text",
          content: JSON.stringify({ text: chunk }),
        },
      });
    } catch (rawErr: any) {
      const info = extractLarkErrorInfo(rawErr);
      const err: any = new Error(formatFeishuApiError(info.code, info.msg, info.status));
      if (info.code !== undefined) err.feishuCode = info.code;
      throw err;
    }
    if (typeof data?.code === "number" && data.code !== 0) {
      const err: any = new Error(formatFeishuApiError(data.code, data.msg, 200));
      err.feishuCode = Number(data.code);
      throw err;
    }
  }
}

export async function sendFeishuMedia(
  cfg: Pick<FeishuChannelConfig, "appId" | "appSecret" | "domain" | "apiBaseUrl">,
  chatId: string,
  media: ChannelOutboundMedia,
  fetchImpl: typeof fetch = fetch,
  clientOverride?: lark.Client
): Promise<void> {
  if (!cfg.appId || !cfg.appSecret || !chatId || !media?.filePath) return;
  if (!fs.existsSync(media.filePath) || !fs.statSync(media.filePath).isFile()) {
    throw new Error(`Feishu media file not found: ${media.filePath}`);
  }
  const size = fs.statSync(media.filePath).size;
  if (size <= 0 || size > 30 * 1024 * 1024) {
    throw new Error(`Feishu media file exceeds 30MB limit (${size} bytes)`);
  }
  const client = clientOverride || createLarkClient(cfg, fetchImpl);
  const fileName = String(media.name || path.basename(media.filePath) || "file").trim();
  const isImage = isRasterChannelImage(media.filePath, media.mimeType);
  const fileBytes = fs.readFileSync(media.filePath);
  try {
    if (isImage) {
      const uploadRes: any = await client.im.v1.image.create({
        data: {
          image_type: "message",
          image: fileBytes,
        },
      });
      const imageKey = String(uploadRes?.image_key || uploadRes?.data?.image_key || "").trim();
      if (!imageKey) {
        throw new Error("Feishu image upload returned empty image_key");
      }
      const sendRes: any = await client.im.v1.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: chatId,
          msg_type: "image",
          content: JSON.stringify({ image_key: imageKey }),
        },
      });
      if (typeof sendRes?.code === "number" && sendRes.code !== 0) {
        const err: any = new Error(formatFeishuApiError(sendRes.code, sendRes.msg, 200));
        err.feishuCode = Number(sendRes.code);
        throw err;
      }
      return;
    }

    const uploadRes: any = await client.im.v1.file.create({
      data: {
        file_type: resolveFeishuFileType(fileName),
        file_name: fileName,
        file: fileBytes,
      },
    });
    const fileKey = String(uploadRes?.file_key || uploadRes?.data?.file_key || "").trim();
    if (!fileKey) {
      throw new Error("Feishu file upload returned empty file_key");
    }
    const sendRes: any = await client.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "file",
        content: JSON.stringify({ file_key: fileKey }),
      },
    });
    if (typeof sendRes?.code === "number" && sendRes.code !== 0) {
      const err: any = new Error(formatFeishuApiError(sendRes.code, sendRes.msg, 200));
      err.feishuCode = Number(sendRes.code);
      throw err;
    }
  } catch (rawErr: any) {
    if (rawErr?.feishuCode !== undefined) throw rawErr;
    const info = extractLarkErrorInfo(rawErr);
    if (info.code !== undefined || info.status !== undefined) {
      const err: any = new Error(formatFeishuApiError(info.code, info.msg || rawErr?.message, info.status));
      if (info.code !== undefined) err.feishuCode = info.code;
      throw err;
    }
    throw rawErr;
  }
}

export async function addFeishuMessageReaction(
  cfg: Pick<FeishuChannelConfig, "appId" | "appSecret" | "domain" | "apiBaseUrl">,
  messageId: string,
  emojiType = FEISHU_REACTION_TYPING,
  fetchImpl: typeof fetch = fetch,
  clientOverride?: lark.Client
): Promise<string | null> {
  if (!cfg.appId || !cfg.appSecret || !messageId) return null;
  try {
    const client = clientOverride || createLarkClient(cfg, fetchImpl);
    const res = await client.im.v1.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emojiType } },
    });
    if (res?.code === 0 && res?.data?.reaction_id) {
      return String(res.data.reaction_id);
    }
  } catch {
    // Best-effort reaction: never fail a turn if reaction scope or token is unavailable
  }
  return null;
}

export async function deleteFeishuMessageReaction(
  cfg: Pick<FeishuChannelConfig, "appId" | "appSecret" | "domain" | "apiBaseUrl">,
  messageId: string,
  reactionId: string,
  fetchImpl: typeof fetch = fetch,
  clientOverride?: lark.Client
): Promise<void> {
  if (!cfg.appId || !cfg.appSecret || !messageId || !reactionId) return;
  try {
    const client = clientOverride || createLarkClient(cfg, fetchImpl);
    await client.im.v1.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId },
    });
  } catch {
    // Best-effort cleanup
  }
}
