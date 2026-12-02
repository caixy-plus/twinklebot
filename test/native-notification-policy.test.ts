import assert from "node:assert/strict";
import test from "node:test";
import {
  createNativeNotificationNavigator,
  getNativeNotificationActivity,
  parseNativeNotificationTarget,
} from "../src/shared/native-notification-policy.js";

test("native notifications recognize completed replies and pending user actions", () => {
  assert.deepEqual(getNativeNotificationActivity({
    type: "answer",
    text: "Reply content",
    seq: 12,
    at: "2026-12-01T10:00:00Z",
  }), { kind: "reply", eventKey: '["reply",12,"2026-12-01T10:00:00Z"]' });

  for (const type of [
    "approval_request", "confirmation_required", "choice_request", "draft_request", "credential_request",
  ]) {
    assert.equal(getNativeNotificationActivity({ type, callId: "call-1" })?.kind, "action");
  }

  for (const event of [
    { type: "answer", text: "Progress", interim: true, seq: 13 },
    { type: "answer", text: " ", seq: 13 },
    { type: "done", text: "Already delivered", seq: 13 },
    { type: "approval_reminder", callId: "call-1" },
    { type: "credential_resolved", callId: "call-1" },
    { type: "choice_request" },
  ]) {
    assert.equal(getNativeNotificationActivity(event), null);
  }
});

test("a provider's reused call ID does not hide a separate persisted action", () => {
  const first = {
    type: "approval_request",
    callId: "call_1",
    seq: 20,
    at: "2026-12-01T10:00:00Z",
  };
  const next = { ...first, seq: 21 };
  const afterSessionClear = { ...first, at: "2026-12-01T10:01:00Z" };
  const initial = getNativeNotificationActivity(first);
  assert.ok(initial);
  assert.equal(getNativeNotificationActivity({ ...first })?.eventKey, initial.eventKey);
  assert.notEqual(getNativeNotificationActivity(next)?.eventKey, initial.eventKey);
  assert.notEqual(getNativeNotificationActivity(afterSessionClear)?.eventKey, initial.eventKey);
});

test("actions without a saved sequence use both action type and call ID", () => {
  const pending = { type: "approval_request", callId: "call_1" };
  const first = getNativeNotificationActivity(pending);
  assert.ok(first);
  assert.equal(getNativeNotificationActivity({ ...pending })?.eventKey, first.eventKey);
  assert.notEqual(getNativeNotificationActivity({
    ...pending, type: "choice_request",
  })?.eventKey, first.eventKey);
});

test("notification routes require a bounded account and session pair", () => {
  assert.deepEqual(parseNativeNotificationTarget('["local","bot-1"]'), {
    accountId: "local",
    sessionId: "bot-1",
  });
  for (const route of ['["local",1]', '["local",""]', '[" ", "bot-1"]', "bot-1", '[1, "bot-1"]',
    '["local","bot-1","extra"]', JSON.stringify(["local", "x".repeat(512)])]) {
    assert.equal(parseNativeNotificationTarget(route), null);
  }
});

test("notification taps switch to the configured account before opening its session", async () => {
  let workspace = {
    accountIds: ["local", "cloud"],
    activeAccountId: "local",
    sessionIds: ["shared-id"],
  };
  const switched: string[] = [];
  const opened: string[] = [];
  const navigate = createNativeNotificationNavigator(
    () => workspace,
    async (accountId) => {
      switched.push(accountId);
      workspace = { ...workspace, activeAccountId: accountId, sessionIds: ["shared-id"] };
    },
    (sessionId) => opened.push(workspace.activeAccountId + "/" + sessionId),
  );

  await navigate('["removed","shared-id"]');
  await navigate('["cloud","shared-id"]');
  await navigate('["cloud","removed-session"]');

  assert.deepEqual(switched, ["cloud"]);
  assert.deepEqual(opened, ["cloud/shared-id"]);
});

test("notification taps never open a session from a failed switch or an offline account", async () => {
  let workspace = {
    accountIds: ["local", "cloud"],
    activeAccountId: "local",
    sessionIds: ["shared-id"],
  };
  const opened: string[] = [];
  const navigate = createNativeNotificationNavigator(
    () => workspace,
    async () => {},
    (sessionId) => opened.push(sessionId),
  );

  await navigate('["cloud","shared-id"]');
  workspace = { ...workspace, activeAccountId: "cloud", sessionIds: [] };
  await navigate('["cloud","shared-id"]');
  assert.deepEqual(opened, []);
});

test("a newer notification tap supersedes the chat selection of an in-flight switch", async () => {
  let workspace = {
    accountIds: ["local", "cloud"],
    activeAccountId: "local",
    sessionIds: ["bot"],
  };
  let finishCloudSwitch!: () => void;
  let markCloudSwitchStarted!: () => void;
  const cloudSwitch = new Promise<void>((resolve) => { finishCloudSwitch = resolve; });
  const cloudSwitchStarted = new Promise<void>((resolve) => { markCloudSwitchStarted = resolve; });
  const opened: string[] = [];
  const navigate = createNativeNotificationNavigator(
    () => workspace,
    async (accountId) => {
      if (accountId === "cloud") {
        markCloudSwitchStarted();
        await cloudSwitch;
      }
      workspace = { ...workspace, activeAccountId: accountId };
    },
    (sessionId) => opened.push(workspace.activeAccountId + "/" + sessionId),
  );

  const firstTap = navigate('["cloud","bot"]');
  await cloudSwitchStarted;
  const secondTap = navigate('["local","bot"]');
  finishCloudSwitch();
  await Promise.all([firstTap, secondTap]);

  assert.deepEqual(opened, ["local/bot"]);
});
