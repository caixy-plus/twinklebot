import {
  app,
  BrowserWindow,
  Menu,
  Notification,
  dialog,
  shell,
  ipcMain,
  nativeTheme,
  screen,
  type MenuItemConstructorOptions,
} from "electron";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDesktopConfig } from "./env-loader.js";
import {
  clearDesktopRuntime,
  isRectVisibleOnDisplays,
  loadDesktopPrefs,
  readDesktopRuntime,
  readSavedLocalControlToken,
  saveDesktopPrefs,
  writeDesktopRuntime,
} from "./desktop-prefs.js";
import { createTrayManager } from "./tray.js";
import { normalizeAccountsState } from "../shared/accounts-store.js";
import { resolveProjectRoot } from "../lib/project-root.js";
import {
  fetchLatestGithubManifest,
  isTrustedGithubReleaseUrl,
} from "../lib/github-releases.js";
import { createCoreOtaManager } from "./core-ota.js";
import { createBackendSupervisor } from "./backend-supervisor.js";
import {
  applyAutoLaunchState,
  getAutoLaunchState,
  shouldStartHiddenAtLogin,
  syncAutoLaunchExecPathOnStartup,
  type AutoLaunchStatus,
} from "./auto-launch.js";
import {
  detectShellInstallPlan,
  stageAndLaunchShellUpdate,
} from "./shell-updater.js";
import crypto from "node:crypto";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = resolveProjectRoot(__dirname);

let mainWindow: BrowserWindow | null = null;
const activityNotifications = new Map<string, Notification>();
let backendUrl: string | null = null;
let actualBackendPort = 0;
let desktopConfig: any = null;
let trayManager: ReturnType<typeof createTrayManager> | null = null;
let coreOtaManager: ReturnType<typeof createCoreOtaManager> | null = null;
let backendSupervisor: ReturnType<typeof createBackendSupervisor> | null = null;
let isQuitting = false;
let keepRunningInBackground = true;
let launchAtLogin = false;
let pendingShowWindow = false;
let hiddenToBackground = false;
const processStartedAt = Date.now();
let lastSecondInstanceAt = 0;

// Set application display name on macOS menu bar & Dock, and AppUserModelId on Windows
app.setName("TwinkleBot");
if (process.platform === "win32") {
  app.setAppUserModelId("com.twinklebot.desktop");
}

app.commandLine.appendSwitch("force-renderer-accessibility");

const initialUserDataDir = app.getPath("userData");
const ackBeforeSecondInstance = readDesktopRuntime(initialUserDataDir)?.lastSecondInstanceAt || 0;

function persistRuntimeState() {
  const dir = desktopConfig?.userDataDir || app.getPath("userData");
  try {
    writeDesktopRuntime(dir, {
      pid: process.pid,
      port: actualBackendPort || desktopConfig?.port || 0,
      backendUrl: backendUrl || "",
      startedAt: processStartedAt,
      lastSecondInstanceAt,
    });
  } catch {
    // ignore runtime telemetry write failures
  }
}

