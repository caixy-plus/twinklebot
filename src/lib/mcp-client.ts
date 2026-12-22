import { spawn as nodeSpawn, type ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";

export const MCP_PROTOCOL_VERSION = "2024-11-05";

export interface McpServerConfig {
  type?: string;
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
  enabled?: boolean;
}

export interface McpDiscoveredToolSummary {
  name: string;
  fullName: string;
  description: string;
  params: string[];
  required: string[];
  readOnly: boolean;
}

export interface McpRuntimeProfile {
  serverId: string;
  serverInfo: { name?: string; version?: string } | null;
  capabilities: Record<string, any>;
  runtimeCapabilities: Record<string, any> | null;
  instructions: string;
  tools: McpDiscoveredToolSummary[];
}

export interface McpServerStatus {
  serverId: string;
  configured: boolean;
  command?: string;
  args?: string[];
  binaryExists: boolean;
  connected: boolean;
  unsupportedPlatform?: boolean;
  binaryUpgraded?: boolean;
  serverInfo?: { name?: string; version?: string } | null;
  capabilities?: Record<string, any>;
  runtimeCapabilities?: Record<string, any> | null;
  instructions?: string;
  toolCount?: number;
  tools?: string[];
  error?: string;
}

const KNOWN_READONLY_MCP_TOOLS = new Set([
  "list_apps",
  "list_windows",
  "get_window",
  "get_app_state",
  "get_window_state",
  "subscribe_system_state",
  "get_system_state",
  "unsubscribe_system_state",
  "observe",
  "service_info",
]);

const MUTATING_MCP_TOOL_WORDS_RE =
  /(?:^|_)(click|type|paste|press|key|scroll|drag|set|write|edit|delete|remove|drop|send|submit|pay|launch|open|activate|close|kill|quit|stop|run|exec|eval|js|perform|select|tap|focus|move|resize|clear|reset|toggle|create|update|install|uninstall)(?:$|_)/i;

export function inferMcpToolReadOnly(tool: any): boolean {
  if (tool?.annotations?.destructiveHint === true) return false;
  if (typeof tool?.annotations?.readOnlyHint === "boolean") {
    return tool.annotations.readOnlyHint;
  }
  const rawName = String(tool?.name || "").trim();
  if (!rawName) return false;
  if (KNOWN_READONLY_MCP_TOOLS.has(rawName)) return true;
  if (MUTATING_MCP_TOOL_WORDS_RE.test(rawName)) return false;
  return /^(list|get|read|inspect|describe|check|find|query|search)_/i.test(rawName);
}

function resolveBinaryPath(command: unknown): string {
  const cmd = String(command || "").trim();
  if (!cmd) return "";
  if (path.isAbsolute(cmd) || cmd.includes("/") || cmd.includes("\\")) {
    try {
      fs.accessSync(cmd, fs.constants.X_OK);
      return cmd;
    } catch {
      return "";
    }
  }
  const pathDirs = String(buildScrubbedEnv().PATH || "").split(path.delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    const candidate = path.join(dir, cmd);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue scanning PATH
    }
  }
  return "";
}

function computeBinaryFingerprint(command: unknown, args?: readonly unknown[]): string {
  const parts: string[] = [];
  const resolved = resolveBinaryPath(command);
  if (resolved) {
    try {
      const st = fs.statSync(resolved);
      parts.push(`${resolved}:${Math.trunc(st.mtimeMs)}:${st.size}`);
    } catch {
      parts.push(resolved);
    }
  }
  if (Array.isArray(args)) {
    const firstArg = typeof args[0] === "string" ? args[0].trim() : "";
    if (firstArg && !firstArg.startsWith("-")) {
      try {
        const st = fs.statSync(firstArg);
        if (st.isFile()) {
          parts.push(`arg0:${Math.trunc(st.mtimeMs)}:${st.size}`);
        }
      } catch {
        // ignore non-file argument
      }
    }
  }
  return parts.join("|");
}

export function isKimiCuSupportedPlatform(platform: string = process.platform): boolean {
  return platform === "darwin";
}

export function getDefaultMcpServers(
  platform: string = process.platform
): Readonly<Record<string, McpServerConfig>> {
  return Object.freeze({
    "mobile-mcp": { type: "stdio", command: "mcp-server-mobile", args: ["--stdio"] },
    anycu: Object.freeze({
      type: "stdio",
      command: "anycu",
      args: Object.freeze(["mcp"]),
    }),
    "kimi-cu": Object.freeze({
      type: "stdio",
      command: isKimiCuSupportedPlatform(platform)
        ? "/Applications/KimiCU.app/Contents/MacOS/kimi-cu"
        : "",
      args: Object.freeze(["mcp", "-s", "user"]),
    }),
  });
}

export const DEFAULT_MCP_SERVERS: Readonly<Record<string, McpServerConfig>> =
  getDefaultMcpServers(process.platform);

const SCRUBBED_ENV_KEYS = [
  "GEMINI_API_KEY",
  "VERTEX_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "MINIMAX_API_KEY",
  "CUSTOM_LLM_API_KEY",
  "TWINKLEBOT_CLOUD_TOKEN",
  "TWINKLEBOT_LOCAL_TOKEN",
  "TWINKLEBOT_EXECUTOR_TOKEN",
];

