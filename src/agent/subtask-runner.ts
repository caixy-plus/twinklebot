import type { ModelAdapter } from "../shared/config.js";
import { resolveUtilityModels } from "./router.js";
import { resolveTierMinThinking } from "./route-stats.js";
import { TOOL_DECLARATIONS, runTool } from "./tools.js";
import { HOST_TOOL_DECLARATIONS, runHostTool } from "./host-tools.js";
import { BOT_COLLAB_TOOL_DECLARATIONS } from "./bot-tools/declarations.js";
import { handleCollabBotTool, UNHANDLED_BOT_TOOL as UNHANDLED_COLLAB_TOOL } from "./bot-tools/collab-tools.js";
import { handleSystemBotTool } from "./bot-tools/system-tools.js";
import { userStep, toolResultSteps } from "./model.js";
import { redactSensitiveTokensInText } from "../lib/channel-integrations.js";
import { expandUserPath, isSensitiveFilePath, resolveCanonicalPath } from "../lib/file-attachments.js";
import {
  collectKnownBotSessionIds,
  isOtherBotPrivateWorkspacePath,
  resolveBotWorkspaceRoot,
} from "../lib/bot-workspace.js";
import { renderPromptSection } from "./prompt-registry.js";
import { findUnresolvedSecretHandles, LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR } from "./secret-resolver.js";

export const SUBTASK_READONLY_TOOLS = new Set([
  "read_file",
  "host_read_file",
  "web_search",
  "web_fetch",
  "workspace_search",
  "library_manage",
  "app_knowledge",
]);

const MAX_SUBTASK_STEPS = 8;
const DEFAULT_SUBTASK_STEPS = 6;
const DEFAULT_SUBTASK_TIMEOUT_MS = 90_000;
const MAX_SUBTASK_OUTPUT_CHARS = 8_000;

export function getSubtaskToolDeclarations(): any[] {
  const all = [
    ...TOOL_DECLARATIONS,
    ...HOST_TOOL_DECLARATIONS,
    ...BOT_COLLAB_TOOL_DECLARATIONS,
  ];
  return all.filter((d) => d && SUBTASK_READONLY_TOOLS.has(String(d.name || "")));
}

export interface RunSubtaskArgs {
  goal?: string;
  context_hints?: string;
  expected_format?: string;
  max_steps?: number;
}

