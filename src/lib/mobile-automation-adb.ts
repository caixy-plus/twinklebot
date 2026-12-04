import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { accessSync, constants } from "node:fs";
import { createConnection, isIPv4 } from "node:net";
import os from "node:os";
import path from "node:path";
import { buildScrubbedEnv } from "./mcp-client.js";

type AdbErrorCode = "adb-unavailable" | "adb-failed" | "device-unavailable" | "manual-pairing-required" |
  "invalid-pairing" | "pairing-failed" | "wireless-unverified" | "pairing-busy";

export class MobileAutomationAdbError extends Error {
  constructor(readonly code: AdbErrorCode) {
    super(code);
    this.name = "MobileAutomationAdbError";
  }
}

export interface MobileAutomationDevice {
  id: string;
  model: string;
  transport: "usb" | "wireless" | "emulator";
  state: string;
}

export interface MobileAutomationActivityPayload {
  statusId: string;
  title: string;
  body: string;
  phase: "running" | "end";
}

interface MobilePairOptions {
  usbId?: string;
  pairingAddress?: string;
  code?: string;
  connectAddress?: string;
}

interface Endpoint { host: string; port: number }

export type RunMobileAdb = (args: string[], input?: string) => Promise<string>;

const adbEnvironment = () => {
  const home = os.homedir();
  const platformRoot = process.platform === "darwin" ? path.join(home, "Library", "Android", "sdk")
    : process.platform === "win32" ? path.join(process.env.LOCALAPPDATA || home, "Android", "Sdk")
    : path.join(home, "Android", "Sdk");
  const env = buildScrubbedEnv();
  const sdkRoots = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, platformRoot];
  const sdkDirs = sdkRoots.filter((root): root is string => Boolean(root))
    .map((root) => path.join(root, "platform-tools"));
  const binary = process.platform === "win32" ? "adb.exe" : "adb";
  const directories = [...(env.PATH || "").split(path.delimiter), ...sdkDirs];
  for (const dir of directories) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, binary);
    try { accessSync(candidate, constants.X_OK); return { binary: candidate, env }; } catch { /* continue PATH lookup */ }
  }
  return { binary, env };
};

const runAdb: RunMobileAdb = (args, input) => new Promise((resolve, reject) => {
  const { binary, env } = adbEnvironment();
  const child = execFile(binary, args, {
    env,
    encoding: "utf8",
    timeout: 12_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  }, (error, stdout) => {
    if (error) reject(new MobileAutomationAdbError(error.code === "ENOENT" ? "adb-unavailable" : "adb-failed"));
    else resolve(stdout);
  });
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);
});

function parseEndpoint(address: string): Endpoint | undefined {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(address);
  if (!match || !isIPv4(match[1])) return;
  const port = Number(match[2]);
  if (port < 1024 || port > 65535) return;
  return { host: match[1], port };
}

const formatEndpoint = ({ host, port }: Endpoint) => `${host}:${port}`;
const ipv4Int = (address: string) => address.split(".").reduce((value, octet) => (value << 8) | Number(octet), 0);

function isLocalAddress(host: string): boolean {
  const [a, b] = host.split(".").map(Number);
  if (!(a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 169 && b === 254)) return false;
  const target = ipv4Int(host);
  return Object.values(os.networkInterfaces()).flat().some((info) => {
    if (!info || info.family !== "IPv4" || info.internal || !isIPv4(info.netmask)) return false;
    const mask = ipv4Int(info.netmask);
    return mask !== 0 && (target & mask) === (ipv4Int(info.address) & mask);
  });
}

