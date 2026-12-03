import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  connectToCdpEndpoint,
  type HeadlessChromeSession,
} from "./cdp-browser-harness.js";
import { reserveFreeLoopbackPort } from "./real-desktop-harness.js";
import { PROJECT_ROOT } from "./e2e-report-collector.js";

export const ANDROID_APP_ID = "com.twinklebot.mobile";
export const ANDROID_MAIN_ACTIVITY = `${ANDROID_APP_ID}/.MainActivity`;

export interface AndroidSdkDiscovery {
  sdkRoot: string | null;
  adbPath: string | null;
  emulatorPath: string | null;
  avdManagerPath: string | null;
  systemImages: string[];
  adbEnv?: Record<string, string>;
}

export interface AdbDeviceInfo {
  serial: string;
  state: string;
  model?: string;
  device?: string;
  isEmulator: boolean;
}

export interface AndroidEmulatorSession {
  serial: string;
  bootedByHarness: boolean;
  stop: () => Promise<void>;
}

function defaultSdkCandidates(
  platform: NodeJS.Platform,
  homeDir: string,
  env: Record<string, string | undefined>
): string[] {
  const cands = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT].filter(Boolean) as string[];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    cands.push(path.join(localAppData, "Android", "Sdk"));
  } else if (platform === "darwin") {
    cands.push(path.join(homeDir, "Library", "Android", "sdk"));
  } else {
    cands.push(path.join(homeDir, "Android", "Sdk"), path.join(homeDir, "Android", "sdk"));
  }
  return Array.from(new Set(cands.map((c) => path.resolve(c))));
}

function findExecutable(candidates: string[]): string | null {
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
        return p;
      }
    } catch {}
  }
  return null;
}

function scanSystemImages(sdkRoot: string): string[] {
  const sysImgRoot = path.join(sdkRoot, "system-images");
  if (!fs.existsSync(sysImgRoot)) return [];
  const packages: string[] = [];
  try {
    for (const apiDir of fs.readdirSync(sysImgRoot, { withFileTypes: true })) {
      if (!apiDir.isDirectory()) continue;
      const apiPath = path.join(sysImgRoot, apiDir.name);
      for (const tagDir of fs.readdirSync(apiPath, { withFileTypes: true })) {
        if (!tagDir.isDirectory()) continue;
        const tagPath = path.join(apiPath, tagDir.name);
        for (const abiDir of fs.readdirSync(tagPath, { withFileTypes: true })) {
          if (!abiDir.isDirectory()) continue;
          packages.push(`system-images;${apiDir.name};${tagDir.name};${abiDir.name}`);
        }
      }
    }
  } catch {}
  return packages.sort();
}

function findAvdManager(sdkRoot: string, platform: NodeJS.Platform): string | null {
  const binName = platform === "win32" ? "avdmanager.bat" : "avdmanager";
  const direct = [
    path.join(sdkRoot, "cmdline-tools", "latest", "bin", binName),
    path.join(sdkRoot, "tools", "bin", binName),
  ];
  const cmdlineToolsDir = path.join(sdkRoot, "cmdline-tools");
  if (fs.existsSync(cmdlineToolsDir)) {
    try {
      for (const ent of fs.readdirSync(cmdlineToolsDir, { withFileTypes: true })) {
        if (ent.isDirectory()) {
          direct.push(path.join(cmdlineToolsDir, ent.name, "bin", binName));
        }
      }
    } catch {}
  }
  return findExecutable(direct);
}

/**
 * Discovers the local Android SDK, `adb`, `emulator`, `avdmanager`, and installed system-images.
 */
