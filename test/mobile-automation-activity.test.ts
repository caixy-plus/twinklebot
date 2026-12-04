import assert from "node:assert/strict";
import test from "node:test";
import { createMobileAutomationActivity, readMobileMcpDevices } from "../src/lib/mobile-automation-activity.js";

test("mobile activity mirrors public progress to a selected device and ends once", async () => {
  const messages: Array<{ device: string; phase: string; body: string }> = [];
  const activity = createMobileAutomationActivity({
    fallback: "Operating phone",
    async send(device, _platform, payload) {
      messages.push({ device, phase: payload.phase, body: payload.body });
    },
  });
  activity.update("Before discovery");
  activity.start("usb-device", "android");
  activity.update("Opened\u0000 settings");
  await activity.finish();
  activity.update("Late progress");
  await activity.finish();
  assert.deepEqual(messages, [
    { device: "usb-device", phase: "running", body: "Operating phone" },
    { device: "usb-device", phase: "running", body: "Opened settings" },
    { device: "usb-device", phase: "end", body: "" },
  ]);
});

test("device discovery accepts the installed Mobile MCP JSON result shape", () => {
  const result = { ok: true, text: JSON.stringify({ devices: [
    { id: "iphone-simulator", platform: "ios", state: "online" },
    { id: "phone-wifi", platform: "android", state: "online" },
    { id: "offline", platform: "android", state: "offline" },
  ] }) };
  assert.deepEqual([...readMobileMcpDevices(result)], [
    ["iphone-simulator", "ios"],
    ["phone-wifi", "android"],
  ]);
  assert.equal(readMobileMcpDevices({ ok: false, text: result.text }).size, 0);
});

test("the first phone activity displays the active task phrase when it is already available", async () => {
  const shown: string[] = [];
  const activity = createMobileAutomationActivity({
    fallback: "Operating phone",
    async send(_device, _platform, payload) {
      if (payload.phase === "running") shown.push(payload.body);
    },
  });
  activity.start("phone", "android", "核对画面");
  await activity.finish();
  assert.deepEqual(shown, ["核对画面"]);
});

test("returning to the current phone phrase discards a queued intermediate phrase", async () => {
  let release!: () => void;
  const initialSend = new Promise<void>((resolve) => { release = resolve; });
  const shown: string[] = [];
  const activity = createMobileAutomationActivity({
    fallback: "核对画面",
    async send(_device, _platform, payload) {
      if (payload.phase !== "running") return;
      shown.push(payload.body);
      await initialSend;
    },
  });
  activity.start("phone", "android");
  activity.update("检查结果");
  activity.update("核对画面");
  release();
  await activity.finish();
  assert.deepEqual(shown, ["核对画面"]);
});
