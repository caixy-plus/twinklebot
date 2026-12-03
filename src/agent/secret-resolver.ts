import crypto from "node:crypto";
import { normalizeVaultItem } from "../store/index.js";

export const VAULT_HANDLE_RE =
  /\{\{vault:([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_.-]+))?\}\}/g;
export const SECRET_HANDLE_RE = /\{\{secret:(cred_[a-f0-9]+)\}\}/g;

export const VAULT_HANDLE_EXACT_RE =
  /^\{\{vault:([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_.-]+))?\}\}$/;
export const SECRET_HANDLE_EXACT_RE = /^\{\{secret:(cred_[a-f0-9]+)\}\}$/;
const VAULT_HANDLE_AT_START_RE =
  /^\{\{vault:([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_.-]+))?\}\}/;

export const LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR =
  "Refusing to inject credential secret_ref outside browser_type / type_text; pass secret_ref directly as `text` to browser_type(ref, text) or OS-level type_text(text) instead.";

const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;

const DANGEROUS_ENV_VARS = new Set([
  "PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONSTARTUP",
  "RUBYOPT",
  "PERL5OPT",
  "HOME",
  "USERPROFILE",
  "SHELL",
  "COMSPEC",
  "IFS",
  "ENV",
  "BASH_ENV",
  "ZDOTDIR",
  "CDPATH",
  "PROMPT_COMMAND",
  "WSLENV",
  "GIT_SSH_COMMAND",
  "PATHEXT",
  "WINDIR",
  "SYSTEMROOT",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
]);

const DANGEROUS_ENV_PREFIXES = ["LD_", "DYLD_", "BASH_FUNC_"];

const MAX_EPHEMERAL_SECRETS = 256;
export const ephemeralSecrets = new Map<
  string,
  { value: string; expiresAt: number }
>();

function pruneExpiredSecrets(now = Date.now()): void {
  for (const [k, entry] of ephemeralSecrets.entries()) {
    if (entry.expiresAt <= now) {
      ephemeralSecrets.delete(k);
    }
  }
}

/**
 * Stores a sensitive credential strictly in host memory and returns an opaque placeholder
 * token (`{{secret:cred_...}}`) safe to place in LLM context and session logs.
 */
export function registerEphemeralSecret(
  value: string,
  ttlMs = 30 * 60_000
): string {
  const now = Date.now();
  pruneExpiredSecrets(now);
  while (ephemeralSecrets.size >= MAX_EPHEMERAL_SECRETS) {
    const oldest = ephemeralSecrets.keys().next().value;
    if (oldest === undefined) break;
    ephemeralSecrets.delete(oldest);
  }
  const key = `cred_${crypto.randomBytes(8).toString("hex")}`;
  ephemeralSecrets.set(key, {
    value: String(value),
    expiresAt: now + Math.max(1000, ttlMs),
  });
  return `{{secret:${key}}}`;
}

export function resolveEphemeralSecretPlaceholders(text: string): {
  resolved: string;
  hadSecret: boolean;
  missingSecret: boolean;
  secretValues: string[];
} {
  if (typeof text !== "string" || !text.includes("{{secret:")) {
    return {
      resolved: text,
      hadSecret: false,
      missingSecret: false,
      secretValues: [],
    };
  }
  const now = Date.now();
  pruneExpiredSecrets(now);
  let hadSecret = false;
  let missingSecret = false;
  const secretValues: string[] = [];
  const resolved = text.replace(SECRET_HANDLE_RE, (full, key) => {
    hadSecret = true;
    const entry = ephemeralSecrets.get(key);
    if (!entry || entry.expiresAt <= now) {
      missingSecret = true;
      return full;
    }
    if (entry.value) secretValues.push(entry.value);
    return entry.value;
  });
  return { resolved, hadSecret, missingSecret, secretValues };
}

export function clearEphemeralSecrets(): void {
  ephemeralSecrets.clear();
}

export function validateEnvVarName(
  rawName: unknown
): { ok: true; name: string } | { ok: false; error: string } {
  const name = typeof rawName === "string" ? rawName.trim() : "";
  if (!name || !ENV_VAR_NAME_RE.test(name)) {
    return {
      ok: false,
      error: `Invalid environment variable name "${name}": must match /^[A-Z_][A-Z0-9_]{0,63}$/`,
    };
  }
  const upper = name.toUpperCase();
  if (
    DANGEROUS_ENV_VARS.has(upper) ||
    DANGEROUS_ENV_PREFIXES.some((p) => upper.startsWith(p))
  ) {
    return {
      ok: false,
      error: `Refusing to inject secret into dangerous system environment variable "${name}"`,
    };
  }
  return { ok: true, name };
}

