import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createLocalCrypto, isEncryptedEnvelope } from "../../src/lib/local-crypto.js";
import { createStore } from "../../src/store/index.js";
import {
  connectToCdpEndpoint,
  type HeadlessChromeSession,
} from "./cdp-browser-harness.js";

export interface InstalledDesktopDiscovery {
  binaryPath: string | null;
  userDataDir: string;
  userDataExists: boolean;
  dataDir: string;
  settingsPath: string;
  otaCoreDir: string;
  desktopConfigPath: string;
  desktopPrefsPath: string;
  desktopRuntimePath: string;
  runtime: {
    pid?: number;
    port?: number;
    backendUrl?: string;
    startedAt?: number;
  } | null;
  runningUrl: string;
  runningHealth: Record<string, any> | null;
  hasLocalControlToken: boolean;
  enabledProviderCount: number;
  secretValues: string[];
}

export interface DiscoverDesktopOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  homeDir?: string;
  platform?: NodeJS.Platform;
  probeRunning?: boolean;
}

export interface IsolatedDesktopLaunchOptions {
  binaryPath: string;
  sourceSettingsPath?: string;
  seedProvidersFromUserData?: boolean;
  maxTurnUsd?: number;
  bootTimeoutMs?: number;
  cdpTimeoutMs?: number;
  headed?: boolean;
  executorUrl?: string;
  executorToken?: string;
  novncUrl?: string;
}

export interface LocalSandboxProbeResult {
  online: boolean;
  executorUrl: string;
  executorToken: string;
  novncUrl: string;
}

export interface IsolatedDesktopInstance {
  desktopPort: number;
  cdpPort: number;
  baseUrl: string;
  localToken: string;
  userDataDir: string;
  dataDir: string;
  pid: number | undefined;
  cdpAttached: boolean;
  cdpError: string;
  cdpSession: HeadlessChromeSession | null;
  health: Record<string, any>;
  close: () => Promise<void>;
}

export async function reserveFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function defaultBinaryCandidates(
  platform: NodeJS.Platform,
  homeDir: string,
  env: Record<string, string | undefined>
): string[] {
  const localAppData = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
  const programFiles = env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";

  const explicit = env.TWINKLEBOT_REAL_DESKTOP_BIN
    ? [String(env.TWINKLEBOT_REAL_DESKTOP_BIN).trim()]
    : [];

  if (platform === "win32") {
    return [
      ...explicit,
      path.join(programFiles, "TwinkleBot", "TwinkleBot.exe"),
      path.join(localAppData, "Programs", "TwinkleBot", "TwinkleBot.exe"),
      path.join(localAppData, "Programs", "twinklebot", "TwinkleBot.exe"),
      path.join(programFilesX86, "TwinkleBot", "TwinkleBot.exe"),
    ].filter(Boolean);
  }
  if (platform === "darwin") {
    return [
      ...explicit,
      "/Applications/TwinkleBot.app/Contents/MacOS/TwinkleBot",
      path.join(homeDir, "Applications", "TwinkleBot.app", "Contents", "MacOS", "TwinkleBot"),
    ].filter(Boolean);
  }
  return [
    ...explicit,
    "/usr/bin/twinklebot",
    "/usr/local/bin/twinklebot",
    path.join(homeDir, ".local", "bin", "twinklebot"),
  ].filter(Boolean);
}

export function resolveInstalledUserDataDir(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
  env: Record<string, string | undefined> = process.env
): string {
  if (env.TWINKLEBOT_REAL_DESKTOP_USER_DATA) {
    return String(env.TWINKLEBOT_REAL_DESKTOP_USER_DATA).trim();
  }
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "TwinkleBot");
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "TwinkleBot");
  }
  const xdg = env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
  return path.join(xdg, "TwinkleBot");
}

