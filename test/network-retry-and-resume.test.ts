import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGeminiDriver } from "../src/agent/providers/gemini-driver.js";
import { createOpenAiCompatDriver } from "../src/agent/providers/openai-compat-driver.js";
import { createOpenAiResponsesDriver } from "../src/agent/providers/openai-responses-driver.js";
import { isTransientProviderError } from "../src/agent/providers/transport-errors.js";
import { createControl, runTask } from "../src/agent/loop.js";
import { createStore } from "../src/store/index.js";
import {
  extractLatestTaskListFromHistory,
  formatResumeTaskChecklistNotice,
  hasIncompleteTaskSteps,
} from "../src/shared/task-progress.js";

const SAMPLE_INPUT = [{ type: "user_input", content: [{ type: "text", text: "hi" }] }];

function jsonResponse(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("transport-errors treats ENOTFOUND as transient and rejects 402 billing errors", () => {
  const dnsErr = new TypeError("fetch failed", {
    cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.example.com"), { code: "ENOTFOUND" }),
  });
  assert.equal(isTransientProviderError(dnsErr), true);

  const billingErr = Object.assign(new Error("insufficient_quota: out of budget"), { status: 429 });
  assert.equal(isTransientProviderError(billingErr), false);
});

test("gemini driver retries transient network/503/429 errors with onRetry, aborts cleanly, and fails over fast on model-unavailable", async () => {
  let calls = 0;
  const retryEvents: Array<{ attempt: number; maxRetries: number; model: string }> = [];
  const driver = createGeminiDriver({
    apiKey: "test-key",
    retryDelaysMs: [1, 2, 3, 4],
    client: {
      interactions: {
        create: async () => {
          calls += 1;
          if (calls === 1) {
            throw new TypeError("fetch failed", {
              cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
            });
          }
          if (calls === 2) {
            throw Object.assign(new Error("HTTP 503 Service Unavailable"), { status: 503 });
          }
          if (calls === 3) {
            throw Object.assign(new Error("HTTP 429 Too Many Requests"), { status: 429 });
          }
          return {
            status: "completed",
            steps: [{ type: "model_output", content: [{ type: "text", text: "gemini recovered" }] }],
            usage: { input_tokens: 10, output_tokens: 4 },
          };
        },
      },
    },
  });

  const turn = await driver.nextTurn({
    model: "gemini-4-argon",
    input: SAMPLE_INPUT,
    onRetry: (info) => retryEvents.push({ attempt: info.attempt, maxRetries: info.maxRetries, model: info.model }),
  });
  assert.equal(turn.text, "gemini recovered");
  assert.equal(calls, 4);
  assert.deepEqual(retryEvents, [
    { attempt: 1, maxRetries: 4, model: "gemini-4-argon" },
    { attempt: 2, maxRetries: 4, model: "gemini-4-argon" },
    { attempt: 3, maxRetries: 4, model: "gemini-4-argon" },
  ]);

  // Billing quota error (402) does not retry
  let billingCalls = 0;
  const billingDriver = createGeminiDriver({
    apiKey: "test-key",
    retryDelaysMs: [1, 2],
    client: {
      interactions: {
        create: async () => {
          billingCalls += 1;
          throw Object.assign(new Error("HTTP 402 insufficient_quota"), { status: 402 });
        },
      },
    },
  });
  await assert.rejects(() =>
    billingDriver.nextTurn({ model: "gemini-4-argon", input: SAMPLE_INPUT })
  );
  assert.equal(billingCalls, 1);

  // AbortSignal immediately cancels pending retry sleep
  const ctrl = new AbortController();
  let abortCalls = 0;
  const abortDriver = createGeminiDriver({
    apiKey: "test-key",
    retryDelaysMs: [5000],
    client: {
      interactions: {
        create: async () => {
          abortCalls += 1;
          setTimeout(() => ctrl.abort(new Error("user stopped")), 20);
          throw new TypeError("fetch failed");
        },
      },
    },
  });
  await assert.rejects(() =>
    abortDriver.nextTurn({ model: "gemini-4-argon", input: SAMPLE_INPUT, signal: ctrl.signal })
  );
  assert.equal(abortCalls, 1);

  // Distinct fallbackModel fails over immediately on 503 availability error
  const seenModels: string[] = [];
  const failoverDriver = createGeminiDriver({
    apiKey: "test-key",
    retryDelaysMs: [1, 2],
    client: {
      interactions: {
        create: async (params: any) => {
          seenModels.push(params.model);
          if (seenModels.length === 1) {
            throw Object.assign(new Error("503 model unavailable"), { status: 503 });
          }
          return {
            status: "completed",
            steps: [{ type: "model_output", content: [{ type: "text", text: "fallback ok" }] }],
          };
        },
      },
    },
  });
  const fbTurn = await failoverDriver.nextTurn({
    model: "gemini-4-argon",
    fallbackModel: "gemini-4-hydrogen",
    input: SAMPLE_INPUT,
  });
  assert.equal(fbTurn.text, "fallback ok");
  assert.deepEqual(seenModels, ["gemini-4-argon", "gemini-4-hydrogen"]);
});

test("openai-compat and openai-responses drivers recover across 3 consecutive transient drops and emit onRetry", async () => {
  let compatCalls = 0;
  const compatRetries: number[] = [];
  const compatDriver = createOpenAiCompatDriver({
    apiKey: "sk-test",
    baseUrl: "https://api.example.com/v1",
    retryDelaysMs: [1, 2, 3, 4],
    fetchImpl: async () => {
      compatCalls += 1;
      if (compatCalls <= 3) {
        throw new TypeError("fetch failed");
      }
      return jsonResponse({
        model: "gpt-4o",
        choices: [{ message: { role: "assistant", content: "compat ok" } }],
      });
    },
  });
  const compatRes = await compatDriver.nextTurn({
    model: "gpt-4o",
    input: SAMPLE_INPUT,
    onRetry: (info) => compatRetries.push(info.attempt),
  });
  assert.equal(compatRes.text, "compat ok");
  assert.deepEqual(compatRetries, [1, 2, 3]);

  let respCalls = 0;
  const respRetries: number[] = [];
  const respDriver = createOpenAiResponsesDriver({
    apiKey: "sk-test",
    baseUrl: "https://api.openai.com/v1",
    retryDelaysMs: [1, 2, 3, 4],
    fetchImpl: async () => {
      respCalls += 1;
      if (respCalls <= 3) {
        throw new TypeError("terminated");
      }
      return jsonResponse({
        model: "gpt-5",
        output: [{ type: "message", content: [{ type: "output_text", text: "responses ok" }] }],
        usage: { input_tokens: 5, output_tokens: 3 },
      });
    },
  });
  const respRes = await respDriver.nextTurn({
    model: "gpt-5",
    input: SAMPLE_INPUT,
    onRetry: (info) => respRetries.push(info.attempt),
  });
  assert.equal(respRes.text, "responses ok");
  assert.deepEqual(respRetries, [1, 2, 3]);
});

test("runTask emits retry thinking_summary when driver reports transient retry", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-loop-retry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const bot = store.createSession({ title: "RetryBot" });
  const events: any[] = [];

  const res = await runTask({
    sessionId: bot.id,
    userText: "测试网络重试提示",
    deps: {
      store,
      config: { sandboxMode: "full", hostExecutionMode: "off" },
      emit: (ev: any) => events.push(ev),
      executor: { async call() { return { exit_code: 0, stdout: "ok", stderr: "" }; } },
      model: {
        nextTurn: async ({ onRetry }: any) => {
          onRetry?.({ attempt: 1, maxRetries: 4, delayMs: 1000, model: "gemini-4-argon", error: "fetch failed" });
          return { text: "已完成", calls: [], outputSteps: [{ type: "model_output", text: "已完成" }] };
        },
      },
    },
    control: createControl(),
  });

  assert.equal(res.status, "done", res.text);
  assert.equal(res.text, "已完成");
  const retryEvt = events.find((e) => e.type === "thinking_summary" && e.source === "retry");
  assert.ok(retryEvt, "Expected thinking_summary with source='retry'");
  assert.match(retryEvt.text, /1\/4/);
});