export interface SecretResolverSourceOptions {
  store?: { readVault?: () => any[] } | null;
  readVault?: () => any[];
  vaultItems?: any[];
  resolveEphemeral?: (ref: string) => {
    resolved: string;
    hadSecret: boolean;
    missingSecret: boolean;
    secretValues: string[];
  };
}

export type ResolvedSecretHandle =
  | {
      ok: true;
      handle: string;
      value: string;
      kind: string;
      envVarName?: string;
      title?: string;
      status?: string;
      id?: string;
      field?: string;
      asFileDefault: boolean;
    }
  | {
      ok: false;
      handle: string;
      error: string;
      missingSecret?: boolean;
    };

function extractSourceOptions(
  optsOrStore?: SecretResolverSourceOptions | { readVault?: () => any[] } | null
): SecretResolverSourceOptions {
  if (!optsOrStore || typeof optsOrStore !== "object") return {};
  const obj = optsOrStore as Record<string, any>;
  if (
    "store" in obj ||
    "vaultItems" in obj ||
    "resolveEphemeral" in obj ||
    !("dataDir" in obj)
  ) {
    return obj as SecretResolverSourceOptions;
  }
  return { store: obj as { readVault?: () => any[] } };
}

export function resolveSecretHandle(
  rawHandle: string,
  optsOrStore?: SecretResolverSourceOptions | { readVault?: () => any[] } | null
): ResolvedSecretHandle {
  const handle = typeof rawHandle === "string" ? rawHandle.trim() : "";
  if (!handle) {
    return { ok: false, handle, error: "Empty secret handle" };
  }

  const opts = extractSourceOptions(optsOrStore);

  const vaultMatch = VAULT_HANDLE_EXACT_RE.exec(handle);
  if (vaultMatch) {
    const id = vaultMatch[1];
    const field = vaultMatch[2];
    const rawItems = Array.isArray(opts.vaultItems)
      ? opts.vaultItems
      : typeof opts.readVault === "function"
        ? opts.readVault()
        : typeof opts.store?.readVault === "function"
          ? opts.store.readVault()
          : [];
    const items = Array.isArray(rawItems) ? rawItems : [];
    const foundRaw = items.find((it: any) => it && String(it.id || "") === id);
    if (!foundRaw) {
      return {
        ok: false,
        handle,
        error: `Vault secret "${id}" not found`,
      };
    }
    const item = normalizeVaultItem(foundRaw) || foundRaw;
    let value = "";
    if (field) {
      if (
        item.extraFields &&
        typeof item.extraFields === "object" &&
        typeof item.extraFields[field] === "string"
      ) {
        value = item.extraFields[field];
      } else if (field === "secretValue" || field === "password") {
        value =
          typeof item.secretValue === "string" && item.secretValue.length > 0
            ? item.secretValue
            : typeof item.password === "string"
              ? item.password
              : "";
      }
    } else {
      value =
        typeof item.secretValue === "string" && item.secretValue.length > 0
          ? item.secretValue
          : typeof item.password === "string"
            ? item.password
            : "";
    }

    if (!value) {
      return {
        ok: false,
        handle,
        error: `Vault secret "${id}${field ? `.${field}` : ""}" has no secret value`,
      };
    }

    const kind = typeof item.kind === "string" ? item.kind : "env_secret";
    return {
      ok: true,
      handle,
      value,
      kind,
      ...(typeof item.envVarName === "string" && item.envVarName.trim()
        ? { envVarName: item.envVarName.trim() }
        : {}),
      ...(typeof item.title === "string" ? { title: item.title } : {}),
      ...(typeof item.status === "string" ? { status: item.status } : {}),
      id: String(item.id || id),
      ...(field ? { field } : {}),
      asFileDefault: kind === "ssh_key",
    };
  }

  const secretMatch = SECRET_HANDLE_EXACT_RE.exec(handle);
  if (secretMatch) {
    const resolved = opts.resolveEphemeral
      ? opts.resolveEphemeral(handle)
      : resolveEphemeralSecretPlaceholders(handle);
    if (resolved.missingSecret || !resolved.hadSecret || !resolved.secretValues.length) {
      return {
        ok: false,
        handle,
        missingSecret: true,
        error:
          "credential secret_ref expired or not found in host memory; call request_credential again",
      };
    }
    return {
      ok: true,
      handle,
      value: resolved.resolved,
      kind: "ephemeral",
      asFileDefault: false,
    };
  }

  return {
    ok: false,
    handle,
    error: `Invalid secret handle "${handle}"`,
  };
}

