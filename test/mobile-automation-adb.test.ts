import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { createServer } from "node:net";
import test from "node:test";
import {
  createMobileAutomationAdb,
  isAdbTlsEndpoint,
  type RunMobileAdb,
} from "../src/lib/mobile-automation-adb.js";

const usbId = "phone-a";
const pairAddress = "192.168.14.30:43002";
const connectAddress = "192.168.14.30:43001";
const pairCode = String(randomInt(100000, 1000000));
const usbList = `List of devices attached\n${usbId} device usb:2-2 model:Test_Phone transport_id:14\n`;
const wifiLine = `${connectAddress} device model:Test_Phone transport_id:15\n`;
const aliasId = "adb-phone-a-service._adb-tls-connect._tcp";

function fakeAdb({ wrongSerial = false, tls = true, automatic = false, aliasSerial, advertiseAlias = true }: {
  wrongSerial?: boolean;
  tls?: boolean;
  automatic?: boolean;
  aliasSerial?: string;
  advertiseAlias?: boolean;
} = {}) {
  let connected = false;
  let screen = 0;
  const calls: { args: string[]; input?: string }[] = [];
  const run: RunMobileAdb = async (args, input) => {
    calls.push({ args, input });
    if (args[0] === "devices") {
      return usbList + (connected ? wifiLine + (aliasSerial ? `${aliasId} device model:Test_Phone transport_id:17\n` : "") : "");
    }
    if (args[0] === "mdns") return advertiseAlias ? `adb-phone-a-service _adb-tls-connect._tcp ${connectAddress}\n` : "";
    if (args[0] === "pair") return `Successfully paired to ${pairAddress}`;
    if (args[0] === "connect") {
      connected = true;
      return `connected to ${connectAddress}`;
    }
    const [, id, command, ...flags] = args;
    if (command === "get-state") return "device";
    if (command !== "shell") throw new Error("Unexpected command");
    if (flags.join(" ") === "getprop ro.serialno") {
      if (id === aliasId && aliasSerial) return aliasSerial;
      return wrongSerial && id !== usbId ? "phone-b" : usbId;
    }
    if (flags.join(" ") === "ip -4 addr show wlan0") return "    inet 192.168.14.30/24 scope global wlan0";
    if (flags.join(" ") === "settings get global adb_wifi_enabled") return "1";
    if (flags[0] === "am" && flags[1] === "start") return "Status: ok";
    if (flags[0] === "am" && flags[1] === "get-current-user") return "0\n";
    if (flags[0] === "input" && flags[1] === "tap") {
      screen++;
      return "";
    }
    if (flags[0].includes("uiautomator dump") && automatic) {
      const element = (text: string, id = "android:id/title") =>
        `<node package="com.android.settings" text="${text}" resource-id="${id}" bounds="[128,400][1000,500]" />`;
      const body = [
        element("开发者选项") + element("无线调试"),
        element("无线调试") + element(connectAddress, "android:id/summary") + element("输入配对码配对设备"),
        element(pairCode, "com.android.settings:id/pairing_code") + element(pairAddress, "com.android.settings:id/ip_addr"),
      ][screen];
      return `<hierarchy>${body}</hierarchy>`;
    }
    if (flags[0] === "am" && flags[1] === "broadcast") return "Broadcast completed: result=0";
    if (flags[0] === "content" && flags[1] === "call") return "";
    throw new Error(`Unexpected ADB command ${args.slice(0, 3).join(" ")}`);
  };
  const adb = createMobileAutomationAdb({
    run,
    isLocalAddress: (host) => host === "192.168.14.30",
    verifyTls: async ({ host, port }) => tls && `${host}:${port}` === connectAddress,
  });
  return { adb, calls };
}