function isLoopbackHttpUrl(rawUrl: string): boolean {
  const parsed = URL.parse(rawUrl);
  if (!parsed || parsed.protocol !== "http:" || parsed.username || parsed.password) {
    return false;
  }
  const h = parsed.hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function isSameOriginUrl(candidateUrl: string, baseUrl: string): boolean {
  const candidate = URL.parse(candidateUrl);
  const base = URL.parse(baseUrl);
  if (!candidate || !base) return false;
  if (candidate.protocol !== "http:" && candidate.protocol !== "https:") return false;
  return candidate.origin === base.origin;
}

function isTrustedMainIpcSender(event: Electron.IpcMainInvokeEvent): boolean {
  const win = mainWindow;
  const frame = event.senderFrame;
  return Boolean(
    win &&
      !win.isDestroyed() &&
      backendUrl &&
      event.sender === win.webContents &&
      frame &&
      frame === event.sender.mainFrame &&
      isSameOriginUrl(frame.url, backendUrl)
  );
}

function assertTrustedMainIpcSender(event: Electron.IpcMainInvokeEvent): void {
  if (!isTrustedMainIpcSender(event)) {
    throw new Error("Untrusted IPC sender");
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  return !isPidAlive(pid);
}

async function handleSecondInstanceFallback(userDataDir: string, beforeAckAt: number): Promise<void> {
  const deadline = Date.now() + 1200;
  while (Date.now() < deadline) {
    const rt = readDesktopRuntime(userDataDir);
    if (rt && rt.lastSecondInstanceAt > beforeAckAt) {
      app.exit(0);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }

  // Chromium ProcessSingleton could not notify the running instance (e.g. UAC elevation/UIPI, isolated desktop session, or frozen UI).
  const runtime = readDesktopRuntime(userDataDir);
  const localToken = readSavedLocalControlToken(userDataDir);
  let wakeSucceeded = false;
  const hasTrustedLoopbackRuntime = Boolean(
    runtime?.backendUrl && isLoopbackHttpUrl(runtime.backendUrl)
  );
  if (hasTrustedLoopbackRuntime && runtime && localToken) {
    try {
      const wakeUrl = new URL("/api/desktop/wake", runtime.backendUrl).toString();
      const wakeRes = await fetch(wakeUrl, {
        method: "POST",
        headers: { "x-local-token": localToken },
        signal: AbortSignal.timeout(2500),
      });
      if (wakeRes.ok) {
        wakeSucceeded = true;
      }
    } catch {
      wakeSucceeded = false;
    }
  }

  try {
    await app.whenReady();
    if (wakeSucceeded && runtime) {
      const { response } = await dialog.showMessageBox({
        type: "info",
        title: "TwinkleBot",
        message: `TwinkleBot 后台服务正在运行（端口 ${runtime.port || 3230}）`,
        detail:
          "当前桌面未能直接唤起已运行实例的窗口（可能它运行在管理员权限或另一个桌面会话中）。您可以将其重启到当前桌面，或直接在浏览器中打开。",
        buttons: ["在此重启并打开窗口", "在浏览器中打开", "取消"],
        defaultId: 0,
        cancelId: 2,
      });
      if (response === 0) {
        try {
          if (localToken && hasTrustedLoopbackRuntime) {
            const quitUrl = new URL("/api/desktop/quit", runtime.backendUrl).toString();
            await fetch(quitUrl, {
              method: "POST",
              headers: { "x-local-token": localToken },
              signal: AbortSignal.timeout(1500),
            });
          }
        } catch {}
        const exitedCleanly = await waitForPidExit(runtime.pid, 1800);
        if (!exitedCleanly && isPidAlive(runtime.pid)) {
          try {
            process.kill(runtime.pid, "SIGKILL");
          } catch {}
          await waitForPidExit(runtime.pid, 1000);
        }
        app.relaunch();
      } else if (response === 1 && hasTrustedLoopbackRuntime) {
        await shell.openExternal(runtime.backendUrl).catch(() => {});
      }
      app.exit(0);
      return;
    }

    const pidNote = runtime?.pid ? `（PID ${runtime.pid}）` : "";
    const { response } = await dialog.showMessageBox({
      type: "warning",
      title: "TwinkleBot",
      message: `TwinkleBot 已在后台运行${pidNote}，但未响应窗口唤醒信号`,
      detail: "可能是旧进程窗口无响应或状态异常。是否结束旧进程并重新打开 TwinkleBot？",
      buttons: ["结束旧进程并重新打开", "取消"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) {
      if (runtime?.pid && isPidAlive(runtime.pid)) {
        try {
          process.kill(runtime.pid, "SIGTERM");
        } catch {}
        const stopped = await waitForPidExit(runtime.pid, 1500);
        if (!stopped && isPidAlive(runtime.pid)) {
          try {
            process.kill(runtime.pid, "SIGKILL");
          } catch {}
          await waitForPidExit(runtime.pid, 1000);
        }
      }
      app.relaunch();
    }
  } catch {
    // ignore UI fallback errors during shutdown
  }
  app.exit(0);
}

const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  void handleSecondInstanceFallback(initialUserDataDir, ackBeforeSecondInstance);
} else {
  app.on("second-instance", () => {
    lastSecondInstanceAt = Math.max(Date.now(), lastSecondInstanceAt + 1);
    persistRuntimeState();
    pendingShowWindow = true;
    void showMainWindow();
  });
}

function reloadMainWindowIgnoringCache() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const targetUrl = backendUrl;
  void mainWindow.webContents.session
    .clearCache()
    .catch(() => {})
    .finally(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (targetUrl && mainWindow.webContents.getURL() !== targetUrl) {
        void mainWindow.loadURL(targetUrl);
      } else {
        mainWindow.webContents.reloadIgnoringCache();
      }
    });
}

async function startEmbeddedBackend() {
  desktopConfig = resolveDesktopConfig({
    env: process.env,
    appRoot: APP_ROOT,
    userDataDir: app.getPath("userData"),
    isPackaged: app.isPackaged,
  });

  coreOtaManager = createCoreOtaManager({
    userDataDir: desktopConfig.userDataDir || app.getPath("userData"),
    appVersion: app.getVersion(),
    builtInCoreDir: path.join(APP_ROOT, "dist-server", "core-runtime"),
    fallbackBuiltInPublicDir: path.join(APP_ROOT, "public"),
    watchdogTimeoutMs: 8000,
    onProgress: (ev) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("twinklebot:ota-progress", ev);
      }
    },
    onRollbackApplied: async (_status, reason) => {
      await backendSupervisor?.applyRollbackAndRestart(reason);
    },
  });

  backendSupervisor = createBackendSupervisor({
    repoFallbackRoot: APP_ROOT,
    isPackaged: app.isPackaged,
    coreOtaManager,
    getDesktopConfig: () => desktopConfig,
    getWindowVisible: () =>
      Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
    onTraySnapshot: () => {
      trayManager?.refresh();
    },
    onWakeWindow: async () => {
      pendingShowWindow = true;
      const win = await showMainWindow();
      return {
        ok: true,
        pid: process.pid,
        windowVisible: Boolean(win && !win.isDestroyed() && win.isVisible()),
      };
    },
    onQuitApp: () => {
      quitAppCleanly();
    },
    onBackendUrlChanged: (url, port) => {
      backendUrl = url;
      actualBackendPort = port;
      persistRuntimeState();
      trayManager?.refresh();
    },
    onReloadWindow: () => {
      reloadMainWindowIgnoringCache();
    },
    onProgress: (ev) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("twinklebot:ota-progress", ev);
      }
    },
  });

  const started = await backendSupervisor.start(desktopConfig.port);
  actualBackendPort = started.port;
  backendUrl = started.url;
  persistRuntimeState();
  return backendUrl;
}