export function discoverAndroidSdk(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform
): AndroidSdkDiscovery {
  const exeExt = platform === "win32" ? ".exe" : "";
  const sdkCandidates = defaultSdkCandidates(platform, homeDir, env);
  const sdkRoot =
    sdkCandidates.find((dir) => {
      try {
        return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
      } catch {
        return false;
      }
    }) || null;

  if (!sdkRoot) {
    return {
      sdkRoot: null,
      adbPath: null,
      emulatorPath: null,
      avdManagerPath: null,
      systemImages: [],
    };
  }

  const adbPath = findExecutable([path.join(sdkRoot, "platform-tools", `adb${exeExt}`)]);
  const emulatorPath = findExecutable([path.join(sdkRoot, "emulator", `emulator${exeExt}`)]);
  const avdManagerPath = findAvdManager(sdkRoot, platform);
  const systemImages = scanSystemImages(sdkRoot);

  return {
    sdkRoot,
    adbPath,
    emulatorPath,
    avdManagerPath,
    systemImages,
  };
}

/**
 * Parses `adb devices -l` stdout into structured connected device records.
 */
export function parseAdbDevices(stdout: string): AdbDeviceInfo[] {
  const devices: AdbDeviceInfo[] = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices attached") || line.startsWith("* daemon")) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    const state = parts[1];
    let model: string | undefined;
    let device: string | undefined;
    for (const token of parts.slice(2)) {
      if (token.startsWith("model:")) model = token.slice(6);
      else if (token.startsWith("device:")) device = token.slice(7);
    }
    devices.push({
      serial,
      state,
      ...(model ? { model } : {}),
      ...(device ? { device } : {}),
      isEmulator: serial.startsWith("emulator-"),
    });
  }
  return devices;
}

/**
 * Extracts abstract Unix socket names (`webview_devtools_remote_<pid>`) from `/proc/net/unix`.
 */
export function parseWebViewDevToolsSockets(unixProcOutput: string, pid?: number): string[] {
  const found = new Set<string>();
  const re = /@(webview_devtools_remote_(\d+))\b/g;
  for (const m of String(unixProcOutput || "").matchAll(re)) {
    if (pid === undefined || Number(m[2]) === pid) {
      found.add(m[1]);
    }
  }
  return Array.from(found);
}

/**
 * Resolves the Android APK to install/test from `TWINKLEBOT_ANDROID_APK` or build outputs.
 */
export function resolveApkPath(
  projectRoot: string = PROJECT_ROOT,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): string | null {
  const candidates = [
    env.TWINKLEBOT_ANDROID_APK ? String(env.TWINKLEBOT_ANDROID_APK).trim() : "",
    path.join(projectRoot, "android", "app", "build", "outputs", "apk", "debug", "app-debug.apk"),
    path.join(
      projectRoot,
      "android",
      "app",
      "build",
      "outputs",
      "apk",
      "release",
      "TwinkleBot-mobile-release.apk"
    ),
    path.join(
      projectRoot,
      "android",
      "app",
      "build",
      "outputs",
      "apk",
      "release",
      "app-release-unsigned.apk"
    ),
  ].filter(Boolean);

  return findExecutable(candidates);
}

