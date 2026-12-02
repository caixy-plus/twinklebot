import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  isMobileNotificationAvailable,
  onMobileActivityNotificationClicked,
  requestMobileNotificationPermission,
  showMobileActivityNotification,
} from "../src/web/services/mobile-notifications.js";

function setNativePlatform(t: TestContext, capacitor: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { Capacitor: capacitor },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
}

test("native activity notifications never prompt during delivery and omit exact alarms", async (t) => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const document = { visibilityState: "hidden" };
  Object.defineProperty(globalThis, "document", { configurable: true, value: document });
  t.after(() => {
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
  });
  let granted = false;
  let returnToAppDuringCheck = false;
  let permissionRequests = 0;
  const scheduled: { notifications: { id: number; title: string; body: string; extra: unknown; isExactNotification: boolean; foreground: boolean }[] }[] = [];
  setNativePlatform(t, {
    isNativePlatform: () => true,
    isPluginAvailable: () => true,
    Plugins: {
      LocalNotifications: {
        checkPermissions: async () => {
          if (returnToAppDuringCheck) document.visibilityState = "visible";
          return { display: granted ? "granted" : "prompt" };
        },
        requestPermissions: async () => {
          permissionRequests += 1;
          granted = true;
          return { display: "granted" };
        },
        schedule: async (request: typeof scheduled[number]) => {
          scheduled.push(request);
          return { notifications: [{ id: request.notifications[0].id }] };
        },
      },
    },
  });

  const activity = { title: "TwinkleBot", body: "A reply is ready", sessionId: '["local","session-1"]' };
  assert.equal(isMobileNotificationAvailable(), true);
  assert.equal(await showMobileActivityNotification(activity), false);
  assert.equal(permissionRequests, 0);
  assert.equal(scheduled.length, 0);

  assert.equal(await requestMobileNotificationPermission(), true);
  assert.equal(await showMobileActivityNotification(activity), true);
  assert.equal(permissionRequests, 1);
  assert.equal(scheduled.length, 1);
  const [notification] = scheduled[0].notifications;
  assert.ok(Number.isInteger(notification.id) && notification.id > 0 && notification.id <= 0x7fffffff);
  assert.equal(notification.title, activity.title);
  assert.equal(notification.body, activity.body);
  assert.deepEqual(notification.extra, { sessionId: activity.sessionId });
  assert.equal(notification.isExactNotification, false);
  returnToAppDuringCheck = true;
  assert.equal(await showMobileActivityNotification(activity), false, "Returning during the permissions check suppresses delivery");
  assert.equal(scheduled.length, 1);
  assert.equal(notification.foreground, false);
});

test("native notification taps preserve the opaque route and the listener can be removed", async (t) => {
  type ActivityAction = { actionId: string; notification: { extra: { sessionId: unknown } } };
  let onAction: ((action: ActivityAction) => void) | undefined;
  let removed = false;
  setNativePlatform(t, {
    isNativePlatform: () => true,
    isPluginAvailable: () => true,
    Plugins: {
      LocalNotifications: {
        addListener: async (event: string, callback: (action: ActivityAction) => void) => {
          assert.equal(event, "localNotificationActionPerformed");
          onAction = callback;
          return { remove: async () => { removed = true; } };
        },
      },
    },
  });

  const routes: string[] = [];
  const stop = await onMobileActivityNotificationClicked((route) => routes.push(route));
  const route = '["cloud-1","session-1"]';
  onAction?.({ actionId: "dismiss", notification: { extra: { sessionId: route } } });
  onAction?.({ actionId: "tap", notification: { extra: { sessionId: null } } });
  onAction?.({ actionId: "tap", notification: { extra: { sessionId: route } } });
  assert.deepEqual(routes, [route]);
  stop();
  assert.equal(removed, true);
});

test("web and installed shells missing the native notification plugin fall back without prompts", async (t) => {
  let native = false;
  setNativePlatform(t, {
    isNativePlatform: () => native,
    isPluginAvailable: () => false,
    Plugins: {},
  });
  assert.equal(isMobileNotificationAvailable(), false);
  native = true;
  assert.equal(isMobileNotificationAvailable(), false);
  assert.equal(await requestMobileNotificationPermission(), false);
  assert.equal(await showMobileActivityNotification({ title: "Bot", body: "Ready", sessionId: "session" }), false);
});
