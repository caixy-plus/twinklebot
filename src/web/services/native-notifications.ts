import {
  createNativeNotificationNavigator,
  getNativeNotificationActivity,
} from "../../shared/native-notification-policy.js";
import { getState, readUiPrefs, setState, writeUiPrefs } from "../state/store.js";
import { tr } from "./i18n.js";
import { isMobileAccountEnvironment } from "./network-monitor.js";
import {
  isMobileNotificationAvailable,
  onMobileActivityNotificationClicked,
  requestMobileNotificationPermission,
  showMobileActivityNotification,
} from "./mobile-notifications.js";

const recentEvents = new Set<string>();
const MAX_RECENT_EVENTS = 256;
let initialMobilePermission: Promise<void> | undefined;

export function initializeMobileNotificationPermission(): Promise<void> {
  if (!isMobileNotificationAvailable() || document.visibilityState !== "visible" ||
      readUiPrefs().nativeActivityNotificationsEnabled !== undefined) return Promise.resolve();
  return initialMobilePermission ??= setNativeActivityNotificationsEnabled(true).then((granted) => {
    if (!granted) writeUiPrefs({ nativeActivityNotificationsEnabled: false });
  });
}

export function isNativeActivityNotificationAvailable(): boolean {
  return typeof window !== "undefined" && (
    typeof window.twinklebotDesktop?.showActivityNotification === "function" ||
    isMobileNotificationAvailable()
  );
}

export async function setNativeActivityNotificationsEnabled(enabled: boolean): Promise<boolean> {
  if (enabled && !isNativeActivityNotificationAvailable()) return false;
  if (enabled && typeof window.twinklebotDesktop?.showActivityNotification !== "function" &&
      !await requestMobileNotificationPermission()) {
    return false;
  }
  return writeUiPrefs({ nativeActivityNotificationsEnabled: enabled }).nativeActivityNotificationsEnabled === true;
}

export async function notifyNativeActivity(
  sessionId: string,
  event: Parameters<typeof getNativeNotificationActivity>[0],
): Promise<void> {
  const activity = getNativeNotificationActivity(event);
  if (!activity || !isNativeActivityNotificationAvailable() ||
      readUiPrefs().nativeActivityNotificationsEnabled !== true) return;

  const accountId = getState().accountsState?.activeAccountId;
  if (!accountId || !sessionId) return;
  const route = JSON.stringify([accountId, sessionId]);
  if (route.length > 512) return;

  const key = JSON.stringify([route, activity.eventKey]);
  if (recentEvents.has(key)) return;
  recentEvents.add(key);
  if (recentEvents.size > MAX_RECENT_EVENTS) {
    const oldest = recentEvents.values().next();
    if (!oldest.done) recentEvents.delete(oldest.value);
  }

  const desktop = window.twinklebotDesktop;
  const hidden = document.visibilityState === "hidden";
  if (!hidden && (!desktop?.showActivityNotification || document.hasFocus())) return;

  const notification = {
    title: "TwinkleBot",
    body: tr(activity.kind === "reply" ? "notifications.newReply" : "notifications.needsAttention"),
    sessionId: route,
  };
  try {
    if (desktop?.showActivityNotification) {
      await desktop.showActivityNotification(notification);
    } else {
      await showMobileActivityNotification(notification);
    }
  } catch {
    // Notifications are optional; transport and chat rendering must continue.
  }
}

export function initializeNativeNotificationNavigation(
  openSession: (sessionId: string) => void,
  switchToAccount: (accountId: string) => Promise<void>,
): void {
  if (!isNativeActivityNotificationAvailable()) return;

  const navigate = createNativeNotificationNavigator(
    () => {
      const state = getState();
      const mobile = isMobileAccountEnvironment(state);
      return {
        accountIds: (state.accountsState?.accounts || [])
          .filter((account) => !mobile || account.type !== "local")
          .map((account) => account.id),
        activeAccountId: state.accountsState?.activeAccountId || "",
        sessionIds: state.sessions.map((session) => session.id),
      };
    },
    switchToAccount,
    (sessionId) => {
      if (isMobileAccountEnvironment()) setState({ mobileView: "chat" });
      openSession(sessionId);
    },
  );
  const onClick = (route: string) => { void navigate(route); };

  if (window.twinklebotDesktop?.onActivityNotificationClicked) {
    window.twinklebotDesktop.onActivityNotificationClicked(onClick);
  } else {
    void onMobileActivityNotificationClicked(onClick).catch(() => {});
  }
}
