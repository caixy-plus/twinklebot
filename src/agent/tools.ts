import crypto from "node:crypto";
import type { ExecutorClient } from "../shared/config.js";
import { isBrowserAutomationTool } from "../shared/browser-automation.js";
import { windowsPathToWsl } from "../lib/wsl-ubuntu.js";
import {
  LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR,
  SECRET_HANDLE_RE,
  VAULT_HANDLE_RE,
  clearEphemeralSecrets,
  ephemeralSecrets,
  findUnresolvedSecretHandles,
  registerEphemeralSecret,
  resolveEphemeralSecretPlaceholders,
  resolveSecretHandle,
  resolveShellSecrets,
  scrubSecretValuesDeep,
} from "./secret-resolver.js";

export {
  clearEphemeralSecrets,
  ephemeralSecrets,
  registerEphemeralSecret,
  resolveEphemeralSecretPlaceholders,
};

const RISK_PROPERTY = {
  type: "string",
  enum: ["low", "medium", "high"],
  description:
    "Optional (OMIT for routine actions). Normal clicks, typing, navigation, login, search, saving, refreshing, and sandbox UI steps are auto-allowed — omit this field or use 'low'/'medium'. Reserve 'high' ONLY for the final irreversible real-world action (real-money checkout/payment, sending an outbound email/message, publishing publicly, or permanent irreplaceable deletion).",
};

const SECRET_INJECTABLE_TOOLS = new Set(["browser_type", "type_text"]);

export function hashScreenshot(buf: Buffer | null | undefined): string | null {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  return crypto.createHash("sha1").update(buf).digest("hex");
}

