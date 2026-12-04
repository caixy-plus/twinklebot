import { isLoopbackAddress } from "../../lib/device-auth.js";
import { createMobileAutomationAdb } from "../../lib/mobile-automation-adb.js";
import { parseJsonBody, sendJson } from "../http-utils.js";
import type { RouteHandler } from "../context.js";

const adb = createMobileAutomationAdb();
const hosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
const fields = ["usbId", "pairingAddress", "code", "connectAddress"] as const;
const publicErrors = new Set([
  "manual-pairing-required", "invalid-pairing", "adb-unavailable", "device-unavailable",
  "pairing-failed", "wireless-unverified", "pairing-busy", "adb-failed",
]);

export const handleMobileAutomationRoutes: RouteHandler = async (req, res, url, pathname, method, ctx) => {
  const list = method === "GET" && pathname === "/api/mobile-automation/devices";
  const pair = method === "POST" && pathname === "/api/mobile-automation/pair";
  if (!list && !pair) return false;

  const origin = req.headers.origin;
  if (!isLoopbackAddress(req.socket.remoteAddress) || !hosts.has(url.hostname) ||
      Reflect.get(req, "__twinkleRelayIngress") || ctx.runtimeState.deployEnv === "cloud" ||
      (origin ? origin !== url.origin : pair)) {
    return sendJson(res, 403, { error: "local-only" });
  }
  if (!ctx.getInstalledSkills().includes("mobile-mcp")) {
    return sendJson(res, 403, { error: "mobile-mcp-disabled" });
  }
  res.setHeader("Cache-Control", "no-store");
  try {
    if (list) return sendJson(res, 200, { devices: await adb.listDevices() });
    if (!req.headers["content-type"]?.startsWith("application/json")) {
      return sendJson(res, 415, { error: "invalid-pairing" });
    }
    let body: Record<string, unknown>;
    try {
      body = await parseJsonBody(req, 2048);
    } catch {
      return sendJson(res, 400, { error: "invalid-pairing" });
    }
    if (!body || typeof body !== "object" ||
        fields.some((field) => body[field] !== undefined &&
          (typeof body[field] !== "string" || body[field].length > 160))) {
      return sendJson(res, 400, { error: "invalid-pairing" });
    }
    return sendJson(res, 200, await adb.pair({
      usbId: body.usbId as string | undefined,
      pairingAddress: body.pairingAddress as string | undefined,
      code: body.code as string | undefined,
      connectAddress: body.connectAddress as string | undefined,
    }));
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err && typeof err.code === "string" &&
      publicErrors.has(err.code) ? err.code : "adb-failed";
    return sendJson(res, 409, { error: code });
  }
};
