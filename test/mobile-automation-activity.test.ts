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
