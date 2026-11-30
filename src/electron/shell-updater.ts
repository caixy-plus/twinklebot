import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ShellInstallStrategy = "macos-dmg" | "macos-zip" | "win32-nsis" | "linux-appimage";

export type ShellInstallPlan =
  | {
      mode: "auto";
      strategy: ShellInstallStrategy;
      targetPath: string;
      exePath: string;
      installerPath: string;
      needsElevation?: boolean;
    }
  | {
      mode: "manual";
      reason: string;
      installerPath: string;
    };

export function resolveMacAppBundlePath(execPath: string): string {
  let cur = path.resolve(String(execPath || ""));
  while (cur && cur !== path.dirname(cur)) {
    if (/\.app$/i.test(path.basename(cur))) {
      return cur;
    }
    cur = path.dirname(cur);
  }
  return "";
}

function defaultCanWriteDir(dirPath: string): boolean {
  try {
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function detectShellInstallPlan(opts: {
  platform?: NodeJS.Platform;
  isPackaged: boolean;
  execPath: string;
  installerPath: string;
  env?: NodeJS.ProcessEnv;
  canWriteDir?: (dirPath: string) => boolean;
}): ShellInstallPlan {
  const platform = opts.platform ?? process.platform;
  const installerPath = String(opts.installerPath || "");
  const canWrite = opts.canWriteDir ?? defaultCanWriteDir;

  if (!opts.isPackaged) {
    return { mode: "manual", reason: "unpackaged-dev", installerPath };
  }

  if (platform === "darwin") {
    const appBundle = resolveMacAppBundlePath(opts.execPath);
    if (!appBundle || !fs.existsSync(appBundle)) {
      return { mode: "manual", reason: "app-bundle-not-found", installerPath };
    }
    if (!canWrite(path.dirname(appBundle))) {
      return { mode: "manual", reason: "app-dir-not-writable", installerPath };
    }
    if (/\.zip$/i.test(installerPath)) {
      return {
        mode: "auto",
        strategy: "macos-zip",
        targetPath: appBundle,
        exePath: appBundle,
        installerPath,
      };
    }
    if (/\.dmg$/i.test(installerPath)) {
      return {
        mode: "auto",
        strategy: "macos-dmg",
        targetPath: appBundle,
        exePath: appBundle,
        installerPath,
      };
    }
    return { mode: "manual", reason: "unsupported-installer-format", installerPath };
  }

  if (platform === "win32") {
    if (!/\.exe$/i.test(installerPath)) {
      return { mode: "manual", reason: "unsupported-installer-format", installerPath };
    }
    const installDir = path.dirname(opts.execPath);
    return {
      mode: "auto",
      strategy: "win32-nsis",
      targetPath: installDir,
      exePath: opts.execPath,
      installerPath,
      needsElevation: !canWrite(installDir),
    };
  }

  if (platform === "linux") {
    const appImagePath = String(opts.env?.APPIMAGE || "").trim();
    if (!appImagePath) {
      return { mode: "manual", reason: "not-running-appimage", installerPath };
    }
    if (!/\.appimage$/i.test(installerPath)) {
      return { mode: "manual", reason: "unsupported-installer-format", installerPath };
    }
    if (!canWrite(path.dirname(appImagePath))) {
      return { mode: "manual", reason: "appimage-dir-not-writable", installerPath };
    }
    return {
      mode: "auto",
      strategy: "linux-appimage",
      targetPath: appImagePath,
      exePath: appImagePath,
      installerPath,
    };
  }

  return { mode: "manual", reason: "unsupported-platform", installerPath };
}

/**
 * Static POSIX shell template for macOS `.dmg` / `.zip` self-update.
 * All dynamic values are injected strictly via `TWINKLEBOT_*` environment variables.
 */
export function buildMacUpdateScript(): string {
  return `#!/bin/sh
set -u

OLD_PID="$TWINKLEBOT_OLD_PID"
STRATEGY="$TWINKLEBOT_STRATEGY"
INSTALLER="$TWINKLEBOT_INSTALLER_PATH"
TARGET_APP="$TWINKLEBOT_TARGET_PATH"
WORK_DIR="$TWINKLEBOT_WORK_DIR"
CLEAN_INSTALLER="\${TWINKLEBOT_CLEAN_INSTALLER:-1}"
LAUNCH_CMD="\${TWINKLEBOT_LAUNCH_CMD:-}"
MNT_DIR="$WORK_DIR/mnt"
BACKUP_APP="$WORK_DIR/backup.app"
MOUNTED_DMG=0

cleanup() {
  if [ "$MOUNTED_DMG" = "1" ]; then
    hdiutil detach "$MNT_DIR" -force >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK_DIR" >/dev/null 2>&1 || true
  rm -f "$0" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# 1. Wait up to 20s for the old Electron process to exit cleanly
i=0
while [ "$i" -lt 100 ]; do
  if [ -z "$OLD_PID" ] || ! kill -0 "$OLD_PID" 2>/dev/null; then
    break
  fi
  sleep 0.2
  i=$((i + 1))
done

mkdir -p "$MNT_DIR"
if [ "$STRATEGY" = "macos-dmg" ]; then
  if ! hdiutil attach -nobrowse -readonly -mountpoint "$MNT_DIR" "$INSTALLER" >/dev/null 2>&1; then
    open "$INSTALLER" >/dev/null 2>&1 || true
    exit 1
  fi
  MOUNTED_DMG=1
elif [ "$STRATEGY" = "macos-zip" ]; then
  if ! ditto -x -k "$INSTALLER" "$MNT_DIR" >/dev/null 2>&1; then
    open "$INSTALLER" >/dev/null 2>&1 || true
    exit 1
  fi
else
  open "$INSTALLER" >/dev/null 2>&1 || true
  exit 1
fi

NEW_APP=""
if [ -d "$MNT_DIR/TwinkleBot.app/Contents/MacOS" ]; then
  NEW_APP="$MNT_DIR/TwinkleBot.app"
else
  for cand in "$MNT_DIR"/*.app; do
    if [ -d "$cand/Contents/MacOS" ]; then
      NEW_APP="$cand"
      break
    fi
  done
fi

if [ -z "$NEW_APP" ]; then
  open "$INSTALLER" >/dev/null 2>&1 || true
  exit 1
fi

# 2. Swap app bundle atomically with rollback protection
HAD_TARGET=0
if [ -d "$TARGET_APP" ]; then
  HAD_TARGET=1
  if ! mv "$TARGET_APP" "$BACKUP_APP" 2>/dev/null; then
    open "$INSTALLER" >/dev/null 2>&1 || true
    exit 1
  fi
fi

if ! ditto "$NEW_APP" "$TARGET_APP" >/dev/null 2>&1; then
  rm -rf "$TARGET_APP" >/dev/null 2>&1 || true
  if [ "$HAD_TARGET" = "1" ] && [ -d "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$TARGET_APP" >/dev/null 2>&1 || true
  fi
  open "$INSTALLER" >/dev/null 2>&1 || true
  exit 1
fi

xattr -dr com.apple.quarantine "$TARGET_APP" >/dev/null 2>&1 || true
rm -rf "$BACKUP_APP" >/dev/null 2>&1 || true

if [ "$MOUNTED_DMG" = "1" ]; then
  hdiutil detach "$MNT_DIR" -force >/dev/null 2>&1 || true
  MOUNTED_DMG=0
fi

if [ "$CLEAN_INSTALLER" = "1" ]; then
  rm -f "$INSTALLER" >/dev/null 2>&1 || true
fi

if [ -n "$LAUNCH_CMD" ]; then
  "$LAUNCH_CMD" >/dev/null 2>&1 &
else
  open -n "$TARGET_APP" >/dev/null 2>&1 || true
fi
`;
}

/**
 * Static PowerShell template for Windows NSIS `.exe` silent update & auto-relaunch.
 * All dynamic values are injected strictly via `$env:TWINKLEBOT_*` environment variables.
 */
export function buildWindowsUpdateScript(): string {
  return `$ErrorActionPreference = 'Stop'
$oldPid = $env:TWINKLEBOT_OLD_PID
$installer = $env:TWINKLEBOT_INSTALLER_PATH
$targetDir = $env:TWINKLEBOT_TARGET_PATH
$exePath = $env:TWINKLEBOT_EXE_PATH
$needsElevation = $env:TWINKLEBOT_NEEDS_ELEVATION
$cleanInstaller = $env:TWINKLEBOT_CLEAN_INSTALLER
$selfScript = $MyInvocation.MyCommand.Path

try {
  if ($oldPid) {
    $pidNum = [int]$oldPid
    for ($i = 0; $i -lt 80; $i++) {
      $proc = Get-Process -Id $pidNum -ErrorAction SilentlyContinue
      if (-not $proc) { break }
      Start-Sleep -Milliseconds 250
    }
  }

  $argString = "/S /D=$targetDir"
  $procOpts = @{
    FilePath = $installer
    ArgumentList = $argString
    Wait = $true
    PassThru = $true
  }
  if ($needsElevation -eq '1') {
    $procOpts['Verb'] = 'RunAs'
  }

  $res = Start-Process @procOpts
  if ($res.ExitCode -eq 0 -and (Test-Path $exePath)) {
    Start-Process -FilePath $exePath
    if ($cleanInstaller -eq '1' -and (Test-Path $installer)) {
      Remove-Item -Path $installer -Force -ErrorAction SilentlyContinue
    }
  } else {
    Start-Process -FilePath $installer
  }
} catch {
  try {
    if (Test-Path $installer) {
      Start-Process -FilePath $installer
    }
  } catch {}
} finally {
  if ($selfScript -and (Test-Path $selfScript)) {
    Remove-Item -Path $selfScript -Force -ErrorAction SilentlyContinue
  }
}
`;
}

/**
 * Static POSIX shell template for Linux AppImage atomic replacement & auto-relaunch.
 * All dynamic values are injected strictly via `TWINKLEBOT_*` environment variables.
 */
export function buildLinuxUpdateScript(): string {
  return `#!/bin/sh
set -u

OLD_PID="$TWINKLEBOT_OLD_PID"
INSTALLER="$TWINKLEBOT_INSTALLER_PATH"
TARGET_BIN="$TWINKLEBOT_TARGET_PATH"
WORK_DIR="$TWINKLEBOT_WORK_DIR"
CLEAN_INSTALLER="\${TWINKLEBOT_CLEAN_INSTALLER:-1}"
BACKUP_BIN="$WORK_DIR/backup.AppImage"
TMP_NEW="$TARGET_BIN.update.$$"

cleanup() {
  rm -f "$TMP_NEW" >/dev/null 2>&1 || true
  rm -rf "$WORK_DIR" >/dev/null 2>&1 || true
  rm -f "$0" >/dev/null 2>&1 || true
}
trap cleanup EXIT

i=0
while [ "$i" -lt 100 ]; do
  if [ -z "$OLD_PID" ] || ! kill -0 "$OLD_PID" 2>/dev/null; then
    break
  fi
  sleep 0.2
  i=$((i + 1))
done

mkdir -p "$WORK_DIR"
chmod +x "$INSTALLER" 2>/dev/null || true

HAD_TARGET=0
if [ -f "$TARGET_BIN" ]; then
  HAD_TARGET=1
  cp -p "$TARGET_BIN" "$BACKUP_BIN" 2>/dev/null || true
fi

if cp "$INSTALLER" "$TMP_NEW" 2>/dev/null && chmod +x "$TMP_NEW" 2>/dev/null && mv -f "$TMP_NEW" "$TARGET_BIN" 2>/dev/null; then
  rm -f "$BACKUP_BIN" >/dev/null 2>&1 || true
  if [ "$CLEAN_INSTALLER" = "1" ]; then
    rm -f "$INSTALLER" >/dev/null 2>&1 || true
  fi
  nohup "$TARGET_BIN" >/dev/null 2>&1 &
else
  if [ "$HAD_TARGET" = "1" ] && [ -f "$BACKUP_BIN" ]; then
    mv -f "$BACKUP_BIN" "$TARGET_BIN" >/dev/null 2>&1 || true
    chmod +x "$TARGET_BIN" >/dev/null 2>&1 || true
  fi
  exit 1
fi
`;
}

export function stageAndLaunchShellUpdate(opts: {
  plan: Extract<ShellInstallPlan, { mode: "auto" }>;
  oldPid: number;
  tmpDir?: string;
  cleanInstaller?: boolean;
  launchCmdOverride?: string;
  spawnFn?: typeof spawn;
}): { ok: true; helperPid: number; scriptPath: string; logPath: string } {
  const baseTmp = opts.tmpDir || os.tmpdir();
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const workDir = path.join(baseTmp, `twinklebot-shell-upd-${stamp}`);
  fs.mkdirSync(workDir, { recursive: true });

  const isWin = opts.plan.strategy === "win32-nsis";
  const scriptPath = path.join(workDir, isWin ? "update.ps1" : "update.sh");
  const logPath = path.join(workDir, "update.log");
  const scriptBody =
    opts.plan.strategy === "win32-nsis"
      ? buildWindowsUpdateScript()
      : opts.plan.strategy === "linux-appimage"
        ? buildLinuxUpdateScript()
        : buildMacUpdateScript();

  fs.writeFileSync(scriptPath, scriptBody, {
    encoding: "utf-8",
    ...(isWin ? {} : { mode: 0o700 }),
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TWINKLEBOT_OLD_PID: String(opts.oldPid),
    TWINKLEBOT_STRATEGY: opts.plan.strategy,
    TWINKLEBOT_INSTALLER_PATH: opts.plan.installerPath,
    TWINKLEBOT_TARGET_PATH: opts.plan.targetPath,
    TWINKLEBOT_EXE_PATH: opts.plan.exePath,
    TWINKLEBOT_WORK_DIR: workDir,
    TWINKLEBOT_CLEAN_INSTALLER: opts.cleanInstaller === false ? "0" : "1",
    TWINKLEBOT_NEEDS_ELEVATION: opts.plan.needsElevation ? "1" : "0",
    ...(opts.launchCmdOverride ? { TWINKLEBOT_LAUNCH_CMD: opts.launchCmdOverride } : {}),
  };

  const spawnImpl = opts.spawnFn ?? spawn;
  const cmd = isWin ? "powershell.exe" : "/bin/sh";
  const args = isWin
    ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath]
    : [scriptPath];

  const child = spawnImpl(cmd, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env,
  });
  child.unref?.();

  return {
    ok: true,
    helperPid: Number(child.pid || 0),
    scriptPath,
    logPath,
  };
}