async function showMainWindow(): Promise<BrowserWindow | null> {
  if (process.platform === "darwin" && app.dock) {
    try {
      await app.dock.show();
    } catch {}
  }
  trayManager?.ensure?.();
  let win = mainWindow;
  if (win && !win.isDestroyed() && win.webContents.isCrashed()) {
    try {
      win.destroy();
    } catch {}
    win = null;
    mainWindow = null;
  }
  if (!win || win.isDestroyed()) {
    win = createMainWindow();
  }
  if (!win) return null;
  pendingShowWindow = false;
  hiddenToBackground = false;
  try {
    win.setSkipTaskbar(false);
  } catch {}
  try {
    const workAreas = screen.getAllDisplays().map((d) => d.workArea);
    if (!isRectVisibleOnDisplays(win.getBounds(), workAreas)) {
      win.center();
    }
  } catch {}
  if (win.isMinimized()) win.restore();
  win.show();
  win.moveTop();
  if (process.platform === "win32") {
    // Briefly toggle alwaysOnTop so Windows DWM raises a background-restored window reliably
    const wasAlwaysOnTop = win.isAlwaysOnTop();
    if (!wasAlwaysOnTop) {
      win.setAlwaysOnTop(true);
      win.setAlwaysOnTop(false);
    }
  }
  win.focus();
  if (process.platform === "darwin") {
    app.focus({ steal: true });
  }
  trayManager?.refresh();
  return win;
}

function hideMainWindowToBackground(win: BrowserWindow) {
  if (win.isDestroyed()) return;
  hiddenToBackground = true;
  win.hide();
  if (process.platform === "darwin" && app.dock && keepRunningInBackground && !isQuitting) {
    try {
      app.dock.hide();
    } catch {}
  }
  trayManager?.refresh();
}

function quitAppCleanly() {
  isQuitting = true;
  trayManager?.destroy();
  app.quit();
}

function safeGetLoginItemSettings(opts?: { path?: string; args?: string[] }) {
  try {
    return app.getLoginItemSettings(opts as any);
  } catch {
    return {};
  }
}

function getAutoLaunchStatus(): AutoLaunchStatus {
  const userDataDir = desktopConfig?.userDataDir || app.getPath("userData");
  const prefs = loadDesktopPrefs(userDataDir);
  return getAutoLaunchState({
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    savedPref: prefs.launchAtLogin,
    homeDir: os.homedir(),
    env: process.env,
    getLoginItemSettings: (opts) => safeGetLoginItemSettings(opts),
  });
}

function setLaunchAtLoginPref(enabled: boolean): AutoLaunchStatus {
  const userDataDir = desktopConfig?.userDataDir || app.getPath("userData");
  const status = applyAutoLaunchState(Boolean(enabled), {
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    savedPref: Boolean(enabled),
    homeDir: os.homedir(),
    env: process.env,
    getLoginItemSettings: (opts) => safeGetLoginItemSettings(opts),
    setLoginItemSettings: (settings) => {
      app.setLoginItemSettings(settings as any);
    },
  });
  saveDesktopPrefs(userDataDir, { launchAtLogin: status.enabled });
  launchAtLogin = status.enabled;
  trayManager?.refresh();
  return status;
}