test("task-progress helpers extract unfinished checklist from history and runTask injects it on '继续'", async (t) => {
  const steps = [
    { id: "s1", title: "读取配置", activeForm: "读取配置中", status: "completed" as const },
    { id: "s2", title: "更新代码", activeForm: "更新代码中", status: "in_progress" as const },
    { id: "s3", title: "运行测试", activeForm: "运行测试中", status: "pending" as const },
  ];
  assert.equal(hasIncompleteTaskSteps(steps), true);
  assert.equal(hasIncompleteTaskSteps(steps.map((s) => ({ ...s, status: "completed" as const }))), false);

  const history = [
    { type: "user_input", content: [{ type: "text", text: "帮我完成重构" }] },
    { type: "function_call", call_id: "c1", name: "update_task_list", arguments: JSON.stringify({ steps }) },
    { type: "function_result", call_id: "c1", name: "update_task_list", result: '{"ok":true}' },
  ];
  assert.deepEqual(extractLatestTaskListFromHistory(history), steps);
  assert.match(formatResumeTaskChecklistNotice(steps, "stopped"), /s1: 读取配置/);
  assert.match(formatResumeTaskChecklistNotice(steps, "stopped"), /s2: 更新代码/);

  // Real runTask integration: interrupted turn with unfinished checklist followed by "继续"
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-resume-checklist-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const bot = store.createSession({ title: "ResumeBot" });
  store.saveHistory(bot.id, history);
  store.updateSession(bot.id, { status: "stopped" });

  let seenPromptText = "";
  let exposedUpdateTaskList = false;
  const res = await runTask({
    sessionId: bot.id,
    userText: "继续",
    deps: {
      store,
      enableBotTools: true,
      config: { sandboxMode: "full", hostExecutionMode: "off", settleMs: 0, autoRoute: false, autoMemoryExtract: false, autoExperienceReflect: false },
      emit: () => {},
      executor: { async call() { return { exit_code: 0, stdout: "ok", stderr: "" }; } },
      model: {
        nextTurn: async ({ input, tools }: any) => {
          const lastUser = [...(input || [])].reverse().find((s: any) => s?.type === "user_input");
          seenPromptText = String(lastUser?.content?.[0]?.text || "");
          exposedUpdateTaskList = (tools || []).some((tool: any) => tool?.name === "update_task_list");
          return { text: "已沿用原清单继续完成 s2 与 s3", calls: [], outputSteps: [{ type: "model_output", text: "已沿用原清单继续完成 s2 与 s3" }] };
        },
      },
    },
    control: createControl(),
  });

  assert.equal(res.status, "done", res.text);
  assert.equal(exposedUpdateTaskList, true, "update_task_list must remain available on resume");
  assert.match(seenPromptText, /\[Previous Unfinished Task Checklist \(previous turn status: stopped\)\]/);
  assert.match(seenPromptText, /\[completed\] s1: 读取配置/);
  assert.match(seenPromptText, /\[in_progress\] s2: 更新代码/);
  assert.match(seenPromptText, /继续/);

  // Completed checklist must NOT be re-injected on the next turn
  const completedHistory = [
    { type: "user_input", content: [{ type: "text", text: "收尾" }] },
    {
      type: "function_call",
      call_id: "c2",
      name: "update_task_list",
      arguments: JSON.stringify({ steps: steps.map((s) => ({ ...s, status: "completed" })) }),
    },
    { type: "function_result", call_id: "c2", name: "update_task_list", result: '{"ok":true}' },
    { type: "model_output", content: [{ type: "text", text: "全部完成" }] },
  ];
  store.saveHistory(bot.id, completedHistory);
  let nextPromptText = "";
  await runTask({
    sessionId: bot.id,
    userText: "继续聊聊别的",
    deps: {
      store,
      enableBotTools: true,
      config: { sandboxMode: "full", hostExecutionMode: "off", settleMs: 0, autoRoute: false, autoMemoryExtract: false, autoExperienceReflect: false },
      emit: () => {},
      executor: { async call() { return { exit_code: 0, stdout: "ok", stderr: "" }; } },
      model: {
        nextTurn: async ({ input }: any) => {
          const lastUser = [...(input || [])].reverse().find((s: any) => s?.type === "user_input");
          nextPromptText = String(lastUser?.content?.[0]?.text || "");
          return { text: "好的", calls: [], outputSteps: [{ type: "model_output", text: "好的" }] };
        },
      },
    },
    control: createControl(),
  });
  assert.equal(nextPromptText.includes("[Previous Unfinished Task Checklist"), false);
});

