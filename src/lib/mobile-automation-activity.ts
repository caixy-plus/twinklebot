import { randomUUID } from "node:crypto";

export type MobileAutomationPlatform = "android" | "ios";

export interface MobileAutomationActivityPayload {
  statusId: string;
  title: string;
  body: string;
  phase: "running" | "end";
}

export function readMobileMcpDevices(result: unknown): Map<string, MobileAutomationPlatform> {
  const devices = new Map<string, MobileAutomationPlatform>();
  if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true) return devices;
  const output = result as { text?: string; structuredContent?: { devices?: unknown } };
  let items = output.structuredContent?.devices;
  if (!Array.isArray(items) && typeof output.text === "string") {
    try {
      items = JSON.parse(output.text)?.devices;
    } catch {
      return devices;
    }
  }
  if (!Array.isArray(items)) return devices;
  for (const item of items.slice(0, 100)) {
    if (item && typeof item.id === "string" && item.id.length <= 160 && item.id &&
        item.state !== "offline" && (item.platform === "android" || item.platform === "ios")) {
      devices.set(item.id, item.platform);
    }
  }
  return devices;
}

export function createMobileAutomationActivity({
  fallback,
  send,
}: {
  fallback: string;
  send: (device: string, platform: MobileAutomationPlatform, payload: MobileAutomationActivityPayload) => Promise<void>;
}) {
  type Target = {
    device: string;
    statusId: string;
    platform: MobileAutomationPlatform;
    body: string;
    pending: string | null;
    task: Promise<void> | null;
  };
  const targets = new Map<string, Target>();
  let finished = false;
  let finishTask: Promise<void> | undefined;

  async function deliver(target: Target, phase: MobileAutomationActivityPayload["phase"], body: string) {
    try {
      await send(target.device, target.platform, {
        statusId: target.statusId, title: "TwinkleBot", body, phase,
      });
    } catch {
      // Phone status display must never interrupt the actual tool call.
    }
  }

  function queue(target: Target, body: string) {
    if (body === target.pending) return;
    if (body === target.body) {
      target.pending = null;
      return;
    }
    target.pending = body;
    if (target.task) return;
    target.task = (async () => {
      while (target.pending !== null) {
        const next = target.pending;
        target.pending = null;
        target.body = next;
        await deliver(target, "running", next);
      }
      target.task = null;
    })();
  }

  return {
    start(device: string, platform: MobileAutomationPlatform, initialBody = fallback) {
      if (finished || targets.has(device) || targets.size >= 4) return;
      const target = { device, platform, statusId: randomUUID(), body: "", pending: null, task: null };
      targets.set(device, target);
      queue(target, initialBody);
    },
    update(summary: unknown) {
      if (finished || typeof summary !== "string") return;
      const clean = Array.from(summary.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim())
        .slice(0, 120).join("");
      if (!clean) return;
      for (const target of targets.values()) queue(target, clean);
    },
    finish() {
      if (finishTask) return finishTask;
      finished = true;
      finishTask = Promise.all([...targets.values()].map(async (target) => {
        await target.task;
        await deliver(target, "end", "");
      })).then(() => {});
      return finishTask;
    },
  };
}