function buildTraySnapshot() {
  const workerSnap = backendSupervisor?.getTraySnapshot() || {
    botCount: 0,
    groupCount: 0,
    scheduleCount: 0,
    activeRunCount: 0,
    relayConfigured: false,
  };
  const windowVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());

  return {
    appVersion: app.getVersion(),
    backendUrl: backendUrl || "",
    port: actualBackendPort || desktopConfig?.port || 3230,
    botCount: workerSnap.botCount,
    groupCount: workerSnap.groupCount,
    scheduleCount: workerSnap.scheduleCount,
    activeRunCount: workerSnap.activeRunCount,
    windowVisible,
    keepRunningInBackground,
    launchAtLogin,
    relayConfigured: Boolean(
      workerSnap.relayConfigured ||
        fs.existsSync(path.join(os.homedir(), ".config", "twinklebot-frpc", "frpc.toml"))
    ),
  };
}

function sendMainWindowEvent(channel: string, ...args: unknown[]) {
  void showMainWindow().then((win) => {
    if (!win || win.isDestroyed()) return;
    const send = () => {
      if (!win.isDestroyed()) win.webContents.send(channel, ...args);
    };
    if (win.webContents.isLoadingMainFrame()) {
      win.webContents.once("did-finish-load", send);
    } else {
      send();
    }
  }).catch(() => {});
}

function sendMenuCommand(command: string, payload: Record<string, any> = {}) {
  sendMainWindowEvent("twinklebot:menu-command", command, payload);
}