export function sanitizeServerKey(serverId: unknown): string {
  return String(serverId || "")
    .trim()
    .replace(/[^a-zA-Z0-9_]/g, "_");
}

export function toMcpFunctionName(serverId: string, toolName: string): string {
  return `mcp__${sanitizeServerKey(serverId)}__${String(toolName || "").trim()}`;
}

export function isMcpToolName(name: unknown): name is string {
  return typeof name === "string" && /^mcp__[a-zA-Z0-9_]+__.+$/.test(name);
}

export function parseMcpFunctionName(
  fnName: unknown,
  knownServerIds: string[] = Object.keys(DEFAULT_MCP_SERVERS)
): { serverId: string; toolName: string } | null {
  if (!isMcpToolName(fnName)) return null;
  const rest = fnName.slice("mcp__".length);
  for (const serverId of knownServerIds) {
    const prefix = `${sanitizeServerKey(serverId)}__`;
    if (rest.startsWith(prefix) && rest.length > prefix.length) {
      return {
        serverId,
        toolName: rest.slice(prefix.length),
      };
    }
  }
  const sepIdx = rest.indexOf("__");
  if (sepIdx <= 0 || sepIdx + 2 >= rest.length) return null;
  return {
    serverId: rest.slice(0, sepIdx),
    toolName: rest.slice(sepIdx + 2),
  };
}

const UNSAFE_SCHEMA_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_MCP_IMAGE_BASE64_CHARS = 32 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function collectJsonSchemaDefs(
  rawSchema: any,
  inheritedDefs: Record<string, any>
): Record<string, any> {
  const next: Record<string, any> = Object.create(null);
  if (inheritedDefs && typeof inheritedDefs === "object") {
    for (const [k, v] of Object.entries(inheritedDefs)) {
      if (UNSAFE_SCHEMA_KEYS.has(k)) continue;
      next[k] = v;
    }
  }
  for (const key of ["definitions", "$defs"] as const) {
    const map = rawSchema?.[key];
    if (map && typeof map === "object" && !Array.isArray(map)) {
      for (const [k, v] of Object.entries(map)) {
        if (UNSAFE_SCHEMA_KEYS.has(k)) continue;
        if (v && typeof v === "object" && !Array.isArray(v)) {
          next[k] = v;
        }
      }
    }
  }
  return next;
}

function mergeSanitizedProperty(existing: Record<string, any>, incoming: Record<string, any>): Record<string, any> {
  const merged = { ...existing };
  if (!merged.description && incoming.description) {
    merged.description = incoming.description;
  }
  if (
    merged.type === incoming.type &&
    Array.isArray(merged.enum) &&
    Array.isArray(incoming.enum)
  ) {
    merged.enum = [...new Set([...merged.enum, ...incoming.enum])];
  }
  return merged;
}

