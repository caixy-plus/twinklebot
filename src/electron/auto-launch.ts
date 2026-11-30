import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const AUTOSTART_HIDDEN_ARG = "--autostart-hidden";

export interface AutoLaunchStatus {
  enabled: boolean;
  effective: boolean;
  supported: boolean;
  devMode: boolean;
}

export interface LoginItemSettingsSnapshot {
  openAtLogin?: boolean;
  wasOpenedAtLogin?: boolean;
  wasOpenedAsHidden?: boolean;
}

export interface AutoLaunchEnvOptions {
  platform?: NodeJS.Platform;
  isPackaged: boolean;
  execPath: string;
  savedPref?: boolean;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  getLoginItemSettings?: (opts?: { path?: string; args?: string[] }) => LoginItemSettingsSnapshot;
  setLoginItemSettings?: (settings: {
    openAtLogin: boolean;
    openAsHidden?: boolean;
    path?: string;
    args?: string[];
  }) => void;
}

export function resolveLinuxAutostartFilePath(
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): string {
  const xdgConfig = String(env?.XDG_CONFIG_HOME || "").trim();
  const baseDir = xdgConfig || path.join(homeDir, ".config");
  return path.join(baseDir, "autostart", "twinklebot.desktop");
}

export function buildLinuxDesktopEntry(execPath: string): string {
  const escaped = String(execPath || "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Version=1.0",
    "Name=TwinkleBot",
    "Comment=TwinkleBot AI Desktop Agent",
    `Exec="${escaped}" ${AUTOSTART_HIDDEN_ARG}`,
    "Terminal=false",
    "Categories=Utility;",
    "X-GNOME-Autostart-enabled=true",
    "StartupNotify=false",
    "",
  ].join("\n");
}

export function shouldStartHiddenAtLogin({
  argv,
  platform = process.platform,
  loginItemSettings,
}: {
  argv: string[];
  platform?: NodeJS.Platform;
  loginItemSettings?: LoginItemSettingsSnapshot | null;
}): boolean {
  if (Array.isArray(argv) && argv.includes(AUTOSTART_HIDDEN_ARG)) {
    return true;
  }
  if (platform === "darwin" && Boolean(loginItemSettings?.wasOpenedAsHidden)) {
    return true;
  }
  return false;
}

function resolveLinuxTargetExec(execPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const appImage = String(env?.APPIMAGE || "").trim();
  return appImage || execPath;
}

export function getAutoLaunchState(opts: AutoLaunchEnvOptions): AutoLaunchStatus {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "win32" && platform !== "linux") {
    return { enabled: false, effective: false, supported: false, devMode: false };
  }
  if (!opts.isPackaged) {
    return {
      enabled: Boolean(opts.savedPref),
      effective: false,
      supported: true,
      devMode: true,
    };
  }

  if (platform === "darwin") {
    const enabled = Boolean(opts.getLoginItemSettings?.()?.openAtLogin);
    return { enabled, effective: enabled, supported: true, devMode: false };
  }

  if (platform === "win32") {
    const withArgs = Boolean(
      opts.getLoginItemSettings?.({
        path: opts.execPath,
        args: [AUTOSTART_HIDDEN_ARG],
      })?.openAtLogin
    );
    const plain = Boolean(opts.getLoginItemSettings?.()?.openAtLogin);
    const enabled = withArgs || plain;
    return { enabled, effective: enabled, supported: true, devMode: false };
  }

  const desktopFile = resolveLinuxAutostartFilePath(opts.homeDir, opts.env);
  const enabled = fs.existsSync(desktopFile);
  return { enabled, effective: enabled, supported: true, devMode: false };
}

export function applyAutoLaunchState(
  enabled: boolean,
  opts: AutoLaunchEnvOptions
): AutoLaunchStatus {
  const platform = opts.platform ?? process.platform;
  const nextEnabled = Boolean(enabled);

  if (platform !== "darwin" && platform !== "win32" && platform !== "linux") {
    return { enabled: false, effective: false, supported: false, devMode: false };
  }

  if (!opts.isPackaged) {
    return {
      enabled: nextEnabled,
      effective: false,
      supported: true,
      devMode: true,
    };
  }

  if (platform === "darwin") {
    opts.setLoginItemSettings?.({
      openAtLogin: nextEnabled,
      openAsHidden: nextEnabled,
      args: nextEnabled ? [AUTOSTART_HIDDEN_ARG] : [],
    });
    return {
      enabled: nextEnabled,
      effective: nextEnabled,
      supported: true,
      devMode: false,
    };
  }

  if (platform === "win32") {
    opts.setLoginItemSettings?.({
      openAtLogin: nextEnabled,
      path: opts.execPath,
      args: nextEnabled ? [AUTOSTART_HIDDEN_ARG] : [],
    });
    return {
      enabled: nextEnabled,
      effective: nextEnabled,
      supported: true,
      devMode: false,
    };
  }

  const desktopFile = resolveLinuxAutostartFilePath(opts.homeDir, opts.env);
  if (nextEnabled) {
    const targetExec = resolveLinuxTargetExec(opts.execPath, opts.env);
    fs.mkdirSync(path.dirname(desktopFile), { recursive: true });
    fs.writeFileSync(desktopFile, buildLinuxDesktopEntry(targetExec), {
      encoding: "utf-8",
      mode: 0o644,
    });
  } else if (fs.existsSync(desktopFile)) {
    fs.unlinkSync(desktopFile);
  }

  return {
    enabled: nextEnabled,
    effective: nextEnabled,
    supported: true,
    devMode: false,
  };
}

export function syncAutoLaunchExecPathOnStartup(opts: AutoLaunchEnvOptions): boolean {
  const platform = opts.platform ?? process.platform;
  if (platform !== "linux" || !opts.isPackaged) {
    return false;
  }
  const desktopFile = resolveLinuxAutostartFilePath(opts.homeDir, opts.env);
  if (!fs.existsSync(desktopFile)) {
    return false;
  }
  const targetExec = resolveLinuxTargetExec(opts.execPath, opts.env);
  const expected = buildLinuxDesktopEntry(targetExec);
  try {
    const current = fs.readFileSync(desktopFile, "utf-8");
    if (current === expected) return false;
    fs.writeFileSync(desktopFile, expected, { encoding: "utf-8", mode: 0o644 });
    return true;
  } catch {
    return false;
  }
}
