import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStore } from "../src/store/index.js";
import { createRunner } from "../src/agent/runner.js";
import { runTask } from "../src/agent/loop.js";
import { createServer } from "../src/server/index.js";
import {
  isExplicitStopCommand,
  detectSemanticStopIntent,
} from "../src/agent/stop-detector.js";
import {
  fallbackThinkingSummary,
  sanitizeThinkingSummary,
  summarizeThinkingProgress,
} from "../src/agent/thinking-summarizer.js";

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinklebot-queue-sum-"));
  const store = createStore(path.join(dir, "data"));
  return {
    dir,
    store,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test("isExplicitStopCommand recognizes explicit stop phrases and ignores normal tasks/queries", () => {
  for (const cmd of [
    "停下",
    "停止",
    "停",
    "别做了",
    "算了，别做了",
    "请停止当前任务",
    "stop",
    "Stop!",
    "please stop",
    "abort",
    "cancel",
  ]) {
    assert.equal(isExplicitStopCommand(cmd), true, `expected stop for: ${cmd}`);
  }

  for (const nonStop of [
    "帮我查一下 stop words 是什么",
    "把 nginx 服务停止然后重启",
    "stop docker container",
    "顺便把刚才的文件也发给我",
    "继续执行下一步",
  ]) {
    assert.equal(isExplicitStopCommand(nonStop), false, `expected non-stop for: ${nonStop}`);
  }
});

test("detectSemanticStopIntent uses gemini-4-hydrogen (low thinking) for ambiguous short stop cues", async () => {
  const summaryCalls: any[] = [];
  const modelYes = {
    async summarizeTurn(args: any) {
      summaryCalls.push(args);
      return { text: "YES", usedModel: "gemini-4-hydrogen" };
    },
  };
  const resYes = await detectSemanticStopIntent("先不用再查下去了吧", { model: modelYes as any });
  assert.equal(resYes.shouldStop, true);
  assert.equal(resYes.source, "model");
  assert.equal(summaryCalls[0].model, "gemini-4-hydrogen");
  assert.equal(summaryCalls[0].thinkingLevel, "low");

  const modelNo = {
    async summarizeTurn() {
      return { text: "NO", usedModel: "gemini-4-hydrogen" };
    },
  };
  const resNo = await detectSemanticStopIntent("把这个后台进程停掉看看", { model: modelNo as any });
  assert.equal(resNo.shouldStop, false);
  assert.equal(resNo.source, "model");

  const resNormal = await detectSemanticStopIntent("顺便帮我整理今天的日程安排", {
    model: {
      async summarizeTurn() {
        throw new Error("should not be called for non-cue messages");
      },
    } as any,
  });
  assert.equal(resNormal.shouldStop, false);
  assert.equal(resNormal.source, "rule");
});

test("summarizeThinkingProgress uses gemini-4-hydrogen (low thinking) and sanitizes out commands/paths", async () => {
  const calls: any[] = [];
  const model = {
    async summarizeTurn(args: any) {
      calls.push(args);
      return {
        text: "“正在查看服务器日志并排查异常”",
        usedModel: "gemini-4-hydrogen",
        usage: { input: 60, output: 18 },
      };
    },
  };

  const res = await summarizeThinkingProgress({
    model: model as any,
    userText: "帮我查一下 nginx 为什么报错",
    calls: [{ name: "run_shell", args: { command: "tail -n 50 /var/log/nginx/error.log" } }],
    stepNo: 1,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "gemini-4-hydrogen");
  assert.equal(calls[0].thinkingLevel, "none");
  assert.equal(res.text, "正在查看服务器日志并排查异常");
  assert.equal(/[\p{P}\p{S}\s]/u.test(res.text), false);
  assert.equal(res.usedModel, "gemini-4-hydrogen");

  await summarizeThinkingProgress({
    model: model as any,
    userText: "帮我查一下 nginx 为什么报错",
    calls: [{ name: "run_shell", args: { command: "tail -n 50 /var/log/nginx/error.log" } }],
    stepNo: 1,
    config: { routing: { thinkingLevels: { summary: "low" } } },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].thinkingLevel, "low");

  const leaked = sanitizeThinkingSummary(
    "正在执行 run_shell 查看 /Users/test/.env",
    fallbackThinkingSummary([{ name: "run_shell" }], 1)
  );
  assert.equal(leaked, "正在核查运行环境");

  const sampleToolCalls = [
    [],
    [{ name: "run_shell" }],
    [{ name: "host_run_shell" }],
    [{ name: "read_file" }],
    [{ name: "write_file" }],
    [{ name: "web_search" }],
    [{ name: "web_fetch" }],
    [{ name: "browser_snapshot" }],
    [{ name: "click" }],
    [{ name: "mcp__kimi_cu__click" }],
    [{ name: "mail_list" }],
    [{ name: "generate_image" }],
    [{ name: "send_file" }],
    [{ name: "send_bot_message" }],
    [{ name: "schedule_manage" }],
    [{ name: "memory_manage" }],
    [{ name: "custom_skill_manage" }],
    [{ name: "ask_user_choice" }],
  ];
  for (const c of sampleToolCalls) {
    const fb = fallbackThinkingSummary(c, 1);
    assert.ok(Array.from(fb).length > 0 && Array.from(fb).length < 10, `fallback < 10 chars: ${fb}`);
    assert.equal(/[\p{P}\p{S}\s]/u.test(fb), false, `fallback has no punctuation: ${fb}`);
  }
});

test("public mobile progress distinguishes opening an app, scrolling and inspecting the screen", () => {
  const summarize = (tool: string) => fallbackThinkingSummary([{ name: `mcp__mobile_mcp__${tool}` }], 2);
  assert.equal(summarize("mobile_launch_app"), "正在打开应用");
  assert.equal(summarize("mobile_swipe_on_screen"), "正在滑动页面");
  assert.equal(summarize("mobile_take_screenshot"), "正在查看手机");
});

test("a Bot publishes the active task phrase without requesting separate thinking summaries", async () => {
  const { store, cleanup } = createTempEnv();
  const session = store.createSession({ title: "Maintenance" });
  const events: any[] = [];
  let summaryCalls = 0;
  let turns = 0;
  const initial = [
    { id: "read", title: "查看应用日志", activeForm: "核对日志", status: "in_progress" },
    { id: "verify", title: "验证服务状态", activeForm: "验证服务", status: "pending" },
  ];
  const invalid = [initial[0], { ...initial[1], status: "in_progress" }];
  const next = [{ ...initial[0], status: "completed" }, invalid[1]];
  const privateLabel = [{ ...initial[0], activeForm: "run_shell /tmp/private" }, initial[1]];
  const snapshots = [initial, invalid, privateLabel, next];
  try {
    const result = await runTask({
      sessionId: session.id,
      userText: "检查应用日志并验证服务状态",
      deps: {
        store,
        enableBotTools: true,
        config: { settleMs: 0, autoRoute: false, autoMemoryExtract: false, autoExperienceReflect: false },
        emit: (event: any) => events.push(event),
        executor: { async call() { return { exit_code: 0, stdout: "ok", stderr: "" }; } },
        model: {
          async nextTurn() {
            const steps = snapshots[turns++];
            if (!steps) return { text: "检查完成。", calls: [], outputSteps: [{ type: "model_output", text: "检查完成。" }] };
            const call = { id: `task-${turns}`, name: "update_task_list", args: { steps } };
            const calls = turns === 1
              ? [{ id: "check-logs", name: "run_shell", args: { command: "ls" } }, call] : [call];
            return { text: "", calls, outputSteps: calls.map((tool) => ({ type: "function_call", ...tool })) };
          },
          async summarizeTurn() { summaryCalls++; return { text: "正在分析当前需求" }; },
        },
      },
    });
    assert.equal(result.status, "done");
    assert.deepEqual(events.filter(({ type }) => type === "task_progress").map(({ steps }) => steps), [initial, next]);
    assert.ok(events.findIndex(({ type }) => type === "task_progress") <
      events.findIndex(({ type, name }) => type === "action" && name === "run_shell"));
    assert.equal(summaryCalls, 0);
  } finally {
    cleanup();
  }
});

test("thinking summaries preserve complete phrases up to 15 characters and shorten longer output cleanly", () => {
  assert.equal(sanitizeThinkingSummary("正在比对本地模型的缓存命中结果"), "正在比对本地模型的缓存命中结果");
  assert.equal(sanitizeThinkingSummary("正在比对本地模型的缓存命中结果并核查账单"), "正在比对本地模型的缓存命中结…");
  assert.equal(sanitizeThinkingSummary("正在核对邮件内容，准备整理附件并发送回复"), "正在核对邮件内容");
  assert.equal(sanitizeThinkingSummary("Checking cache usage"), "Checking cache…");
  assert.equal(sanitizeThinkingSummary("Checking cache"), "Checking cache");
  assert.equal(sanitizeThinkingSummary("`run_shell`"), "正在思考推进任务");
});

test("thinking summaries skip salutations and reject fragments shorter than eight characters", () => {
  assert.equal(sanitizeThinkingSummary("蔡大哥", "正在核查运行环境"), "正在核查运行环境");
  assert.equal(sanitizeThinkingSummary("蔡大哥，我先核对最新缓存规则，再查看代码"), "正在核对最新缓存规则");
  assert.equal(sanitizeThinkingSummary("正在查", "正在核查运行环境"), "正在核查运行环境");
});

test("summarizeThinkingProgress and detectSemanticStopIntent honor bound routing.tiers instead of falling back to gemini-4-hydrogen", async () => {
  const seenModels: Array<{ model: string; fallbackModel?: string }> = [];
  const fakeModel = {
    async summarizeTurn(args: any) {
      seenModels.push({ model: args.model, fallbackModel: args.fallbackModel });
      return {
        text: args.systemInstruction.includes("YES or NO") ? "NO" : "正在整理回复",
        usedModel: args.model,
        usage: { input: 10, output: 4 },
      };
    },
  };
  const customRoutingConfig = {
    defaultModel: "gemini-4-argon",
    fastModel: "gemini-4-hydrogen",
    thinkingSummaryModel: "gemini-4-hydrogen",
    routing: {
      tiers: {
        fast: { providerId: "deepseek-c0a84aa3", model: "deepseek-flash" },
        medium: { providerId: "deepseek-c0a84aa3", model: "deepseek-v4-pro" },
        advanced: { providerId: "deepseek-c0a84aa3", model: "deepseek-v4-pro" },
      },
    },
  };

  await summarizeThinkingProgress({
    model: fakeModel as any,
    userText: "你好",
    config: customRoutingConfig,
    stepNo: 1,
  });
  await detectSemanticStopIntent("把这个后台进程停掉看看", {
    model: fakeModel as any,
    config: customRoutingConfig,
  });

  assert.equal(seenModels.length, 2);
  assert.deepEqual(seenModels.map(call => call.model), [
    "deepseek-c0a84aa3::deepseek-flash", "deepseek-c0a84aa3::deepseek-flash",
  ]);
  assert.equal(seenModels[0].fallbackModel, "deepseek-c0a84aa3::deepseek-flash");
  assert.equal(seenModels[1].fallbackModel, "deepseek-c0a84aa3::deepseek-v4-pro");
});

test("progress summary sends compact context and reuses the same action within a turn without billing again", async () => {
  const requests: any[] = [];
  const options = {
    userText: "整理邮件 " + "长".repeat(200),
    thoughts: ["PRIVATE_CHAIN_OF_THOUGHT"],
    calls: [{ name: "read_file", args: { path: "/tmp/private.txt" } }],
    cache: new Map<string, string>(),
    model: {
      async summarizeTurn(request: any) {
        requests.push(request);
        return { text: "正在查阅邮件内容", usage: { input: 21, output: 9 } };
      },
    } as any,
  };
  assert.ok((await summarizeThinkingProgress(options)).usage);
  assert.equal((await summarizeThinkingProgress({
    ...options,
    calls: [{ name: "read_file", args: { path: "/tmp/other.txt" } }],
  })).usage, null);
  assert.equal(requests.length, 1);
  const sentText = requests[0].input[0].content[0].text;
  assert.ok(Array.from(sentText).length <= 100);
  assert.ok(sentText.includes("正在查阅相关文件"));
  assert.doesNotMatch(sentText, /PRIVATE_CHAIN_OF_THOUGHT|private\.txt/);

  await summarizeThinkingProgress({ ...options, calls: [{ name: "web_search" }] });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].systemInstruction, requests[1].systemInstruction);
});

