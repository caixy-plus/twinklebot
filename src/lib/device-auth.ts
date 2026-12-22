import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage } from "node:http";

const PAIRING_TTL_MS = 5 * 60_000;
const MAX_PAIRING_ATTEMPTS = 5;
const MAX_PENDING_PAIRINGS = 20;
const PAIR_REQUEST_WINDOW_MS = 60_000;
const MAX_PAIR_REQUESTS_PER_IP = 10;
const MAX_TRACKED_PAIR_IPS = 1000;
const MAX_TRACKED_REVOKED_IDS = 500;

const TRUSTED_APP_ORIGINS = new Set([
  "capacitor://localhost",
  "ionic://localhost",
  "http://localhost",
  "https://localhost",
]);

function isLoopbackOriginUrl(originUrl: URL): boolean {
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") return false;
  const host = originUrl.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

export function isLoopbackHostHeader(req: IncomingMessage | any): boolean {
  const rawHost = String(req?.headers?.host || "").trim();
  if (!rawHost) return false;
  if (rawHost.includes(",") || /[\s\\/@]/.test(rawHost)) return false;
  try {
    const parsed = new URL(`http://${rawHost}`);
    const hostname = parsed.hostname.toLowerCase();
    return (
      hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "::1" ||
      hostname === "[::1]"
    );
  } catch {
    return rawHost.toLowerCase() === "::1";
  }
}

export function isSameOriginRequest(
  req: IncomingMessage | any,
  opts?: { trustForwardedHost?: boolean }
): boolean {
  const rawOrigin = String(req?.headers?.origin || "").trim();
  if (!rawOrigin) return true;
  if (rawOrigin.toLowerCase() === "null") return false;
  let originUrl: URL;
  try {
    originUrl = new URL(rawOrigin);
  } catch {
    return false;
  }
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") return false;
  const hostHeader = opts?.trustForwardedHost
    ? String(req?.headers?.["x-forwarded-host"] || req?.headers?.host || "")
        .split(",")[0]
        .trim()
    : String(req?.headers?.host || "").trim();
  if (!hostHeader) return false;
  return originUrl.host.toLowerCase() === hostHeader.toLowerCase();
}

export function isTrustedCorsOrigin(
  req: IncomingMessage | any,
  opts?: { trustForwardedHost?: boolean }
): boolean {
  const rawOrigin = String(req?.headers?.origin || "").trim();
  if (!rawOrigin || rawOrigin.toLowerCase() === "null") return false;
  if (isSameOriginRequest(req, { trustForwardedHost: Boolean(opts?.trustForwardedHost) })) {
    return true;
  }
  let originUrl: URL;
  try {
    originUrl = new URL(rawOrigin);
  } catch {
    return false;
  }
  const normalizedOrigin = `${originUrl.protocol}//${originUrl.host}`.toLowerCase();
  if (TRUSTED_APP_ORIGINS.has(normalizedOrigin)) return true;
  if (isLoopbackOriginUrl(originUrl)) return true;
  return false;
}

export interface DeviceRecord {
  id: string;
  name: string;
  platform: string;
  deviceId: string;
  tokenHash?: string;
  tokenPrefix: string;
  remoteAddress?: string;
  createdAt: string;
  lastSeenAt: string;
}

interface PendingPairing {
  pairingId: string;
  code: string;
  deviceName: string;
  platform: string;
  deviceId: string;
  remoteAddress: string;
  attempts: number;
  createdAt: number;
  expiresAt: number;
}

export function isLoopbackAddress(remoteAddr = ""): boolean {
  const raw = String(remoteAddr || "").trim().toLowerCase();
  if (!raw) return false;
  return (
    raw === "127.0.0.1" ||
    raw === "::1" ||
    raw === "::ffff:127.0.0.1" ||
    raw === "localhost"
  );
}

function sha256Hex(value = ""): string {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmpFile, 0o600);
  } catch {}
  try {
    fs.renameSync(tmpFile, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
    throw err;
  }
}

