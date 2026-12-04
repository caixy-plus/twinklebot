import { getState } from "../state/store.js";

type Capability = {
  enabled: boolean;
  surface: "ios-live-activity" | "android-live-update" | "android-notification" | "unavailable";
};

type NativeBridge = {
  getCapabilities(): Promise<Capability>;
  setEnabled(options: { enabled: boolean }): Promise<{ enabled: boolean }>;
  update(options: { statusId: string; title: string; body: string; phase: "running" }): Promise<{ displayed: boolean }>;
  end(options: { statusId: string }): Promise<{ displayed: boolean }>;
};

export function getMobileAutomationActivityBridge(): NativeBridge | undefined {
  if (typeof window === "undefined" || !window.Capacitor?.isNativePlatform?.()) return;
  return window.Capacitor.Plugins?.MobileAutomationActivity;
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