function buildApplicationMenu() {
  const isMac = process.platform === "darwin";

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: "TwinkleBot",
            submenu: [
              { role: "about" as const, label: "关于 TwinkleBot" },
              {
                label: "检查更新…",
                click: () => sendMenuCommand("open-settings", { tab: "updates" }),
              },
              { type: "separator" as const },
              {
                label: "设置…",
                accelerator: "CmdOrCtrl+,",
                click: () => sendMenuCommand("open-settings", { tab: "general" }),
              },
              { type: "separator" as const },
              { role: "services" as const, label: "服务" },
              { type: "separator" as const },
              { role: "hide" as const, label: "隐藏 TwinkleBot" },
              { role: "hideOthers" as const, label: "隐藏其他" },
              { role: "unhide" as const, label: "全部显示" },
              { type: "separator" as const },
              { role: "quit" as const, label: "退出 TwinkleBot" },
            ],
          },
        ]
      : []),
    {
      label: "文件",
      submenu: [
        {
          label: "新建 Bot",
          accelerator: "CmdOrCtrl+N",
          click: () => sendMenuCommand("new-bot"),
        },
        {
          label: "新建 Bot 群聊",
          accelerator: "CmdOrCtrl+Shift+N",
          click: () => sendMenuCommand("new-group"),
        },
        {
          label: "搜索 Bot 与聊天…",
          accelerator: "CmdOrCtrl+K",
          click: () => sendMenuCommand("open-search"),
        },
        { type: "separator" },
        isMac
          ? { role: "close", label: "关闭窗口" }
          : { role: "quit", label: "退出" },
      ],
    },
    {
      label: "编辑",
      submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { role: "pasteAndMatchStyle", label: "粘贴并匹配样式" },
        { role: "selectAll", label: "全选" },
      ],
    },
    {
      label: "显示",
      submenu: [
        {
          label: "切换紧凑侧边栏",
          accelerator: "CmdOrCtrl+\\",
          click: () => sendMenuCommand("toggle-compact-sidebar"),
        },
        {
          label: "切换右侧对话详情",
          accelerator: "CmdOrCtrl+I",
          click: () => sendMenuCommand("toggle-inspector"),
        },
        {
          label: "打开 Bot 的电脑 (全屏桌面)",
          accelerator: "Ctrl+CmdOrCtrl+C",
          click: () => sendMenuCommand("open-computer"),
        },
        { type: "separator" },
        {
          label: "外观主题",
          submenu: [
            {
              label: "跟随系统",
              click: () => sendMenuCommand("set-theme", { theme: "system" }),
            },
            {
              label: "浅色模式",
              click: () => sendMenuCommand("set-theme", { theme: "light" }),
            },
            {
              label: "深色模式",
              click: () => sendMenuCommand("set-theme", { theme: "dark" }),
            },
          ],
        },
        { type: "separator" },
        { role: "reload", label: "重新加载" },
        { role: "toggleDevTools", label: "开发者工具" },
        { type: "separator" },
        { role: "resetZoom", label: "实际大小" },
        { role: "zoomIn", label: "放大" },
        { role: "zoomOut", label: "缩小" },
        { type: "separator" },
        { role: "togglefullscreen", label: "进入全屏幕" },
      ],
    },
    {
      label: "窗口",
      submenu: [
        { role: "minimize", label: "最小化" },
        { role: "zoom", label: "缩放" },
        ...(isMac
          ? [
              { type: "separator" as const },
              { role: "front" as const, label: "前置全部窗口" },
            ]
          : [{ role: "close" as const, label: "关闭" }]),
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createMainWindow() {
  if (!backendUrl) return null;

  const isMac = process.platform === "darwin";
  const initialBg = nativeTheme.shouldUseDarkColors ? "#161616" : "#ffffff";
  const windowIcon = path.join(
    APP_ROOT,
    "build",
    process.platform === "win32" ? "icon.ico" : "icon.png"
  );

  const win = new BrowserWindow({
    title: "TwinkleBot",
    width: 1360,
    height: 840,
    minWidth: 560,
    minHeight: 540,
    center: true,
    show: false,
    backgroundColor: initialBg,
    ...(isMac
      ? {
          titleBarStyle: "hiddenInset",
          trafficLightPosition: { x: 16, y: 16 },
        }
      : {
          icon: windowIcon,
          autoHideMenuBar: true,
        }),
    webPreferences: {
      preload: path.join(APP_ROOT, "electron", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once("ready-to-show", () => {
    if (!hiddenToBackground && !win.isDestroyed()) {
      win.show();
    }
  });

  const emitScrollTouch = (phase: "begin" | "fling" | "end") => {
    if (!win.isDestroyed()) {
      win.webContents.send("twinklebot:scroll-touch", {
        phase,
        active: phase === "begin",
      });
    }
  };
  win.webContents.on("input-event", (_event, inputEvent) => {
    if (inputEvent.type === "gestureScrollBegin") {
      emitScrollTouch("begin");
    } else if (inputEvent.type === "gestureFlingStart") {
      emitScrollTouch("fling");
    } else if (inputEvent.type === "gestureScrollEnd") {
      emitScrollTouch("end");
    }
  });
  win.on("blur", () => emitScrollTouch("end"));

  // Handle target="_blank" / window.open safely with exact origin comparison
  const attachNavigationGuards = (wc: Electron.WebContents) => {
    wc.setWindowOpenHandler(({ url }) => {
      if (backendUrl && isSameOriginUrl(url, backendUrl)) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            width: 980,
            height: 720,
            title: "TwinkleBot 预览",
            autoHideMenuBar: true,
            webPreferences: {
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
            },
          },
        };
      }
      const parsed = URL.parse(url);
      if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
        shell.openExternal(parsed.toString()).catch(() => {});
      }
      return { action: "deny" };
    });

    wc.on("will-navigate", (event, targetUrl) => {
      if (targetUrl === "about:blank") return;
      if (backendUrl && isSameOriginUrl(targetUrl, backendUrl)) return;
      event.preventDefault();
      const parsed = URL.parse(targetUrl);
      if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
        shell.openExternal(parsed.toString()).catch(() => {});
      }
    });
  };

  attachNavigationGuards(win.webContents);
  win.webContents.on("did-create-window", (childWin) => {
    attachNavigationGuards(childWin.webContents);
  });

  win.on("close", (event) => {
    if (!isQuitting && keepRunningInBackground && win === mainWindow) {
      event.preventDefault();
      if (win.isFullScreen()) {
        win.once("leave-full-screen", () => {
          if (!isQuitting && !win.isDestroyed()) {
            hideMainWindowToBackground(win);
          }
        });
        win.setFullScreen(false);
      } else {
        hideMainWindowToBackground(win);
      }
    }
  });

  win.on("show", () => {
    trayManager?.refresh();
  });

  win.on("hide", () => {
    trayManager?.refresh();
  });

  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
    trayManager?.refresh();
  });

  win.webContents.on("did-fail-load", (_ev, errorCode, errorDescription, _url, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) {
      coreOtaManager?.notifyRenderFailure(`页面加载失败 (${errorCode}: ${errorDescription})`);
      if (!hiddenToBackground && !win.isDestroyed() && !win.isVisible()) {
        win.show();
      }
    }
  });

  win.webContents.on("render-process-gone", (_ev, details) => {
    coreOtaManager?.notifyRenderFailure(`渲染进程异常退出 (${details?.reason || "unknown"})`);
  });

  win.loadURL(backendUrl);
  mainWindow = win;
  return win;
}