function readJsonSafe(filePath: string): any {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export async function probeDesktopHealth(
  baseUrl: string,
  timeoutMs = 2500
): Promise<Record<string, any> | null> {
  if (!baseUrl) return null;
  const cleanUrl = baseUrl.replace(/\/+$/, "");
  try {
    const res = await fetch(`${cleanUrl}/api/system/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, any>;
    return data && data.ok ? data : null;
  } catch {
    return null;
  }
}

function isChatGptOAuthProvider(p: any): boolean {
  return Boolean(p && (p.authMode === "chatgpt-oauth" || p.type === "openai-chatgpt"));
}

/**
 * Discovers the locally installed TwinkleBot Desktop binary, persistent userData layout,
 * configured provider count, and running backend health without modifying any files.
 */
export async function discoverInstalledDesktop(
  opts: DiscoverDesktopOptions = {}
): Promise<InstalledDesktopDiscovery> {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const homeDir = opts.homeDir || os.homedir();

  const binaryCandidates = defaultBinaryCandidates(platform, homeDir, env);
  const binaryPath =
    binaryCandidates.find((p) => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isFile();
      } catch {
        return false;
      }
    }) || null;

  const userDataDir = resolveInstalledUserDataDir(platform, homeDir, env);
  const userDataExists = fs.existsSync(userDataDir);
  const desktopConfigPath = path.join(userDataDir, "desktop-config.json");
  const desktopPrefsPath = path.join(userDataDir, "desktop-prefs.json");
  const desktopRuntimePath = path.join(userDataDir, "desktop-runtime.json");
  const otaCoreDir = path.join(userDataDir, "ota-core");

  const desktopCfg = readJsonSafe(desktopConfigPath);
  const runtimeRaw = readJsonSafe(desktopRuntimePath);
  const runtime =
    runtimeRaw && typeof runtimeRaw === "object"
      ? {
          pid: Number.isFinite(Number(runtimeRaw.pid)) ? Number(runtimeRaw.pid) : undefined,
          port: Number.isFinite(Number(runtimeRaw.port)) ? Number(runtimeRaw.port) : undefined,
          backendUrl:
            typeof runtimeRaw.backendUrl === "string" ? runtimeRaw.backendUrl : undefined,
          startedAt: Number.isFinite(Number(runtimeRaw.startedAt))
            ? Number(runtimeRaw.startedAt)
            : undefined,
        }
      : null;

  const dataDir =
    (desktopCfg && typeof desktopCfg.TWINKLEBOT_DATA_DIR === "string" && desktopCfg.TWINKLEBOT_DATA_DIR) ||
    path.join(userDataDir, "data");
  const settingsPath = path.join(dataDir, "settings.json");

  const secretValues: string[] = [];
  const localToken = String(desktopCfg?.TWINKLEBOT_LOCAL_TOKEN || "").trim();
  if (localToken.length >= 8) secretValues.push(localToken);
  const execToken = String(desktopCfg?.TWINKLEBOT_EXECUTOR_TOKEN || "").trim();
  if (execToken.length >= 8) secretValues.push(execToken);

  let enabledProviderCount = 0;
  const hasOAuthFile = fs.existsSync(path.join(dataDir, "openai-oauth.json"));
  const rawSettings = readJsonSafe(settingsPath);
  if (rawSettings && Array.isArray(rawSettings.providers)) {
    for (const p of rawSettings.providers) {
      if (!p || p.enabled === false) continue;
      if (isChatGptOAuthProvider(p) && hasOAuthFile) {
        enabledProviderCount += 1;
      } else if (isEncryptedEnvelope(p.apiKey)) {
        enabledProviderCount += 1;
      } else if (typeof p.apiKey === "string" && p.apiKey.trim().length > 0) {
        enabledProviderCount += 1;
        if (p.apiKey.trim().length >= 8) {
          secretValues.push(p.apiKey.trim());
        }
      }
    }
  }

  const runningUrl =
    String(env.TWINKLEBOT_REAL_DESKTOP_URL || "").trim() ||
    String(runtime?.backendUrl || "").trim() ||
    "http://127.0.0.1:3230";

  const runningHealth =
    opts.probeRunning === false ? null : await probeDesktopHealth(runningUrl, 2500);

  return {
    binaryPath,
    userDataDir,
    userDataExists,
    dataDir,
    settingsPath,
    otaCoreDir,
    desktopConfigPath,
    desktopPrefsPath,
    desktopRuntimePath,
    runtime,
    runningUrl,
    runningHealth,
    hasLocalControlToken: localToken.length > 0,
    enabledProviderCount,
    secretValues: Array.from(new Set(secretValues)),
  };
}

function unwrapMasterKeyReadOnly(rootDir: string, kdf: string): Buffer | null {
  try {
    if (kdf === "dpapi" && process.platform === "win32") {
      const dpapiFile = path.join(rootDir, ".vault.dpapi");
      if (!fs.existsSync(dpapiFile)) return null;
      const protectedB64 = fs.readFileSync(dpapiFile, "utf8").trim();
      if (!protectedB64) return null;
      const script =
        "Add-Type -AssemblyName System.Security; " +
        "$raw = [Convert]::FromBase64String($env:TB_DPAPI_IN); " +
        "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); " +
        "[Convert]::ToBase64String($plain)";
      const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8",
        timeout: 5000,
        env: { ...process.env, TB_DPAPI_IN: protectedB64 },
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      const key = Buffer.from(out, "base64");
      return key.length === 32 ? key : null;
    }
    if (kdf === "os-keychain" && process.platform === "darwin") {
      const account = `master-key-${crypto
        .createHash("sha256")
        .update(path.resolve(rootDir))
        .digest("hex")
        .slice(0, 12)}`;
      const existing = execFileSync(
        "security",
        ["find-generic-password", "-s", "com.twinklebot.vault", "-a", account, "-w"],
        { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] }
      ).trim();
      return /^[0-9a-f]{64}$/i.test(existing) ? Buffer.from(existing, "hex") : null;
    }
    const keyFile = path.join(rootDir, ".vault.key");
    if (fs.existsSync(keyFile)) {
      const hex = fs.readFileSync(keyFile, "utf8").trim();
      return /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, "hex") : null;
    }
  } catch {}
  return null;
}

function decryptFieldReadOnly(rootDir: string, val: unknown): unknown {
  if (!isEncryptedEnvelope(val)) return val;
  try {
    const key = unwrapMasterKeyReadOnly(rootDir, val.kdf);
    if (!key) return val;
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(val.iv, "base64"));
    decipher.setAAD(Buffer.from("twinklebot-local-store-v1", "utf8"));
    decipher.setAuthTag(Buffer.from(val.tag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(val.ciphertext, "base64")),
      decipher.final(),
    ]);
    return JSON.parse(plaintext.toString("utf8"));
  } catch {
    return val;
  }
}

/**
 * Probes whether the user's configured local Bot Computer sandbox (executor + noVNC) is currently online.
 * Strictly read-only: never modifies desktop-config.json or starts/stops any sandbox VM.
 */
export async function probeLocalSandboxForDesktop(
  discovery: Pick<InstalledDesktopDiscovery, "desktopConfigPath">
): Promise<LocalSandboxProbeResult> {
  const cfg = readJsonSafe(discovery.desktopConfigPath) || {};
  const executorUrl = String(cfg.TWINKLEBOT_EXECUTOR_URL || "http://127.0.0.1:7300").replace(/\/+$/, "");
  const executorToken = String(cfg.TWINKLEBOT_EXECUTOR_TOKEN || "").trim();
  const novncUrl = String(
    cfg.TWINKLEBOT_NOVNC_URL || "http://127.0.0.1:6080/vnc.html?autoconnect=true&resize=scale"
  ).trim();

  let execOk = false;
  try {
    const headers: Record<string, string> = {};
    if (executorToken) headers.Authorization = `Bearer ${executorToken}`;
    const r = await fetch(`${executorUrl}/health`, {
      headers,
      signal: AbortSignal.timeout(2000),
    });
    if (r.ok) {
      const body = (await r.json()) as Record<string, any>;
      execOk = body?.ok !== false;
    }
  } catch {}

  let novncOk = false;
  if (execOk) {
    try {
      const novncRes = await fetch(novncUrl, { signal: AbortSignal.timeout(2000) });
      novncOk = novncRes.ok;
    } catch {}
  }

  return {
    online: execOk && novncOk,
    executorUrl,
    executorToken,
    novncUrl,
  };
}

export interface InstalledLiveProviderConfig {
  source: string;
  settingsPath: string;
  providers: Array<Record<string, any>>;
  routing: Record<string, any>;
  oauthState: Record<string, any> | null;
  secretValues: string[];
}

function readInstalledSettingsSnapshot(
  sourceSettingsPath: string,
  maxTurnUsd = 0.25
): {
  providers: Array<Record<string, any>>;
  routing: Record<string, any>;
  oauthState: Record<string, any> | null;
  secretValues: string[];
} | null {
  if (!sourceSettingsPath || !fs.existsSync(sourceSettingsPath)) return null;

  const sourceDataDir = path.dirname(sourceSettingsPath);
  const rawSettings = readJsonSafe(sourceSettingsPath) || {};
  const rawProviders = Array.isArray(rawSettings.providers) ? rawSettings.providers : [];

  const sourceOAuthPath = path.join(sourceDataDir, "openai-oauth.json");
  let oauthState: Record<string, any> | null = null;
  if (fs.existsSync(sourceOAuthPath)) {
    const rawOAuth = readJsonSafe(sourceOAuthPath);
    const decryptedOAuth = decryptFieldReadOnly(sourceDataDir, rawOAuth);
    if (decryptedOAuth && typeof decryptedOAuth === "object" && !isEncryptedEnvelope(decryptedOAuth)) {
      oauthState = decryptedOAuth as Record<string, any>;
    }
  }
  const oauthAccounts =
    oauthState?.accounts && typeof oauthState.accounts === "object" ? oauthState.accounts : {};

  const enabledProviders = rawProviders
    .filter((p: any) => p && p.enabled !== false)
    .map((p: any) => ({
      ...p,
      apiKey: decryptFieldReadOnly(sourceDataDir, p.apiKey),
    }))
    .filter((p: any) => {
      if (isChatGptOAuthProvider(p)) {
        const acc = oauthAccounts[p.id] || oauthAccounts["openai-chatgpt"];
        return Boolean(acc && (acc.accessToken || acc.refreshToken));
      }
      return (
        typeof p.apiKey === "string" &&
        p.apiKey.trim().length > 0 &&
        !isEncryptedEnvelope(p.apiKey)
      );
    });

  const secretValues: string[] = enabledProviders
    .map((p: any) => String(p.apiKey || "").trim())
    .filter((k: string) => k.length >= 8);

  if (oauthState && Object.keys(oauthAccounts).length > 0) {
    for (const acc of Object.values(oauthAccounts) as any[]) {
      for (const field of [acc?.accessToken, acc?.refreshToken]) {
        const tok = String(field || "").trim();
        if (tok.length >= 8) secretValues.push(tok);
      }
    }
  }

  const srcRouting =
    rawSettings.routing && typeof rawSettings.routing === "object"
      ? { ...rawSettings.routing }
      : {};
  const srcCap = Number(srcRouting.maxTurnUsd);
  const cappedBudget =
    Number.isFinite(srcCap) && srcCap > 0 ? Math.min(srcCap, maxTurnUsd) : maxTurnUsd;

  return {
    providers: enabledProviders,
    routing: {
      ...srcRouting,
      maxTurnUsd: cappedBudget,
    },
    oauthState: Object.keys(oauthAccounts).length > 0 ? oauthState : null,
    secretValues: Array.from(new Set(secretValues)),
  };
}

/**
 * Reads & decrypts enabled LLM providers/routing from the locally installed TwinkleBot Desktop
 * strictly read-only in memory, capping per-turn spend at `maxTurnUsd`. Never modifies userData.
 */
export async function readInstalledLiveProviderConfig(opts?: {
  sourceSettingsPath?: string;
  maxTurnUsd?: number;
}): Promise<InstalledLiveProviderConfig | null> {
  const settingsPath =
    String(opts?.sourceSettingsPath || "").trim() ||
    (await discoverInstalledDesktop({ probeRunning: false })).settingsPath;
  const snap = readInstalledSettingsSnapshot(settingsPath, opts?.maxTurnUsd ?? 0.25);
  if (!snap || snap.providers.length === 0) return null;
  const firstId = String(snap.providers[0]?.id || snap.providers[0]?.type || "installed");
  return {
    source: `installedDesktop:${firstId}`,
    settingsPath,
    providers: snap.providers,
    routing: snap.routing,
    oauthState: snap.oauthState,
    secretValues: snap.secretValues,
  };
}

/**
 * Reads enabled providers and routing from an installed `data/settings.json` strictly read-only
 * and writes an isolated copy under `targetDataDir/settings.json` capped at `maxTurnUsd`.
 */
export function cloneSettingsForIsolatedDesktop(
  sourceSettingsPath: string,
  targetDataDir: string,
  maxTurnUsd = 0.25
): { cloned: boolean; enabledProviderCount: number; secretValues: string[] } {
  fs.mkdirSync(targetDataDir, { recursive: true });
  const targetStore = createStore(targetDataDir);

  const snap = readInstalledSettingsSnapshot(sourceSettingsPath, maxTurnUsd);
  if (!snap) {
    targetStore.writeSettings({ onboardingCompleted: true });
    return { cloned: false, enabledProviderCount: 0, secretValues: [] };
  }

  if (snap.oauthState) {
    createLocalCrypto(targetDataDir, { forceKeyfile: true }).writeEncryptedJsonFile(
      path.join(targetDataDir, "openai-oauth.json"),
      snap.oauthState
    );
  }

  targetStore.writeSettings({
    onboardingCompleted: true,
    providers: snap.providers,
    routing: snap.routing,
  });

  return {
    cloned: snap.providers.length > 0,
    enabledProviderCount: snap.providers.length,
    secretValues: snap.secretValues,
  };
}

function forceKillProcessTree(proc: ChildProcess): void {
  const pid = proc.pid;
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        timeout: 5000,
      });
      return;
    } catch {}
  } else {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {}
  }
  try {
    proc.kill("SIGKILL");
  } catch {}
}

/**
 * Launches the real installed Electron binary in an isolated temporary `userData` + port
 * without colliding with the user's running desktop app or mutating real `%APPDATA%/TwinkleBot`.
 */
export async function launchInstalledDesktopIsolated(
  opts: IsolatedDesktopLaunchOptions
): Promise<IsolatedDesktopInstance> {
  if (!opts.binaryPath || !fs.existsSync(opts.binaryPath)) {
    throw new Error(`Installed desktop binary not found: ${opts.binaryPath}`);
  }

  const desktopPort = await reserveFreeLoopbackPort();
  const cdpPort = await reserveFreeLoopbackPort();
  const baseUrl = `http://127.0.0.1:${desktopPort}`;
  const localToken = crypto.randomBytes(24).toString("hex");
  const executorToken = opts.executorToken || crypto.randomBytes(24).toString("hex");
  const executorUrl = opts.executorUrl ? opts.executorUrl.replace(/\/+$/, "") : "";
  const novncUrl = opts.novncUrl ? String(opts.novncUrl).trim() : "";

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-real-desk-"));
  const dataDir = path.join(userDataDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  fs.writeFileSync(
    path.join(userDataDir, "desktop-prefs.json"),
    JSON.stringify({ keepRunningInBackground: false, launchAtLogin: false }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(userDataDir, "desktop-config.json"),
    JSON.stringify(
      {
        TWINKLEBOT_LOCAL_TOKEN: localToken,
        TWINKLEBOT_EXECUTOR_TOKEN: executorToken,
        TWINKLEBOT_DESKTOP_PORT: String(desktopPort),
        TWINKLEBOT_DATA_DIR: dataDir,
        ...(executorUrl ? { TWINKLEBOT_EXECUTOR_URL: executorUrl } : {}),
        ...(novncUrl ? { TWINKLEBOT_NOVNC_URL: novncUrl } : {}),
      },
      null,
      2
    ),
    "utf8"
  );

  if (opts.seedProvidersFromUserData && opts.sourceSettingsPath) {
    cloneSettingsForIsolatedDesktop(opts.sourceSettingsPath, dataDir, opts.maxTurnUsd ?? 0.25);
  } else {
    createStore(dataDir).writeSettings({
      onboardingCompleted: true,
      providers: [
        {
          id: "real-desktop-e2e-stub",
          type: "openai-compatible",
          name: "E2E Stub",
          apiKey: "sk-e2e-stub-local-only",
          baseUrl: "http://127.0.0.1:9/v1",
          models: ["e2e-stub"],
          enabled: true,
        },
      ],
    });
  }

  const args = [
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${cdpPort}`,
    "--remote-allow-origins=*",
  ];

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TWINKLEBOT_DESKTOP_PORT: String(desktopPort),
    TWINKLEBOT_DATA_DIR: dataDir,
    TWINKLEBOT_LAN_ACCESS: "0",
    TWINKLEBOT_LOCAL_TOKEN: localToken,
    TWINKLEBOT_EXECUTOR_TOKEN: executorToken,
    ...(executorUrl ? { TWINKLEBOT_EXECUTOR_URL: executorUrl } : {}),
    ...(novncUrl ? { TWINKLEBOT_NOVNC_URL: novncUrl } : {}),
    TWINKLEBOT_DISABLE_AUTO_UPDATER: "1",
    TWINKLEBOT_KEY_BACKEND: "keyfile",
  };
  if (opts.headed === false && process.platform === "linux") {
    env.ELECTRON_OZONE_PLATFORM_HINT = env.ELECTRON_OZONE_PLATFORM_HINT || "auto";
  }

  const proc = spawn(opts.binaryPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    env,
  });

  let stdoutBuf = "";
  let stderrBuf = "";
  proc.stdout?.on("data", (d) => {
    if (stdoutBuf.length < 16_384) stdoutBuf += d.toString("utf8");
  });
  proc.stderr?.on("data", (d) => {
    if (stderrBuf.length < 16_384) stderrBuf += d.toString("utf8");
  });

  const bootTimeoutMs = opts.bootTimeoutMs ?? 45_000;
  const deadline = Date.now() + bootTimeoutMs;
  let health: Record<string, any> | null = null;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      forceKillProcessTree(proc);
      fs.rmSync(userDataDir, { recursive: true, force: true });
      throw new Error(
        `Installed desktop exited early (${proc.exitCode}): stdout=${stdoutBuf.trim()} stderr=${stderrBuf.trim()}`
      );
    }
    health = await probeDesktopHealth(baseUrl, 1500);
    if (health) break;
    await new Promise((r) => setTimeout(r, 200));
  }

  if (!health) {
    forceKillProcessTree(proc);
    fs.rmSync(userDataDir, { recursive: true, force: true });
    throw new Error(
      `Timed out waiting for isolated installed desktop backend (${baseUrl}): stderr=${stderrBuf.trim()}`
    );
  }

  let cdpSession: HeadlessChromeSession | null = null;
  let cdpError = "";
  try {
    cdpSession = await connectToCdpEndpoint({
      cdpPort,
      timeoutMs: opts.cdpTimeoutMs ?? 15_000,
      headed: opts.headed ?? false,
      tabLabel: "electron-main",
      targetMatcher: (t: any) =>
        t &&
        t.type === "page" &&
        Boolean(t.webSocketDebuggerUrl) &&
        String(t.url || "").startsWith(baseUrl),
    });
  } catch (err: any) {
    cdpError = String(err?.message || err);
  }

  const close = async () => {
    try {
      await cdpSession?.close();
    } catch {}
    if (proc.exitCode === null) {
      try {
        await fetch(`${baseUrl}/api/desktop/quit`, {
          method: "POST",
          headers: { "x-local-token": localToken },
          signal: AbortSignal.timeout(2500),
        });
      } catch {}
      const quitDeadline = Date.now() + 4000;
      while (proc.exitCode === null && Date.now() < quitDeadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (proc.exitCode === null) {
        forceKillProcessTree(proc);
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    for (let i = 0; i < 6; i++) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  };

  return {
    desktopPort,
    cdpPort,
    baseUrl,
    localToken,
    userDataDir,
    dataDir,
    pid: proc.pid,
    cdpAttached: Boolean(cdpSession),
    cdpError,
    cdpSession,
    health,
    close,
  };
}

export function sha256FileIfExists(filePath: string): string | null {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Executes an actual silent overwrite-install only when BOTH `TWINKLEBOT_REAL_DESKTOP_INSTALLER`
 * and `TWINKLEBOT_REAL_DESKTOP_ALLOW_OVERWRITE=1` are explicitly provided, verifying settings preservation.
 */
export async function runOverwriteInstallIfAllowed(opts: {
  installerPath?: string;
  allowOverwrite?: boolean;
  settingsPath: string;
}): Promise<{
  executed: boolean;
  reason?: string;
  beforeHash: string | null;
  afterHash: string | null;
}> {
  const installerPath = String(opts.installerPath || "").trim();
  const beforeHash = sha256FileIfExists(opts.settingsPath);

  if (!installerPath || !fs.existsSync(installerPath)) {
    return {
      executed: false,
      reason: "TWINKLEBOT_REAL_DESKTOP_INSTALLER not set or file not found",
      beforeHash,
      afterHash: beforeHash,
    };
  }
  if (!opts.allowOverwrite) {
    return {
      executed: false,
      reason: "TWINKLEBOT_REAL_DESKTOP_ALLOW_OVERWRITE=1 not enabled",
      beforeHash,
      afterHash: beforeHash,
    };
  }

  if (process.platform !== "win32" || !installerPath.toLowerCase().endsWith(".exe")) {
    return {
      executed: false,
      reason: `Silent overwrite installer currently supports Windows NSIS .exe (got ${installerPath})`,
      beforeHash,
      afterHash: beforeHash,
    };
  }

  execFileSync(installerPath, ["/S"], { stdio: "inherit", timeout: 120_000 });
  const afterHash = sha256FileIfExists(opts.settingsPath);
  if (beforeHash !== null && afterHash !== beforeHash) {
    throw new Error(
      `Overwrite install altered or removed existing settings.json (before=${beforeHash}, after=${afterHash})`
    );
  }
  return {
    executed: true,
    beforeHash,
    afterHash,
  };
}