test("runTask emits single-sentence thinking_summary via gemini-4-hydrogen (low) without raw commands", async () => {
  const { store, cleanup } = createTempEnv();
  try {
    const s = store.createSession({ title: "Nori" });
    const events: any[] = [];
    let turnIdx = 0;

    const model = {
      async nextTurn() {
        turnIdx += 1;
        if (turnIdx === 1) {
          return {
            thoughts: ["Need to inspect disk space via df -h"],
            text: "",
            calls: [{ id: "c1", name: "run_shell", args: { command: "df -h" } }],
            outputSteps: [{ id: "c1", type: "function_call", name: "run_shell", args: { command: "df -h" } }],
            usage: { input: 20, output: 10 },
          };
        }
        return {
          thoughts: [],
          text: "磁盘空间充足。",
          calls: [],
          outputSteps: [{ type: "model_output", text: "磁盘空间充足。" }],
          usage: { input: 25, output: 15 },
        };
      },
      async summarizeTurn(args: any) {
        assert.equal(args.model, "gemini-4-hydrogen");
        assert.equal(args.thinkingLevel, "none");
        return {
          text: "正在核查磁盘空间！",
          usedModel: "gemini-4-hydrogen",
          usage: { input: 40, output: 14 },
        };
      },
    };

    const executor = {
      async call(route: any) {
        if (route === "/shell") {
          await new Promise((r) => setTimeout(r, 25));
          return { exit_code: 0, stdout: "Filesystem ...", stderr: "" };
        }
        return { png_base64: Buffer.from("png").toString("base64"), width: 1440, height: 900 };
      },
    };

    const res = await runTask({
      sessionId: s.id,
      userText: "检查磁盘空间",
      deps: {
        model,
        executor,
        store,
        config: { settleMs: 0 },
        emit: (e: any) => events.push(e),
      },
    });

    assert.equal(res.status, "done");
    const summaries = events.filter((e) => e.type === "thinking_summary");
    assert.ok(summaries.length >= 1);
    assert.ok(
      summaries.some((e) => e.text === "正在核查磁盘空间"),
      "should emit sanitized summary under 10 chars without punctuation"
    );
    for (const sum of summaries) {
      assert.ok(!sum.text.includes("df -h"));
      assert.ok(!sum.text.includes("run_shell"));
      assert.ok(Array.from(sum.text).length < 10, `expected < 10 chars: ${sum.text}`);
      assert.equal(/[\p{P}\p{S}\s]/u.test(sum.text), false, `expected zero punctuation: ${sum.text}`);
    }
  } finally {
    cleanup();
  }
});