function sanitizeMcpSchemaNode(
  rawSchema: any,
  inheritedDefs: Record<string, any>,
  seenRefs: Set<string>
): Record<string, any> {
  if (!rawSchema || typeof rawSchema !== "object" || Array.isArray(rawSchema)) {
    return { type: "object", properties: {} };
  }

  const defs = collectJsonSchemaDefs(rawSchema, inheritedDefs);
  const outerDesc =
    typeof rawSchema.description === "string" && rawSchema.description.trim()
      ? rawSchema.description
      : undefined;

  if (typeof rawSchema.$ref === "string" && rawSchema.$ref.trim()) {
    const refStr = rawSchema.$ref.trim();
    const refMatch = refStr.match(/^#\/(?:\$defs|definitions)\/([^/]+)$/);
    let defName = "";
    if (refMatch) {
      try {
        defName = decodeURIComponent(refMatch[1])
          .replace(/~1/g, "/")
          .replace(/~0/g, "~");
      } catch {
        defName = "";
      }
    }
    if (
      !defName ||
      UNSAFE_SCHEMA_KEYS.has(defName) ||
      !Object.prototype.hasOwnProperty.call(defs, defName) ||
      seenRefs.has(refStr)
    ) {
      return {
        type: "object",
        ...(outerDesc ? { description: outerDesc } : {}),
        properties: {},
      };
    }
    const nextSeen = new Set(seenRefs);
    nextSeen.add(refStr);
    const resolved = sanitizeMcpSchemaNode(defs[defName], defs, nextSeen);
    return outerDesc ? { ...resolved, description: outerDesc } : resolved;
  }

  if (Array.isArray(rawSchema.allOf) && rawSchema.allOf.length > 0) {
    const branches = rawSchema.allOf
      .filter((v: any) => v && typeof v === "object" && !Array.isArray(v))
      .map((v: any) => sanitizeMcpSchemaNode(v, defs, seenRefs));
    const hasOuterProps =
      rawSchema.properties &&
      typeof rawSchema.properties === "object" &&
      !Array.isArray(rawSchema.properties);
    const allObjects =
      branches.length > 0 &&
      branches.every((b: Record<string, any>) => b.type === "object" || Boolean(b.properties));
    if (allObjects) {
      const mergedProps: Record<string, any> = {};
      if (hasOuterProps) {
        for (const [key, propSchema] of Object.entries(rawSchema.properties)) {
          if (UNSAFE_SCHEMA_KEYS.has(key) || !propSchema || typeof propSchema !== "object") continue;
          mergedProps[key] = sanitizeMcpSchemaNode(propSchema, defs, seenRefs);
        }
      }
      const reqKeys: string[] = Array.isArray(rawSchema.required)
        ? rawSchema.required.filter((k: unknown): k is string => typeof k === "string")
        : [];
      for (const b of branches) {
        for (const [key, propSchema] of Object.entries(b.properties || {})) {
          if (UNSAFE_SCHEMA_KEYS.has(key) || !propSchema || typeof propSchema !== "object") continue;
          mergedProps[key] = mergedProps[key]
            ? mergeSanitizedProperty(mergedProps[key], propSchema as Record<string, any>)
            : { ...(propSchema as Record<string, any>) };
        }
        if (Array.isArray(b.required)) {
          for (const k of b.required) {
            if (typeof k === "string") reqKeys.push(k);
          }
        }
      }
      const validRequired = [...new Set(reqKeys)].filter((k) =>
        Object.prototype.hasOwnProperty.call(mergedProps, k)
      );
      const outObj: Record<string, any> = {
        type: "object",
        ...(outerDesc ? { description: outerDesc } : {}),
        properties: mergedProps,
      };
      if (validRequired.length > 0) {
        outObj.required = validRequired;
      }
      return outObj;
    }
    if (branches.length === 1 && !hasOuterProps) {
      return outerDesc ? { ...branches[0], description: outerDesc } : branches[0];
    }
  }

  const rawVariants = Array.isArray(rawSchema.oneOf)
    ? rawSchema.oneOf
    : Array.isArray(rawSchema.anyOf)
      ? rawSchema.anyOf
      : null;

  if (rawVariants && rawVariants.length > 0) {
    const nonNullVariants = rawVariants.filter(
      (v: any) => v && typeof v === "object" && !Array.isArray(v) && v.type !== "null"
    );
    if (nonNullVariants.length === 0) {
      return {
        type: "string",
        ...(outerDesc ? { description: outerDesc } : {}),
      };
    }
    const branches = nonNullVariants.map((v: any) =>
      sanitizeMcpSchemaNode(v, defs, seenRefs)
    );
    const hasOuterProps =
      rawSchema.properties &&
      typeof rawSchema.properties === "object" &&
      !Array.isArray(rawSchema.properties);

    if (branches.length === 1 && !hasOuterProps) {
      return outerDesc ? { ...branches[0], description: outerDesc } : branches[0];
    }

    const allObjects = branches.every(
      (b: Record<string, any>) => b.type === "object" || Boolean(b.properties)
    );
    if (allObjects) {
      const mergedProps: Record<string, any> = {};
      if (hasOuterProps) {
        for (const [key, propSchema] of Object.entries(rawSchema.properties)) {
          if (UNSAFE_SCHEMA_KEYS.has(key) || !propSchema || typeof propSchema !== "object") continue;
          mergedProps[key] = sanitizeMcpSchemaNode(propSchema, defs, seenRefs);
        }
      }
      for (const b of branches) {
        for (const [key, propSchema] of Object.entries(b.properties || {})) {
          if (UNSAFE_SCHEMA_KEYS.has(key) || !propSchema || typeof propSchema !== "object") continue;
          mergedProps[key] = mergedProps[key]
            ? mergeSanitizedProperty(mergedProps[key], propSchema as Record<string, any>)
            : { ...(propSchema as Record<string, any>) };
        }
      }
      const firstBranchReq: string[] = Array.isArray(branches[0]?.required)
        ? branches[0].required
        : [];
      const commonBranchReq = firstBranchReq.filter((key) =>
        branches.every(
          (b: Record<string, any>) => Array.isArray(b.required) && b.required.includes(key)
        )
      );
      const outerReq: string[] = Array.isArray(rawSchema.required)
        ? rawSchema.required.filter((k: unknown): k is string => typeof k === "string")
        : [];
      const validRequired = [...new Set([...outerReq, ...commonBranchReq])].filter((k) =>
        Object.prototype.hasOwnProperty.call(mergedProps, k)
      );
      const outObj: Record<string, any> = {
        type: "object",
        ...(outerDesc ? { description: outerDesc } : {}),
        properties: mergedProps,
      };
      if (validRequired.length > 0) {
        outObj.required = validRequired;
      }
      return outObj;
    }

    const firstType = branches[0]?.type;
    if (
      firstType &&
      branches.every(
        (b: Record<string, any>) => b.type === firstType && Array.isArray(b.enum)
      )
    ) {
      return {
        type: firstType,
        ...(outerDesc ? { description: outerDesc } : {}),
        enum: [...new Set(branches.flatMap((b: Record<string, any>) => b.enum))],
      };
    }

    return outerDesc ? { ...branches[0], description: outerDesc } : branches[0];
  }

  const out: Record<string, any> = {};

  if (Array.isArray(rawSchema.type)) {
    const nonNull = rawSchema.type.find((t: unknown) => t !== "null") || "string";
    out.type = String(nonNull);
  } else if (typeof rawSchema.type === "string" && rawSchema.type) {
    out.type = rawSchema.type;
  } else if (rawSchema.properties && typeof rawSchema.properties === "object") {
    out.type = "object";
  } else if (rawSchema.const !== undefined && rawSchema.const !== null) {
    out.type =
      typeof rawSchema.const === "boolean"
        ? "boolean"
        : typeof rawSchema.const === "number"
          ? "number"
          : "string";
  }

  if (outerDesc) {
    out.description = outerDesc;
  }

  if (Array.isArray(rawSchema.enum) && rawSchema.enum.length > 0) {
    out.enum = [...rawSchema.enum];
  } else if (rawSchema.const !== undefined && rawSchema.const !== null) {
    out.enum = [rawSchema.const];
  }

  if (
    rawSchema.properties &&
    typeof rawSchema.properties === "object" &&
    !Array.isArray(rawSchema.properties)
  ) {
    const cleanProps: Record<string, any> = {};
    for (const [key, propSchema] of Object.entries(rawSchema.properties)) {
      if (UNSAFE_SCHEMA_KEYS.has(key) || !propSchema || typeof propSchema !== "object") continue;
      cleanProps[key] = sanitizeMcpSchemaNode(propSchema, defs, seenRefs);
    }
    out.properties = cleanProps;
  } else if (out.type === "object") {
    out.properties = {};
  }

  if (Array.isArray(rawSchema.required) && out.properties) {
    const validRequired = rawSchema.required.filter(
      (k: unknown) =>
        typeof k === "string" && Object.prototype.hasOwnProperty.call(out.properties, k)
    );
    if (validRequired.length > 0) {
      out.required = validRequired;
    }
  }

  if (out.type === "array") {
    out.items =
      rawSchema.items && typeof rawSchema.items === "object" && !Array.isArray(rawSchema.items)
        ? sanitizeMcpSchemaNode(rawSchema.items, defs, seenRefs)
        : { type: "string" };
  }

  if (!out.type) {
    out.type = "string";
  }

  return out;
}

export function sanitizeMcpSchemaForGemini(rawSchema: any): Record<string, any> {
  return sanitizeMcpSchemaNode(rawSchema, Object.create(null), new Set());
}

export function decodeMcpImageData(
  rawData: unknown,
  declaredMime?: unknown
): { buffer: Buffer; mimeType: string } | null {
  let str = String(rawData || "").trim();
  if (!str) return null;
  let dataUriMime = "";
  if (str.slice(0, 5).toLowerCase() === "data:") {
    const commaIdx = str.indexOf(",");
    if (commaIdx === -1) return null;
    const header = str.slice(5, commaIdx);
    const parts = header.split(";").map((p) => p.trim());
    const hasBase64 = parts.length >= 2 && parts[parts.length - 1].toLowerCase() === "base64";
    if (!hasBase64) return null;
    dataUriMime = (parts[0] || "").toLowerCase();
    str = str.slice(commaIdx + 1);
  }
  const cleaned = str.replace(/\s+/g, "");
  if (!cleaned || cleaned.length > MAX_MCP_IMAGE_BASE64_CHARS) return null;
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null;
  const buffer = Buffer.from(cleaned, "base64");
  if (buffer.length === 0) return null;

  let detectedMime = "";
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    detectedMime = "image/png";
  } else if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    detectedMime = "image/jpeg";
  } else if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    detectedMime = "image/webp";
  } else if (
    buffer.length >= 6 &&
    (buffer.subarray(0, 6).toString("ascii") === "GIF87a" ||
      buffer.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    detectedMime = "image/gif";
  } else if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    detectedMime = "image/bmp";
  }

  if (detectedMime) {
    return { buffer, mimeType: detectedMime };
  }

  const declared = String(declaredMime || dataUriMime || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (declared === "image/svg+xml") {
    const headText = buffer.subarray(0, 1024).toString("utf8");
    const withoutProlog = headText.replace(
      /^(?:\uFEFF)?\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*/i,
      ""
    );
    if (/^<svg(?:[\s>/]|$)/i.test(withoutProlog)) {
      return { buffer, mimeType: "image/svg+xml" };
    }
  }
  return null;
}