// Android's TLS listener answers the initial ADB greeting with STLS. Legacy
// listeners answer with AUTH/CNXN and are never used for wireless pairing here.
export function isAdbTlsEndpoint({ host, port }: Endpoint): Promise<boolean> {
  return new Promise((resolve) => {
    const banner = Buffer.from("host::\0");
    const header = Buffer.alloc(24);
    header.write("CNXN");
    header.writeUInt32LE(0x01000001, 4);
    header.writeUInt32LE(4096, 8);
    header.writeUInt32LE(banner.length, 12);
    header.writeUInt32LE(banner.reduce((sum, byte) => sum + byte, 0), 16);
    header.writeUInt32LE((~header.readUInt32LE(0)) >>> 0, 20);

    const socket = createConnection({ host, port });
    const response = Buffer.alloc(24);
    let received = 0;
    const timeout = setTimeout(() => finish(false), 2000);
    const finish = (ok: boolean) => { clearTimeout(timeout); socket.destroy(); resolve(ok); };
    socket.on("error", () => finish(false));
    socket.on("end", () => finish(false));
    socket.once("connect", () => socket.write(Buffer.concat([header, banner])));
    socket.on("data", (chunk) => {
      if (typeof chunk === "string") { finish(false); return; }
      received += chunk.copy(response, received, 0, Math.min(chunk.length, 24 - received));
      if (received < 24) return;
      const magic = (~response.readUInt32LE(0)) >>> 0;
      finish(response.toString("ascii", 0, 4) === "STLS" && response.readUInt32LE(20) === magic);
    });
  });
}

const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:[\]%-]{0,254}$/;
const MDNS_DEVICE_ID = /\._adb-tls-connect\._tcp\.?$/;

async function resolveBonjourAdbAlias(id: string): Promise<Endpoint | undefined> {
  if (process.platform !== "darwin" || !MDNS_DEVICE_ID.test(id)) return;
  const instance = id.replace(MDNS_DEVICE_ID, "");
  const output = await new Promise<string>((resolve) => {
    execFile("dns-sd", ["-L", instance, "_adb-tls-connect._tcp", "local."], {
      env: buildScrubbedEnv(), timeout: 1200, maxBuffer: 16 * 1024, encoding: "utf8",
    }, (_error, stdout) => resolve(stdout));
  });
  const targets = new Set(Array.from(output.matchAll(/can be reached at ([A-Za-z0-9_.-]+\.local\.?):(\d+)\b/gi),
    ([, host, port]) => `${host.toLowerCase().replace(/\.$/, "")}:${port}`));
  if (targets.size !== 1) return;
  const [hostname, port] = [...targets][0].split(":");
  const addresses = new Set((await lookup(`${hostname}.`, { all: true, family: 4 }).catch(() => []))
    .map(({ address }) => address));
  if (addresses.size === 1) return parseEndpoint(`${[...addresses][0]}:${port}`);
}

function parseDevices(output: string): MobileAutomationDevice[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const parts = line.trim().split(/\s+/);
    const [id, state] = parts;
    if (!DEVICE_ID.test(id) || !state || line.startsWith("List of")) return [];
    const model = parts.find((part) => part.startsWith("model:"))?.slice(6).replaceAll("_", " ") || "Android";
    const transport = id.startsWith("emulator-") ? "emulator"
      : id.includes(":") || MDNS_DEVICE_ID.test(id) ? "wireless" : "usb";
    return [{ id, model, transport, state }];
  });
}

const SETTING_TITLES = {
  developers: /^(?:Developer options|开发者选项)$/i,
  wireless: /^(?:Wireless debugging|无线调试)$/i,
  pair: /^(?:Pair device with pairing code|输入配对码配对设备|使用配对码配对设备)$/i,
  pairingCode: /^(?:Wi[‑-]Fi pairing code|Wi[‑-]Fi 配对码|配对码)$/i,
};

function readSettingsNodes(xml: string) {
  return [...xml.matchAll(/<node\s+([^<>]+)>/g)].flatMap((match) => {
    const attributes = Object.fromEntries([...match[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, value]));
    return attributes.package === "com.android.settings" ? [attributes] : [];
  });
}

function bounds(value = ""): number[] {
  return /^\[\d+,\d+\]\[\d+,\d+\]$/.test(value) ? value.match(/\d+/g)!.map(Number) : [];
}