test("runner.enqueue live-steers active runs immediately without blocking behind a user queue", async () => {
  const { store, cleanup } = createTempEnv();
  try {
    const s = store.createSession({ title: "Nori" });
    let releaseFirst;
    const firstGate = new Promise((r) => {
      releaseFirst = r;
    });
    const executionOrder: any[] = [];
    const controls: any[] = [];
    const steeredObserved: any[] = [];

    async function mockRunTask({ userText, deps, control }: any) {
      executionOrder.push(userText);
      controls.push(control);
      if (userText === "任务一") {
        await firstGate;
        assert.equal(control.stopped, false, "first task must NOT be stopped by follow-up message");
      }
      deps.emit({ type: "answer", text: `完成:${userText}` });
      deps.emit({ type: "status", status: "done" });
      return { status: "done", text: `完成:${userText}` };
    }

    const runner = createRunner({
      store,
      config: { defaultModel: "gemini-4-argon" },
      runTaskImpl: mockRunTask as any,
    });

    const events: any[] = [];
    runner.subscribe((e) => events.push(e));

    const r1 = runner.enqueue(s.id, "任务一");
    assert.deepEqual(r1, { queued: false, steered: false, queueLength: 0 });
    await new Promise((r) => setTimeout(r, 15));

    const r2 = runner.enqueue(s.id, "任务二");
    assert.deepEqual(r2, { queued: false, steered: true, queueLength: 0 });
    assert.equal(controls[0].stopped, false);
    assert.equal(controls[0].hasSteeredMessages(), true);

    const r3 = runner.enqueue(s.id, "任务三");
    assert.deepEqual(r3, { queued: false, steered: true, queueLength: 0 });
    steeredObserved.push(...store.readEvents(s.id).filter((e) => e.type === "user"));

    // Follow-up user messages must appear immediately with queued != true
    assert.deepEqual(
      steeredObserved.map((e) => ({ text: e.text, queued: Boolean(e.queued) })),
      [
        { text: "任务二", queued: false },
        { text: "任务三", queued: false },
      ]
    );
    assert.equal(runner.queueStatus(s.id), 0);

    releaseFirst!();
    await new Promise((r) => setTimeout(r, 60));

    assert.deepEqual(executionOrder, ["任务一", "任务二\n\n任务三"]);
    assert.equal(runner.queueStatus(s.id), 0);
    assert.equal(runner.isSessionBusy(s.id), false);

    // Stop clears remaining steered tasks when active
    let releaseBlocked: any;
    const blockedRunner = createRunner({
      store,
      config: { defaultModel: "gemini-4-argon" },
      runTaskImpl: (async ({ userText }: any) => {
        if (userText === "长任务") {
          await new Promise((r) => {
            releaseBlocked = r;
          });
        }
        return { status: "done" };
      }) as any,
    });
    blockedRunner.enqueue(s.id, "长任务");
    await new Promise((r) => setTimeout(r, 10));
    const steeredRes = blockedRunner.enqueue(s.id, "不应执行的后续指令");
    assert.equal(steeredRes.steered, true);
    assert.equal(blockedRunner.queueStatus(s.id), 0);
    blockedRunner.stop(s.id);
    releaseBlocked?.();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(blockedRunner.isSessionBusy(s.id), false);
    assert.equal(
      store.readEvents(s.id).some((e) => e.type === "answer" && String(e.text).includes("不应执行的后续指令")),
      false
    );
  } finally {
    cleanup();
  }
});