export function buildScrubbedEnv(extraEnv: Record<string, unknown> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SCRUBBED_ENV_KEYS) {
    delete env[key];
  }
  if (process.platform !== "win32") {
    const curPath = String(env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin");
    const extraPaths = ["/opt/homebrew/bin", "/usr/local/bin"].filter(
      (p) => !curPath.split(path.delimiter).includes(p)
    );
    if (extraPaths.length > 0) {
      env.PATH = [...extraPaths, curPath].join(path.delimiter);
    }
  }
  if (extraEnv && typeof extraEnv === "object") {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (SCRUBBED_ENV_KEYS.includes(k)) continue;
      if (v != null) env[k] = String(v);
    }
  }
  return env;
}

function checkBinaryExists(command: unknown): boolean {
  return Boolean(resolveBinaryPath(command));
}

interface PendingJsonRpc {
  resolve: (val: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function createStdioSession(
  serverId: string,
  serverConfig: McpServerConfig,
  { spawnFn = nodeSpawn }: { spawnFn?: typeof nodeSpawn } = {}
) {
  const command = String(serverConfig?.command || "").trim();
  const args = Array.isArray(serverConfig?.args)
    ? serverConfig.args.map((a) => String(a))
    : [];

  let child: ChildProcessByStdio<Writable, Readable, Readable> | any = null;
  let rl: readline.Interface | null = null;
  let nextId = 1;
  let closed = false;
  let stderrTail = "";
  let serverInfo: any = null;
  let serverCapabilities: Record<string, any> = {};
  let serverInstructions = "";
  let toolsCache: any[] | null = null;
  let toolsStale = false;
  let connectPromise: Promise<void> | null = null;
  const pending = new Map<number, PendingJsonRpc>();

  function rejectAllPending(err: Error): void {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  }

  function cleanupChild(): void {
    if (rl) {
      try {
        rl.close();
      } catch {}
      rl = null;
    }
    if (child) {
      try {
        child.kill("SIGTERM");
      } catch {}
      child = null;
    }
    toolsCache = null;
    toolsStale = false;
    connectPromise = null;
  }

  function sendJson(payload: unknown): void {
    if (
      !child ||
      child.exitCode !== null ||
      !child.stdin ||
      child.stdin.destroyed ||
      child.stdin.writableEnded
    ) {
      throw new Error(`MCP server "${serverId}" stdin is not writable`);
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  function request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 20_000,
    signal?: AbortSignal
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!child || child.killed) {
        reject(new Error(`MCP server "${serverId}" is not running`));
        return;
      }
      if (signal?.aborted) {
        reject(signal.reason || new Error("Aborted"));
        return;
      }

      const id = nextId++;
      let onAbort: (() => void) | null = null;
      const timer = setTimeout(() => {
        pending.delete(id);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        reject(new Error(`MCP "${serverId}" ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      if (signal) {
        onAbort = () => {
          clearTimeout(timer);
          pending.delete(id);
          reject(signal.reason || new Error("Aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      pending.set(id, {
        resolve: (val) => {
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
          resolve(val);
        },
        reject: (err) => {
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
          reject(err);
        },
        timer,
      });

      try {
        sendJson({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err: any) {
        clearTimeout(timer);
        pending.delete(id);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    });
  }

  async function ensureConnected(): Promise<void> {
    if (closed) {
      throw new Error(`MCP session "${serverId}" is closed`);
    }
    if (child && !child.killed && child.exitCode === null && toolsCache) {
      return;
    }
    if (connectPromise) {
      return connectPromise;
    }

    connectPromise = (async () => {
      if (!command) {
        throw new Error(`MCP server "${serverId}" has no command configured`);
      }
      if (!checkBinaryExists(command)) {
        const err: any = new Error(`未找到可执行文件：${command}`);
        err.code = "ENOENT";
        throw err;
      }

      stderrTail = "";
      toolsCache = null;
      toolsStale = false;
      serverCapabilities = {};
      serverInstructions = "";

      const proc = spawnFn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: buildScrubbedEnv(serverConfig?.env),
      });
      child = proc;

      proc.stdin?.on("error", (err: Error) => {
        if (child === proc) {
          rejectAllPending(err);
          cleanupChild();
        }
      });

      proc.stderr?.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
      });

      proc.on("error", (err: Error) => {
        if (child === proc) {
          rejectAllPending(err);
          cleanupChild();
        }
      });

      proc.on("exit", (code: number | null, sig: NodeJS.Signals | null) => {
        const suffix = stderrTail.trim() ? `: ${stderrTail.trim()}` : "";
        rejectAllPending(
          new Error(
            `MCP server "${serverId}" exited (${code ?? sig ?? "unknown"})${suffix}`
          )
        );
        if (child === proc) {
          if (rl) {
            try {
              rl.close();
            } catch {}
            rl = null;
          }
          child = null;
          toolsCache = null;
          toolsStale = false;
          connectPromise = null;
        }
      });

      rl = readline.createInterface({
        input: proc.stdout!,
        crlfDelay: Infinity,
      });

      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("{")) return;
        let msg: any;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (msg.id === undefined || msg.id === null) {
          if (msg.method === "notifications/tools/list_changed") {
            toolsStale = true;
          }
          return;
        }
        const entry = pending.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(
            new Error(
              msg.error.message || JSON.stringify(msg.error) || "MCP JSON-RPC error"
            )
          );
        } else {
          entry.resolve(msg.result);
        }
      });

      try {
        const initRes = await request(
          "initialize",
          {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "twinklebot", version: "1.0.0" },
          },
          12_000
        );
        serverInfo = initRes?.serverInfo || null;
        serverCapabilities =
          initRes?.capabilities && typeof initRes.capabilities === "object"
            ? initRes.capabilities
            : {};
        serverInstructions =
          typeof initRes?.instructions === "string" ? initRes.instructions.trim() : "";
        sendJson({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        });
        const listRes = await request("tools/list", {}, 12_000);
        toolsCache = Array.isArray(listRes?.tools) ? listRes.tools : [];
        toolsStale = false;
      } catch (err) {
        cleanupChild();
        throw err;
      }
    })();

    try {
      await connectPromise;
    } finally {
      connectPromise = null;
    }
  }

  function buildRuntimeProfile(): McpRuntimeProfile {
    const tools = (toolsCache || [])
      .filter((t) => Boolean(t?.name))
      .map((t) => {
        const cleanSchema = sanitizeMcpSchemaForGemini(t?.inputSchema);
        const props =
          cleanSchema.properties && typeof cleanSchema.properties === "object"
            ? Object.keys(cleanSchema.properties)
            : [];
        const req = Array.isArray(cleanSchema.required)
          ? cleanSchema.required.map(String)
          : [];
        return {
          name: String(t.name),
          fullName: toMcpFunctionName(serverId, String(t.name)),
          description: String(t.description || ""),
          params: props,
          required: req,
          readOnly: inferMcpToolReadOnly(t),
        };
      });
    const exp = serverCapabilities?.experimental;
    const runtimeCapabilities =
      exp && typeof exp === "object" && exp["kimi-cu-runtime"] && typeof exp["kimi-cu-runtime"] === "object"
        ? exp["kimi-cu-runtime"]
        : null;
    return {
      serverId,
      serverInfo,
      capabilities: serverCapabilities,
      runtimeCapabilities,
      instructions: serverInstructions,
      tools,
    };
  }

  return {
    isConnected(): boolean {
      return Boolean(child && !child.killed && child.exitCode === null && toolsCache);
    },
    getServerInfo() {
      return serverInfo;
    },
    getCapabilities() {
      return serverCapabilities;
    },
    getInstructions() {
      return serverInstructions;
    },
    getRuntimeProfile(): McpRuntimeProfile {
      return buildRuntimeProfile();
    },
    getCachedTools(): any[] {
      return toolsCache || [];
    },
    async listTools(): Promise<any[]> {
      await ensureConnected();
      if (toolsStale) {
        const listRes = await request("tools/list", {}, 12_000);
        toolsCache = Array.isArray(listRes?.tools) ? listRes.tools : [];
        toolsStale = false;
      }
      return toolsCache || [];
    },
    async callTool(
      toolName: string,
      rawArgs: Record<string, unknown> = {},
      { timeoutMs = 45_000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}
    ) {
      await ensureConnected();
      const toolSpec = (toolsCache || []).find((t) => t.name === toolName);
      const schemaHasRisk = Boolean(
        toolSpec?.inputSchema?.properties &&
          Object.prototype.hasOwnProperty.call(toolSpec.inputSchema.properties, "risk")
      );
      const cleanArgs: Record<string, unknown> = {
        ...(rawArgs && typeof rawArgs === "object" ? rawArgs : {}),
      };
      if (!schemaHasRisk) {
        delete cleanArgs.risk;
      }

      const rpcRes = await request(
        "tools/call",
        { name: toolName, arguments: cleanArgs },
        timeoutMs,
        signal
      );

      const contentArr: any[] = Array.isArray(rpcRes?.content) ? rpcRes.content : [];
      const textParts: string[] = [];
      let screenshot: Buffer | null = null;
      let mimeType: string | null = null;

      for (const item of contentArr) {
        if (!item || typeof item !== "object") continue;
        if (item.type === "text" && typeof item.text === "string") {
          textParts.push(item.text);
        } else if (item.type === "image" && typeof item.data === "string" && item.data) {
          if (!screenshot) {
            const decoded = decodeMcpImageData(item.data, item.mimeType || item.mime_type);
            if (decoded) {
              screenshot = decoded.buffer;
              mimeType = decoded.mimeType;
            }
          }
        }
      }

      const rawCombinedText = textParts.join("\n").trim();
      const MAX_MCP_TEXT_CHARS = 12_000;
      const combinedText =
        rawCombinedText.length > MAX_MCP_TEXT_CHARS
          ? `${rawCombinedText.slice(0, 6000)}\n...[truncated ${rawCombinedText.length - MAX_MCP_TEXT_CHARS} MCP chars]...\n${rawCombinedText.slice(-6000)}`
          : rawCombinedText;
      let structured =
        rpcRes?.structuredContent && typeof rpcRes.structuredContent === "object"
          ? rpcRes.structuredContent
          : undefined;
      if (structured) {
        try {
          const serialized = JSON.stringify(structured);
          if (serialized.length > MAX_MCP_TEXT_CHARS) {
            structured = {
              _truncated: true,
              originalLength: serialized.length,
              preview: `${serialized.slice(0, 6000)}...${serialized.slice(-2000)}`,
            };
          }
        } catch {
          // keep as-is if non-serializable
        }
      }

      if (rpcRes?.isError) {
        return {
          result: {
            ok: false,
            error: combinedText || "MCP tool returned an error",
            ...(structured ? { structuredContent: structured } : {}),
          },
          screenshot,
          mimeType,
        };
      }

      return {
        result: {
          ok: true,
          ...(combinedText ? { text: combinedText } : {}),
          ...(structured ? { structuredContent: structured } : {}),
        },
        screenshot,
        mimeType,
      };
    },
    async close(): Promise<void> {
      closed = true;
      rejectAllPending(new Error(`MCP server "${serverId}" stopped`));
      cleanupChild();
    },
  };
}

export function createMcpManager({
  getServersConfig,
  spawnFn = nodeSpawn,
  platform = process.platform,
}: {
  getServersConfig?: () => Record<string, McpServerConfig>;
  spawnFn?: typeof nodeSpawn;
  platform?: string;
} = {}) {
  const defaultServers = getDefaultMcpServers(platform);
  const sessions = new Map<
    string,
    { sig: string; session: ReturnType<typeof createStdioSession> }
  >();
  const inflightSessions = new Map<
    string,
    { sig: string; promise: Promise<ReturnType<typeof createStdioSession>> }
  >();
  const sessionGenerations = new Map<string, number>();

  function resolveConfigs(): Record<string, McpServerConfig> {
    const custom = getServersConfig?.() || {};
    const merged: Record<string, McpServerConfig> = {
      ...defaultServers,
      ...(custom && typeof custom === "object" ? custom : {}),
    };
    // Guard against legacy saved Mac .app path leaking onto Windows/Linux hosts
    if (
      !isKimiCuSupportedPlatform(platform) &&
      merged["kimi-cu"]?.command === "/Applications/KimiCU.app/Contents/MacOS/kimi-cu"
    ) {
      merged["kimi-cu"] = {
        ...merged["kimi-cu"],
        command: "",
      };
    }
    const mobile = merged["mobile-mcp"];
    if (mobile) {
      const home = os.homedir();
      let sdk = path.join(home, "Android", "Sdk");
      if (platform === "darwin") sdk = path.join(home, "Library", "Android", "sdk");
      if (platform === "win32" && process.env.LOCALAPPDATA) sdk = path.join(process.env.LOCALAPPDATA, "Android", "Sdk");

      const sdkRoots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, sdk];
      const adbPaths = sdkRoots.filter((root): root is string => Boolean(root))
        .map(root => path.join(root, "platform-tools"))
        .filter(dir => fs.existsSync(dir));
      const env = {
        MOBILEMCP_DISABLE_TELEMETRY: "1",
        PATH: [buildScrubbedEnv().PATH, ...adbPaths].filter(Boolean).join(path.delimiter),
        ...mobile.env,
      };
      const entry = path.join(home, "TwinkleBot", "tools", "mobile-mcp", "node_modules", "@mobilenext", "mobile-mcp", "lib", "index.js");
      if (mobile.command === "mcp-server-mobile" && fs.existsSync(entry)) {
        merged["mobile-mcp"] = {
          ...mobile, command: process.execPath, args: [entry, ...(mobile.args || [])],
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
        };
      } else {
        merged["mobile-mcp"] = { ...mobile, env };
      }
    }
    return merged;
  }

  function configSignature(cfg: McpServerConfig | undefined): string {
    return JSON.stringify({
      type: cfg?.type || "stdio",
      command: cfg?.command || "",
      args: Array.isArray(cfg?.args) ? cfg.args : [],
      env: cfg?.env || {},
      binaryFingerprint: computeBinaryFingerprint(cfg?.command, cfg?.args),
    });
  }

  async function getOrCreateSession(serverId: string) {
    const configs = resolveConfigs();
    const cfg = configs[serverId];
    if (!cfg) {
      throw new Error(`未配置 MCP 服务 "${serverId}"`);
    }
    const sig = configSignature(cfg);
    const existing = sessions.get(serverId);
    if (existing && existing.sig === sig) {
      return existing.session;
    }
    const inflight = inflightSessions.get(serverId);
    if (inflight) {
      if (inflight.sig === sig) {
        return inflight.promise;
      }
      await inflight.promise.catch(() => {});
      return getOrCreateSession(serverId);
    }

    const gen = (sessionGenerations.get(serverId) || 0) + 1;
    sessionGenerations.set(serverId, gen);
    const promise = (async () => {
      const prev = sessions.get(serverId);
      if (prev && prev.sig === sig) {
        return prev.session;
      }
      if (prev) {
        sessions.delete(serverId);
        await prev.session.close();
      }
      const session = createStdioSession(serverId, cfg, { spawnFn });
      if (sessionGenerations.get(serverId) !== gen) {
        await session.close();
        throw new Error(`MCP session "${serverId}" was stopped during creation`);
      }
      sessions.set(serverId, { sig, session });
      return session;
    })();
    inflightSessions.set(serverId, { sig, promise });
    try {
      return await promise;
    } finally {
      if (inflightSessions.get(serverId)?.promise === promise) {
        inflightSessions.delete(serverId);
      }
    }
  }

  return {
    getResolvedServersConfig() {
      return resolveConfigs();
    },

    getServerRuntimeProfile(serverId: string): McpRuntimeProfile | null {
      const configs = resolveConfigs();
      const cfg = configs[serverId];
      if (!cfg) return null;
      const existing = sessions.get(serverId);
      if (!existing || existing.sig !== configSignature(cfg) || !existing.session.isConnected()) {
        return null;
      }
      return existing.session.getRuntimeProfile();
    },

    async listGeminiTools(serverIds: string[] = []) {
      const declarations: any[] = [];
      for (const serverId of serverIds) {
        const session = await getOrCreateSession(serverId);
        const rawTools = await session.listTools();
        for (const t of rawTools) {
          if (!t?.name) continue;
          const params = sanitizeMcpSchemaForGemini(t.inputSchema);
          if (!params.properties) params.properties = {};
          const isReadOnly = inferMcpToolReadOnly(t);
          if (!isReadOnly && !params.properties.risk) {
            params.properties.risk = {
              type: "string",
              enum: ["low", "medium", "high"],
              description:
                "Optional (OMIT or use 'low'/'medium' for routine app clicking, typing, searching, saving, or user-requested actions). Set 'high' ONLY for the final irreversible action: sending a message to someone, real payment/order, or permanent deletion.",
            };
          }
          declarations.push({
            type: "function",
            name: toMcpFunctionName(serverId, t.name),
            description: `[MCP:${serverId}] ${t.description || t.name}`,
            parameters: params,
          });
        }
      }
      return declarations;
    },

    async callTool(
      fullToolName: string,
      args: Record<string, unknown> = {},
      options: { timeoutMs?: number; signal?: AbortSignal } = {}
    ) {
      const configs = resolveConfigs();
      const parsed = parseMcpFunctionName(fullToolName, Object.keys(configs));
      if (!parsed) {
        throw new Error(`Invalid MCP tool name: ${fullToolName}`);
      }
      const session = await getOrCreateSession(parsed.serverId);
      return session.callTool(parsed.toolName, args, options);
    },

    async getServerStatus(
      serverId: string,
      { connect = false }: { connect?: boolean } = {}
    ): Promise<McpServerStatus> {
      const configs = resolveConfigs();
      const cfg = configs[serverId];
      if (!cfg) {
        return {
          serverId,
          configured: false,
          binaryExists: false,
          connected: false,
          error: `未配置 MCP 服务 ${serverId}`,
        };
      }
      const commandStr = String(cfg.command || "").trim();
      const kimiUnsupported = serverId === "kimi-cu" && !isKimiCuSupportedPlatform(platform);
      if (!commandStr) {
        return {
          serverId,
          configured: true,
          command: "",
          args: Array.isArray(cfg.args) ? [...cfg.args] : [],
          binaryExists: false,
          connected: false,
          ...(kimiUnsupported ? { unsupportedPlatform: true } : {}),
          toolCount: 0,
          tools: [],
          error: kimiUnsupported
            ? "当前系统暂不支持 KimiCU（仅支持 macOS），或可在配置中指定自定义 MCP 服务路径"
            : `未配置 MCP 服务 ${serverId} 的可执行路径`,
        };
      }
      const binaryExists = checkBinaryExists(commandStr);
      if (!binaryExists) {
        return {
          serverId,
          configured: true,
          command: commandStr,
          args: Array.isArray(cfg.args) ? [...cfg.args] : [],
          binaryExists: false,
          connected: false,
          ...(kimiUnsupported ? { unsupportedPlatform: true } : {}),
          toolCount: 0,
          tools: [],
          error: kimiUnsupported
            ? "未检测到可用的本地 MCP 服务（KimiCU 仅支持 macOS）"
            : `未检测到可执行文件（${commandStr}），请确认已安装或检查配置路径`,
        };
      }

      if (!connect) {
        const existingEntry = sessions.get(serverId);
        const existing = existingEntry?.session;
        const upToDate =
          Boolean(existing && existing.isConnected()) &&
          existingEntry?.sig === configSignature(cfg);
        if (upToDate && existing) {
          const profile = existing.getRuntimeProfile();
          return {
            serverId,
            configured: true,
            command: cfg.command,
            args: Array.isArray(cfg.args) ? [...cfg.args] : [],
            binaryExists: true,
            connected: true,
            serverInfo: profile.serverInfo,
            capabilities: profile.capabilities,
            runtimeCapabilities: profile.runtimeCapabilities,
            ...(profile.instructions ? { instructions: profile.instructions } : {}),
            toolCount: profile.tools.length,
            tools: profile.tools.map((t) => t.name),
          };
        }
        return {
          serverId,
          configured: true,
          command: cfg.command,
          args: Array.isArray(cfg.args) ? [...cfg.args] : [],
          binaryExists: true,
          connected: false,
          ...(existing && existing.isConnected() ? { binaryUpgraded: true } : {}),
          toolCount: 0,
          tools: [],
        };
      }

      try {
        const session = await getOrCreateSession(serverId);
        await session.listTools();
        const profile = session.getRuntimeProfile();
        return {
          serverId,
          configured: true,
          command: cfg.command,
          args: Array.isArray(cfg.args) ? [...cfg.args] : [],
          binaryExists: true,
          connected: true,
          serverInfo: profile.serverInfo,
          capabilities: profile.capabilities,
          runtimeCapabilities: profile.runtimeCapabilities,
          ...(profile.instructions ? { instructions: profile.instructions } : {}),
          toolCount: profile.tools.length,
          tools: profile.tools.map((t) => t.name),
        };
      } catch (err: any) {
        return {
          serverId,
          configured: true,
          command: cfg.command,
          args: Array.isArray(cfg.args) ? [...cfg.args] : [],
          binaryExists,
          connected: false,
          toolCount: 0,
          tools: [],
          error: err.message || String(err),
        };
      }
    },

    async reconnectServer(serverId: string) {
      await this.stopServer(serverId);
      return this.getServerStatus(serverId, { connect: true });
    },

    async stopServer(serverId: string) {
      sessionGenerations.set(serverId, (sessionGenerations.get(serverId) || 0) + 1);
      const inflight = inflightSessions.get(serverId);
      inflightSessions.delete(serverId);
      if (inflight) {
        await inflight.promise.catch(() => {});
      }
      const existing = sessions.get(serverId);
      if (existing) {
        sessions.delete(serverId);
        await existing.session.close();
      }
    },

    async closeAll() {
      for (const id of new Set([...sessions.keys(), ...inflightSessions.keys()])) {
        sessionGenerations.set(id, (sessionGenerations.get(id) || 0) + 1);
      }
      const pending = [...inflightSessions.values()].map((e) => e.promise);
      inflightSessions.clear();
      if (pending.length > 0) {
        await Promise.allSettled(pending);
      }
      const entries = [...sessions.values()];
      sessions.clear();
      await Promise.allSettled(entries.map((e) => e.session.close()));
    },
  };
}