ipcMain.handle("twinklebot:show-activity-notification", (event, input: unknown) => {
  const win = mainWindow;
  if (
    !win || win.isDestroyed() || isQuitting || !isTrustedMainIpcSender(event) ||
    (win.isVisible() && !win.isMinimized() && win.isFocused()) ||
    !Notification.isSupported()
  ) return false;

  if (!input || typeof input !== "object") return false;
  const { title, body, sessionId } = input as Record<string, unknown>;
  if (
    typeof title !== "string" || !title.trim() || title.length > 128 ||
    typeof body !== "string" || body.length > 512 ||
    typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 512
  ) return false;

  try {
    const notification = new Notification({ title, body, icon: path.join(APP_ROOT, "build", "icon.png") });
    const forget = () => {
      if (activityNotifications.get(sessionId) === notification) activityNotifications.delete(sessionId);
    };
    notification.once("click", () => {
      forget();
      sendMainWindowEvent("twinklebot:activity-notification-clicked", sessionId);
    });
    notification.once("failed", forget);
    notification.on("close", (event) => {
      // Timed-out Windows banners can still be clicked in Action Center.
      if (event.reason !== "timedOut") forget();
    });

    activityNotifications.get(sessionId)?.close();
    activityNotifications.delete(sessionId);
    if (activityNotifications.size >= 32) {
      const oldest = activityNotifications.keys().next().value;
      if (oldest !== undefined) {
        activityNotifications.get(oldest)?.close();
        activityNotifications.delete(oldest);
      }
    }
    // Keep the JS wrappers alive so native click callbacks remain connected.
    activityNotifications.set(sessionId, notification);
    try {
      notification.show();
    } catch {
      forget();
      return false;
    }
    return activityNotifications.get(sessionId) === notification;
  } catch {
    return false;
  }
});

ipcMain.handle("twinklebot:get-desktop-info", (event) => {
  assertTrustedMainIpcSender(event);
  return {
    platform: process.platform,
    arch: process.arch,
    platformArch: `${process.platform}-${process.arch}`,
    appVersion: app.getVersion(),
    backendUrl,
    localControlToken: desktopConfig?.localControlToken || "",
    deployEnv: desktopConfig?.deployEnv || "local",
    dataDir: desktopConfig?.dataDir || "",
    isConfigured: Boolean(desktopConfig?.isConfigured),
    launchAtLogin,
  };
});

ipcMain.handle("twinklebot:accounts-load", (event) => {
  assertTrustedMainIpcSender(event);
  const userDataDir = desktopConfig?.userDataDir || app.getPath("userData");
  const filePath = path.join(userDataDir, "accounts.json");
  let raw = null;
  try {
    if (fs.existsSync(filePath)) {
      raw = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    }
  } catch {
    raw = null;
  }
  return normalizeAccountsState(raw, backendUrl || "");
});

ipcMain.handle("twinklebot:accounts-save", (event, nextState) => {
  assertTrustedMainIpcSender(event);
  const userDataDir = desktopConfig?.userDataDir || app.getPath("userData");
  const filePath = path.join(userDataDir, "accounts.json");
  const normalized = normalizeAccountsState(nextState, backendUrl || "");
  fs.mkdirSync(userDataDir, { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(normalized, null, 2), "utf-8");
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(tmpFile, 0o600);
    } catch {}
  }
  fs.renameSync(tmpFile, filePath);
  return normalized;
});

ipcMain.handle("twinklebot:quit-app", (event) => {
  assertTrustedMainIpcSender(event);
  quitAppCleanly();
  return { ok: true };
});

ipcMain.handle("twinklebot:get-auto-launch", (event) => {
  assertTrustedMainIpcSender(event);
  const status = getAutoLaunchStatus();
  launchAtLogin = status.enabled;
  return status;
});

ipcMain.handle("twinklebot:set-auto-launch", (event, enabled: boolean) => {
  assertTrustedMainIpcSender(event);
  return setLaunchAtLoginPref(Boolean(enabled));
});

ipcMain.handle("twinklebot:get-ota-status", (event) => {
  assertTrustedMainIpcSender(event);
  const st = coreOtaManager?.getStatus() || null;
  return st
    ? {
        ...st,
        deferredSwitch: backendSupervisor?.getDeferredSwitch() || null,
        platformArch: `${process.platform}-${process.arch}`,
      }
    : null;
});

ipcMain.handle("twinklebot:check-github-manifest", async (event, opts) => {
  assertTrustedMainIpcSender(event);
  try {
    const res = await fetchLatestGithubManifest({
      projectRoot: desktopConfig?.projectRoot,
      currentAppVersion: app.getVersion(),
      force: Boolean(opts?.force),
    });
    return {
      ok: true,
      ...res,
      platformArch: `${process.platform}-${process.arch}`,
    };
  } catch (err: any) {
    return {
      ok: false,
      code: String(err?.code || "GITHUB_UNREACHABLE"),
      error: String(err?.message || "检查版本更新失败"),
      platformArch: `${process.platform}-${process.arch}`,
    };
  }
});