test("HTTP POST /api/sessions/:id/messages live-steers while busy and stops only on explicit stop command", async () => {
  const { dir, store, cleanup } = createTempEnv();
  let releaseFirst;
  const firstGate = new Promise((r) => {
    releaseFirst = r;
  });
  const started: any[] = [];
  let activeCtrl: any = null;

  const runner = createRunner({
    store,
    config: { defaultModel: "gemini-4-argon" },
    runTaskImpl: (async ({ userText, deps, control }: any) => {
      started.push(userText);
      activeCtrl = control;
      if (userText === "第一步任务") {
        await firstGate;
      }
      if (!control.stopped) {
        deps.emit({ type: "answer", text: `ok:${userText}` });
        deps.emit({ type: "status", status: "done" });
      }
      return { status: control.stopped ? "stopped" : "done" };
    }) as any,
  });

  const server = createServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      dataDir: path.join(dir, "data"),
      writeRoots: [dir],
    },
    store,
    runner,
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as any;
  const base = `http://127.0.0.1:${port}`;

  try {
    const s = store.createSession({ title: "Nori" });

    const res1 = await fetch(`${base}/api/sessions/${s.id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "第一步任务" }),
    });
    assert.equal(res1.status, 202);
    const b1 = await res1.json();
    assert.equal(b1.queued, false);

    await new Promise((r) => setTimeout(r, 15));

    // Normal message while busy -> 202 steered immediately without queueing, does NOT stop run
    const res2 = await fetch(`${base}/api/sessions/${s.id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "顺便帮我再总结一下" }),
    });
    assert.equal(res2.status, 202);
    const b2 = await res2.json();
    assert.equal(b2.queued, false);
    assert.equal(b2.steered, true);
    assert.equal(b2.queueLength, 0);
    assert.equal(activeCtrl.stopped, false);

    releaseFirst!();
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(started, ["第一步任务", "顺便帮我再总结一下"]);

    // Now test explicit stop command while busy
    let releaseLong: any;
    const runner2 = createRunner({
      store,
      config: { defaultModel: "gemini-4-argon" },
      runTaskImpl: (async ({ control }: any) => {
        activeCtrl = control;
        await new Promise((r) => {
          releaseLong = r;
        });
        return { status: "stopped" };
      }) as any,
    });
    const srv2 = createServer({
      config: { host: "127.0.0.1", port: 0, dataDir: path.join(dir, "data"), writeRoots: [dir] },
      store,
      runner: runner2,
    });
    await new Promise<void>((resolve) => srv2.listen(0, "127.0.0.1", resolve));
    const port2 = (srv2.address() as any).port;

    await fetch(`http://127.0.0.1:${port2}/api/sessions/${s.id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "长耗时任务" }),
    });
    await new Promise((r) => setTimeout(r, 15));

    const stopRes = await fetch(`http://127.0.0.1:${port2}/api/sessions/${s.id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "停下" }),
    });
    assert.equal(stopRes.status, 202);
    const stopBody = await stopRes.json();
    assert.equal(stopBody.stopped, true);
    assert.equal(activeCtrl.stopped, true);

    releaseLong?.();
    await new Promise<void>((r) => srv2.close(() => r()));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    cleanup();
  }
});