function parseCookieValue(cookieHeader = "", name = ""): string {
  if (!cookieHeader || !name) return "";
  const parts = String(cookieHeader).split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      const rawVal = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(rawVal);
      } catch {
        return rawVal;
      }
    }
  }
  return "";
}

function extractRequestToken(req: IncomingMessage | any, url?: URL): string {
  const authHeader = String(req?.headers?.authorization || "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }
  const localHdr = String(req?.headers?.["x-local-token"] || "").trim();
  if (localHdr) {
    return localHdr;
  }
  if (url && typeof url.searchParams?.get === "function") {
    const q = String(url.searchParams.get("token") || "").trim();
    if (q) return q;
  }
  const cookieTok = parseCookieValue(String(req?.headers?.cookie || ""), "tb_relay_auth");
  if (cookieTok) {
    return cookieTok;
  }
  return "";
}

export function safeTokenMatch(candidateToken: string, expectedToken: string): boolean {
  if (!candidateToken || !expectedToken) return false;
  const a = Buffer.from(sha256Hex(candidateToken), "utf8");
  const b = Buffer.from(sha256Hex(expectedToken), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createDeviceAuthManager(
  store: { dataDir?: string } | null | undefined,
  { dataDir, nowFn = () => Date.now() }: { dataDir?: string; nowFn?: () => number } = {}
) {
  const resolvedDataDir = dataDir || store?.dataDir || "";
  const devicesFile = resolvedDataDir
    ? path.join(path.resolve(resolvedDataDir), "devices.json")
    : "";
  const pendingPairings = new Map<string, PendingPairing>();
  const pairRequestTimestampsByIp = new Map<string, number[]>();
  const revokedDeviceIds = new Set<string>();
  let memoryDevices: DeviceRecord[] = [];

  function readDevicesRaw(): DeviceRecord[] {
    if (!devicesFile) return [...memoryDevices];
    try {
      if (!fs.existsSync(devicesFile)) return [];
      const parsed = JSON.parse(fs.readFileSync(devicesFile, "utf8"));
      return Array.isArray(parsed?.devices) ? parsed.devices : Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function writeDevicesRaw(devices: DeviceRecord[]): void {
    memoryDevices = devices;
    if (!devicesFile) return;
    writeJsonAtomic(devicesFile, { devices });
  }

  function cleanupExpired(): void {
    const now = nowFn();
    for (const [id, entry] of pendingPairings.entries()) {
      if (now >= entry.expiresAt) {
        pendingPairings.delete(id);
      }
    }
    const cutoff = now - PAIR_REQUEST_WINDOW_MS;
    for (const [ip, timestamps] of pairRequestTimestampsByIp.entries()) {
      const recent = timestamps.filter((ts) => ts > cutoff);
      if (recent.length === 0) {
        pairRequestTimestampsByIp.delete(ip);
      } else if (recent.length !== timestamps.length) {
        pairRequestTimestampsByIp.set(ip, recent);
      }
    }
  }

  function listDevices(): Omit<DeviceRecord, "tokenHash">[] {
    return readDevicesRaw().map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      deviceId: d.deviceId || "",
      tokenPrefix: d.tokenPrefix || "",
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
      remoteAddress: d.remoteAddress || "",
    }));
  }

  function revokeDevice(id: string): boolean {
    const targetId = String(id || "").trim();
    if (!targetId) return false;
    const current = readDevicesRaw();
    const next = current.filter((d) => d.id !== targetId);
    if (next.length === current.length) return false;
    revokedDeviceIds.add(targetId);
    while (revokedDeviceIds.size > MAX_TRACKED_REVOKED_IDS) {
      const oldest = revokedDeviceIds.values().next().value;
      if (oldest === undefined) break;
      revokedDeviceIds.delete(oldest);
    }
    writeDevicesRaw(next);
    return true;
  }

  function createPairingRequest({
    deviceName = "Mobile Device",
    platform = "mobile",
    deviceId = "",
    remoteAddress = "",
  }: {
    deviceName?: string;
    platform?: string;
    deviceId?: string;
    remoteAddress?: string;
  } = {}) {
    cleanupExpired();
    const now = nowFn();
    const rawRemoteAddress = String(remoteAddress || "").trim().toLowerCase();
    const rateLimitKey = rawRemoteAddress
      ? rawRemoteAddress.replace(/^::ffff:/, "")
      : "__unknown__";
    const cutoff = now - PAIR_REQUEST_WINDOW_MS;
    const recent = (pairRequestTimestampsByIp.get(rateLimitKey) || []).filter(
      (ts) => ts > cutoff
    );
    if (recent.length >= MAX_PAIR_REQUESTS_PER_IP) {
      const err: Error & { statusCode?: number } = new Error(
        "配对请求过于频繁，请稍后再试"
      );
      err.statusCode = 429;
      throw err;
    }
    if (!pairRequestTimestampsByIp.has(rateLimitKey)) {
      while (pairRequestTimestampsByIp.size >= MAX_TRACKED_PAIR_IPS) {
        const oldestIp = pairRequestTimestampsByIp.keys().next().value;
        if (oldestIp === undefined) break;
        pairRequestTimestampsByIp.delete(oldestIp);
      }
    }
    recent.push(now);
    pairRequestTimestampsByIp.set(rateLimitKey, recent);
    while (pendingPairings.size >= MAX_PENDING_PAIRINGS) {
      const oldestId = pendingPairings.keys().next().value;
      if (oldestId === undefined) break;
      pendingPairings.delete(oldestId);
    }
    const pairingId = crypto.randomUUID();
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    const expiresAt = now + PAIRING_TTL_MS;
    const entry: PendingPairing = {
      pairingId,
      code,
      deviceName: String(deviceName || "Mobile Device").trim().slice(0, 48) || "Mobile Device",
      platform: String(platform || "mobile").trim().slice(0, 24) || "mobile",
      deviceId: String(deviceId || "").trim().slice(0, 64),
      remoteAddress: String(remoteAddress || "").trim(),
      attempts: 0,
      createdAt: now,
      expiresAt,
    };
    pendingPairings.set(pairingId, entry);
    return {
      pairingId,
      code,
      deviceName: entry.deviceName,
      platform: entry.platform,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  function verifyPairing({
    pairingId,
    code,
    deviceName,
    platform,
  }: {
    pairingId?: string;
    code?: string;
    deviceName?: string;
    platform?: string;
  } = {}) {
    cleanupExpired();
    const id = String(pairingId || "").trim();
    const supplied = String(code || "").trim();
    const entry = pendingPairings.get(id);
    if (!entry) {
      throw new Error("配对请求不存在或已过期，请重新发起配对");
    }
    if (nowFn() >= entry.expiresAt) {
      pendingPairings.delete(id);
      throw new Error("配对码已过期，请重新发起配对");
    }
    if (entry.attempts >= MAX_PAIRING_ATTEMPTS) {
      pendingPairings.delete(id);
      throw new Error("错误次数过多，配对已锁定，请重新发起配对");
    }
    const a = Buffer.from(entry.code, "utf8");
    const b = Buffer.from(
      supplied.padEnd(entry.code.length, "\0").slice(0, entry.code.length),
      "utf8"
    );
    const matches = supplied.length === entry.code.length && crypto.timingSafeEqual(a, b);
    if (!matches) {
      entry.attempts += 1;
      if (entry.attempts >= MAX_PAIRING_ATTEMPTS) {
        pendingPairings.delete(id);
        throw new Error("配对码错误次数过多，请重新发起配对");
      }
      throw new Error(`配对码错误（还可尝试 ${MAX_PAIRING_ATTEMPTS - entry.attempts} 次）`);
    }

    pendingPairings.delete(id);
    const deviceToken = crypto.randomBytes(32).toString("hex");
    const nowIso = new Date(nowFn()).toISOString();
    const cleanName =
      String(deviceName || entry.deviceName || "Mobile Device").trim().slice(0, 48) ||
      "Mobile Device";
    const cleanPlatform =
      String(platform || entry.platform || "mobile").trim().slice(0, 24) || "mobile";

    const current = readDevicesRaw().filter(
      (d) => !(entry.deviceId && d.deviceId && d.deviceId === entry.deviceId)
    );
    const record: DeviceRecord = {
      id: `dev-${crypto.randomUUID().slice(0, 12)}`,
      name: cleanName,
      platform: cleanPlatform,
      deviceId: entry.deviceId || "",
      tokenHash: sha256Hex(deviceToken),
      tokenPrefix: deviceToken.slice(0, 8),
      remoteAddress: entry.remoteAddress || "",
      createdAt: nowIso,
      lastSeenAt: nowIso,
    };
    current.push(record);
    writeDevicesRaw(current);

    return {
      device: {
        id: record.id,
        name: record.name,
        platform: record.platform,
        deviceId: record.deviceId,
        tokenPrefix: record.tokenPrefix,
        createdAt: record.createdAt,
        lastSeenAt: record.lastSeenAt,
      },
      deviceToken,
    };
  }

  function isAuthorized(
    req: IncomingMessage | any,
    url?: URL,
    opts?: { allowLoopbackBypass?: boolean; relayAccessToken?: string }
  ): boolean {
    // Only trust socket.remoteAddress (never X-Forwarded-For) to enforce loopback vs LAN/relay boundary,
    // and disable loopback bypass for cross-origin browser requests (including opaque `null` origins).
    const allowLoopbackBypass = opts?.allowLoopbackBypass !== false;
    const remoteAddr = req?.socket?.remoteAddress || req?.connection?.remoteAddress || "";
    if (
      allowLoopbackBypass &&
      isLoopbackAddress(remoteAddr) &&
      isLoopbackHostHeader(req) &&
      isSameOriginRequest(req)
    ) {
      return true;
    }
    const token = extractRequestToken(req, url);
    if (!token) return false;

    const relayAccessToken = String(opts?.relayAccessToken || "").trim();
    if (relayAccessToken && safeTokenMatch(token, relayAccessToken)) {
      return true;
    }

    const suppliedHash = Buffer.from(sha256Hex(token), "utf8");
    const devices = readDevicesRaw();
    for (const dev of devices) {
      if (!dev?.tokenHash || revokedDeviceIds.has(dev.id)) continue;
      const storedHash = Buffer.from(String(dev.tokenHash), "utf8");
      if (
        storedHash.length === suppliedHash.length &&
        crypto.timingSafeEqual(storedHash, suppliedHash)
      ) {
        const seenAt = new Date(nowFn()).toISOString();
        try {
          // Re-read before persisting lastSeenAt so a concurrent revokeDevice cannot be resurrected
          const latest = readDevicesRaw();
          const target = latest.find(
            (d) =>
              d &&
              d.id === dev.id &&
              d.tokenHash === dev.tokenHash &&
              !revokedDeviceIds.has(d.id)
          );
          if (!target) {
            return false;
          }
          target.lastSeenAt = seenAt;
          writeDevicesRaw(latest);
        } catch {}
        return true;
      }
    }
    return false;
  }

  return {
    isAuthorized,
    listDevices,
    revokeDevice,
    createPairingRequest,
    verifyPairing,
    cleanupExpired,
  };
}

export default {
  isLoopbackAddress,
  isLoopbackHostHeader,
  isSameOriginRequest,
  isTrustedCorsOrigin,
  safeTokenMatch,
  createDeviceAuthManager,
};