export const TOOL_DECLARATIONS = [
  {
    type: "function",
    name: "screenshot",
    description: "Take a screenshot of the current desktop display.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    type: "function",
    name: "click",
    description: "Click mouse at the specified desktop coordinates (x, y).",
    parameters: {
      type: "object",
      properties: {
        x: {
          type: "integer",
          description: "X coordinate in screenshot pixel space.",
        },
        y: {
          type: "integer",
          description: "Y coordinate in screenshot pixel space.",
        },
        button: {
          type: "string",
          enum: ["left", "middle", "right"],
          description: "Mouse button to click (default: 'left').",
        },
        double: {
          type: "boolean",
          description: "Whether to double click (default: false).",
        },
        risk: RISK_PROPERTY,
      },
      required: ["x", "y"],
    },
  },
  {
    type: "function",
    name: "type_text",
    description:
      "Type text into the focused desktop window (direct keystrokes for short single-line ASCII, clipboard paste for Unicode/multiline/credentials). Optionally presses Enter after typing. Use run_shell instead inside terminal windows.",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Text string to type/paste.",
        },
        press_enter: {
          type: "boolean",
          description: "Optional: press Return/Enter right after typing (default: false).",
        },
        risk: RISK_PROPERTY,
      },
      required: ["text"],
    },
  },
  {
    type: "function",
    name: "key",
    description: "Press a key or key combination (e.g. 'ctrl+l', 'Return', 'BackSpace').",
    parameters: {
      type: "object",
      properties: {
        combo: {
          type: "string",
          description: "Key combo to press.",
        },
        risk: RISK_PROPERTY,
      },
      required: ["combo"],
    },
  },
  {
    type: "function",
    name: "scroll",
    description: "Scroll the mouse wheel at the specified coordinates.",
    parameters: {
      type: "object",
      properties: {
        x: {
          type: "integer",
          description: "X coordinate in screenshot pixel space.",
        },
        y: {
          type: "integer",
          description: "Y coordinate in screenshot pixel space.",
        },
        direction: {
          type: "string",
          enum: ["up", "down", "left", "right"],
          description: "Scroll direction.",
        },
        amount: {
          type: "integer",
          description: "Number of scroll clicks (1-20, default: 3).",
        },
      },
      required: ["x", "y", "direction"],
    },
  },
  {
    type: "function",
    name: "drag",
    description: "Click and drag from (x1, y1) to (x2, y2).",
    parameters: {
      type: "object",
      properties: {
        x1: {
          type: "integer",
          description: "Start X coordinate in screenshot pixel space.",
        },
        y1: {
          type: "integer",
          description: "Start Y coordinate in screenshot pixel space.",
        },
        x2: {
          type: "integer",
          description: "End X coordinate in screenshot pixel space.",
        },
        y2: {
          type: "integer",
          description: "End Y coordinate in screenshot pixel space.",
        },
      },
      required: ["x1", "y1", "x2", "y2"],
    },
  },
  {
    type: "function",
    name: "list_windows",
    description: "List all open desktop windows with their IDs and titles.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    type: "function",
    name: "focus_window",
    description: "Bring a window to focus by its window ID.",
    parameters: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Window ID from list_windows.",
        },
      },
      required: ["id"],
    },
  },
  {
    type: "function",
    name: "run_shell",
    description: "Execute a bash shell command in the Ubuntu desktop environment. Batch related checks and use their output to verify the result.",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Bash command to execute.",
        },
        timeout: {
          type: "number",
          description: "Timeout in seconds (default: 120).",
        },
        secret_refs: {
          type: "array",
          description:
            "Optional list of vault/credential secret handles to inject cleanly into the shell process as environment variables or 0600 temporary files (never interpolated into command text).",
          items: {
            type: "object",
            properties: {
              ref: {
                type: "string",
                description:
                  "Secret handle such as {{vault:sec_xxxx}} or {{vault:sec_xxxx.field}}.",
              },
              env: {
                type: "string",
                description:
                  "Optional uppercase environment variable name (e.g. OPENAI_API_KEY).",
              },
              as_file: {
                type: "boolean",
                description:
                  "If true, write secret to a temporary 0600 file and expose its path in the env var.",
              },
            },
            required: ["ref"],
          },
        },
      },
      required: ["command"],
    },
  },
  {
    type: "function",
    name: "read_file",
    description:
      "Read UTF-8 content from a file (up to 200,000 characters). Optionally pass 1-based `start_line` and `end_line` to read only a slice with line numbers.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute file path to read.",
        },
        start_line: {
          type: "integer",
          description: "Optional 1-based start line number (inclusive).",
        },
        end_line: {
          type: "integer",
          description: "Optional 1-based end line number (inclusive).",
        },
      },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "write_file",
    description: "Write content to a file.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute file path to write.",
        },
        content: {
          type: "string",
          description: "Content to write to the file.",
        },
      },
      required: ["path", "content"],
    },
  },
  {
    type: "function",
    name: "edit_file",
    description:
      "Edit an existing file in place using exact `target` -> `replacement` substitution (fails if `target` is missing or ambiguous unless `replace_all: true`), or append text when `append: true`. Strongly preferred over rewriting whole files with `write_file` or piping shell commands.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute file path to edit or append.",
        },
        target: {
          type: "string",
          description: "Exact existing text block to replace (required unless `append: true`).",
        },
        replacement: {
          type: "string",
          description: "Replacement text (or text to append when `append: true`).",
        },
        append: {
          type: "boolean",
          description: "If true, append `replacement` to the end of the file (creates file if missing).",
        },
        replace_all: {
          type: "boolean",
          description: "If true, replace all occurrences of `target` instead of requiring a unique match.",
        },
      },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "open_url",
    description: "Open an HTTP/HTTPS URL (or safe local preview `file://` path inside this Bot's workspace) in this Bot's dedicated Google Chrome tab (sharing the Primary Profile login state via CDP).",
    parameters: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "HTTP, HTTPS, or workspace-scoped `file://` URL to open.",
        },
      },
      required: ["url"],
    },
  },
  {
    type: "function",
    name: "browser_snapshot",
    description:
      "Inspect the active Chrome tab via CDP, optionally navigating to `url`. When a target is hidden from DOM refs or needs human takeover, first load the guide with custom_skill_manage(action: \"get\", skill: \"builtin/browser-interaction\") if available. Returns DOM refs ([e1]..[eN]), open shadow and same-origin frame controls, iframes, challenge_detected and focused metadata without a screenshot.",
    parameters: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Optional HTTP/HTTPS URL (or workspace-scoped `file://` preview path) to open before taking the DOM snapshot.",
        },
        max_elements: {
          type: "integer",
          description: "Maximum number of interactive elements to return (1-200, default: 80).",
        },
        max_text: {
          type: "integer",
          description: "Maximum characters of visible page text to return (100-20000, default: 3000).",
        },
        wait_ms: {
          type: "integer",
          description: "Optional extra wait in milliseconds (0-5000) before capturing DOM snapshot on SPAs.",
        },
      },
      required: [],
    },
  },
  {
    type: "function",
    name: "browser_click",
    description:
      "Click an interactive browser element by its `[eN]` ref (e.g. 'e1', 'e3') returned by `browser_snapshot` WITHOUT taking a screenshot or guessing pixel coordinates. Automatically handles Shadow DOM / same-origin iframe refs, sticky-header occlusion fallback, post-click page navigation settle, and new tabs (`target=\"_blank\"` / `window.open`).",
    parameters: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "Element reference ID from `browser_snapshot` (e.g. 'e1', 'e5').",
        },
        risk: RISK_PROPERTY,
      },
      required: ["ref"],
    },
  },
  {
    type: "function",
    name: "browser_type",
    description:
      "Type or fill text into an input/textarea/contenteditable browser element by its `[eN]` ref (e.g. 'e2') returned by `browser_snapshot` WITHOUT taking a screenshot. Optionally submits (`submit: true`). For `<select>` dropdowns, use `browser_select` instead. Automatically returns the updated page snapshot.",
    parameters: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "Element reference ID from `browser_snapshot` (e.g. 'e2').",
        },
        text: {
          type: "string",
          description: "Text string to fill into the element.",
        },
        submit: {
          type: "boolean",
          description: "Whether to press Enter / submit the form after typing (default: false).",
        },
        clear: {
          type: "boolean",
          description: "Whether to clear existing input value before typing (default: true).",
        },
        risk: RISK_PROPERTY,
      },
      required: ["ref", "text"],
    },
  },
  {
    type: "function",
    name: "browser_tabs",
    description:
      "Manage tabs strictly inside this Bot's own dedicated Google Chrome window (`list`, `new`, `switch`, `close`). Never touches other Bots' windows or tabs.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "new", "switch", "close"],
          description: "Tab operation: 'list' open tabs in this Bot's window, 'new' to open a tab in this window, 'switch' to another tab by target_id/index, or 'close' a tab (cannot close the last tab).",
        },
        url: {
          type: "string",
          description: "Optional HTTP/HTTPS URL when `action` is 'new' (defaults to about:blank).",
        },
        target_id: {
          type: "string",
          description: "Target tab ID (from `browser_tabs(action='list')`) for 'switch' or 'close'.",
        },
        index: {
          type: "integer",
          description: "0-based tab index in this Bot's window for 'switch' or 'close'.",
        },
      },
      required: ["action"],
    },
  },
  {
    type: "function",
    name: "browser_scroll",
    description:
      "Scroll the active page (or a specific scrollable container by `ref`) inside this Bot's dedicated Chrome tab via CDP WITHOUT taking a screenshot or grabbing X11 focus, and return the refreshed DOM snapshot.",
    parameters: {
      type: "object",
      properties: {
        direction: {
          type: "string",
          enum: ["up", "down", "left", "right"],
          description: "Scroll direction (default: 'down').",
        },
        amount: {
          type: "integer",
          description: "Scroll distance in CSS pixels (50-5000, default: 600).",
        },
        ref: {
          type: "string",
          description: "Optional `[eN]` ref inside a scrollable container (e.g. modal or list) to scroll that container instead of the main window.",
        },
      },
      required: [],
    },
  },
  {
    type: "function",
    name: "browser_wait",
    description:
      "Wait in this Bot's dedicated Chrome tab until specified `text` appears, a `ref` exists, or `ms` elapses (or the SPA finishes rendering), then return a fresh DOM snapshot WITHOUT taking a screenshot.",
    parameters: {
      type: "object",
      properties: {
        ms: {
          type: "integer",
          description: "Milliseconds to wait when neither `text` nor `ref` is given (200-15000, default: 1500).",
        },
        text: {
          type: "string",
          description: "Optional visible text substring to wait for on the page before returning.",
        },
        ref: {
          type: "string",
          description: "Optional `[eN]` ref to wait for.",
        },
        timeout: {
          type: "number",
          description: "Max wait timeout in seconds when polling for `text`/`ref` (1-20, default: 10).",
        },
      },
      required: [],
    },
  },
  {
    type: "function",
    name: "browser_select",
    description:
      "Select an option in a native `<select>` dropdown element by its `[eN]` ref (matching `value` or visible `label`), firing full `input` and `change` events and returning the updated snapshot WITHOUT taking a screenshot.",
    parameters: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "Element reference ID of the `<select>` from `browser_snapshot` (e.g. 'e4').",
        },
        value: {
          type: "string",
          description: "Option `value` attribute to select.",
        },
        label: {
          type: "string",
          description: "Visible option text label to select (used when `value` is omitted or does not match).",
        },
      },
      required: ["ref"],
    },
  },
  {
    type: "function",
    name: "browser_upload_file",
    description:
      "Attach one or more local files inside Bot's Computer directly to an `<input type=\"file\">` element by its `[eN]` ref via CDP `DOM.setFileInputFiles`, bypassing OS file picker dialogs completely and returning the updated snapshot WITHOUT taking a screenshot.",
    parameters: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "Element reference ID of the `<input type=\"file\">` from `browser_snapshot` (including hidden file inputs).",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Array of absolute file paths inside Bot's Ubuntu computer to upload.",
        },
      },
      required: ["ref", "paths"],
    },
  },
];