function runTool(
  binPath: string,
  args: string[],
  opts: { timeoutMs?: number; input?: string; cwd?: string; env?: Record<string, string> } = {}
): string {
  const needsShell = process.platform === "win32" && binPath.toLowerCase().endsWith(".bat");
  return execFileSync(binPath, args, {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 30_000,
    input: opts.input,
    cwd: opts.cwd || PROJECT_ROOT,
    shell: needsShell,
    ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export function listConnectedAdbDevices(sdk: AndroidSdkDiscovery): AdbDeviceInfo[] {
  if (!sdk.adbPath) return [];
  try {
    const out = runTool(sdk.adbPath, ["devices", "-l"], {
      timeoutMs: 10_000,
      env: sdk.adbEnv,
    });
    return parseAdbDevices(out);
  } catch {
    return [];
  }
}

export function listAvds(sdk: AndroidSdkDiscovery): string[] {
  if (!sdk.emulatorPath) return [];
  try {
    const out = runTool(sdk.emulatorPath, ["-list-avds"], { timeoutMs: 10_000 });
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function createAvdIniFallback(
  sdkRoot: string,
  avdName: string,
  pkg: string
): { created: boolean; avdName: string; systemImage: string } {
  const parts = pkg.split(";");
  if (parts.length < 4 || parts[0] !== "system-images") {
    throw new Error(`Invalid system-image package identifier: ${pkg}`);
  }
  const [, apiDir, tagId, abi] = parts;
  const sysImgRel = `system-images/${apiDir}/${tagId}/${abi}/`;
  const sysImgAbs = path.join(sdkRoot, "system-images", apiDir, tagId, abi);
  if (!fs.existsSync(sysImgAbs)) {
    throw new Error(`System image directory not found: ${sysImgAbs}`);
  }

  const avdHome = path.join(os.homedir(), ".android", "avd");
  const avdDir = path.join(avdHome, `${avdName}.avd`);
  fs.mkdirSync(avdDir, { recursive: true });

  const cpuArch = abi.includes("arm64") ? "arm64" : abi.includes("x86_64") ? "x86_64" : "x86";
  const playStore = tagId.includes("playstore") ? "true" : "false";
  const tagDisplay =
    tagId === "google_apis_playstore"
      ? "Google Play"
      : tagId === "google_apis"
        ? "Google APIs"
        : "Default";

  fs.writeFileSync(
    path.join(avdHome, `${avdName}.ini`),
    [
      "avd.ini.encoding=UTF-8",
      `path=${avdDir}`,
      `path.rel=avd/${avdName}.avd`,
      `target=${apiDir}`,
      "",
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(avdDir, "config.ini"),
    [
      `AvdId=${avdName}`,
      `PlayStore.enabled=${playStore}`,
      `abi.type=${abi}`,
      `avd.ini.displayname=${avdName}`,
      "avd.ini.encoding=UTF-8",
      "disk.dataPartition.size=2048M",
      "fastboot.forceChosenSnapshotBoot.no=no",
      "fastboot.forceColdBoot=yes",
      "fastboot.forceFastBoot=no",
      "hw.accelerometer=yes",
      "hw.arc=false",
      "hw.audioInput=yes",
      "hw.battery=yes",
      "hw.camera.back=virtualscene",
      "hw.camera.front=emulated",
      `hw.cpu.arch=${cpuArch}`,
      "hw.cpu.ncore=4",
      "hw.device.name=pixel_8",
      "hw.gps=yes",
      "hw.gpu.enabled=yes",
      "hw.gpu.mode=auto",
      "hw.initialOrientation=Portrait",
      "hw.keyboard=yes",
      "hw.lcd.density=420",
      "hw.lcd.height=2400",
      "hw.lcd.width=1080",
      "hw.mainKeys=no",
      "hw.ramSize=4096",
      "hw.sdCard=yes",
      "hw.sensors.orientation=yes",
      "hw.sensors.proximity=yes",
      "hw.trackBall=no",
      `image.sysdir.1=${sysImgRel}`,
      `tag.display=${tagDisplay}`,
      `tag.id=${tagId}`,
      "",
    ].join("\n"),
    "utf8"
  );

  return { created: true, avdName, systemImage: pkg };
}

export function createAvd(
  sdk: AndroidSdkDiscovery,
  avdName: string,
  systemImagePackage?: string
): { created: boolean; avdName: string; systemImage: string } {
  if (!sdk.sdkRoot) {
    throw new Error("Android SDK root not found");
  }
  const pkg =
    systemImagePackage ||
    sdk.systemImages.find((img) => img.includes("google_apis_playstore") && img.includes("x86_64")) ||
    sdk.systemImages[0];
  if (!pkg) {
    throw new Error("No Android system-image found under SDK system-images/");
  }
  if (sdk.avdManagerPath) {
    runTool(
      sdk.avdManagerPath,
      ["create", "avd", "-n", avdName, "-k", pkg, "--force"],
      { timeoutMs: 30_000, input: "no\n" }
    );
    return { created: true, avdName, systemImage: pkg };
  }
  return createAvdIniFallback(sdk.sdkRoot, avdName, pkg);
}

async function waitForAndroidBoot(
  sdk: AndroidSdkDiscovery,
  serial: string,
  timeoutMs: number
): Promise<void> {
  const adbPath = sdk.adbPath!;
  const deadline = Date.now() + timeoutMs;
  let lastState = "unknown";
  while (Date.now() < deadline) {
    const matched = listConnectedAdbDevices(sdk).find((d) => d.serial === serial);
    if (matched) lastState = matched.state;
    if (lastState === "device") {
      try {
        const boot = runTool(adbPath, ["-s", serial, "shell", "getprop", "sys.boot_completed"], {
          timeoutMs: 5000,
          env: sdk.adbEnv,
        }).trim();
        if (boot === "1") {
          // Give PackageManager / SurfaceFlinger a brief settle beat
          await new Promise((r) => setTimeout(r, 1500));
          return;
        }
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(
    `Timed out waiting for Android emulator (${serial}) sys.boot_completed=1 (last adb state: ${lastState})`
  );
}

/**
 * Selects a reusable online ADB device. Unless `requestedSerial` is explicitly
 * provided (e.g. `TWINKLEBOT_ANDROID_SERIAL`), physical USB devices are never
 * implicitly selected — only an already-running emulator is reused.
 */
export function selectReusableAdbDevice(
  devices: AdbDeviceInfo[],
  requestedSerial?: string
): AdbDeviceInfo | null {
  const online = devices.filter((d) => d.state === "device");
  const trimmed = requestedSerial?.trim();
  if (trimmed) {
    return online.find((d) => d.serial === trimmed) || null;
  }
  return online.find((d) => d.isEmulator) || null;
}

/**
 * Ensures a booted Android device/emulator is available via `adb`, booting an AVD if needed.
 */
export async function ensureAndroidEmulator(opts: {
  sdk: AndroidSdkDiscovery;
  serial?: string;
  avdName?: string;
  headed?: boolean;
  autoCreateAvd?: boolean;
  bootTimeoutMs?: number;
}): Promise<AndroidEmulatorSession> {
  const { sdk } = opts;
  if (!sdk.adbPath) {
    throw new Error("Android adb binary not found");
  }
  const adbPath = sdk.adbPath;

  const existing = listConnectedAdbDevices(sdk).filter((d) => d.state === "device");
  if (opts.serial) {
    const chosen = selectReusableAdbDevice(existing, opts.serial);
    if (!chosen) {
      throw new Error(`Requested Android serial '${opts.serial}' is not online in adb devices`);
    }
    return {
      serial: chosen.serial,
      bootedByHarness: false,
      stop: async () => {},
    };
  }
  const existingEmu = selectReusableAdbDevice(existing);
  if (existingEmu) {
    return {
      serial: existingEmu.serial,
      bootedByHarness: false,
      stop: async () => {},
    };
  }

  if (!sdk.emulatorPath) {
    throw new Error("Android emulator binary not found");
  }

  let avds = listAvds(sdk);
  let targetAvd = opts.avdName || avds[0] || "";
  if (!targetAvd && opts.autoCreateAvd && sdk.sdkRoot && sdk.systemImages.length > 0) {
    targetAvd = opts.avdName || "twinklebot_e2e";
    createAvd(sdk, targetAvd, sdk.systemImages[0]);
    avds = listAvds(sdk);
  }
  if (!targetAvd || !avds.includes(targetAvd)) {
    throw new Error(
      `No running adb devices and no matching Android AVD found (avds=${JSON.stringify(
        avds
      )}; run: node scripts/android-avd-setup.mjs --create)`
    );
  }

  // Allocate an isolated user-level adb server port so any pre-existing elevated host daemon on :5037
  // cannot cause `adb unauthorized` due to mismatched adbkey profiles.
  const adbPortRaw = Number(process.env.TWINKLEBOT_ANDROID_ADB_PORT);
  const adbServerPort =
    Number.isInteger(adbPortRaw) && adbPortRaw > 0 ? adbPortRaw : await reserveFreeLoopbackPort();
  const adbEnv: Record<string, string> = {
    ANDROID_ADB_SERVER_PORT: String(adbServerPort),
    ...(sdk.sdkRoot
      ? {
          ANDROID_HOME: process.env.ANDROID_HOME || sdk.sdkRoot,
          ANDROID_SDK_ROOT: process.env.ANDROID_SDK_ROOT || sdk.sdkRoot,
        }
      : {}),
  };
  sdk.adbEnv = adbEnv;
  try {
    runTool(adbPath, ["start-server"], { timeoutMs: 15_000, env: adbEnv });
  } catch {}

  const emuArgs = [
    "-avd",
    targetAvd,
    "-memory",
    "4096",
    "-no-snapshot-save",
    "-no-audio",
    "-no-boot-anim",
    ...(opts.headed ? [] : ["-no-window", "-gpu", "swiftshader_indirect"]),
  ];
  const proc: ChildProcess = spawn(sdk.emulatorPath, emuArgs, {
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      ...adbEnv,
    },
  });
  let emuErr = "";
  proc.stderr?.on("data", (d) => {
    if (emuErr.length < 8192) emuErr += d.toString("utf8");
  });

  const bootTimeoutMs = opts.bootTimeoutMs ?? 180_000;
  const detectDeadline = Date.now() + Math.min(60_000, bootTimeoutMs);
  let serial = "";
  while (Date.now() < detectDeadline) {
    if (proc.exitCode !== null) {
      try {
        runTool(adbPath, ["kill-server"], { timeoutMs: 5000, env: adbEnv });
      } catch {}
      sdk.adbEnv = undefined;
      throw new Error(`Android emulator exited early (${proc.exitCode}): ${emuErr}`);
    }
    const emu = listConnectedAdbDevices(sdk).find((d) => d.isEmulator);
    if (emu) {
      serial = emu.serial;
      break;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  const killEmulatorTree = () => {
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
  };

  if (!serial) {
    killEmulatorTree();
    try {
      runTool(adbPath, ["kill-server"], { timeoutMs: 5000, env: adbEnv });
    } catch {}
    sdk.adbEnv = undefined;
    throw new Error(`Timed out waiting for booted emulator serial in adb devices: ${emuErr}`);
  }

  try {
    await waitForAndroidBoot(sdk, serial, bootTimeoutMs);
  } catch (err) {
    try {
      runTool(adbPath, ["-s", serial, "emu", "kill"], { timeoutMs: 8000, env: adbEnv });
    } catch {}
    killEmulatorTree();
    try {
      runTool(adbPath, ["kill-server"], { timeoutMs: 5000, env: adbEnv });
    } catch {}
    sdk.adbEnv = undefined;
    throw err;
  }

  return {
    serial,
    bootedByHarness: true,
    stop: async () => {
      try {
        runTool(adbPath, ["-s", serial, "emu", "kill"], { timeoutMs: 8000, env: adbEnv });
      } catch {}
      const deadline = Date.now() + 5000;
      while (proc.exitCode === null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
      }
      if (proc.exitCode === null) {
        killEmulatorTree();
      }
      try {
        runTool(adbPath, ["kill-server"], { timeoutMs: 5000, env: adbEnv });
      } catch {}
      sdk.adbEnv = undefined;
    },
  };
}

export function buildDebugApkIfRequested(projectRoot: string = PROJECT_ROOT): string {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
  const shellOpts = process.platform === "win32";

  execFileSync(npmCmd, ["run", "build:ts"], {
    cwd: projectRoot,
    stdio: "inherit",
    shell: shellOpts,
    timeout: 180_000,
  });
  execFileSync(process.execPath, [path.join(projectRoot, "scripts", "build-web.mjs")], {
    cwd: projectRoot,
    stdio: "inherit",
    env: { ...process.env, APP_TARGET: "mobile" },
    timeout: 120_000,
  });
  execFileSync(npxCmd, ["cap", "sync", "android"], {
    cwd: projectRoot,
    stdio: "inherit",
    shell: shellOpts,
    timeout: 120_000,
  });

  const androidDir = path.join(projectRoot, "android");
  const gradlew = process.platform === "win32" ? "gradlew.bat" : "./gradlew";
  const sdk = discoverAndroidSdk();
  execFileSync(gradlew, ["assembleDebug"], {
    cwd: androidDir,
    stdio: "inherit",
    shell: shellOpts,
    env: {
      ...process.env,
      ...(sdk.sdkRoot
        ? {
            ANDROID_HOME: process.env.ANDROID_HOME || sdk.sdkRoot,
            ANDROID_SDK_ROOT: process.env.ANDROID_SDK_ROOT || sdk.sdkRoot,
          }
        : {}),
    },
    timeout: 300_000,
  });

  const built = resolveApkPath(projectRoot);
  if (!built) {
    throw new Error("assembleDebug completed but debug APK was not found on disk");
  }
  return built;
}

export function installAndroidApk(
  sdk: AndroidSdkDiscovery,
  serial: string,
  apkPath: string
): void {
  if (!sdk.adbPath) throw new Error("adbPath required");
  runTool(sdk.adbPath, ["-s", serial, "install", "-r", "-d", apkPath], {
    timeoutMs: 90_000,
    env: sdk.adbEnv,
  });
}

export function launchTwinkleBotAndroid(sdk: AndroidSdkDiscovery, serial: string): void {
  if (!sdk.adbPath) throw new Error("adbPath required");
  runTool(
    sdk.adbPath,
    ["-s", serial, "shell", "am", "start", "-W", "-n", ANDROID_MAIN_ACTIVITY],
    { timeoutMs: 20_000, env: sdk.adbEnv }
  );
}

export function forceStopTwinkleBotAndroid(sdk: AndroidSdkDiscovery, serial: string): void {
  if (!sdk.adbPath) return;
  try {
    runTool(sdk.adbPath, ["-s", serial, "shell", "am", "force-stop", ANDROID_APP_ID], {
      timeoutMs: 10_000,
      env: sdk.adbEnv,
    });
  } catch {}
}

export function setupAdbReverse(sdk: AndroidSdkDiscovery, serial: string, port: number): void {
  if (!sdk.adbPath) throw new Error("adbPath required");
  runTool(sdk.adbPath, ["-s", serial, "reverse", `tcp:${port}`, `tcp:${port}`], {
    timeoutMs: 10_000,
    env: sdk.adbEnv,
  });
}

export function removeAdbReverse(sdk: AndroidSdkDiscovery, serial: string, port: number): void {
  if (!sdk.adbPath) return;
  try {
    runTool(sdk.adbPath, ["-s", serial, "reverse", "--remove", `tcp:${port}`], {
      timeoutMs: 10_000,
      env: sdk.adbEnv,
    });
  } catch {}
}

export function findAndroidAppPid(sdk: AndroidSdkDiscovery, serial: string): number | null {
  if (!sdk.adbPath) return null;
  try {
    const out = runTool(sdk.adbPath, ["-s", serial, "shell", "pidof", ANDROID_APP_ID], {
      timeoutMs: 8000,
      env: sdk.adbEnv,
    }).trim();
    const first = Number(out.split(/\s+/)[0]);
    if (Number.isInteger(first) && first > 0) return first;
  } catch {}
  try {
    const psOut = runTool(sdk.adbPath, ["-s", serial, "shell", "ps", "-A"], {
      timeoutMs: 8000,
      env: sdk.adbEnv,
    });
    for (const line of psOut.split(/\r?\n/)) {
      if (line.includes(ANDROID_APP_ID)) {
        const cols = line.trim().split(/\s+/);
        const pid = Number(cols[1]);
        if (Number.isInteger(pid) && pid > 0) return pid;
      }
    }
  } catch {}
  return null;
}

/**
 * Forwards Android's `localabstract:webview_devtools_remote_<pid>` socket to a local TCP port
 * and attaches `HeadlessChromeSession` via CDP.
 */
export async function attachAndroidWebViewCdp(
  sdk: AndroidSdkDiscovery,
  serial: string,
  opts: { timeoutMs?: number; headed?: boolean } = {}
): Promise<HeadlessChromeSession> {
  if (!sdk.adbPath) throw new Error("adbPath required");
  const adbPath = sdk.adbPath;
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  let socketName = "";
  let firstPidSeenAt = 0;

  while (Date.now() < deadline) {
    const pid = findAndroidAppPid(sdk, serial);
    if (pid && !firstPidSeenAt) firstPidSeenAt = Date.now();
    try {
      const unixOut = runTool(adbPath, ["-s", serial, "shell", "cat", "/proc/net/unix"], {
        timeoutMs: 8000,
        env: sdk.adbEnv,
      });
      const matches = parseWebViewDevToolsSockets(unixOut, pid ?? undefined);
      if (matches.length > 0) {
        socketName = matches[0];
        break;
      }
      if (pid === null) {
        const anyMatches = parseWebViewDevToolsSockets(unixOut);
        if (anyMatches.length > 0) {
          socketName = anyMatches[0];
          break;
        }
      }
    } catch {}
    // Android 15/16 SELinux may hide /proc/net/unix from shell; fall back directly using known PID
    if (pid && firstPidSeenAt && Date.now() - firstPidSeenAt >= 1200) {
      socketName = `webview_devtools_remote_${pid}`;
      break;
    }
    await new Promise((r) => setTimeout(r, 350));
  }

  if (!socketName) {
    throw new Error(
      `Timed out waiting for Android WebView DevTools socket (localabstract:webview_devtools_remote_<pid>) for ${ANDROID_APP_ID}`
    );
  }

  const localPort = await reserveFreeLoopbackPort();
  runTool(
    adbPath,
    ["-s", serial, "forward", `tcp:${localPort}`, `localabstract:${socketName}`],
    { timeoutMs: 10_000, env: sdk.adbEnv }
  );

  try {
    return await connectToCdpEndpoint({
      cdpPort: localPort,
      timeoutMs: opts.timeoutMs ?? 15_000,
      headed: opts.headed ?? false,
      tabLabel: "android-webview",
      onClose: async () => {
        try {
          runTool(adbPath, ["-s", serial, "forward", "--remove", `tcp:${localPort}`], {
            timeoutMs: 8000,
            env: sdk.adbEnv,
          });
        } catch {}
      },
    });
  } catch (err) {
    try {
      runTool(adbPath, ["-s", serial, "forward", "--remove", `tcp:${localPort}`], {
        timeoutMs: 8000,
        env: sdk.adbEnv,
      });
    } catch {}
    throw err;
  }
}

export function captureAndroidScreenshot(
  sdk: AndroidSdkDiscovery,
  serial: string,
  outPath: string
): void {
  if (!sdk.adbPath) throw new Error("adbPath required");
  const png = execFileSync(sdk.adbPath, ["-s", serial, "exec-out", "screencap", "-p"], {
    timeout: 15_000,
    maxBuffer: 20 * 1024 * 1024,
    ...(sdk.adbEnv ? { env: { ...process.env, ...sdk.adbEnv } } : {}),
  });
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, png);
}