test("frontend unlocks composer during execution and renders compact thinking bubble fixed above composer with Stop button", async () => {
  const { readWebSourceTs, renderAppHtml } = await import("./helpers/react-test-helpers.js");
  const appJs = readWebSourceTs();
  const styleCss = fs.readFileSync(path.resolve(process.cwd(), "public/style.css"), "utf8");

  assert.ok(!appJs.includes("interrupt: true"), "frontend must not interrupt previous run on message send");
  assert.ok(!appJs.includes("sendBtn.disabled = true"), "send button must remain enabled during execution");
  assert.ok(!appJs.includes('sendBtn.dataset.mode = "stop"'), "composer right button must never enter stop mode");

  // Verify busy state declaratively mounts #live-working-bubble and #composer-queue-banner inside #composer-wrap
  const busyHtml = renderAppHtml({
    sessionStatus: "running",
    liveThinkingSummary: "正在分析当前需求",
    queuedCount: 2,
  });
  assert.match(busyHtml, /id="composer-wrap"[\s\S]*?id="live-working-bubble"[\s\S]*?正在分析当前需求[\s\S]*?id="live-working-stop-btn"/);
  assert.match(busyHtml, /id="composer-queue-banner"[\s\S]*?class="composer-queue-stop-btn"/);

  const longerProgress = renderAppHtml({
    sessionStatus: "running",
    liveThinkingSummary: "正在比对本地模型的缓存命中结果",
  });
  assert.match(longerProgress, /class="live-working-text"[^>]*>正在比对本地模型的缓存命中结果<\/span>/);
  assert.ok(appJs.includes('case "thinking_summary":'), "frontend must handle thinking_summary events");
  assert.ok(appJs.includes("stopCurrentSessionTask"));
  assert.ok(!appJs.includes("updateHeaderStats(liveHint)"), "thinking bubble must not show raw tool step commands");
  assert.ok(appJs.includes("liveThinkingSummary"), "thinking bubble must read sanitized summary");

  for (const label of ["等待确认当前操作", "等待你的选择确认", "已接管等待恢复", "正在分析当前任务"]) {
    assert.ok(appJs.includes(`"${label}"`), `missing frontend working label: ${label}`);
    assert.ok(Array.from(label).length < 10, `frontend label must be < 10 chars: ${label}`);
    assert.equal(/[\p{P}\p{S}\s]/u.test(label), false, `frontend label must have zero punctuation: ${label}`);
  }

  assert.ok(
    appJs.includes("reduceSessionEvent(working, ev, { replay: true"),
    "selectSession must replay historical events without reviving stale running status"
  );
  assert.match(
    appJs,
    /if\s*\(!replay\s*&&\s*prev\.renderedSeqs\.has\(evt\.seq\)\)/,
    "replay must not drop events when historical logs contain colliding seq numbers"
  );
  assert.ok(
    /if\s*\(!replay\)\s*\{\s*sessionStatus\s*=\s*"awaiting_approval"/.test(appJs) ||
      /if\s*\(!replay\)\s*sessionStatus\s*=\s*"awaiting_approval"/.test(appJs),
    "replay of old approval requests must not overwrite authoritative session status"
  );
  assert.ok(
    /if\s*\(!replay\)\s*\{\s*sessionStatus\s*=\s*"awaiting_choice"/.test(appJs) ||
      /if\s*\(!replay\)\s*sessionStatus\s*=\s*"awaiting_choice"/.test(appJs),
    "replay of old choice requests must not overwrite authoritative session status"
  );
  assert.ok(appJs.includes("composer-queue-stop-btn"), "queue banner must include a stop abort button");
  assert.ok(styleCss.includes(".live-working-stop-btn"));
  assert.ok(styleCss.includes(".composer-queue-banner"));
  assert.ok(styleCss.includes(".composer-queue-stop-btn"));
  assert.ok(styleCss.includes("align-self: flex-end;"), "live-activity-row must align bottom-right above composer");
  assert.ok(styleCss.includes("has-live-bubble .scroll-bottom-btn"), "scroll-bottom-btn must shift up when live bubble is active");
});

test("runner.stop clears orphaned persisted awaiting_approval status even without activeRuns", () => {
  const { store, cleanup } = createTempEnv();
  try {
    const s = store.createSession({ title: "Stuck Bot" });
    store.updateSession(s.id, { status: "awaiting_approval" });

    const runner = createRunner({
      store,
      config: { defaultModel: "gemini-4-argon" },
    });

    runner.stop(s.id);
    assert.equal(store.getSession(s.id)!.status, "stopped");
    const events = store.readEvents(s.id);
    assert.equal(events[events.length - 1].status, "stopped");
  } finally {
    cleanup();
  }
});

test("live mid-turn steering preempts stalled model thinking immediately and preserves prior context", async () => {
  const { store, cleanup } = createTempEnv();
  try {
    const s = store.createSession({ title: "Nori" });
    let callCount = 0;
    let firstSignalAborted = false;
    let secondCallInputs: any = null;

    const fakeModel = {
      async nextTurn({ input, signal }: any) {
        callCount += 1;
        if (callCount === 1) {
          // Simulate slow thinking in first step that never resolves on its own until steered
          return await new Promise((resolve, reject) => {
            if (signal?.aborted) {
              firstSignalAborted = true;
              return reject(new Error("aborted"));
            }
            signal?.addEventListener("abort", () => {
              firstSignalAborted = true;
              reject(new Error("aborted"));
            });
          });
        }
        secondCallInputs = JSON.parse(JSON.stringify(input));
        return {
          text: "已结合第一轮上下文和新消息完成处理",
          calls: [],
          outputSteps: [{ type: "text", text: "已结合第一轮上下文和新消息完成处理" }],
          thoughts: [],
          usage: { input: 10, output: 10 },
          usedModel: "gemini-4-argon",
        };
      },
      async summarizeTurn() {
        return { text: "摘要", thoughts: [], calls: [], outputSteps: [], usage: { input: 1, output: 1 } };
      },
    };

    const runner = createRunner({
      store,
      model: fakeModel,
      executor: { call: async () => ({ png_base64: Buffer.from("png").toString("base64") }) },
      config: { defaultModel: "gemini-4-argon" },
      runTaskImpl: runTask,
    });

    const events: any[] = [];
    runner.subscribe((e) => events.push(e));

    runner.enqueue(s.id, "帮我分析项目代码架构");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(callCount, 1, "first nextTurn should already be in-flight thinking");

    const steerRes = runner.enqueue(s.id, "顺便优先检查 runner.js");
    assert.equal(steerRes.queued, false);
    assert.equal(steerRes.steered, true);

    await new Promise((r) => setTimeout(r, 60));

    assert.equal(firstSignalAborted, true, "first in-flight thinking call must abort immediately on steer");
    assert.equal(callCount, 2, "second nextTurn must execute immediately with steered message");
    assert.equal(runner.isSessionBusy(s.id), false);

    const flatText = JSON.stringify(secondCallInputs);
    assert.ok(flatText.includes("帮我分析项目代码架构"), "must preserve original initial prompt");
    assert.ok(flatText.includes("顺便优先检查 runner.js"), "must include new follow-up message");
    assert.ok(
      events.some((e) => e.type === "answer" && e.text.includes("已结合第一轮上下文和新消息完成处理")),
      "must emit final answer cleanly"
    );
  } finally {
    cleanup();
  }
});

test("live mid-turn steering supersedes awaiting_choice cleanly while keeping function_call/result paired", async () => {
  const { store, cleanup } = createTempEnv();
  try {
    const s = store.createSession({ title: "Nori" });
    let callCount = 0;
    let secondCallInputs: any = null;

    const fakeModel = {
      async nextTurn({ input }: any) {
        callCount += 1;
        if (callCount === 1) {
          return {
            text: "",
            calls: [
              {
                id: "call_choice_1",
                name: "ask_user_choice",
                args: {
                  question: "选哪个方案？",
                  options: ["方案 A", "方案 B"],
                },
              },
            ],
            outputSteps: [
              {
                type: "function_call",
                id: "call_choice_1",
                name: "ask_user_choice",
                arguments: { question: "选哪个方案？", options: ["方案 A", "方案 B"] },
              },
            ],
            thoughts: [],
            usage: { input: 10, output: 10 },
            usedModel: "gemini-4-argon",
          };
        }
        secondCallInputs = JSON.parse(JSON.stringify(input));
        return {
          text: "好的，直接按方案 B 并加上测试继续执行",
          calls: [],
          outputSteps: [{ type: "text", text: "好的，直接按方案 B 并加上测试继续执行" }],
          thoughts: [],
          usage: { input: 10, output: 10 },
          usedModel: "gemini-4-argon",
        };
      },
      async summarizeTurn() {
        return { text: "摘要", thoughts: [], calls: [], outputSteps: [], usage: { input: 1, output: 1 } };
      },
    };

    const runner = createRunner({
      store,
      model: fakeModel,
      executor: { call: async () => ({ png_base64: Buffer.from("png").toString("base64") }) },
      config: { defaultModel: "gemini-4-argon", enableBotTools: true },
      runTaskImpl: runTask,
    });

    const events: any[] = [];
    runner.subscribe((e) => events.push(e));

    runner.enqueue(s.id, "重构登录模块");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(store.getSession(s.id)!.status, "awaiting_choice");

    const steerRes = runner.enqueue(s.id, "直接用方案 B 并加上测试");
    assert.equal(steerRes.steered, true);

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(callCount, 2);
    assert.equal(runner.isSessionBusy(s.id), false);
    assert.ok(events.some((e) => e.type === "choice_superseded" && e.callId === "call_choice_1"));
    assert.ok(secondCallInputs.some((step: any) => step.type === "function_call" && step.id === "call_choice_1"));
    assert.ok(secondCallInputs.some((step: any) => step.type === "function_result" && step.call_id === "call_choice_1"));
    assert.ok(JSON.stringify(secondCallInputs).includes("直接用方案 B 并加上测试"));
    assert.ok(events.some((e) => e.type === "answer" && e.text.includes("方案 B")));
  } finally {
    cleanup();
  }
});

test("Phase 5 P1-1: thinking-summarizer throttles consecutive same-domain steps even when thoughts are present", async () => {
  const { store, cleanup } = createTempEnv();
  try {
    const s = store.createSession({ title: "Summary Throttle" });
    const summaryCalls: any[] = [];
    const emitted: any[] = [];
    let turnIdx = 0;

    const model = {
      async nextTurn() {
        turnIdx += 1;
        if (turnIdx <= 3) {
          return {
            thoughts: [`Thinking deeply on shell step ${turnIdx}`],
            text: "",
            calls: [{ id: `c_${turnIdx}`, name: "run_shell", args: { command: `echo step_${turnIdx}` } }],
            outputSteps: [
              { id: `c_${turnIdx}`, type: "function_call", name: "run_shell", args: { command: `echo step_${turnIdx}` } },
            ],
            usage: { input: 20, output: 10 },
          };
        }
        return {
          thoughts: [],
          text: "全部执行完成。",
          calls: [],
          outputSteps: [{ type: "model_output", text: "全部执行完成。" }],
          usage: { input: 25, output: 15 },
        };
      },
      async summarizeTurn(args: any) {
        summaryCalls.push(args);
        return {
          text: "正在执行脚本检查",
          usedModel: "gemini-4-hydrogen",
          usage: { input: 20, output: 4 },
        };
      },
    };

    const executor = {
      async call(route: any) {
        if (route === "/shell") {
          return { exit_code: 0, stdout: "ok", stderr: "" };
        }
        return { png_base64: Buffer.from("png").toString("base64"), width: 1440, height: 900 };
      },
    };

    const res = await runTask({
      sessionId: s.id,
      userText: "帮我检查一下几个服务器状态",
      deps: {
        model,
        executor,
        store,
        config: {
          fastModel: "gemini-4-hydrogen",
          thinkingSummaryModel: "gemini-4-hydrogen",
          settleMs: 0,
        },
        emit: (e: any) => emitted.push(e),
      },
    });
    assert.equal(res.status, "done");
    assert.equal(summaryCalls.length, 1, "consecutive shell steps share one summary request");
    assert.equal(summaryCalls[0].thinkingLevel, "none");
    assert.ok(emitted.some((e) => e.type === "thinking_summary" && e.source === "fallback"));
  } finally {
    cleanup();
  }
});

test("silence alone, boilerplate and ungrounded model output cannot create chat updates", async () => {
  for (const [candidate, reply] of [
    ["已确认故障原因是配置缺失。", { chat: 1 }],
    ["好的", { chat: 1 }],
    ["我再打开另一份配置文件核对一下。", { chat: 1 }],
    ["调用 run_shell 核查配置", { chat: 1 }],
    ["我再检查另一个文件。", { chat: "问题已经修复。" }],
    ["我再检查另一个文件。", { chat: 99 }],
    ["我再检查另一个文件。", "emit"],
    ["我再检查另一个文件。", new Error("unavailable")],
  ] as const) {
    const result = await summarizeThinkingProgress({
      candidate, sinceLastVisibleMs: 60_000, visibleCount: 1, calls: [{ name: "read_file" }],
      model: { async summarizeTurn() {
        if (reply instanceof Error) throw reply;
        return { text: typeof reply === "string" ? reply : JSON.stringify(reply) };
      } } as any,
    });
    assert.equal(result.chat, undefined);
    assert.equal(result.text, "正在查阅相关文件");
  }
});

test("a summary timeout aborts the helper and returns only the local action label", async () => {
  let signal: AbortSignal | undefined;
  const result = await summarizeThinkingProgress({
    candidate: "已确认故障原因。", calls: [{ name: "read_file" }], timeoutMs: 10,
    model: { async summarizeTurn(args: any) {
      signal = args.signal;
      return new Promise(() => {});
    } } as any,
  });
  assert.ok(signal?.aborted);
  assert.equal(result.source, "fallback");
  assert.equal(result.text, "正在查阅相关文件");
  assert.equal(result.chat, undefined);
});

for (const scenario of ["routine", "milestone", "late"] as const) {
  test(`progress summary runs alongside the tool and handles a ${scenario} reply`, async () => {
    const { store, cleanup } = createTempEnv();
    const candidate = scenario === "routine"
      ? "我再检查服务日志，确认配置是否已经生效。"
      : "已定位到启动失败的原因是配置文件缺失。";
    const events: any[] = [];
    const requests: any[] = [];
    let releaseSummary!: () => void;
    const toolStarted = new Promise<void>(resolve => { releaseSummary = resolve; });
    let releaseLate!: () => void;
    const afterDone = new Promise<void>(resolve => { releaseLate = resolve; });
    let summaryWasPendingAtToolStart = false;
    let pending = false;
    let step = 0;
    const call = { id: "c1", name: "run_shell", args: { command: "pwd" } };
    try {
      const res = await runTask({
        sessionId: store.createSession({ title: "progress" }).id,
        userText: "帮我检查一下当前服务配置",
        deps: {
          model: {
            async nextTurn() {
              if (++step === 1) return {
                text: scenario === "routine" ? candidate : "[milestone] " + candidate, thoughts: [], calls: [call], outputSteps: [{ type: "function_call", ...call }],
              };
              return { text: "检查完成。", thoughts: [], calls: [], outputSteps: [] };
            },
            async summarizeTurn(args: any) {
              requests.push(args);
              pending = true;
              await toolStarted;
              if (scenario === "late") await afterDone;
              pending = false;
              return {
                text: JSON.stringify({ summary: "正在核查服务配置", chat: 1 }),
                usage: { input: 18, output: 8 },
              };
            },
          } as any,
          executor: { async call() {
            summaryWasPendingAtToolStart = pending && !requests.at(-1)?.signal.aborted;
            releaseSummary();
            await new Promise(resolve => setImmediate(resolve));
            return { exit_code: 0, stdout: "ok", stderr: "" };
          } } as any,
          store, config: { settleMs: 0 }, emit: (e: any) => events.push(e),
        },
      });
      assert.equal(res.status, "done");
      releaseLate();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(summaryWasPendingAtToolStart, true);
      assert.equal(requests.length, 1, "one utility call for both the label and visibility");
      assert.equal(requests[0].thinkingLevel, "none");
      assert.ok(requests[0].input[0].content[0].text.includes(candidate));
      assert.deepEqual(events.filter(e => e.interimKind === "progress_update").map(e => e.text),
        [candidate]);
      assert.ok(events.some(e => e.type === "thinking_summary" && e.text ===
        (scenario === "late" ? "正在核查运行环境" : "正在核查服务配置")));
      assert.equal(events.filter(e => e.type === "answer").length, 1);
    } finally {
      releaseSummary();
      releaseLate();
      cleanup();
    }
  });
}

test("slow utility work coalesces intermediate steps and drops a superseded milestone", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { store, cleanup } = createTempEnv();
  const candidates = ["已核实第一项配置。", "我再检查第二项配置。", "已定位最后一项错误。"];
  const requests: string[] = [];
  const events: any[] = [];
  let release!: () => void;
  const reachedLastTool = new Promise<void>(resolve => { release = resolve; });
  let step = 0;
  try {
    const res = await runTask({
      sessionId: store.createSession({ title: "coalesce" }).id,
      userText: "帮我检查三项配置",
      deps: {
        model: {
          async nextTurn() {
            const text = candidates[step++];
            if (!text) return { text: "检查结束。", thoughts: [], calls: [], outputSteps: [] };
            const call = { id: `step${step}`, name: "run_shell", args: { command: "pwd" } };
            return { text: "[milestone] " + text, thoughts: [], calls: [call], outputSteps: [{ type: "function_call", ...call }] };
          },
          async summarizeTurn(args: any) {
            const input = args.input[0].content[0].text;
            requests.push(input);
            await reachedLastTool;
            return { text: JSON.stringify({ summary: "正在核查任务配置", chat: 1 }) };
          },
        } as any,
        executor: { async call() {
          if (step === 3) {
            t.mock.timers.tick(16000);
            release();
            await new Promise(resolve => setImmediate(resolve));
          }
          return { exit_code: 0, stdout: "ok", stderr: "" };
        } } as any,
        store, config: { settleMs: 0 }, emit: (e: any) => events.push(e),
      },
    });
    assert.equal(res.status, "done");
    assert.equal(requests.length, 2);
    assert.ok(requests[0].includes(candidates[0]));
    assert.ok(requests[1].includes(candidates[2]));
    assert.deepEqual(events.filter(e => e.interimKind === "progress_update").map(e => e.text), [candidates[0], candidates[2]]);
  } finally {
    release();
    cleanup();
  }
});