export const SCREEN_CHANGING = new Set([
  "click",
  "type_text",
  "key",
  "scroll",
  "drag",
  "focus_window",
  "open_url",
]);

const ROUTE_MAP: Record<string, string> = {
  screenshot: "/screenshot",
  click: "/click",
  type_text: "/type",
  key: "/key",
  scroll: "/scroll",
  drag: "/drag",
  list_windows: "/windows",
  focus_window: "/focus",
  run_shell: "/shell",
  read_file: "/read",
  write_file: "/write",
  edit_file: "/edit",
  open_url: "/open_url",
  browser_snapshot: "/browser/snapshot",
  browser_click: "/browser/click",
  browser_type: "/browser/type",
  browser_tabs: "/browser/tabs",
  browser_scroll: "/browser/scroll",
  browser_wait: "/browser/wait",
  browser_select: "/browser/select",
  browser_upload_file: "/browser/upload",
};

export interface RunToolOptions {
  settleMs?: number;
  signal?: AbortSignal;
  prevScreenshotSha1?: string | null;
  store?: any;
  readVault?: () => any[];
  vaultItems?: any[];
  hostPlatform?: string;
  localBrowserExecutor?: (
    name: string,
    args: Record<string, any>,
    signal?: AbortSignal
  ) => Promise<any>;
}