async function handleApplyDesktopOta(payload: any) {
  if (!coreOtaManager || !backendSupervisor) {
    throw new Error("OTA manager unavailable");
  }
  const buildId = String(payload?.coreBuild || payload?.webBuild || "");
  const { cleanBuild } = await coreOtaManager.stageFromUrl({
    bundleUrl: String(payload?.bundleUrl || ""),
    expectedSha256: String(payload?.sha256 || payload?.expectedSha256 || ""),
    coreBuild: buildId,
  });
  const result = await backendSupervisor.requestCoreSwitch(cleanBuild, {
    force: Boolean(payload?.force),
  });
  return {
    ...result,
    deferredSwitch: backendSupervisor.getDeferredSwitch(),
  };
}

ipcMain.handle("twinklebot:apply-web-ota", async (event, payload) => {
  assertTrustedMainIpcSender(event);
  return await handleApplyDesktopOta(payload);
});

ipcMain.handle("twinklebot:apply-core-ota", async (event, payload) => {
  assertTrustedMainIpcSender(event);
  return await handleApplyDesktopOta(payload);
});

ipcMain.handle("twinklebot:force-switch-core-ota", async (event) => {
  assertTrustedMainIpcSender(event);
  if (!backendSupervisor) throw new Error("Backend supervisor unavailable");
  const result = await backendSupervisor.forceSwitchDeferred();
  return {
    ...result,
    deferredSwitch: backendSupervisor.getDeferredSwitch(),
  };
});

ipcMain.handle("twinklebot:cancel-deferred-core-ota", (event) => {
  assertTrustedMainIpcSender(event);
  if (!backendSupervisor) return { ok: true, deferredSwitch: null };
  backendSupervisor.cancelDeferredSwitch();
  return {
    ok: true,
    deferredSwitch: backendSupervisor.getDeferredSwitch(),
  };
});

ipcMain.handle("twinklebot:confirm-web-ota", (event, webBuild) => {
  assertTrustedMainIpcSender(event);
  return coreOtaManager?.confirmReady(typeof webBuild === "string" ? webBuild : undefined) || null;
});

ipcMain.handle("twinklebot:rollback-web-ota", (event, mode) => {
  assertTrustedMainIpcSender(event);
  if (!coreOtaManager) return null;
  if (mode === "builtin") {
    return coreOtaManager.rollbackToBuiltIn();
  }
  return coreOtaManager.rollback("用户手动触发回滚上一稳定版本");
});

ipcMain.handle("twinklebot:download-full-installer", async (event, payload) => {
  assertTrustedMainIpcSender(event);
  const url = String(payload?.downloadUrl || "").trim();
  if (!isTrustedGithubReleaseUrl(url)) {
    throw new Error(`未受信任的 GitHub 安装包地址: ${url}`);
  }
  const rawSafeName = path
    .basename(String(payload?.fileName || path.basename(new URL(url).pathname) || "TwinkleBot-update"))
    .replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeName =
    rawSafeName && rawSafeName !== "." && rawSafeName !== ".." && !rawSafeName.startsWith(".")
      ? rawSafeName
      : "TwinkleBot-update";
  const expectedSha = String(payload?.sha256 || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
    throw new Error("安装包缺少有效的 SHA-256 校验摘要，已终止安装");
  }
  const userDataDir = desktopConfig?.userDataDir || app.getPath("userData");
  const downloadsDir = app.getPath("downloads");
  const stagedPath = path.join(userDataDir, "shell-updates", safeName);
  const plan = detectShellInstallPlan({
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    installerPath: stagedPath,
    env: process.env,
  });
  const destPath = plan.mode === "auto" ? stagedPath : path.join(downloadsDir, safeName);

  const emit = (phase: string, percent: number, message: string) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("twinklebot:ota-progress", {
        phase,
        percent,
        message,
      });
    }
  };

  emit("downloading", 15, `正在下载安装包 ${safeName}…`);
  const res = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) {
    throw new Error(`下载安装包失败: HTTP ${res.status}`);
  }
  const finalUrl = res.url || url;
  if (!isTrustedGithubReleaseUrl(finalUrl)) {
    throw new Error(`安装包重定向到了未受信任地址: ${finalUrl}`);
  }

  let buf: Buffer;
  const totalBytes = Number(res.headers.get("content-length") || 0);
  if (res.body && typeof (res.body as any).getReader === "function") {
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    let lastPercent = 15;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.byteLength;
        if (totalBytes > 0) {
          const pct = Math.min(75, Math.max(15, Math.round(15 + (received / totalBytes) * 60)));
          if (pct >= lastPercent + 5) {
            lastPercent = pct;
            emit("downloading", pct, `正在下载安装包 ${safeName} (${Math.round((received / totalBytes) * 100)}%)…`);
          }
        }
      }
    }
    buf = Buffer.concat(chunks);
  } else {
    buf = Buffer.from(await res.arrayBuffer());
  }

  emit("verifying", 82, "正在校验安装包完整性…");
  const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
  if (actualSha !== expectedSha) {
    throw new Error("安装包 SHA-256 校验失败，已终止安装");
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, buf);

  if (plan.mode === "auto") {
    emit("installing", 92, "正在退出旧版本并安装新客户端，完成后将自动启动…");
    stageAndLaunchShellUpdate({
      plan,
      oldPid: process.pid,
      tmpDir: os.tmpdir(),
      cleanInstaller: true,
      verifyCodesign: true,
    });
    emit("restarting", 100, "更新程序已就绪，正在重启 TwinkleBot…");
    setTimeout(() => {
      quitAppCleanly();
    }, 250);
    return {
      ok: true,
      autoInstall: true,
      strategy: plan.strategy,
      filePath: destPath,
    };
  }

  const openError = await shell.openPath(destPath);
  if (openError) {
    throw new Error(`无法打开安装包，文件已保存至 ${destPath}：${openError}`);
  }
  emit("done", 100, `已保存至下载目录: ${safeName}`);
  return {
    ok: true,
    autoInstall: false,
    reason: plan.reason,
    filePath: destPath,
  };
});