test("unfinished task checklist survives mid-turn steer and failed resume turn, but not a completed resume turn", async (t) => {
  const steps = [
    { id: "s1", title: "分析问题", activeForm: "分析中", status: "completed" as const },
    { id: "s2", title: "实施修复", activeForm: "修复中", status: "in_progress" as const },
  ];
  const steeredHistory = [
    { type: "user_input", content: [{ type: "text", text: "帮我修复 bug" }] },
    { type: "function_call", call_id: "c1", name: "update_task_list", arguments: JSON.stringify({ steps }) },
    { type: "function_result", call_id: "c1", name: "update_task_list", result: '{"ok":true}' },
    {
      type: "user_input",
      content: [{ type: "text", text: "[The user sent new follow-up instructions while you were working. Immediately adjust based on completed progress and the new instructions below, then continue.]\n顺便加个日志" }],
    },
  ];
  assert.deepEqual(extractLatestTaskListFromHistory(steeredHistory), steps);

  const failedResumeHistory = [
    ...steeredHistory.slice(0, 3),
    {
      type: "user_input",
      content: [{ type: "text", text: `${formatResumeTaskChecklistNotice(steps, "stopped")}\n\n继续` }],
    },
    {
      type: "model_output",
      content: [{ type: "text", text: "中途异常中断" }],
    },
  ];
  assert.equal(extractLatestTaskListFromHistory(failedResumeHistory), null);
  assert.deepEqual(
    extractLatestTaskListFromHistory(failedResumeHistory, { allowInterruptedResumeWrapper: true }),
    steps
  );

  // Integration: stopped resume turn followed by "继续" still injects the checklist with status "stopped"
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-resume-after-fail-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const bot = store.createSession({ title: "ResumeAfterFailBot" });
  store.saveHistory(bot.id, failedResumeHistory);
  store.updateSession(bot.id, { status: "stopped" });

  let seenPromptText = "";
  await runTask({
    sessionId: bot.id,
    userText: "继续",
    deps: {
      store,
      enableBotTools: true,
      config: { sandboxMode: "full", hostExecutionMode: "off", settleMs: 0, autoRoute: false, autoMemoryExtract: false, autoExperienceReflect: false },
      emit: () => {},
      executor: { async call() { return { exit_code: 0, stdout: "ok", stderr: "" }; } },
      model: {
        nextTurn: async ({ input }: any) => {
          const lastUser = [...(input || [])].reverse().find((s: any) => s?.type === "user_input");
          seenPromptText = String(lastUser?.content?.[0]?.text || "");
          return { text: "继续完成", calls: [], outputSteps: [{ type: "model_output", text: "继续完成" }] };
        },
      },
    },
    control: createControl(),
  });
  assert.match(seenPromptText, /\[Previous Unfinished Task Checklist \(previous turn status: stopped\)\]/);
  assert.match(seenPromptText, /\[in_progress\] s2: 实施修复/);

  // Integration: when prior resume turn completed ("done"), do NOT keep re-injecting the old checklist
  store.saveHistory(bot.id, failedResumeHistory);
  store.updateSession(bot.id, { status: "done" });
  let afterDonePromptText = "";
  await runTask({
    sessionId: bot.id,
    userText: "换个话题",
    deps: {
      store,
      enableBotTools: true,
      config: { sandboxMode: "full", hostExecutionMode: "off", settleMs: 0, autoRoute: false, autoMemoryExtract: false, autoExperienceReflect: false },
      emit: () => {},
      executor: { async call() { return { exit_code: 0, stdout: "ok", stderr: "" }; } },
      model: {
        nextTurn: async ({ input }: any) => {
          const lastUser = [...(input || [])].reverse().find((s: any) => s?.type === "user_input");
          afterDonePromptText = String(lastUser?.content?.[0]?.text || "");
          return { text: "好的", calls: [], outputSteps: [{ type: "model_output", text: "好的" }] };
        },
      },
    },
    control: createControl(),
  });
  assert.equal(afterDonePromptText.includes("[Previous Unfinished Task Checklist"), false);
});