test("pairing checks the wireless transport and the same physical device before suggesting unplug", async () => {
  const { adb, calls } = fakeAdb();
  const pair = await adb.pair({ usbId, pairingAddress: pairAddress, code: pairCode, connectAddress });
  assert.deepEqual(pair, {
    device: { id: connectAddress, state: "device", transport: "wireless", model: "Test Phone" },
    canUnplug: true,
  });
  const invocation = calls.find(({ args }) => args[0] === "pair");
  assert.deepEqual(invocation, { args: ["pair", pairAddress], input: `${pairCode}\n` });
  assert.ok(calls.some(({ args }) => args.join(" ") === `-s ${connectAddress} get-state`));
});

test("device listing merges a verified Wi-Fi alias without merging USB or a distinct same-model device", async () => {
  for (const aliasSerial of [usbId, "phone-b"]) {
    const { adb, calls } = fakeAdb({ aliasSerial });
    await adb.pair({ usbId, pairingAddress: pairAddress, code: pairCode, connectAddress });
    const devices = await adb.listDevices();
    assert.deepEqual(devices.map(({ id }) => id), aliasSerial === usbId ? [usbId, connectAddress] : [usbId, connectAddress, aliasId]);
    await adb.sendActivity(aliasId, { statusId: "turn-1", title: "TwinkleBot", body: "running", phase: "running" });
    assert.ok(calls.some(({ args }) => args[1] === aliasId && args.includes("broadcast")));
  }
  const { adb } = fakeAdb({ aliasSerial: usbId, advertiseAlias: false });
  await adb.pair({ usbId, pairingAddress: pairAddress, code: pairCode, connectAddress });
  assert.deepEqual((await adb.listDevices()).map(({ id }) => id), [usbId, connectAddress]);
});

test("wrong device identity and non-TLS connections cannot claim a wireless handoff", async () => {
  for (const fixture of [{ wrongSerial: true }, { tls: false }]) {
    const { adb } = fakeAdb(fixture);
    await assert.rejects(adb.pair({ usbId, pairingAddress: pairAddress, code: pairCode, connectAddress }), {
      code: "wireless-unverified",
    });
  }
});

test("rejects nonlocal endpoints and mismatching pairing addresses without invoking adb pair", async () => {
  const { adb, calls } = fakeAdb();
  await assert.rejects(adb.pair({ pairingAddress: "203.0.113.8:44000", code: pairCode }), { code: "invalid-pairing" });
  await assert.rejects(adb.pair({ pairingAddress: pairAddress, code: pairCode, connectAddress: pairAddress }), { code: "invalid-pairing" });
  assert.ok(!calls.some(({ args }) => args[0] === "pair"));
});

test("USB assistance reads the system dialog's separate pairing and connection ports", async () => {
  const { adb, calls } = fakeAdb({ automatic: true });
  assert.equal((await adb.pair({ usbId })).canUnplug, true);
  assert.deepEqual(calls.find(({ args }) => args[0] === "pair"), { args: ["pair", pairAddress], input: `${pairCode}\n` });
  assert.ok(calls.some(({ args }) => args[0] === "connect" && args[1] === connectAddress));
});