if (gotSingleLock) {
  persistRuntimeState();

  app.whenReady().then(async () => {
    try {
      app.accessibilitySupportEnabled = true;
      if (process.platform === "darwin" && app.dock) {
        const iconPath = path.join(APP_ROOT, "build", "icon.png");
        try {
          app.dock.setIcon(iconPath);
        } catch {
          // ignore if icon missing in dev
        }
      }
      const bootPrefs = loadDesktopPrefs(app.getPath("userData"));
      keepRunningInBackground = bootPrefs.keepRunningInBackground;
      await startEmbeddedBackend();
      syncAutoLaunchExecPathOnStartup({
        platform: process.platform,
        isPackaged: app.isPackaged,
        execPath: process.execPath,
        savedPref: bootPrefs.launchAtLogin,
        homeDir: os.homedir(),
        env: process.env,
      });
      launchAtLogin = getAutoLaunchStatus().enabled;

      const startedHiddenAtLogin = shouldStartHiddenAtLogin({
        argv: process.argv,
        platform: process.platform,
        loginItemSettings: safeGetLoginItemSettings(),
      });
      if (startedHiddenAtLogin && keepRunningInBackground) {
        hiddenToBackground = true;
        if (process.platform === "darwin" && app.dock) {
          try {
            app.dock.hide();
          } catch {}
        }
      }

      trayManager = createTrayManager({
        appRoot: APP_ROOT,
        getStatusSnapshot: buildTraySnapshot,
        onShowWindow: () => {
          void showMainWindow();
        },
        onMenuCommand: (command, payload) => {
          sendMenuCommand(command, payload);
        },
        onOpenInBrowser: () => {
          if (backendUrl && isLoopbackHttpUrl(backendUrl)) {
            shell.openExternal(backendUrl).catch(() => {});
          }
        },
        onSetKeepInBackground: (enabled) => {
          const saved = saveDesktopPrefs(desktopConfig?.userDataDir || app.getPath("userData"), {
            keepRunningInBackground: enabled,
          });
          keepRunningInBackground = saved.keepRunningInBackground;
          trayManager?.refresh();
        },
        onSetLaunchAtLogin: (enabled) => {
          setLaunchAtLoginPref(enabled);
        },
        onQuit: () => {
          quitAppCleanly();
        },
      });
      try {
        trayManager.init();
      } catch (trayErr) {
        console.warn("Tray initialization failed; continuing desktop launch:", trayErr);
      }

      buildApplicationMenu();
      const win = createMainWindow();
      if (win) {
        await win.webContents.session.clearCache().catch(() => {});
        if (pendingShowWindow) {
          void showMainWindow();
        }
      }
    } catch (err) {
      console.error("Failed to start TwinkleBot Electron desktop app:", err);
      quitAppCleanly();
    }

    app.on("activate", () => {
      void showMainWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (isQuitting || (!keepRunningInBackground && process.platform !== "darwin")) {
      quitAppCleanly();
    }
  });

  let supervisorStopped = false;
  let supervisorStopPromise: Promise<void> | null = null;

  app.on("before-quit", (event) => {
    isQuitting = true;
    clearDesktopRuntime(desktopConfig?.userDataDir || app.getPath("userData"));
    try {
      coreOtaManager?.dispose();
    } catch {}
    try {
      trayManager?.destroy();
    } catch {}

    if (backendSupervisor && !supervisorStopped) {
      event.preventDefault();
      if (!supervisorStopPromise) {
        const stopWaitMs = Math.max(5000, backendSupervisor.getStopTimeoutMs() + 1000);
        supervisorStopPromise = Promise.race([
          backendSupervisor.stop().catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, stopWaitMs)),
        ]).finally(() => {
          supervisorStopped = true;
          app.quit();
        });
      }
    }
  });
}
