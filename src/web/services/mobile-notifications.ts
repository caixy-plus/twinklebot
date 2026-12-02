import type { LocalNotificationsPlugin } from "@capacitor/local-notifications";

interface MobileActivityNotification {
  title: string;
  body: string;
  sessionId: string;
}

interface CapacitorNotifications {
  isNativePlatform?(): boolean;
  isPluginAvailable?(name: string): boolean;
  Plugins?: { LocalNotifications?: LocalNotificationsPlugin };
}

function getLocalNotifications() {
  const capacitor = (globalThis as { window?: { Capacitor?: CapacitorNotifications } }).window?.Capacitor;
  if (!capacitor?.isNativePlatform?.() || capacitor.isPluginAvailable?.("LocalNotifications") === false) {
    return undefined;
  }
  return capacitor.Plugins?.LocalNotifications;
}

export function isMobileNotificationAvailable(): boolean {
  return Boolean(getLocalNotifications());
}

export async function requestMobileNotificationPermission(): Promise<boolean> {
  const notifications = getLocalNotifications();
  if (!notifications) return false;

  try {
    return (await notifications.checkPermissions()).display === "granted" ||
      (await notifications.requestPermissions()).display === "granted";
  } catch {
    return false;
  }
}

export async function showMobileActivityNotification(
  { title, body, sessionId }: MobileActivityNotification
): Promise<boolean> {
  const notifications = getLocalNotifications();
  if (!notifications) return false;

  try {
    // Scheduling can trigger a system permission prompt. Only the settings action requests it.
    if ((await notifications.checkPermissions()).display !== "granted") return false;
    if (document.visibilityState !== "hidden") return false;
    const id = Math.floor(Math.random() * 0x7fffffff) + 1;
    const result = await notifications.schedule({
      notifications: [{
        id,
        title,
        body,
        extra: { sessionId },
        foreground: false,
        isExactNotification: false,
        autoCancel: true,
      }],
    });
    return result.notifications.some((notification) => notification.id === id);
  } catch {
    return false;
  }
}

export async function onMobileActivityNotificationClicked(
  callback: (sessionId: string) => void
): Promise<() => void> {
  const notifications = getLocalNotifications();
  if (!notifications) return () => {};

  try {
    let active = true;
    const listener = await notifications.addListener("localNotificationActionPerformed", (action) => {
      const sessionId = action.notification.extra?.sessionId;
      if (active && action.actionId === "tap" && typeof sessionId === "string" && sessionId) {
        callback(sessionId);
      }
    });
    return () => {
      active = false;
      void listener.remove().catch(() => {});
    };
  } catch {
    return () => {};
  }
}