test("runTask resets stream progress dedup label after onRetry", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-stream-retry-reset-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const bot = store.createSession({ title: "StreamResetBot" });
  const summaries: Array<{ source: string; text: string }> = [];

  const res = await runTask({
    sessionId: bot.id,
    userText: "测试重试后重新展示相同流式进度标签",
    deps: {
      store,
      config: { sandboxMode: "full", hostExecutionMode: "off", settleMs: 0, autoRoute: false, autoMemoryExtract: false, autoExperienceReflect: false },
      emit: (ev: any) => {
        if (ev?.type === "thinking_summary") {
          summaries.push({ source: String(ev.source || ""), text: String(ev.text || "") });
        }
      },
      executor: { async call() { return { exit_code: 0, stdout: "ok", stderr: "" }; } },
      model: {
        nextTurn: async ({ onStreamProgress, onRetry }: any) => {
          const progress = { phase: "thinking", elapsedMs: 3_000, reasoningChars: 120, contentChars: 0, toolArgChars: 0 };
          onStreamProgress?.(progress);
          onRetry?.({ attempt: 1, maxRetries: 4, delayMs: 1000, model: "gemini-4-argon", error: "fetch failed" });
          onStreamProgress?.(progress);
          return { text: "恢复完成", calls: [], outputSteps: [{ type: "model_output", text: "恢复完成" }] };
        },
      },
    },
    control: createControl(),
  });

  assert.equal(res.status, "done");
  const streamEvents = summaries.filter((s) => s.source === "stream");
  const retryIdx = summaries.findIndex((s) => s.source === "retry");
  assert.ok(retryIdx >= 0, "Expected retry summary event");
  assert.equal(streamEvents.length, 2, `Expected identical stream label to re-emit after retry, got: ${JSON.stringify(summaries)}`);
  assert.equal(streamEvents[0].text, streamEvents[1].text);
});

