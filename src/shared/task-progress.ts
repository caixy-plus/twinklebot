import { containsInternalProgressDetails } from "./thinking-summary.js";

const TASK_STATUSES = ["pending", "in_progress", "completed", "blocked"] as const;

export interface TaskProgressStep {
  id: string;
  title: string;
  activeForm: string;
  status: (typeof TASK_STATUSES)[number];
}

function cleanTaskText(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return Array.from(text).length <= limit && !containsInternalProgressDetails(text) ? text : "";
}

export function normalizeTaskProgressSteps(value: unknown): TaskProgressStep[] | null {
  if (!Array.isArray(value) || value.length < 2 || value.length > 8) return null;
  const steps: TaskProgressStep[] = [];
  const ids = new Set<string>();
  for (const row of value) {
    if (row == null || typeof row !== "object") return null;
    const { id, status } = row;
    const title = cleanTaskText(row.title, 48);
    const activeForm = cleanTaskText(row.activeForm, 24);
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,32}$/.test(id) || ids.has(id) ||
        !title || !activeForm || !TASK_STATUSES.includes(status)) return null;
    ids.add(id);
    steps.push({ id, title, activeForm, status });
  }
  return steps.filter(({ status }) => status === "in_progress").length <= 1 ? steps : null;
}

export function taskProgressLabel(steps: TaskProgressStep[], locale: string, status = "running"): string {
  const en = locale === "en";
  switch (status) {
    case "waiting_screen": return en ? "Waiting for free screen…" : "等待空闲屏幕排队中";
    case "awaiting_approval": return en ? "Awaiting approval" : "等待确认当前操作";
    case "awaiting_choice": return en ? "Awaiting your choice" : "等待你的选择确认";
    case "paused": return en ? "Takeover active" : "已接管等待恢复";
  }
  const active = steps.find(({ status }) => status === "in_progress");
  if (active) return active.activeForm;
  if (steps.some(({ status }) => status === "blocked")) return en ? "Waiting to continue" : "等待继续";
  if (steps.every(({ status }) => status === "pending")) return en ? "Planning" : "正在规划";
  if (steps.every(({ status }) => status === "completed")) return en ? "Preparing the result" : "正在整理结果";
  return en ? "Preparing the next step" : "准备下一步";
}

export function hasIncompleteTaskSteps(
  steps: TaskProgressStep[] | null | undefined
): boolean {
  return Array.isArray(steps) && steps.length > 0 && steps.some((s) => s.status !== "completed");
}

function parseTaskStepsFromCallStep(step: any): TaskProgressStep[] | null {
  if (!step || typeof step !== "object") return null;
  if (step.type !== "function_call" || step.name !== "update_task_list") return null;
  let rawArgs: any = step.arguments ?? step.args;
  if (typeof rawArgs === "string") {
    try {
      rawArgs = JSON.parse(rawArgs);
    } catch {
      return null;
    }
  }
  if (!rawArgs || typeof rawArgs !== "object") return null;
  return normalizeTaskProgressSteps(rawArgs.steps);
}

/**
 * Extracts the latest `update_task_list` snapshot from the immediately preceding turn
 * (stopping at the previous `user_input` boundary).
 */
export function extractLatestTaskListFromHistory(
  history: unknown[],
  opts: { allowInterruptedResumeWrapper?: boolean } = {}
): TaskProgressStep[] | null {
  if (!Array.isArray(history) || history.length === 0) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    const step = history[i] as any;
    const parsed = parseTaskStepsFromCallStep(step);
    if (parsed) return parsed;
    if (step?.type === "user_input") {
      // Skip synthetic screenshot/notice/steer user_input wrappers so we still inspect the full prior turn
      const firstText = String(step?.content?.[0]?.text || "").trim();
      const isSynthetic =
        firstText === "Current screen:" ||
        firstText === "Current desktop screen:" ||
        firstText.startsWith("[System Notice") ||
        firstText.startsWith("[The user sent new follow-up instructions") ||
        (opts.allowInterruptedResumeWrapper === true &&
          firstText.startsWith("[Previous Unfinished Task Checklist"));
      if (!isSynthetic) break;
    }
  }
  return null;
}

/**
 * Formats an unfinished task checklist into a concise resume instruction for the model.
 */
export function formatResumeTaskChecklistNotice(
  steps: TaskProgressStep[],
  prevStatus = ""
): string {
  const statusTag = prevStatus ? ` (previous turn status: ${prevStatus})` : "";
  const lines = steps.map((s) => `- [${s.status}] ${s.id}: ${s.title}`);
  return [
    `[Previous Unfinished Task Checklist${statusTag}]`,
    ...lines,
    "If the user's message is continuing or resuming this task (e.g. '继续' / 'continue'), review the checklist and confirmed progress above, keep existing step IDs and 'completed' items, continue from the first unfinished item, and keep updating progress with update_task_list instead of restarting from scratch. If the user is switching to a different task, replace or ignore this checklist.",
  ].join("\n");
}