export interface ShellSecretRefSpec {
  ref: string;
  env?: string;
  as_file?: boolean;
}

export interface ShellExtraFile {
  envVar: string;
  content: string;
  filenameHint?: string;
}

export interface ResolveShellSecretsInput extends SecretResolverSourceOptions {
  command: string;
  secretRefs?: ShellSecretRefSpec[];
  isPowerShell?: boolean;
  syntax?: "posix" | "powershell";
}

export interface ResolveShellSecretsResult {
  ok: boolean;
  command: string;
  extraEnv: Record<string, string>;
  extraFiles: ShellExtraFile[];
  secretValues: string[];
  error?: string;
}

function escapePowerShellDoubleQuotedLiteral(raw: string): string {
  return raw
    .replace(/`/g, "``")
    .replace(/"/g, '`"')
    .replace(/\$/g, "`$");
}

function rewriteCommandInlineVaultHandles(
  command: string,
  syntax: "posix" | "powershell",
  allocateForHandle: (handle: string) => { ok: true; envVar: string } | { ok: false; error: string }
): { ok: true; command: string } | { ok: false; error: string } {
  if (!command.includes("{{vault:")) {
    return { ok: true, command };
  }

  if (syntax === "powershell") {
    let out = "";
    let i = 0;
    let inDouble = false;

    while (i < command.length) {
      const ch = command[i];

      if (inDouble) {
        if (ch === "`" && i + 1 < command.length) {
          out += command.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (ch === '"') {
          inDouble = false;
          out += ch;
          i += 1;
          continue;
        }
        if (ch === "{" && command.startsWith("{{vault:", i)) {
          const m = VAULT_HANDLE_AT_START_RE.exec(command.slice(i));
          if (m) {
            const alloc = allocateForHandle(m[0]);
            if (!alloc.ok) return alloc;
            const nextCh = command[i + m[0].length] || "";
            out += /[A-Za-z0-9_:]/.test(nextCh)
              ? `\${env:${alloc.envVar}}`
              : `$env:${alloc.envVar}`;
            i += m[0].length;
            continue;
          }
        }
        out += ch;
        i += 1;
        continue;
      }

      if (ch === "`" && i + 1 < command.length) {
        out += command.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        out += ch;
        i += 1;
        continue;
      }
      if (ch === "'") {
        // Scan single-quoted PowerShell literal ('' is an escaped single quote)
        let j = i + 1;
        let hasVault = false;
        while (j < command.length) {
          if (command[j] === "'") {
            if (command[j + 1] === "'") {
              j += 2;
              continue;
            }
            break;
          }
          if (command[j] === "{" && command.startsWith("{{vault:", j)) {
            if (VAULT_HANDLE_AT_START_RE.test(command.slice(j))) {
              hasVault = true;
            }
          }
          j += 1;
        }
        const closed = j < command.length && command[j] === "'";
        const innerEnd = closed ? j : command.length;
        if (!hasVault) {
          out += command.slice(i, closed ? j + 1 : command.length);
          i = closed ? j + 1 : command.length;
          continue;
        }
        // Convert single-quoted span containing {{vault:...}} into double-quoted PS string
        let converted = '"';
        let k = i + 1;
        let literalBuf = "";
        const flushBuf = () => {
          if (literalBuf) {
            converted += escapePowerShellDoubleQuotedLiteral(literalBuf);
            literalBuf = "";
          }
        };
        while (k < innerEnd) {
          if (command[k] === "'" && command[k + 1] === "'") {
            literalBuf += "'";
            k += 2;
            continue;
          }
          if (command[k] === "{" && command.startsWith("{{vault:", k)) {
            const m = VAULT_HANDLE_AT_START_RE.exec(command.slice(k));
            if (m) {
              flushBuf();
              const alloc = allocateForHandle(m[0]);
              if (!alloc.ok) return alloc;
              const nextCh = command[k + m[0].length] || "";
              converted +=
                k + m[0].length < innerEnd && /[A-Za-z0-9_:]/.test(nextCh)
                  ? `\${env:${alloc.envVar}}`
                  : `$env:${alloc.envVar}`;
              k += m[0].length;
              continue;
            }
          }
          literalBuf += command[k];
          k += 1;
        }
        flushBuf();
        if (closed) converted += '"';
        out += converted;
        i = closed ? j + 1 : command.length;
        continue;
      }

      if (ch === "{" && command.startsWith("{{vault:", i)) {
        const m = VAULT_HANDLE_AT_START_RE.exec(command.slice(i));
        if (m) {
          const alloc = allocateForHandle(m[0]);
          if (!alloc.ok) return alloc;
          out += `$env:${alloc.envVar}`;
          i += m[0].length;
          continue;
        }
      }

      out += ch;
      i += 1;
    }

    return { ok: true, command: out };
  }

  // POSIX shell (bash / zsh / sh)
  type PosixFrame =
    | { type: "single" }
    | { type: "double" }
    | { type: "cmd_paren"; parenDepth: number }
    | { type: "cmd_backtick" };

  let out = "";
  const stack: PosixFrame[] = [];
  let i = 0;

  while (i < command.length) {
    const ch = command[i];
    const top = stack[stack.length - 1];

    if (top?.type === "single") {
      if (ch === "'") {
        stack.pop();
        out += ch;
        i += 1;
        continue;
      }
      if (ch === "{" && command.startsWith("{{vault:", i)) {
        const m = VAULT_HANDLE_AT_START_RE.exec(command.slice(i));
        if (m) {
          const alloc = allocateForHandle(m[0]);
          if (!alloc.ok) return alloc;
          out += `'"$${alloc.envVar}"'`;
          i += m[0].length;
          continue;
        }
      }
      out += ch;
      i += 1;
      continue;
    }

    if (top?.type === "double") {
      if (ch === "\\" && i + 1 < command.length) {
        out += command.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '"') {
        stack.pop();
        out += ch;
        i += 1;
        continue;
      }
      if (ch === "$" && command[i + 1] === "(") {
        stack.push({ type: "cmd_paren", parenDepth: 0 });
        out += "$(";
        i += 2;
        continue;
      }
      if (ch === "`") {
        stack.push({ type: "cmd_backtick" });
        out += ch;
        i += 1;
        continue;
      }
      if (ch === "{" && command.startsWith("{{vault:", i)) {
        const m = VAULT_HANDLE_AT_START_RE.exec(command.slice(i));
        if (m) {
          const alloc = allocateForHandle(m[0]);
          if (!alloc.ok) return alloc;
          const nextCh = command[i + m[0].length] || "";
          out += /[A-Za-z0-9_]/.test(nextCh)
            ? `\${${alloc.envVar}}`
            : `$${alloc.envVar}`;
          i += m[0].length;
          continue;
        }
      }
      out += ch;
      i += 1;
      continue;
    }

    // unquoted (top-level or inside $(...) / `...` command substitution)
    if (ch === "\\" && i + 1 < command.length) {
      out += command.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "'") {
      stack.push({ type: "single" });
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      stack.push({ type: "double" });
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      stack.push({ type: "cmd_paren", parenDepth: 0 });
      out += "$(";
      i += 2;
      continue;
    }
    if (ch === "`") {
      if (top?.type === "cmd_backtick") {
        stack.pop();
      } else {
        stack.push({ type: "cmd_backtick" });
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "(" && top?.type === "cmd_paren") {
      top.parenDepth += 1;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ")" && top?.type === "cmd_paren") {
      if (top.parenDepth > 0) {
        top.parenDepth -= 1;
      } else {
        stack.pop();
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "{" && command.startsWith("{{vault:", i)) {
      const m = VAULT_HANDLE_AT_START_RE.exec(command.slice(i));
      if (m) {
        const alloc = allocateForHandle(m[0]);
        if (!alloc.ok) return alloc;
        out += `"$${alloc.envVar}"`;
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }

  return { ok: true, command: out };
}

export function resolveShellSecrets({
  command,
  secretRefs,
  store,
  readVault,
  vaultItems,
  isPowerShell,
  syntax,
}: ResolveShellSecretsInput): ResolveShellSecretsResult {
  const cmdText = typeof command === "string" ? command : "";
  if (cmdText.includes("{{secret:")) {
    return {
      ok: false,
      command: cmdText,
      extraEnv: {},
      extraFiles: [],
      secretValues: [],
      error: LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR,
    };
  }

  const effectiveSyntax: "posix" | "powershell" =
    syntax === "powershell" || isPowerShell ? "powershell" : "posix";

  const extraEnv: Record<string, string> = {};
  const extraFiles: ShellExtraFile[] = [];
  const secretValueSet = new Set<string>();
  const usedEnvNames = new Set<string>();
  const handleToEnv = new Map<string, string>();
  let autoSeq = 1;

  const generateAutoEnvName = (): string => {
    while (usedEnvNames.has(`TWINKLE_SECRET_${autoSeq}`)) {
      autoSeq += 1;
    }
    const name = `TWINKLE_SECRET_${autoSeq}`;
    autoSeq += 1;
    usedEnvNames.add(name);
    return name;
  };

  const resolveAndBind = (
    rawRef: string,
    requestedEnv?: string,
    explicitAsFile?: boolean
  ): { ok: true; envVar: string } | { ok: false; error: string } => {
    const trimmedRef = rawRef.trim();
    const existingEnv = handleToEnv.get(trimmedRef);
    if (existingEnv && !requestedEnv && explicitAsFile === undefined) {
      return { ok: true, envVar: existingEnv };
    }

    const resolved = resolveSecretHandle(trimmedRef, {
      store,
      readVault,
      vaultItems,
    });
    if (!resolved.ok) {
      return { ok: false, error: resolved.error };
    }

    let envVar: string;
    if (typeof requestedEnv === "string" && requestedEnv.trim()) {
      const check = validateEnvVarName(requestedEnv.trim());
      if (!check.ok) {
        return check;
      }
      envVar = check.name;
    } else if (
      resolved.envVarName &&
      validateEnvVarName(resolved.envVarName).ok &&
      !usedEnvNames.has(resolved.envVarName.trim())
    ) {
      envVar = resolved.envVarName.trim();
    } else if (existingEnv) {
      envVar = existingEnv;
    } else {
      envVar = generateAutoEnvName();
    }

    usedEnvNames.add(envVar);
    if (!handleToEnv.has(trimmedRef)) {
      handleToEnv.set(trimmedRef, envVar);
    }

    secretValueSet.add(resolved.value);

    const asFile = explicitAsFile === true || resolved.kind === "ssh_key";
    if (asFile) {
      const existingFile = extraFiles.find((f) => f.envVar === envVar);
      if (existingFile) {
        existingFile.content = resolved.value;
      } else {
        extraFiles.push({
          envVar,
          content: resolved.value,
          filenameHint:
            resolved.kind === "ssh_key"
              ? "id_secret"
              : envVar.toLowerCase(),
        });
      }
    } else {
      extraEnv[envVar] = resolved.value;
    }

    return { ok: true, envVar };
  };

  if (secretRefs !== undefined) {
    if (!Array.isArray(secretRefs)) {
      return {
        ok: false,
        command: cmdText,
        extraEnv: {},
        extraFiles: [],
        secretValues: [],
        error: "secret_refs must be an array",
      };
    }
    for (const spec of secretRefs) {
      if (!spec || typeof spec !== "object" || typeof spec.ref !== "string" || !spec.ref.trim()) {
        return {
          ok: false,
          command: cmdText,
          extraEnv: {},
          extraFiles: [],
          secretValues: [],
          error: "Each entry in secret_refs must include a non-empty ref string",
        };
      }
      if (spec.env !== undefined && typeof spec.env !== "string") {
        return {
          ok: false,
          command: cmdText,
          extraEnv: {},
          extraFiles: [],
          secretValues: [],
          error: "secret_refs[].env must be a string",
        };
      }
      const bound = resolveAndBind(spec.ref, spec.env, spec.as_file);
      if (!bound.ok) {
        return {
          ok: false,
          command: cmdText,
          extraEnv: {},
          extraFiles: [],
          secretValues: [],
          error: bound.error,
        };
      }
    }
  }

  const rewritten = rewriteCommandInlineVaultHandles(
    cmdText,
    effectiveSyntax,
    (handle) => resolveAndBind(handle)
  );
  if (!rewritten.ok) {
    return {
      ok: false,
      command: cmdText,
      extraEnv: {},
      extraFiles: [],
      secretValues: [],
      error: rewritten.error,
    };
  }

  const remaining = findUnresolvedSecretHandles(rewritten.command);
  if (remaining.length > 0) {
    return {
      ok: false,
      command: cmdText,
      extraEnv: {},
      extraFiles: [],
      secretValues: [],
      error: `Unresolved secret handle(s) in command: ${remaining.join(", ")}`,
    };
  }

  return {
    ok: true,
    command: rewritten.command,
    extraEnv,
    extraFiles,
    secretValues: [...secretValueSet],
  };
}

function isPureBase64ImageBlob(v: unknown): v is string {
  if (typeof v !== "string" || v.length <= 512) return false;
  if (/^[A-Za-z0-9+/=\r\n_-]+$/.test(v)) return true;
  return /^data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n_-]+$/.test(v);
}

function isImagePayloadDataField(obj: Record<string, any>, v: unknown): boolean {
  if (!isPureBase64ImageBlob(v)) return false;
  if (v.startsWith("data:image/")) return true;
  if (obj.type === "image") return true;
  const mime = obj.mimeType ?? obj.mime_type;
  return typeof mime === "string" && mime.startsWith("image/");
}

export function findUnresolvedSecretHandles(val: unknown): string[] {
  const found = new Set<string>();

  const scanString = (str: string) => {
    if (!str.includes("{{vault:") && !str.includes("{{secret:")) return;
    for (const m of str.matchAll(VAULT_HANDLE_RE)) {
      found.add(m[0]);
    }
    for (const m of str.matchAll(SECRET_HANDLE_RE)) {
      found.add(m[0]);
    }
    // Also catch malformed/partial handles like {{vault:foo!}} or {{secret:bad}}
    for (const m of str.matchAll(/\{\{(?:vault|secret):[^}\s]+\}\}/g)) {
      found.add(m[0]);
    }
  };

  const walk = (node: unknown) => {
    if (node === null || node === undefined) return;
    if (typeof node === "string") {
      scanString(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === "object" && !Buffer.isBuffer(node)) {
      const obj = node as Record<string, any>;
      for (const [k, v] of Object.entries(obj)) {
        if (k === "png_base64" && isPureBase64ImageBlob(v)) {
          continue;
        }
        if (k === "data" && isPureBase64ImageBlob(v)) continue;
        walk(v);
      }
    }
  };

  walk(val);
  return [...found];
}

export function validateToolCallSecretHandles(
  toolName: string,
  args: unknown
): { ok: true } | { ok: false; error: string } {
  if (!args || typeof args !== "object") {
    return { ok: true };
  }
  const obj = args as Record<string, any>;
  if (toolName === "run_shell" || toolName === "host_run_shell") {
    if (typeof obj.command === "string" && obj.command.includes("{{secret:")) {
      return { ok: false, error: LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR };
    }
    const otherArgs: Record<string, any> = { ...obj };
    delete otherArgs.command;
    delete otherArgs.secret_refs;
    const unresolved = findUnresolvedSecretHandles(otherArgs);
    if (unresolved.length > 0) {
      const hasSecret = unresolved.some((h) => h.startsWith("{{secret:"));
      return {
        ok: false,
        error: hasSecret
          ? LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR
          : `Refusing to inject secret handle outside \`command\` / \`secret_refs\` of ${toolName}: ${unresolved.join(", ")}`,
      };
    }
    return { ok: true };
  }
  if (toolName === "browser_type" || toolName === "type_text") {
    const otherArgs: Record<string, any> = { ...obj };
    delete otherArgs.text;
    const unresolved = findUnresolvedSecretHandles(otherArgs);
    if (unresolved.length > 0) {
      const hasSecret = unresolved.some((h) => h.startsWith("{{secret:"));
      return {
        ok: false,
        error: hasSecret
          ? LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR
          : `Refusing to inject secret handle outside \`text\` argument of ${toolName}: ${unresolved.join(", ")}`,
      };
    }
    return { ok: true };
  }
  const unresolved = findUnresolvedSecretHandles(obj);
  if (unresolved.length > 0) {
    const hasSecret = unresolved.some((h) => h.startsWith("{{secret:"));
    return {
      ok: false,
      error: hasSecret
        ? LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR
        : `Refusing to pass unresolved secret handle(s) (${unresolved.join(", ")}) to tool "${toolName}". Use \`run_shell\`/\`host_run_shell\` (\`secret_refs\`) or \`browser_type\`/\`type_text\` instead.`,
    };
  }
  return { ok: true };
}

export function buildSecretScrubVariants(secrets: string[]): string[] {
  const variants = new Set<string>();
  for (const raw of secrets) {
    if (typeof raw !== "string" || raw.length < 6) continue;
    variants.add(raw);

    const b64 = Buffer.from(raw, "utf8").toString("base64");
    const b64NoPad = b64.replace(/=+$/, "");
    if (b64.length >= 6) variants.add(b64);
    if (b64NoPad.length >= 6) variants.add(b64NoPad);

    const b64url = Buffer.from(raw, "utf8").toString("base64url");
    const b64urlNoPad = b64url.replace(/=+$/, "");
    if (b64url.length >= 6) variants.add(b64url);
    if (b64urlNoPad.length >= 6) variants.add(b64urlNoPad);

    const lowerPct = (s: string): string =>
      s.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());

    try {
      const urlEnc = encodeURIComponent(raw);
      const urlStrict = urlEnc.replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
      );
      const urlPlus = urlEnc.replace(/%20/g, "+");
      const urlStrictPlus = urlStrict.replace(/%20/g, "+");
      for (const candidate of [urlEnc, urlStrict, urlPlus, urlStrictPlus]) {
        if (candidate.length >= 6) variants.add(candidate);
        const lower = lowerPct(candidate);
        if (lower.length >= 6) variants.add(lower);
      }
    } catch {
      // ignore invalid surrogate strings
    }

    try {
      const uriEnc = encodeURI(raw);
      if (uriEnc.length >= 6) variants.add(uriEnc);
      const uriEncLower = lowerPct(uriEnc);
      if (uriEncLower.length >= 6) variants.add(uriEncLower);
    } catch {
      // ignore
    }

    const jsonEsc = JSON.stringify(raw).slice(1, -1);
    if (jsonEsc.length >= 6) variants.add(jsonEsc);
    const jsonHtmlEsc = jsonEsc
      .replace(/&/g, "\\u0026")
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e");
    if (jsonHtmlEsc.length >= 6) variants.add(jsonHtmlEsc);
    const jsonHtmlUpperEsc = jsonEsc
      .replace(/&/g, "\\u0026")
      .replace(/</g, "\\u003C")
      .replace(/>/g, "\\u003E");
    if (jsonHtmlUpperEsc.length >= 6) variants.add(jsonHtmlUpperEsc);

    if (raw.includes("\n")) {
      for (const line of raw.split(/\r?\n/)) {
        const trimmedLine = line.trim();
        if (trimmedLine.length >= 16 && !trimmedLine.startsWith("-----")) {
          variants.add(trimmedLine);
        }
      }
    }
  }
  return [...variants].sort((a, b) => b.length - a.length);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function scrubSecretValuesDeep<T>(val: T, secrets: string[]): T {
  const variants = buildSecretScrubVariants(secrets);
  if (variants.length === 0 || val === null || val === undefined) return val;

  const pattern = new RegExp(variants.map(escapeRegExp).join("|"), "g");
  const scrubStr = (text: string): string =>
    text.replace(pattern, () => "[REDACTED_SECRET]");

  const walk = (node: any): any => {
    if (node === null || node === undefined) return node;
    if (typeof node === "string") {
      return scrubStr(node);
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }
    if (typeof node === "object" && !Buffer.isBuffer(node)) {
      const obj = node as Record<string, any>;
      const copy: Record<string, any> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (k === "png_base64" && isPureBase64ImageBlob(v)) {
          copy[k] = v;
        } else if (k === "data" && isImagePayloadDataField(obj, v)) {
          copy[k] = v;
        } else {
          copy[k] = walk(v);
        }
      }
      return copy;
    }
    return node;
  };

  return walk(val);
}

export interface SecretRedactionPair {
  value: string;
  replacement: string;
}

export interface SecretPairReplacer {
  hasPairs: boolean;
  replaceText(text: string): { value: string; changed: boolean };
  replaceDeep<T>(
    val: T,
    skipKeys?: ReadonlySet<string>
  ): { value: T; changed: boolean };
}

export function createSecretPairReplacer(
  pairs: SecretRedactionPair[]
): SecretPairReplacer {
  const validPairs = Array.isArray(pairs)
    ? pairs
        .filter((p) => p && typeof p.value === "string" && p.value.length > 0)
        .map((p) => ({
          value: p.value,
          replacement: String(p.replacement ?? "[REDACTED_SECRET]"),
        }))
        .sort((a, b) => b.value.length - a.value.length)
    : [];

  if (validPairs.length === 0) {
    return {
      hasPairs: false,
      replaceText: (text: string) => ({ value: text, changed: false }),
      replaceDeep: <T>(val: T) => ({ value: val, changed: false }),
    };
  }

  const variantMap = new Map<string, string>();
  const addVariant = (variant: string, rep: string) => {
    if (variant && !variantMap.has(variant)) {
      variantMap.set(variant, rep);
    }
  };

  for (const { value, replacement } of validPairs) {
    const jsonEscapedRep = JSON.stringify(replacement).slice(1, -1);
    const jsonEsc = JSON.stringify(value).slice(1, -1);
    const jsonHtmlEsc = jsonEsc
      .replace(/&/g, "\\u0026")
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e");
    const jsonHtmlUpperEsc = jsonEsc
      .replace(/&/g, "\\u0026")
      .replace(/</g, "\\u003C")
      .replace(/>/g, "\\u003E");
    const jsonVariants = new Set<string>();
    if (jsonEsc && jsonEsc !== value) jsonVariants.add(jsonEsc);
    if (jsonHtmlEsc && jsonHtmlEsc !== value) jsonVariants.add(jsonHtmlEsc);
    if (jsonHtmlUpperEsc && jsonHtmlUpperEsc !== value) jsonVariants.add(jsonHtmlUpperEsc);

    addVariant(value, replacement);
    if (jsonEsc && jsonEsc !== value) {
      addVariant(jsonEsc, jsonEscapedRep);
    }

    if (value.length >= 6) {
      const variants = buildSecretScrubVariants([value]);
      for (const variant of variants) {
        if (variant.length < 6) continue;
        addVariant(variant, jsonVariants.has(variant) ? jsonEscapedRep : replacement);
      }
    }
  }

  const sortedVariants = [...variantMap.keys()].sort((a, b) => b.length - a.length);
  if (sortedVariants.length === 0) {
    return {
      hasPairs: false,
      replaceText: (text: string) => ({ value: text, changed: false }),
      replaceDeep: <T>(val: T) => ({ value: val, changed: false }),
    };
  }

  const regex = new RegExp(sortedVariants.map(escapeRegExp).join("|"), "g");
  const compositeVariants = sortedVariants.filter(
    (v) => v.includes("{{vault:") || v.includes("{{secret:")
  );
  const compositeRegex =
    compositeVariants.length > 0
      ? new RegExp(compositeVariants.map(escapeRegExp).join("|"), "g")
      : null;
  const HANDLE_SPAN_RE = /\{\{(?:vault|secret):[^}{}\s"\\]+\}\}/g;

  const replaceSegment = (seg: string): { value: string; changed: boolean } => {
    if (!seg) return { value: seg, changed: false };
    let changed = false;
    const next = seg.replace(regex, (match) => {
      const mapped = variantMap.get(match);
      if (mapped !== undefined && mapped !== match) {
        changed = true;
        return mapped;
      }
      return match;
    });
    return { value: changed ? next : seg, changed };
  };

  const replaceText = (text: string): { value: string; changed: boolean } => {
    if (typeof text !== "string" || text.length === 0) {
      return { value: text, changed: false };
    }
    if (!text.includes("{{vault:") && !text.includes("{{secret:")) {
      return replaceSegment(text);
    }

    let working = text;
    let compositeChanged = false;
    if (compositeRegex) {
      compositeRegex.lastIndex = 0;
      const nextWorking = working.replace(compositeRegex, (match) => {
        const mapped = variantMap.get(match);
        if (mapped !== undefined && mapped !== match) {
          compositeChanged = true;
          return mapped;
        }
        return match;
      });
      if (compositeChanged) {
        working = nextWorking;
      }
    }

    HANDLE_SPAN_RE.lastIndex = 0;
    let lastIndex = 0;
    let changed = compositeChanged;
    const parts: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = HANDLE_SPAN_RE.exec(working)) !== null) {
      if (m.index > lastIndex) {
        const res = replaceSegment(working.slice(lastIndex, m.index));
        if (res.changed) changed = true;
        parts.push(res.value);
      }
      const handle = m[0];
      const mapped = variantMap.get(handle);
      if (mapped !== undefined && mapped !== handle) {
        changed = true;
        parts.push(mapped);
      } else {
        parts.push(handle);
      }
      lastIndex = m.index + handle.length;
    }

    if (lastIndex === 0) {
      const res = replaceSegment(working);
      return {
        value: res.changed || compositeChanged ? res.value : text,
        changed: res.changed || compositeChanged,
      };
    }
    if (lastIndex < working.length) {
      const res = replaceSegment(working.slice(lastIndex));
      if (res.changed) changed = true;
      parts.push(res.value);
    }
    return { value: changed ? parts.join("") : text, changed };
  };

  const replaceDeep = <T>(
    val: T,
    skipKeys?: ReadonlySet<string>
  ): { value: T; changed: boolean } => {
    const walk = (node: any): { value: any; changed: boolean } => {
      if (node === null || node === undefined) {
        return { value: node, changed: false };
      }
      if (typeof node === "string") {
        return replaceText(node);
      }
      if (Array.isArray(node)) {
        let changed = false;
        const nextArr = node.map((item) => {
          const res = walk(item);
          if (res.changed) changed = true;
          return res.value;
        });
        return { value: changed ? nextArr : node, changed };
      }
      if (typeof node === "object" && !Buffer.isBuffer(node)) {
        const obj = node as Record<string, any>;
        let changed = false;
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(obj)) {
          if (
            skipKeys?.has(k) ||
            (k === "png_base64" && isPureBase64ImageBlob(v)) ||
            (k === "data" && isImagePayloadDataField(obj, v))
          ) {
            out[k] = v;
          } else {
            const res = walk(v);
            if (res.changed) changed = true;
            out[k] = res.value;
          }
        }
        return { value: changed ? out : obj, changed };
      }
      return { value: node, changed: false };
    };
    return walk(val);
  };

  return {
    hasPairs: true,
    replaceText,
    replaceDeep,
  };
}