test("activity uses an explicit component on the authorized device with a shell-safe payload", async () => {
  const { adb, calls } = fakeAdb();
  const payload = { statusId: "turn-1", title: "TwinkleBot", body: '引号 " 与换行\n', phase: "running" as const };
  await assert.rejects(adb.sendActivity("unknown-device", payload), { code: "device-unavailable" });
  await adb.sendActivity(usbId, payload);
  const { args } = calls.find(({ args }) => args.includes("broadcast"))!;
  assert.deepEqual(args.slice(0, -1), [
    "-s", usbId, "shell", "am", "broadcast", "--user", "0", "-a", "com.twinklebot.mobile.MOBILE_AUTOMATION_ACTIVITY",
    "-n", "com.twinklebot.mobile/.MobileAutomationActivityReceiver", "--es", "payload",
  ]);
  assert.match(args.at(-1)!, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(JSON.parse(Buffer.from(args.at(-1)!, "base64url").toString()), payload);
});

test("an active Wi-Fi alias can resolve outside the ADB discovery cache without skipping TLS verification", async () => {
  const broadcasts: string[][] = [];
  let tls = true;
  const adb = createMobileAutomationAdb({
    run: async (args) => {
      if (args[0] === "devices") return `${aliasId} device model:Test_Phone\n`;
      if (args[0] === "mdns") return "List of discovered mdns services\n";
      if (args.includes("get-current-user")) return "0\n";
      if (args.includes("content")) return "";
      if (args.includes("broadcast")) { broadcasts.push(args); return "Broadcast completed: result=-1"; }
      throw new Error("Unexpected ADB command");
    },
    isLocalAddress: (host) => host === "192.168.14.30",
    resolveMdnsAlias: async (id: string) => id === aliasId ? { host: "192.168.14.30", port: 43001 } : undefined,
    verifyTls: async ({ host, port }) => tls && host === "192.168.14.30" && port === 43001,
  });
  const payload = { statusId: "turn-1", title: "TwinkleBot", body: "running", phase: "running" as const };
  await adb.sendActivity(aliasId, payload);
  assert.equal(broadcasts[0]?.[1], aliasId);
  tls = false;
  await assert.rejects(adb.sendActivity(aliasId, payload), { code: "wireless-unverified" });
  assert.equal(broadcasts.length, 1);
});

test("the current Android user acknowledges an activity without sending it to the owner or broadcasting it", async () => {
  const commands: string[][] = [];
  const adb = createMobileAutomationAdb({
    run: async (args) => {
      if (args[0] === "devices") return usbList;
      if (args.includes("get-current-user")) return "10\n";
      commands.push(args);
      if (args.includes("content")) return "Result: Bundle[{accepted=true}]\n";
      if (args.includes("broadcast")) return "Broadcast completed: result=-1";
      throw new Error("Unexpected ADB command");
    },
  });
  await adb.sendActivity(usbId, { statusId: "turn-1", title: "TwinkleBot", body: "running", phase: "running" });
  assert.deepEqual(commands.map((args) => args.slice(3, 7)), [["content", "call", "--user", "10"]]);
});

test("activity resolves an exact, unambiguous AVD name reported by Mobile MCP", async () => {
  const avdName = "twinklebot_automation_qa";
  const activity = { statusId: "turn-1", title: "TwinkleBot", body: "running", phase: "running" as const };
  const calls: string[][] = [];
  let secondName = `${avdName}_other`;
  const adb = createMobileAutomationAdb({
    run: async (args) => {
      calls.push(args);
      if (args[0] === "devices") return "List of devices attached\nemulator-5570 device\nemulator-5572 device\n";
      if (args[2] === "emu") return `${args[1] === "emulator-5570" ? avdName : secondName}\nOK\n`;
      if (args.includes("get-current-user")) return "0\n";
      if (args.includes("content")) return "";
      if (args.includes("broadcast")) return "Broadcast completed: result=0";
      throw new Error("Unexpected ADB call");
    },
  });
  await adb.sendActivity(avdName, activity);
  assert.deepEqual(calls.filter((args) => args.includes("broadcast")).map((args) => args[1]), ["emulator-5570"]);
  secondName = avdName;
  await assert.rejects(adb.sendActivity(avdName, activity), { code: "device-unavailable" });
  assert.equal(calls.filter((args) => args.includes("broadcast")).length, 1);
});

test("an ADB server advertising classic auth fails the TLS transport probe", async () => {
  for (const [command, expected] of [["STLS", true], ["AUTH", false]] as const) {
    const server = createServer((socket) => socket.once("data", () => {
      const header = Buffer.alloc(24);
      header.write(command);
      header.writeUInt32LE((~header.readUInt32LE(0)) >>> 0, 20);
      socket.end(header);
    }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      assert.equal(await isAdbTlsEndpoint({ host: "127.0.0.1", port: address.port }), expected);
    } finally {
      server.close();
    }
  }
});
