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