const SANDBOX_FILE_TOOLS = new Set(["read_file", "write_file", "edit_file"]);

/**
 * Translates Windows drive paths (e.g. `C:\Users\...`) to WSL `/mnt/c/...`
 * when the Windows host dispatches file tools into the Ubuntu sandbox.
 */
export function normalizeSandboxFilePath(
  rawPath: unknown,
  platform: string = process.platform
): unknown {
  if (platform !== "win32" || typeof rawPath !== "string") return rawPath;
  const trimmed = rawPath.trim();
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return windowsPathToWsl(trimmed);
  }
  return rawPath;
}

export async function runTool(
  name: string,
  args: Record<string, any> | undefined,
  client: ExecutorClient,
  {
    settleMs = 150,
    signal,
    prevScreenshotSha1 = null,
    store,
    readVault,
    vaultItems,
    hostPlatform = process.platform,
    localBrowserExecutor,
  }: RunToolOptions = {}
): Promise<{ result: any; screenshot: Buffer | null }> {
  const route = ROUTE_MAP[name];
  if (!route) {
    return {
      result: { error: `unknown tool: ${name}` },
      screenshot: null,
    };
  }

  const { risk: _risk, ...cleanArgs } = args || {};
  let execArgs: Record<string, any> = { ...cleanArgs };
  let injectedSecrets: string[] = [];

  if (name === "run_shell") {
    if ("extra_env" in cleanArgs || "extra_files" in cleanArgs) {
      return {
        result: {
          error:
            "Caller-supplied extra_env or extra_files are not allowed on run_shell; use secret_refs or {{vault:...}} handles.",
        },
        screenshot: null,
      };
    }

    const nonRefArgs: Record<string, any> = { ...cleanArgs };
    delete nonRefArgs.secret_refs;
    const hasInlineSecret = Object.values(nonRefArgs).some(
      (v) => typeof v === "string" && v.includes("{{secret:")
    );
    if (hasInlineSecret) {
      return {
        result: { error: LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR },
        screenshot: null,
      };
    }

    const nonCommandShellArgs: Record<string, any> = { ...cleanArgs };
    delete nonCommandShellArgs.command;
    delete nonCommandShellArgs.secret_refs;
    const unresolvedInNonCommand = findUnresolvedSecretHandles(nonCommandShellArgs);
    if (unresolvedInNonCommand.length > 0) {
      const hasSecret = unresolvedInNonCommand.some((h) => h.startsWith("{{secret:"));
      return {
        result: {
          error: hasSecret
            ? LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR
            : `Refusing to inject secret handle outside \`command\` / \`secret_refs\` of run_shell: ${unresolvedInNonCommand.join(", ")}`,
        },
        screenshot: null,
      };
    }

    const needsShellSecretResolution =
      cleanArgs.secret_refs !== undefined ||
      (typeof cleanArgs.command === "string" && cleanArgs.command.includes("{{vault:")) ||
      findUnresolvedSecretHandles(cleanArgs).length > 0;

    if (needsShellSecretResolution) {
      const resolvedShell = resolveShellSecrets({
        command: typeof cleanArgs.command === "string" ? cleanArgs.command : "",
        secretRefs: cleanArgs.secret_refs,
        store,
        readVault,
        vaultItems,
        syntax: "posix",
      });
      if (!resolvedShell.ok) {
        return {
          result: { error: resolvedShell.error || "Failed to resolve shell secret handles" },
          screenshot: null,
        };
      }
      injectedSecrets = resolvedShell.secretValues;
      execArgs = {
        ...cleanArgs,
        command: resolvedShell.command,
        ...(Object.keys(resolvedShell.extraEnv).length > 0
          ? { extra_env: resolvedShell.extraEnv }
          : {}),
        ...(resolvedShell.extraFiles.length > 0
          ? {
              extra_files: resolvedShell.extraFiles.map((f) => ({
                env_var: f.envVar,
                content: f.content,
                ...(f.filenameHint ? { filename_hint: f.filenameHint } : {}),
              })),
            }
          : {}),
      };
    }
    delete execArgs.secret_refs;
  } else if (SECRET_INJECTABLE_TOOLS.has(name)) {
    const otherArgs: Record<string, any> = { ...cleanArgs };
    delete otherArgs.text;
    const hasSecretInOtherArg = Object.values(otherArgs).some(
      (v) => typeof v === "string" && v.includes("{{secret:")
    );
    if (hasSecretInOtherArg) {
      return {
        result: { error: LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR },
        screenshot: null,
      };
    }
    if (findUnresolvedSecretHandles(otherArgs).length > 0) {
      return {
        result: {
          error: `Refusing to inject secret handle outside \`text\` argument of ${name}.`,
        },
        screenshot: null,
      };
    }

    if (
      typeof cleanArgs.text === "string" &&
      (cleanArgs.text.includes("{{secret:") || cleanArgs.text.includes("{{vault:"))
    ) {
      let resolvedText = cleanArgs.text;
      const collected: string[] = [];

      if (resolvedText.includes("{{secret:")) {
        const ephem = resolveEphemeralSecretPlaceholders(resolvedText);
        if (ephem.missingSecret) {
          return {
            result: {
              error:
                "credential secret_ref expired or not found in host memory; call request_credential again",
            },
            screenshot: null,
          };
        }
        resolvedText = ephem.resolved;
        collected.push(...ephem.secretValues);
      }

      if (resolvedText.includes("{{vault:")) {
        let vaultErr: string | null = null;
        const vaultRe = new RegExp(VAULT_HANDLE_RE.source, "g");
        resolvedText = resolvedText.replace(vaultRe, (full) => {
          const res = resolveSecretHandle(full, { store, readVault, vaultItems });
          if (!res.ok) {
            if (!vaultErr) vaultErr = res.error;
            return full;
          }
          collected.push(res.value);
          return res.value;
        });
        if (vaultErr) {
          return {
            result: { error: vaultErr },
            screenshot: null,
          };
        }
      }

      const remaining = findUnresolvedSecretHandles(resolvedText);
      if (remaining.length > 0) {
        return {
          result: {
            error: `Unresolved secret handle(s) in ${name}: ${remaining.join(", ")}`,
          },
          screenshot: null,
        };
      }

      injectedSecrets = collected;
      execArgs = { ...cleanArgs, text: resolvedText, sensitive: true };
    }
  } else {
    const hasSecretArg = Object.values(cleanArgs).some(
      (v) => typeof v === "string" && v.includes("{{secret:")
    );
    if (hasSecretArg) {
      return {
        result: { error: LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR },
        screenshot: null,
      };
    }
    const unresolved = findUnresolvedSecretHandles(cleanArgs);
    if (unresolved.length > 0) {
      const hasSecret = unresolved.some((h) => h.startsWith("{{secret:"));
      return {
        result: {
          error: hasSecret
            ? LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR
            : `Refusing to inject vault secret outside run_shell, browser_type, or type_text: ${unresolved.join(", ")}`,
        },
        screenshot: null,
      };
    }
  }
  if (SANDBOX_FILE_TOOLS.has(name) && typeof execArgs.path === "string") {
    execArgs.path = normalizeSandboxFilePath(execArgs.path, hostPlatform);
  }
  const callOptions = signal ? { signal } : undefined;

  try {
    const rawRes: any =
      localBrowserExecutor && isBrowserAutomationTool(name)
        ? await localBrowserExecutor(name, execArgs, signal)
        : callOptions
          ? await client.call(route, execArgs, callOptions)
          : await client.call(route, execArgs);
    const res: any = injectedSecrets.length
      ? scrubSecretValuesDeep(rawRes, injectedSecrets)
      : rawRes;

    if (name === "screenshot") {
      const screenshot = res?.png_base64
        ? Buffer.from(res.png_base64, "base64")
        : null;
      return {
        result: {
          ok: true,
          width: res?.width ?? 1440,
          height: res?.height ?? 900,
        },
        screenshot,
      };
    }

    let screenshot: Buffer | null = null;
    if (SCREEN_CHANGING.has(name)) {
      if (settleMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, settleMs));
      }
      if (signal?.aborted) {
        return { result: res, screenshot: null };
      }
      const shot: any = callOptions
        ? await client.call("/screenshot", {}, callOptions)
        : await client.call("/screenshot", {});
      if (shot?.png_base64) {
        screenshot = Buffer.from(shot.png_base64, "base64");
        if (prevScreenshotSha1 && res && typeof res === "object") {
          const nextSha1 = hashScreenshot(screenshot);
          const changed = Boolean(nextSha1 && nextSha1 !== prevScreenshotSha1);
          res.screen_changed = changed;
          if (!changed) {
            res.screen_note = "Screen pixels did not change after this action";
          }
        }
      }
    }

    return { result: res, screenshot };
  } catch (err: any) {
    const rawExtraTabs = Array.isArray(err?.details?.tabs)
      ? { ...err.details }
      : {};
    const extraTabs = injectedSecrets.length
      ? scrubSecretValuesDeep(rawExtraTabs, injectedSecrets)
      : rawExtraTabs;
    const rawError = err?.message || String(err);
    const safeError = injectedSecrets.length
      ? scrubSecretValuesDeep(rawError, injectedSecrets)
      : rawError;
    return {
      result: { ...extraTabs, error: safeError },
      screenshot: null,
    };
  }
}
