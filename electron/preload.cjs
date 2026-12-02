const { contextBridge, ipcRenderer } = require("electron");

const platform = process.platform;
const arch = process.arch;

let pendingActivityNotificationClick;
const activityNotificationClickListeners = new Set();
ipcRenderer.on("twinklebot:activity-notification-clicked", (_event, sessionId) => {
  if (typeof sessionId !== "string") return;
  if (activityNotificationClickListeners.size === 0) {
    pendingActivityNotificationClick = sessionId;
    return;
  }
  for (const callback of activityNotificationClickListeners) callback(sessionId);
});

window.addEventListener("DOMContentLoaded", () => {
  document.documentElement.dataset.electron = "true";
  document.documentElement.dataset.platform = platform;
});

contextBridge.exposeInMainWorld("twinklebotDesktop", {
  isElectron: true,
  platform,
  arch,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  onMenuCommand(callback) {
    if (typeof callback !== "function") return () => {};
    const handler = (_event, command, payload) => callback(command, payload);
    ipcRenderer.on("twinklebot:menu-command", handler);
    return () => ipcRenderer.removeListener("twinklebot:menu-command", handler);
  },
  showActivityNotification(payload) {
    return ipcRenderer.invoke("twinklebot:show-activity-notification", payload);
  },
  onActivityNotificationClicked(callback) {
    if (typeof callback !== "function") return () => {};
    activityNotificationClickListeners.add(callback);
    if (pendingActivityNotificationClick !== undefined) {
      const sessionId = pendingActivityNotificationClick;
      pendingActivityNotificationClick = undefined;
      callback(sessionId);
    }
    return () => { activityNotificationClickListeners.delete(callback); };
  },
  getDesktopInfo() {
    return ipcRenderer.invoke("twinklebot:get-desktop-info");
  },
  loadAccounts() {
    return ipcRenderer.invoke("twinklebot:accounts-load");
  },
  saveAccounts(state) {
    return ipcRenderer.invoke("twinklebot:accounts-save", state);
  },
  quitApp() {
    return ipcRenderer.invoke("twinklebot:quit-app");
  },
  getAutoLaunch() {
    return ipcRenderer.invoke("twinklebot:get-auto-launch");
  },
  setAutoLaunch(enabled) {
    return ipcRenderer.invoke("twinklebot:set-auto-launch", Boolean(enabled));
  },
  getOtaStatus() {
    return ipcRenderer.invoke("twinklebot:get-ota-status");
  },
  checkGithubManifest(opts) {
    return ipcRenderer.invoke("twinklebot:check-github-manifest", opts);
  },
  applyWebOta(payload) {
    return ipcRenderer.invoke("twinklebot:apply-web-ota", payload);
  },
  applyCoreOta(payload) {
    return ipcRenderer.invoke("twinklebot:apply-core-ota", payload);
  },
  forceSwitchCoreOta() {
    return ipcRenderer.invoke("twinklebot:force-switch-core-ota");
  },
  cancelDeferredCoreOta() {
    return ipcRenderer.invoke("twinklebot:cancel-deferred-core-ota");
  },
  confirmWebOta(webBuild) {
    return ipcRenderer.invoke("twinklebot:confirm-web-ota", webBuild);
  },
  rollbackWebOta(mode) {
    return ipcRenderer.invoke("twinklebot:rollback-web-ota", mode);
  },
  downloadFullInstaller(payload) {
    return ipcRenderer.invoke("twinklebot:download-full-installer", payload);
  },
  onOtaProgress(callback) {
    if (typeof callback !== "function") return () => {};
    const handler = (_event, ev) => callback(ev);
    ipcRenderer.on("twinklebot:ota-progress", handler);
    return () => ipcRenderer.removeListener("twinklebot:ota-progress", handler);
  },
  onScrollTouch(callback) {
    if (typeof callback !== "function") return () => {};
    const handler = (_event, ev) => callback(ev);
    ipcRenderer.on("twinklebot:scroll-touch", handler);
    return () => ipcRenderer.removeListener("twinklebot:scroll-touch", handler);
  },
});