test("runTask forwards recentContextExcerpt for multi-turn memory confirmation replies", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-mem-confirm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const bot = store.createSession({ title: "MemoryConfirmBot" });
  store.appendEvent(bot.id, { type: "user", text: "以后回答都用简洁要点" });
  store.appendEvent(bot.id, { type: "answer", text: "要不要帮你把这条规则存到全局记忆还是当前 Bot？" });

  let capturedSummarizePrompt = "";
  const summarizeDone = new Promise<void>((resolve) => {
    void runTask({
      sessionId: bot.id,
      userText: "存全局",
      deps: {
        store,
        enableBotTools: true,
        config: { sandboxMode: "full", hostExecutionMode: "off", settleMs: 0, autoRoute: false, autoMemoryExtract: true, autoExperienceReflect: false },
        emit: () => {},
        executor: { async call() { return { exit_code: 0, stdout: "ok", stderr: "" }; } },
        model: {
          nextTurn: async () => ({ text: "好的", calls: [], outputSteps: [{ type: "model_output", text: "好的" }] }),
          summarizeTurn: async ({ input }: any) => {
            capturedSummarizePrompt = String(input?.[0]?.content?.[0]?.text || "");
            resolve();
            return { text: '{"memories":[]}', calls: [], outputSteps: [] };
          },
        },
      },
      control: createControl(),
    });
  });

  await Promise.race([
    summarizeDone,
    new Promise((_r, reject) => setTimeout(() => reject(new Error("summarizeTurn was not called for confirmation reply")), 2000)),
  ]);
  assert.match(capturedSummarizePrompt, /以后回答都用简洁要点/);
  assert.match(capturedSummarizePrompt, /全局记忆/);
});

test("host_write_file to a sibling prefix path does not broadcast library_updated", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-sibling-prefix-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const bot = store.createSession({ title: "PrefixBot" });
  const workspaceBase = path.join(dir, "workspaces");
  const siblingDir = path.join(workspaceBase, `${bot.id}-sibling`);
  fs.mkdirSync(siblingDir, { recursive: true });
  const siblingFile = path.join(siblingDir, "note.txt");
  const broadcasts: any[] = [];
  let step = 0;

  const res = await runTask({
    sessionId: bot.id,
    userText: "写文件",
    deps: {
      store,
      enableBotTools: true,
      broadcastGlobal: (ev: any) => broadcasts.push(ev),
      config: {
        sandboxMode: "full",
        hostExecutionMode: "always",
        writeRoots: [workspaceBase],
        botWorkspaceBaseDir: workspaceBase,
        settleMs: 0,
        autoRoute: false,
        autoMemoryExtract: false,
        autoExperienceReflect: false,
      },
      emit: () => {},
      executor: { async call() { return { exit_code: 0, stdout: "ok", stderr: "" }; } },
      model: {
        nextTurn: async () => {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              calls: [{ id: "w1", name: "host_write_file", args: { path: siblingFile, content: "hello" } }],
              outputSteps: [{ type: "function_call", id: "w1", name: "host_write_file", arguments: { path: siblingFile, content: "hello" } }],
            };
          }
          return { text: "完成", calls: [], outputSteps: [{ type: "model_output", text: "完成" }] };
        },
      },
    },
    control: createControl(),
  });

  assert.equal(res.status, "done");
  assert.equal(
    broadcasts.some((b) => b?.type === "library_updated"),
    false,
    `Sibling path ${siblingFile} must not trigger library_updated`
  );
});
