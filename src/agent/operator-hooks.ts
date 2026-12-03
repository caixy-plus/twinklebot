// Operator-supplied subset of https://code.claude.com/docs/en/hooks
import fs from "node:fs";
import path from "node:path";

const MAX_SETTINGS_BYTES = 16 * 1024;

type HookEvent = "PreToolUse" | "PostToolUse" | "PostToolUseFailure";
interface HttpHook {
  event: HookEvent;
  matcher: RegExp;
  url: URL;
  timeoutMs: number;
}

function checkKeys(value: unknown, allowed: string[]): asserts value is Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) {
    throw new Error("Unsupported fields in TWINKLEBOT_HOOK_SETTINGS");
  }
}

function toolMatcher(value: unknown): RegExp {
  if (value === undefined || value === "" || value === "*" || value === ".*") return /^/;
  // Literal names, prefix.* and alternation. Avoid evaluating unrestricted JS regexes.
  if (typeof value !== "string" || value.length > 256 ||
      !value.split("|").every(name => /^[A-Za-z0-9_-]+(?:\.\*)?$/.test(name))) {
    throw new Error("Unsupported tool matcher in TWINKLEBOT_HOOK_SETTINGS");
  }
  return new RegExp(`^(?:${value})$`);
}

export function parseOperatorHooks(raw?: string): HttpHook[] {
  if (!raw?.trim()) return [];
  if (Buffer.byteLength(raw, "utf8") > MAX_SETTINGS_BYTES) throw new Error("TWINKLEBOT_HOOK_SETTINGS exceeds 16 KiB");
  let settings: unknown;
  try { settings = JSON.parse(raw); } catch { throw new Error("Invalid JSON in TWINKLEBOT_HOOK_SETTINGS"); }
  checkKeys(settings, ["hooks"]);
  const events: HookEvent[] = ["PreToolUse", "PostToolUse", "PostToolUseFailure"];
  checkKeys(settings.hooks, events);
  const result: HttpHook[] = [];
  for (const event of events) {
    const groups = settings.hooks[event] ?? [];
    if (!Array.isArray(groups)) throw new Error(`Expected ${event} hook groups`);
    for (const group of groups) {
      checkKeys(group, ["matcher", "hooks"]);
      const matcher = toolMatcher(group.matcher);
      if (!Array.isArray(group.hooks)) throw new Error("Expected an array of hook handlers");
      for (const handler of group.hooks) {
        checkKeys(handler, ["type", "url", "timeout"]);
        if (handler.type !== "http" || typeof handler.url !== "string" || !URL.canParse(handler.url)) {
          throw new Error("Tool hooks require an HTTP handler");
        }
        const url = new URL(handler.url);
        if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
            !url.port || url.username || url.password || url.search || url.hash) {
          throw new Error("Hook URL must be loopback HTTP with an explicit port and no credentials, query or fragment");
        }
        const timeout = handler.timeout ?? 2;
        if (!Number.isFinite(timeout) || timeout < 0.05 || timeout > 5) {
          throw new Error("Hook timeout must be 0.05 to 5 seconds");
        }
        result.push({ event, matcher, url, timeoutMs: Math.ceil(timeout * 1000) });
        if (result.length > 16) throw new Error("At most 16 hook handlers are supported");
      }
    }
  }
  return result;
}

export function loadOperatorHooks(env: NodeJS.ProcessEnv, writeRoots: string[]): HttpHook[] {
  const file = env.TWINKLEBOT_HOOK_SETTINGS_FILE;
  if (!file) return parseOperatorHooks(env.TWINKLEBOT_HOOK_SETTINGS);
  if (env.TWINKLEBOT_HOOK_SETTINGS?.trim() || !path.isAbsolute(file)) {
    throw new Error("Set a single absolute TWINKLEBOT_HOOK_SETTINGS_FILE or inline TWINKLEBOT_HOOK_SETTINGS");
  }
  const realFile = fs.realpathSync(file);
  for (const root of writeRoots) {
    const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
    const relative = path.relative(realRoot, realFile);
    if (!relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))) {
      throw new Error("Hook settings must be outside Bot workspaces, write roots and runtime data");
    }
  }
  const original = fs.lstatSync(file);
  if (!original.isFile() || original.nlink !== 1 || original.size > MAX_SETTINGS_BYTES) {
    throw new Error("Hook settings must be a regular file without links of at most 16 KiB");
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== original.dev || stat.ino !== original.ino || stat.nlink !== 1) {
      throw new Error("Hook settings file changed while opening");
    }
    const bytes = Buffer.alloc(MAX_SETTINGS_BYTES + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = fs.readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) break;
      used += n;
    }
    if (!used || used > MAX_SETTINGS_BYTES || !bytes.toString("utf8", 0, used).trim()) {
      throw new Error("Hook settings file must contain a JSON document of at most 16 KiB");
    }
    return parseOperatorHooks(bytes.toString("utf8", 0, used));
  } finally {
    fs.closeSync(fd);
  }
}

async function readHookResponse(response: Response): Promise<Record<string, any>> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (!response.ok) throw new Error("HTTP hook request failed");
    return {};
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > 8192) throw new Error("HTTP hook response exceeds 8 KiB");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}

export async function dispatchOperatorHooks(
  hooks: HttpHook[], event: HookEvent, toolName: string, sessionId: string, signal: AbortSignal
): Promise<{ deny?: string; context?: string }> {
  const context: string[] = [];
  for (const hook of hooks) {
    if (event !== hook.event || !hook.matcher.test(toolName)) continue;
    try {
      const response = await fetch(hook.url, {
        method: "POST", redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(hook.timeoutMs)]),
        headers: { "Content-Type": "application/json" },
        // Hook servers receive no user text, paths, command lines, credentials or tool output.
        body: JSON.stringify({ hook_event_name: event, session_id: sessionId, tool_name: toolName, tool_input: {} }),
      });
      const data = await readHookResponse(response);
      checkKeys(data, ["hookSpecificOutput"]);
      const output = data.hookSpecificOutput;
      if (output === undefined) continue;
      checkKeys(output, event === "PreToolUse"
        ? ["hookEventName", "permissionDecision", "permissionDecisionReason"]
        : ["hookEventName", "additionalContext"]);
      if (output.hookEventName !== event) throw new Error("Hook response event mismatch");
      if (event === "PreToolUse" && output.permissionDecision !== "deny") {
        throw new Error("Use explicit denial or return an empty object for PreToolUse");
      }
      if (event === "PreToolUse") {
        const reason = typeof output.permissionDecisionReason === "string" && output.permissionDecisionReason.trim();
        return { deny: reason ? reason.slice(0, 512) : "Tool denied by operator hook" };
      }
      if (typeof output.additionalContext === "string") {
        context.push(output.additionalContext.trim().slice(0, 512));
      }
    } catch {
      if (signal.aborted) return {};
      if (event === "PreToolUse") return { deny: "Operator PreToolUse hook failed; tool was not executed." };
      context.push(`Operator ${event} hook failed after tool execution.`);
    }
  }
  return context.length ? { context: context.join("\n").slice(0, 1536) } : {};
}