export async function runSubtask(
  args: RunSubtaskArgs = {},
  ctx: Record<string, any> = {}
): Promise<Record<string, any>> {
  if (ctx.isSubtask) {
    return {
      ok: false,
      error: "run_subtask cannot be called recursively inside a subtask",
    };
  }

  const goal = String(args.goal || "").trim();
  if (!goal) {
    return { ok: false, error: "run_subtask requires a non-empty goal" };
  }

  const unresolvedInArgs = findUnresolvedSecretHandles({
    goal: args.goal,
    context_hints: args.context_hints,
    expected_format: args.expected_format,
  });
  if (unresolvedInArgs.length > 0) {
    const hasSecret = unresolvedInArgs.some((h) => h.startsWith("{{secret:"));
    return {
      ok: false,
      error: hasSecret
        ? LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR
        : `Refusing to pass unresolved secret handle(s) (${unresolvedInArgs.join(", ")}) into read-only subtask.`,
    };
  }

  const model: ModelAdapter | null = ctx.model || null;
  if (!model || typeof model.nextTurn !== "function") {
    return { ok: false, error: "model adapter unavailable for run_subtask" };
  }

  const requestedSteps = Number(args.max_steps);
  const maxSteps = Number.isFinite(requestedSteps)
    ? Math.max(1, Math.min(MAX_SUBTASK_STEPS, Math.round(requestedSteps)))
    : DEFAULT_SUBTASK_STEPS;

  const config = ctx.config || {};
  const { fastModel, fallbackModel } = resolveUtilityModels(config);
  const targetModel = fastModel || ctx.activeLlmModel || "gemini-3.8-flash";
  const subTools = getSubtaskToolDeclarations().filter((d) => {
    if (d.name === "host_read_file" && config?.hostExecutionMode === "off") {
      return false;
    }
    return true;
  });

  const subSystemInstruction = renderPromptSection("auxiliary/subtask-runner.md", "system", {
    maxOutputChars: MAX_SUBTASK_OUTPUT_CHARS,
  });

  const userPrompt = renderPromptSection("auxiliary/subtask-runner.md", "user", {
    goal,
    contextHints: args.context_hints ? String(args.context_hints).trim() : "",
    expectedFormat: args.expected_format ? String(args.expected_format).trim() : "",
  });

  const history: any[] = [userStep(userPrompt, null)];
  const toolsCalled: string[] = [];
  const parentSignal: AbortSignal | undefined = ctx.control?.signal;
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(), DEFAULT_SUBTASK_TIMEOUT_MS);
  const effectiveSignal =
    typeof AbortSignal?.any === "function" && parentSignal
      ? AbortSignal.any([parentSignal, timeoutCtrl.signal])
      : timeoutCtrl.signal;

  const workspaceSessionId = String(ctx.senderSessionId || ctx.senderBot?.id || "").trim();

  async function executeReadOnlyTool(name: string, callArgs: Record<string, any> = {}) {
    if (!SUBTASK_READONLY_TOOLS.has(name)) {
      return { ok: false, error: `tool "${name}" is not allowed in read-only subtask` };
    }

    const unresolvedInTool = findUnresolvedSecretHandles(callArgs);
    if (unresolvedInTool.length > 0) {
      const hasSecret = unresolvedInTool.some((h) => h.startsWith("{{secret:"));
      return {
        ok: false,
        error: hasSecret
          ? LEGACY_SECRET_REF_OUTSIDE_TYPE_ERROR
          : `Refusing to pass unresolved secret handle(s) (${unresolvedInTool.join(", ")}) to subtask tool "${name}".`,
      };
    }

    if (name === "read_file" || name === "host_read_file") {
      const rawPath = String(callArgs.path || "").trim();
      if (!rawPath) return { ok: false, error: "path is required" };
      const expanded = expandUserPath(rawPath);
      if (isSensitiveFilePath(expanded)) {
        return { ok: false, error: "access denied: sensitive file path blocked" };
      }
      const canonical = resolveCanonicalPath(expanded);
      if (!canonical) {
        return { ok: false, error: "access denied: unable to resolve symlink target" };
      }
      if (isSensitiveFilePath(canonical)) {
        return { ok: false, error: "access denied: sensitive file path blocked" };
      }
      const knownBotIds = collectKnownBotSessionIds(ctx.store) ?? config?.knownBotSessionIds;
      const canonicalBase =
        typeof config?.baseWorkspaceRoot === "string" && config.baseWorkspaceRoot.trim()
          ? resolveCanonicalPath(expandUserPath(config.baseWorkspaceRoot)) ||
            expandUserPath(config.baseWorkspaceRoot)
          : "";
      const canonicalConfig = {
        ...config,
        ...(canonicalBase ? { baseWorkspaceRoot: canonicalBase } : {}),
        ...(Array.isArray(config?.writeRoots)
          ? {
              writeRoots: config.writeRoots.map((r: any) => {
                if (typeof r !== "string" || !r.trim()) return r;
                const exp = expandUserPath(r);
                return resolveCanonicalPath(exp) || exp;
              }),
            }
          : {}),
        ...(knownBotIds !== undefined ? { knownBotSessionIds: knownBotIds } : {}),
      };
      if (
        workspaceSessionId &&
        (isOtherBotPrivateWorkspacePath(expanded, config, workspaceSessionId, knownBotIds) ||
          isOtherBotPrivateWorkspacePath(canonical, config, workspaceSessionId, knownBotIds) ||
          isOtherBotPrivateWorkspacePath(canonical, canonicalConfig, workspaceSessionId, knownBotIds))
      ) {
        return { ok: false, error: "access denied: file belongs to another Bot's private workspace" };
      }
      if (name === "host_read_file") {
        if (config?.hostExecutionMode === "off") {
          return { ok: false, error: "host execution is disabled" };
        }
        const workspaceRoot =
          resolveBotWorkspaceRoot({ config, sessionId: workspaceSessionId }) ||
          config?.writeRoots?.[0];
        const out = await runHostTool("host_read_file", callArgs, {
          signal: effectiveSignal,
          workspaceRoot,
          store: ctx.store,
        });
        return out?.result ?? out;
      }
      if (!ctx.executor) {
        return { ok: false, error: "sandbox executor unavailable for read_file" };
      }
      const out = await runTool("read_file", callArgs, ctx.executor, {
        signal: effectiveSignal,
      });
      return out?.result ?? out;
    }

    if (name === "library_manage") {
      const action = String(callArgs.action || "list").trim();
      if (action !== "list") {
        return {
          ok: false,
          error: "library_manage inside read-only subtask only supports action='list'",
        };
      }
    }

    const subCtx = {
      ...ctx,
      isSubtask: true,
    };
    const collabRes = await handleCollabBotTool(name, callArgs, subCtx);
    if (collabRes !== UNHANDLED_COLLAB_TOOL) return collabRes;
    const sysRes = await handleSystemBotTool(name, callArgs, subCtx);
    if (typeof sysRes !== "symbol") return sysRes;
    return { ok: false, error: `unsupported subtask tool: ${name}` };
  }

  let stepsUsed = 0;
  try {
    for (let stepNo = 1; stepNo <= maxSteps; stepNo++) {
      if (effectiveSignal.aborted) {
        return {
          ok: false,
          error: "subtask aborted or timed out",
          stepsUsed,
          toolsCalled,
        };
      }
      stepsUsed = stepNo;
      if (stepNo === maxSteps && maxSteps > 1) {
        history.push(
          userStep(
            renderPromptSection("auxiliary/subtask-runner.md", "final_step_nudge"),
            null
          )
        );
      }
      const turn = await model.nextTurn({
        model: targetModel,
        fallbackModel,
        thinkingLevel: resolveTierMinThinking("fast", config?.routing),
        timeoutMs: Math.min(45_000, DEFAULT_SUBTASK_TIMEOUT_MS),
        systemInstruction: subSystemInstruction,
        tools: subTools,
        input: history,
        signal: effectiveSignal,
      });

      if (turn?.usage && typeof ctx.onUsage === "function") {
        try {
          ctx.onUsage({
            model: turn.usedModel || targetModel,
            providerId: turn.usedProviderId || null,
            usage: turn.usage,
          });
        } catch {
          // ignore accounting errors
        }
      }

      if (Array.isArray(turn?.outputSteps) && turn.outputSteps.length > 0) {
        history.push(...turn.outputSteps);
      } else if (turn?.text || (Array.isArray(turn?.calls) && turn.calls.length > 0)) {
        const parts: any[] = [];
        if (turn.text) parts.push({ type: "text", text: turn.text });
        if (Array.isArray(turn.calls)) {
          for (const c of turn.calls) {
            parts.push({
              type: "function_call",
              id: c.id,
              name: c.name,
              arguments: c.args || {},
            });
          }
        }
        history.push({ type: "model_output", content: parts });
      }

      const calls = Array.isArray(turn?.calls) ? turn.calls : [];
      if (calls.length === 0) {
        const rawText = String(turn?.text || "").trim();
        const redacted = redactSensitiveTokensInText(rawText);
        const truncated = redacted.length > MAX_SUBTASK_OUTPUT_CHARS;
        const summary = truncated
          ? `${redacted.slice(0, MAX_SUBTASK_OUTPUT_CHARS)}\n...[truncated]...`
          : redacted;
        return {
          ok: true,
          summary: summary || "(subtask completed with empty output)",
          stepsUsed,
          toolsCalled,
          truncated,
        };
      }

      for (const call of calls) {
        toolsCalled.push(call.name);
        let res: any;
        try {
          res = await executeReadOnlyTool(call.name, call.args || {});
        } catch (err: any) {
          res = { ok: false, error: err?.message || String(err) };
        }
        history.push(...toolResultSteps(call, res, null));
      }
    }

    return {
      ok: true,
      summary: "Subtask reached step limit; partial tool calls completed.",
      stepsUsed,
      toolsCalled,
      truncated: false,
      reachedMaxSteps: true,
    };
  } catch (err: any) {
    return {
      ok: false,
      error: `run_subtask failed: ${err?.message || String(err)}`,
      stepsUsed,
      toolsCalled,
    };
  } finally {
    clearTimeout(timer);
  }
}
