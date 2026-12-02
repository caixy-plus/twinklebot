import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";

test("Desktop notification clicks reach the renderer even before it subscribes", async () => {
  const source = readFileSync(resolve("electron/preload.cjs"), "utf8");
  const events = new EventEmitter();
  const invocations: unknown[][] = [];
  let bridge: {
    showActivityNotification(payload: { title: string; body: string; sessionId: string }): Promise<boolean>;
    onActivityNotificationClicked(callback: (sessionId: string) => void): () => void;
  } | undefined;
  runInNewContext(source, {
    process,
    window: { addEventListener() {} },
    require: () => ({
      contextBridge: {
        exposeInMainWorld(_name: string, api: typeof bridge) { bridge = api; },
      },
      ipcRenderer: {
        on: events.on.bind(events),
        removeListener: events.removeListener.bind(events),
        invoke: async (...args: unknown[]) => { invocations.push(args); return true; },
      },
    }),
  });
  assert.ok(bridge);

  const notification = { title: "TwinkleBot", body: "Activity", sessionId: '["account","conversation"]' };
  assert.equal(await bridge.showActivityNotification(notification), true);
  assert.deepEqual(invocations, [["twinklebot:show-activity-notification", notification]]);

  const clicked: string[] = [];
  events.emit("twinklebot:activity-notification-clicked", {}, notification.sessionId);
  const unsubscribe = bridge.onActivityNotificationClicked((sessionId) => clicked.push(sessionId));
  assert.deepEqual(clicked, [notification.sessionId]);

  events.emit("twinklebot:activity-notification-clicked", {}, "other-conversation");
  unsubscribe();
  events.emit("twinklebot:activity-notification-clicked", {}, "after-unsubscribe");
  assert.deepEqual(clicked, [notification.sessionId, "other-conversation"]);
});