export function createMobileAutomationAdb(options: {
  run?: RunMobileAdb;
  isLocalAddress?: (host: string) => boolean;
  verifyTls?: (endpoint: Endpoint) => Promise<boolean>;
  resolveMdnsAlias?: (id: string) => Promise<Endpoint | undefined>;
} = {}) {
  const run = options.run || runAdb;
  const local = options.isLocalAddress || isLocalAddress;
  const verifyTls = options.verifyTls || isAdbTlsEndpoint;
  const resolveMdnsAlias = options.resolveMdnsAlias || resolveBonjourAdbAlias;
  const onDevice = (id: string, ...args: string[]) => run(["-s", id, ...args]);
  const shell = (id: string, ...args: string[]) => onDevice(id, "shell", ...args);
  const listRawDevices = async () => parseDevices(await run(["devices", "-l"]));
  const readWifiIp = async (id: string) => (await shell(id, "ip", "-4", "addr", "show", "wlan0"))
    .match(/\binet\s+(\d+(?:\.\d+){3})\//)?.[1];
  let pairing = false;

  const fallbackEndpoints = new Map<string, Endpoint>();
  const discover = async (hostOrId: string, allowBonjour = false): Promise<Endpoint | undefined> => {
    const output = await run(["mdns", "services"]).catch(() => "");
    const endpoints = new Map<string, Endpoint>();
    for (const row of output.split(/\r?\n/)) {
      const [name, rawService, address] = row.trim().split(/\s+/);
      const service = rawService?.replace(/\.$/, "");
      if (service !== "_adb-tls-connect._tcp" || !address) continue;
      const endpoint = parseEndpoint(address);
      if (endpoint && (endpoint.host === hostOrId || `${name}.${service}` === hostOrId.replace(/\.$/, ""))) {
        endpoints.set(formatEndpoint(endpoint), endpoint);
      }
    }
    if (endpoints.size === 1) return endpoints.values().next().value;
    if (endpoints.size === 0 && allowBonjour && MDNS_DEVICE_ID.test(hostOrId)) {
      // ADB may retain its connected transport after the local discovery cache expires.
      return fallbackEndpoints.get(hostOrId) || await resolveMdnsAlias(hostOrId);
    }
  };

  async function listDevices() {
    const devices = await listRawDevices();
    const direct = devices.filter((entry) => entry.state === "device")
      .map((entry) => parseEndpoint(entry.id)).filter((endpoint) => endpoint && local(endpoint.host));
    if (!direct.length) return devices;

    const aliases = devices.filter((entry) => entry.state === "device" && MDNS_DEVICE_ID.test(entry.id));
    const duplicates = await Promise.all(aliases.map(async ({ id }) => {
      const advertised = await discover(id);
      const wifiIp = advertised?.host ?? await readWifiIp(id).catch(() => undefined);
      const candidates = direct.filter((endpoint) => endpoint?.host === wifiIp &&
        (advertised === undefined || endpoint?.port === advertised.port));
      if (!candidates.length) return;
      const aliasSerial = (await shell(id, "getprop", "ro.serialno").catch(() => "")).trim();
      if (!aliasSerial || aliasSerial.toLowerCase() === "unknown") return;
      for (const endpoint of candidates) {
        if (endpoint && await verifyTls(endpoint) && aliasSerial ===
          (await shell(formatEndpoint(endpoint), "getprop", "ro.serialno").catch(() => "")).trim()) return id;
      }
    }));
    return devices.filter((entry) => !duplicates.includes(entry.id));
  }

  const readSettings = async (usbId: string) => {
    const file = `/data/local/tmp/twinklebot-adb-${randomUUID()}.xml`;
    // The temporary path is app-generated. No UI text or code enters shell args.
    return readSettingsNodes(await shell(usbId,
      `trap 'rm -f ${file}' EXIT HUP INT TERM; uiautomator dump ${file} >/dev/null 2>&1 && cat ${file}`));
  };

  const assistPairing = async (usbId: string, wifiIp: string) => {
    const manual = new MobileAutomationAdbError("manual-pairing-required");
    if ((await shell(usbId, "settings", "get", "global", "adb_wifi_enabled")).trim() !== "1") throw manual;
    await shell(usbId, "am", "start", "-W", "-a", "android.settings.APPLICATION_DEVELOPMENT_SETTINGS");

    const tap = async (node: Record<string, string>) => {
      const [left, top, right, bottom] = bounds(node.bounds);
      if (!(right > left && bottom > top)) throw manual;
      await shell(usbId, "input", "tap", `${Math.round((left + right) / 2)}`, `${Math.round((top + bottom) / 2)}`);
    };
    for (let index = 0; index < 3; index++) {
      const settings = await readSettings(usbId);
      if (!settings.some((node) => SETTING_TITLES.developers.test(node.text))) throw manual;
      const wireless = settings.find((node) => SETTING_TITLES.wireless.test(node.text));
      if (wireless) { await tap(wireless); break; }
      const scroller = settings.find((node) => node.scrollable === "true");
      const [left, top, right, bottom] = bounds(scroller?.bounds);
      if (index === 2 || !(right > left && bottom > top)) throw manual;
      const x = String(Math.round((left + right) / 2));
      const height = bottom - top;
      await shell(usbId, "input", "swipe", x, `${Math.round(top + height * 0.85)}`, x, `${Math.round(top + height * 0.3)}`, "350");
    }

    const wirelessSettings = await readSettings(usbId);
    if (!wirelessSettings.some((node) => SETTING_TITLES.wireless.test(node.text))) throw manual;
    const pairRow = wirelessSettings.find((node) => SETTING_TITLES.pair.test(node.text));
    const connectionAddresses = wirelessSettings.filter((node) => node["resource-id"] === "android:id/summary")
      .map((node) => parseEndpoint(node.text)).filter((endpoint) => endpoint?.host === wifiIp);
    if (!pairRow || connectionAddresses.length !== 1 || !connectionAddresses[0]) throw manual;
    await tap(pairRow);
    const dialog = await readSettings(usbId);
    const codeNode = dialog.find((node) => node["resource-id"] === "com.android.settings:id/pairing_code");
    const addressNode = dialog.find((node) => node["resource-id"] === "com.android.settings:id/ip_addr");
    const dedicatedDialog = dialog.some((node) => SETTING_TITLES.pairingCode.test(node.text));
    const codes = codeNode ? [codeNode.text] : dedicatedDialog ? dialog.map((node) => node.text).filter((value) => /^\d{6}$/.test(value)) : [];
    const pairAddresses = (addressNode ? [addressNode] : dedicatedDialog ? dialog : [])
      .map((node) => parseEndpoint(node.text))
      .filter((endpoint) => endpoint?.host === wifiIp && endpoint?.port !== connectionAddresses[0]?.port);
    if (codes.length !== 1 || !/^\d{6}$/.test(codes[0]) || pairAddresses.length !== 1 || !pairAddresses[0]) throw manual;
    return { pairing: pairAddresses[0], code: codes[0], connection: connectionAddresses[0] };
  };

  async function pair(input: MobilePairOptions) {
    if (pairing) throw new MobileAutomationAdbError("pairing-busy");
    pairing = true;
    try {
      const manual = input.pairingAddress !== undefined || input.code !== undefined || input.connectAddress !== undefined;
      let pairingEndpoint = input.pairingAddress ? parseEndpoint(input.pairingAddress.trim()) : undefined;
      let connection = input.connectAddress ? parseEndpoint(input.connectAddress.trim()) : undefined;
      let code = input.code?.trim();
      if (manual && (!pairingEndpoint || !local(pairingEndpoint.host) || !code || !/^\d{6}$/.test(code) ||
        (input.connectAddress && (!connection || connection.host !== pairingEndpoint.host || connection.port === pairingEndpoint.port)))) {
        throw new MobileAutomationAdbError("invalid-pairing");
      }

      const initial = await listRawDevices();
      const usb = input.usbId ? initial.find((device) => device.id === input.usbId && device.transport === "usb" && device.state === "device") : undefined;
      if (input.usbId && !usb) throw new MobileAutomationAdbError("device-unavailable");
      const usbSerial = usb ? (await shell(usb.id, "getprop", "ro.serialno")).trim() : "";
      const wifiIp = usb ? await readWifiIp(usb.id) : undefined;
      if (usb && (!wifiIp || !isIPv4(wifiIp) || !local(wifiIp) || !usbSerial)) throw new MobileAutomationAdbError("wireless-unverified");
      if (wifiIp && pairingEndpoint && pairingEndpoint.host !== wifiIp) throw new MobileAutomationAdbError("invalid-pairing");

      if (!manual && usb && wifiIp) {
        for (const device of initial) {
          const endpoint = parseEndpoint(device.id);
          if (device.state === "device" && endpoint?.host === wifiIp && await verifyTls(endpoint) &&
            (await onDevice(device.id, "get-state")).trim() === "device" &&
            (await shell(device.id, "getprop", "ro.serialno")).trim() === usbSerial) return { device, canUnplug: true };
        }
        const assist = await assistPairing(usb.id, wifiIp).catch(() => {
          throw new MobileAutomationAdbError("manual-pairing-required");
        });
        pairingEndpoint = assist.pairing;
        code = assist.code;
        connection = assist.connection;
      }
      if (!pairingEndpoint || !code) throw new MobileAutomationAdbError("manual-pairing-required");
      const paired = await run(["pair", formatEndpoint(pairingEndpoint)], `${code}\n`).catch(() => "");
      if (!/^.*Successfully paired to /m.test(paired)) throw new MobileAutomationAdbError("pairing-failed");

      connection ??= await discover(pairingEndpoint.host);
      if (!connection || connection.port === pairingEndpoint.port || !await verifyTls(connection)) {
        throw new MobileAutomationAdbError("wireless-unverified");
      }
      const id = formatEndpoint(connection);
      await run(["connect", id]);
      const device = (await listRawDevices()).find((entry) => entry.id === id && entry.state === "device" && entry.transport === "wireless");
      const serial = device ? (await shell(id, "getprop", "ro.serialno").catch(() => "")).trim() : "";
      if (!device || (await onDevice(id, "get-state").catch(() => "")).trim() !== "device" || !serial || (usb && serial !== usbSerial)) {
        if (!initial.some((entry) => entry.id === id)) await run(["disconnect", id]).catch(() => "");
        throw new MobileAutomationAdbError("wireless-unverified");
      }
      return { device, canUnplug: Boolean(usb) };
    } finally {
      pairing = false;
    }
  }

  async function sendActivity(deviceId: string, payload: MobileAutomationActivityPayload) {
    if (!DEVICE_ID.test(deviceId)) throw new MobileAutomationAdbError("device-unavailable");
    const devices = await listRawDevices();
    let device = devices.find((entry) => entry.id === deviceId);
    if (!device) {
      // Mobile MCP may report an AVD name instead of the emulator's ADB transport ID.
      const emulators = devices.filter((entry) => entry.transport === "emulator" && entry.state === "device");
      const names = await Promise.all(emulators.map(async (entry) => {
        const output = await onDevice(entry.id, "emu", "avd", "name").catch(() => "");
        return { entry, name: output.split(/\r?\n/, 1)[0].trim() };
      }));
      const matches = names.filter(({ name }) => name === deviceId);
      if (matches.length === 1) device = matches[0].entry;
    }
    if (!device || device.state !== "device") throw new MobileAutomationAdbError("device-unavailable");
    if (device.transport === "wireless") {
      const endpoint = parseEndpoint(device.id) || await discover(device.id, true);
      if (!endpoint || !local(endpoint.host) || !await verifyTls(endpoint)) {
        fallbackEndpoints.delete(device.id);
        throw new MobileAutomationAdbError("wireless-unverified");
      }
      if (MDNS_DEVICE_ID.test(device.id)) fallbackEndpoints.set(device.id, endpoint);
    }
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
    if (encoded.length > 4096) throw new MobileAutomationAdbError("adb-failed");
    const user = (await shell(device.id, "am", "get-current-user")).trim();
    if (!/^\d{1,10}$/.test(user)) throw new MobileAutomationAdbError("adb-failed");
    const result = await shell(device.id, "content", "call", "--user", user, "--uri", "content://com.twinklebot.mobile.automation",
      "--method", "activity", "--arg", encoded);
    if (/^Result: Bundle\[\{[^}]*\baccepted=true\b[^}]*\}\]/m.test(result)) return;
    // Compatibility for installed shells that predate the synchronous provider.
    await shell(device.id, "am", "broadcast", "--user", user, "-a", "com.twinklebot.mobile.MOBILE_AUTOMATION_ACTIVITY",
      "-n", "com.twinklebot.mobile/.MobileAutomationActivityReceiver", "--es", "payload", encoded);
  }

  return { listDevices, pair, sendActivity };
}
