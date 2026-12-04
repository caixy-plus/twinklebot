import { getState, subscribe } from "../state/store.js";

type Capability = {
  enabled: boolean;
  surface: "ios-live-activity" | "android-live-update" | "android-notification" | "unavailable";
  automatic?: boolean;
  needsLiveUpdatePermission?: boolean;
};

type NativeBridge = {
  getCapabilities(): Promise<Capability>;
  setEnabled(options: { enabled: boolean }): Promise<{ enabled: boolean }>;
  addListener?(name: "liveUpdatePermissionNeeded", callback: () => void): Promise<unknown>;
  respondToLiveUpdatePermission?(options: { openSettings: boolean }): Promise<void>;
  update(options: { statusId: string; title: string; body: string; phase: "running" }): Promise<{ displayed: boolean }>;
  end(options: { statusId: string }): Promise<{ displayed: boolean }>;
};

export function getMobileAutomationActivityBridge(): NativeBridge | undefined {
  if (typeof window === "undefined" || !window.Capacitor?.isNativePlatform?.()) return;
  return window.Capacitor.Plugins?.MobileAutomationActivity;
}

export function initializeMobileAutomationPermissionGuide(ask: () => Promise<boolean>): void {
  const native = getMobileAutomationActivityBridge();
  if (window.Capacitor?.getPlatform?.() !== "android" || !native?.respondToLiveUpdatePermission) return;

  let prompting = false;
  const check = async () => {
    if (prompting || document.visibilityState !== "visible" || getState().confirmDialog.open) return;
    prompting = true;
    try {
      const state = await native.getCapabilities();
      if (!state.needsLiveUpdatePermission || document.visibilityState !== "visible" || getState().confirmDialog.open) return;
      const openSettings = await ask();
      await native.respondToLiveUpdatePermission?.({ openSettings });
    } catch {
      // Progress and automation still work when the system settings screen is unavailable.
    } finally {
      prompting = false;
    }
  };
  document.addEventListener("visibilitychange", () => void check());
  let confirmWasOpen = getState().confirmDialog.open;
  subscribe(() => {
    const confirmIsOpen = getState().confirmDialog.open;
    const justClosed = confirmWasOpen && !confirmIsOpen;
    confirmWasOpen = confirmIsOpen;
    if (justClosed) void check();
  });
  const registration = native.addListener?.("liveUpdatePermissionNeeded", () => void check());
  void Promise.resolve(registration).catch(() => {}).then(check);
}

const active = new Set<string>();
let pending = Promise.resolve();

export function receiveMobileAutomationActivity(event: Record<string, unknown>): void {
  const native = getMobileAutomationActivityBridge();
  // Android gets the same progress directly from its authenticated debug connection.
  if (!native || window.Capacitor?.getPlatform?.() !== "ios") return;
  const { statusId, phase, title, body, sessionId } = event;
  if (typeof statusId !== "string" || !/^[0-9a-f-]{36}$/i.test(statusId)) return;
  const epoch = getState().accountEpoch;
  pending = pending.then(async () => {
    if (phase === "end") {
      if (active.delete(statusId)) await native.end({ statusId });
      return;
    }
    const current = getState();
    if (phase !== "running" || typeof body !== "string" || typeof title !== "string" ||
        sessionId !== current.activeSessionId || epoch !== current.accountEpoch) return;
    const result = await native.update({ statusId, title, body, phase });
    if (result.displayed) active.add(statusId);
  }).catch(() => {});
}

export function endMobileAutomationActivities(): void {
  const native = getMobileAutomationActivityBridge();
  if (!native) return;
  pending = pending.then(async () => {
    const ids = [...active];
    active.clear();
    await Promise.allSettled(ids.map((statusId) => native.end({ statusId })));
  }).catch(() => {});
}
