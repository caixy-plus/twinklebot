import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createServer } from "../src/server/index.js";
import { createStore } from "../src/store/index.js";
import {
  CONTEXT_COMPRESSION_PRESETS,
  DEFAULT_CONTEXT_COMPRESSION,
  DEFAULT_EFFECTIVE_CONTEXT_CEILING,
  getEffectiveCompressionWindow,
  getModelContextWindow,
  matchContextCompressionPreset,
  normalizeContextCompressionSettings,
} from "../src/shared/context-compression.js";
import {
  CONTEXT_SUMMARY_PREFIX,
  HOT_CACHE_TRIGGER_MULTIPLIER,
  COLD_CACHE_TRIGGER_MULTIPLIER,
  COLD_CACHE_MIN_WINDOW_RATIO,
  IN_TURN_MAX_WINDOW_RATIO,
  applyCompressedSummary,
  buildCompressionTranscript,
  buildExtractiveFallbackSummary,
  compactToolResultText,
  compressContextHistory,
  estimateEffectiveHistoryTokens,
  estimateHistoryChars,
  estimateHistoryTokens,
  estimateTextTokens,
  extractFileOperationsFromSteps,
  isContextOverflowError,
  prepareIncrementalSummaryInput,
  resolveCompressionTokenBudgets,
  sanitizeOrphanedCalls,
  sanitizeSurrogates,
  shouldCompressContext,
  splitHistoryForCompression,
  splitHistoryForSummary,
  trimHistory,
  trimHistoryToTokenBudget,
} from "../src/agent/context.js";
import {
  createControl,
  runTask,
  updateSessionHotCache,
  clearSessionHotCache,
  resolveCompressionCacheState,
  HOT_CACHE_TTL_MS,
  DEEPSEEK_HOT_CACHE_TTL_MS,
} from "../src/agent/loop.js";
import { createModel, userStep } from "../src/agent/model.js";

test("normalizeContextCompressionSettings applies defaults, clamps percent, and migrates legacy maxContextChars", () => {
  const defaults = normalizeContextCompressionSettings(undefined);
  assert.deepEqual(defaults, DEFAULT_CONTEXT_COMPRESSION);
  assert.equal(defaults.triggerPercent, 75);

  const clamped = normalizeContextCompressionSettings({
    enabled: false,
    triggerPercent: 120,
    customInstruction: "  保留文件路径与结论  ",
  });
  assert.equal(clamped.enabled, false);
  assert.equal(clamped.triggerPercent, 95);
  assert.equal(clamped.customInstruction, "保留文件路径与结论");

  assert.equal(normalizeContextCompressionSettings({ triggerPercent: 10 }).triggerPercent, 30);
  assert.equal(normalizeContextCompressionSettings({ maxContextChars: 32000 }).triggerPercent, 50);
  assert.equal(normalizeContextCompressionSettings({ maxContextChars: 60000 }).triggerPercent, 75);
  assert.equal(normalizeContextCompressionSettings({ maxContextChars: 140000 }).triggerPercent, 85);
});

test("getModelContextWindow resolves provider-prefixed models and avoids Gemini 2x pricing tier", () => {
  assert.equal(getModelContextWindow("gemini-4-argon"), 200_000);
  assert.equal(getModelContextWindow("models/gemini-4-carbon"), 200_000);
  assert.equal(getModelContextWindow("custom::deepseek-chat"), 128_000);
  assert.equal(getModelContextWindow("openai::gpt-4o"), 128_000);
  assert.equal(getModelContextWindow("openrouter::openai/gpt-4.1-mini"), 400_000);
  assert.equal(getModelContextWindow("openai/gpt-5"), 400_000);
  assert.equal(getModelContextWindow("openai/o4-mini"), 200_000);
  assert.equal(getModelContextWindow("claude-sonnet-4"), 200_000);
  assert.equal(getModelContextWindow("custom::qwen-32k-instruct"), 32_000);
  assert.equal(getModelContextWindow("custom::qwen-turbo-1m"), 1_000_000);
  assert.equal(getModelContextWindow("local::smollm-135m"), 128_000);
  assert.equal(getModelContextWindow("local::smollm-135m-8k"), 8_000);
  assert.equal(getModelContextWindow("unknown-model"), 128_000);
});

test("shouldCompressContext triggers by context window percentage and splitHistoryForCompression preserves recent turns", () => {
  const rules = normalizeContextCompressionSettings({
    enabled: true,
    triggerPercent: 50,
  });

  const history = [
    { type: "user_input", content: [{ type: "text", text: "Turn 1 " + "alpha ".repeat(80) }] },
    { type: "text", text: "Reply 1 " + "beta ".repeat(80) },
    { type: "user_input", content: [{ type: "text", text: "Turn 2" }] },
    { type: "function_call", id: "c1", name: "run_shell", arguments: { cmd: "ls" } },
    { type: "function_result", call_id: "c1", name: "run_shell", result: "file.txt" },
    { type: "text", text: "Reply 2" },
    { type: "user_input", content: [{ type: "text", text: "Turn 3" }] },
    { type: "text", text: "Reply 3" },
  ];

  // With 400-token contextWindow @ 50% (200 tokens), Turn 1 pushes total well above budget
  assert.equal(shouldCompressContext(history, rules, { contextWindow: 400 }), true);
  assert.equal(
    shouldCompressContext(history, { ...rules, enabled: false }, { contextWindow: 400 }),
    false
  );

  const { older, recent } = splitHistoryForCompression(history, 2);
  assert.equal(older.length, 2);
  assert.equal(recent.length, 6);
  assert.equal(recent[0].content[0].text, "Turn 2");

  const transcript = buildCompressionTranscript(older);
  assert.match(transcript, /User: Turn 1/);
  assert.match(transcript, /Assistant: Reply 1/);

  const merged = applyCompressedSummary("用户询问了 Turn 1，已回复 Reply 1", recent);
  assert.equal(merged.length, recent.length + 1);
  assert.ok(merged[0].content[0].text.startsWith(CONTEXT_SUMMARY_PREFIX));
});

test("trimHistory respects compactToolOutputChars and estimateHistoryChars counts text", () => {
  const longOutput = "x".repeat(1200);
  const history = [
    { type: "user_input", content: [{ type: "text", text: "Turn 1" }] },
    { type: "function_call", id: "c1", name: "run_shell", arguments: { cmd: "cat a" } },
    { type: "function_result", call_id: "c1", name: "run_shell", result: longOutput },
    { type: "user_input", content: [{ type: "text", text: "Turn 2" }] },
    { type: "text", text: "Done" },
  ];
  assert.ok(estimateHistoryChars(history) > 1200);
  const trimmed = trimHistory(history, 24, { compactToolOutputChars: 300 });
  const resultStep = trimmed.find((s) => s.type === "function_result");
  assert.ok(resultStep);
  assert.ok(resultStep.result.length < 300);
  assert.match(resultStep.result, /omitted earlier tool output/);
});

test("store.clearSession clears history, events, and screenshots while preserving bot metadata", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clear-session-store-"));
  const store = createStore(tmpDir);
  const admin = store.ensureAdminBot();
  store.appendEvent(admin.id, { type: "user", text: "hello" });
  store.saveHistory(admin.id, [{ type: "user_input", content: [{ type: "text", text: "hello" }] }]);
  store.saveScreenshot(admin.id, 1, Buffer.from([1, 2, 3]));
  store.updateSession(admin.id, {
    lastMessagePreview: "hello",
    stepCount: 5,
    unreadCount: 2,
  });

  const cleared = store.clearSession(admin.id);
  assert.ok(cleared);
  assert.equal(cleared.isAdmin, true);
  assert.equal(cleared.title, admin.title);
  assert.equal(cleared.status, "idle");
  assert.equal(cleared.lastMessagePreview, "");
  assert.equal(cleared.stepCount, 0);
  assert.equal(cleared.unreadCount, 0);
  assert.deepEqual(store.readEvents(admin.id), []);
  assert.deepEqual(store.loadHistory(admin.id), []);
  assert.deepEqual(store.listScreenshots(admin.id), []);
});

test("HTTP POST /api/settings persists contextCompression and POST /api/sessions/:id/clear clears session", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clear-session-http-"));
  const store = createStore(tmpDir);
  const session = store.createSession({ title: "测试 Bot" });
  store.appendEvent(session.id, { type: "user", text: "hi" });
  store.saveHistory(session.id, [{ type: "user_input", content: [{ type: "text", text: "hi" }] }]);

  const broadcasts: any[] = [];
  const stopped: string[] = [];
  const fakeRunner = {
    status: () => ({ sessionId: null, state: "idle" }),
    stop: (id: string) => {
      stopped.push(id);
      return true;
    },
    subscribe: () => () => {},
    broadcastGlobal: (ev: any) => broadcasts.push(ev),
    activeMap: {},
  };

  const srv = createServer({
    store,
    runner: fakeRunner as any,
    config: {
      host: "127.0.0.1",
      port: 0,
      geminiApiKey: "fake-key",
      executorUrl: "http://127.0.0.1:7300",
      executorToken: "fake-token",
      novncUrl: "",
      defaultModel: "gemini-4-argon",
      deepModel: "gemini-4-carbon",
      fastModel: "gemini-4-hydrogen",
      models: ["gemini-4-carbon", "gemini-4-argon", "gemini-4-hydrogen"],
      maxSteps: 60,
      keepScreenshots: 3,
      shellTimeoutSec: 120,
      screen: { width: 1440, height: 900 },
      writeRoots: [tmpDir],
      dataDir: tmpDir,
    },
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address() as any;
  const port = addr.port;
  try {
    const saveRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contextCompression: {
          enabled: true,
          triggerPercent: 60,
          customInstruction: "保留命令结论",
        },
      }),
    });
    assert.equal(saveRes.status, 200);
    const saved = await saveRes.json();
    assert.equal(saved.contextCompression.enabled, true);
    assert.equal(saved.contextCompression.triggerPercent, 60);
    assert.equal(saved.contextCompression.customInstruction, "保留命令结论");

    const clearRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${session.id}/clear`, {
      method: "POST",
    });
    assert.equal(clearRes.status, 200);
    const clearJson = await clearRes.json();
    assert.equal(clearJson.ok, true);
    assert.equal(clearJson.session.id, session.id);
    assert.deepEqual(store.readEvents(session.id), []);
    assert.deepEqual(store.loadHistory(session.id), []);
    assert.ok(stopped.includes(session.id));
    assert.ok(broadcasts.some((e) => e.type === "session_cleared" && e.sessionId === session.id));
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("DELETE /api/sessions/:id broadcasts session_deleted and returns 404 on repeat delete", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delete-session-http-"));
  const store = createStore(tmpDir);
  const admin = store.ensureAdminBot();
  const bot = store.createSession({ title: "待删除 Bot" });
  const broadcasts: any[] = [];
  const stopped: string[] = [];

  const srv = createServer({
    store,
    runner: {
      status: () => ({ sessionId: null, state: "idle" }),
      activeSessions: () => ({}),
      stop: (id: string) => {
        stopped.push(id);
      },
      broadcastGlobal: (msg: any) => {
        broadcasts.push(msg);
      },
    } as any,
    config: {
      host: "127.0.0.1",
      port: 0,
      geminiApiKey: "fake-key",
      executorUrl: "http://127.0.0.1:7300",
      executorToken: "fake-token",
      novncUrl: "",
      defaultModel: "gemini-4-argon",
      deepModel: "gemini-4-carbon",
      fastModel: "gemini-4-hydrogen",
      models: ["gemini-4-carbon", "gemini-4-argon", "gemini-4-hydrogen"],
      maxSteps: 60,
      keepScreenshots: 3,
      shellTimeoutSec: 120,
      screen: { width: 1440, height: 900 },
      writeRoots: [tmpDir],
      dataDir: tmpDir,
    },
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address() as any;
  const port = addr.port;
  try {
    const delRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${bot.id}`, {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.ok, true);
    assert.equal(store.getSession(bot.id), null);
    assert.ok(stopped.includes(bot.id));
    assert.ok(
      broadcasts.some((e) => e.type === "session_deleted" && e.sessionId === bot.id),
      "DELETE /api/sessions/:id must emit global session_deleted broadcast"
    );

    const repeatRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${bot.id}`, {
      method: "DELETE",
    });
    assert.equal(repeatRes.status, 404);
    const repeatJson = await repeatRes.json();
    assert.equal(repeatJson.error, "session not found");

    const adminRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${admin.id}`, {
      method: "DELETE",
    });
    assert.equal(adminRes.status, 403);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("POST /api/sessions/:id/edit-message truncates subsequent events/history and re-sends edited text", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "edit-message-http-"));
  const store = createStore(tmpDir);
  const session = store.createSession({ title: "编辑重发测试" });
  const u1 = store.appendEvent(session.id, { type: "user", text: "第一句" });
  store.appendEvent(session.id, { type: "assistant", text: "回复一" });
  const u2 = store.appendEvent(session.id, {
    type: "user",
    text: "第二句",
    quotes: ["引用片段"],
  });
  store.appendEvent(session.id, { type: "assistant", text: "回复二" });

  store.saveHistory(session.id, [
    { type: "user_input", content: [{ type: "text", text: "第一句" }] },
    { type: "text", text: "回复一" },
    { type: "user_input", content: [{ type: "text", text: "第二句" }] },
    { type: "text", text: "回复二" },
  ]);

  const broadcasts: any[] = [];
  const enqueued: any[] = [];
  const fakeRunner = {
    status: () => ({ sessionId: null, state: "idle" }),
    stop: () => true,
    enqueue: (sid: string, text: string, meta: any) => {
      enqueued.push({ sid, text, meta });
      return { queued: false, steered: false, queueLength: 0 };
    },
    subscribe: () => () => {},
    broadcastGlobal: (ev: any) => broadcasts.push(ev),
    activeMap: {},
  };

  const srv = createServer({
    store,
    runner: fakeRunner as any,
    config: {
      host: "127.0.0.1",
      port: 0,
      geminiApiKey: "fake-key",
      executorUrl: "http://127.0.0.1:7300",
      executorToken: "fake-token",
      novncUrl: "",
      defaultModel: "gemini-4-argon",
      deepModel: "gemini-4-carbon",
      fastModel: "gemini-4-hydrogen",
      models: ["gemini-4-carbon", "gemini-4-argon", "gemini-4-hydrogen"],
      maxSteps: 60,
      keepScreenshots: 3,
      shellTimeoutSec: 120,
      screen: { width: 1440, height: 900 },
      writeRoots: [tmpDir],
      dataDir: tmpDir,
    },
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as any).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${session.id}/edit-message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seq: u2.seq, text: "修改后的第二句" }),
    });
    assert.equal(res.status, 202);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.rewoundToSeq, u2.seq);

    const remainingEvents = store.readEvents(session.id);
    assert.equal(remainingEvents.length, 2);
    assert.equal(remainingEvents[0].seq, u1.seq);
    assert.equal(remainingEvents[1].text, "回复一");

    const remainingHistory = store.loadHistory(session.id);
    assert.equal(remainingHistory.length, 2);
    assert.equal(remainingHistory[0].content[0].text, "第一句");
    assert.equal(remainingHistory[1].text, "回复一");

    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].text, "修改后的第二句");
    assert.deepEqual(enqueued[0].meta?.quotes, ["引用片段"]);
    assert.ok(broadcasts.some((b) => b.type === "session_rewound" && b.sessionId === session.id));
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("DELETE /api/sessions/:id broadcasts session_deleted and returns 404 on repeat delete", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delete-session-http-"));
  const store = createStore(tmpDir);
  const admin = store.ensureAdminBot();
  const bot = store.createSession({ title: "待删除 Bot" });
  const broadcasts: any[] = [];
  const stopped: string[] = [];

  const srv = createServer({
    store,
    runner: {
      status: () => ({ sessionId: null, state: "idle" }),
      activeSessions: () => ({}),
      stop: (id: string) => {
        stopped.push(id);
      },
      broadcastGlobal: (msg: any) => {
        broadcasts.push(msg);
      },
    } as any,
    config: {
      host: "127.0.0.1",
      port: 0,
      geminiApiKey: "fake-key",
      executorUrl: "http://127.0.0.1:7300",
      executorToken: "fake-token",
      novncUrl: "",
      defaultModel: "gemini-4-argon",
      deepModel: "gemini-4-carbon",
      fastModel: "gemini-4-hydrogen",
      models: ["gemini-4-carbon", "gemini-4-argon", "gemini-4-hydrogen"],
      maxSteps: 60,
      keepScreenshots: 3,
      shellTimeoutSec: 120,
      screen: { width: 1440, height: 900 },
      writeRoots: [tmpDir],
      dataDir: tmpDir,
    },
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address() as any;
  const port = addr.port;
  try {
    const delRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${bot.id}`, {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.ok, true);
    assert.equal(store.getSession(bot.id), null);
    assert.ok(stopped.includes(bot.id));
    assert.ok(
      broadcasts.some((e) => e.type === "session_deleted" && e.sessionId === bot.id),
      "DELETE /api/sessions/:id must emit global session_deleted broadcast"
    );

    const repeatRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${bot.id}`, {
      method: "DELETE",
    });
    assert.equal(repeatRes.status, 404);
    const repeatJson = await repeatRes.json();
    assert.equal(repeatJson.error, "session not found");

    const adminRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${admin.id}`, {
      method: "DELETE",
    });
    assert.equal(adminRes.status, 403);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("CONTEXT_COMPRESSION_PRESETS and matchContextCompressionPreset map presets and custom edits cleanly", () => {
  assert.equal(CONTEXT_COMPRESSION_PRESETS.length, 3);
  assert.equal(matchContextCompressionPreset(DEFAULT_CONTEXT_COMPRESSION), "balanced");
  const compactPreset = CONTEXT_COMPRESSION_PRESETS.find((p) => p.id === "compact")!;
  assert.equal(matchContextCompressionPreset({ enabled: true, ...compactPreset.values }), "compact");
  const longPreset = CONTEXT_COMPRESSION_PRESETS.find((p) => p.id === "long")!;
  assert.equal(matchContextCompressionPreset({ enabled: false, ...longPreset.values }), "long");
  assert.equal(
    matchContextCompressionPreset({ ...DEFAULT_CONTEXT_COMPRESSION, customInstruction: "保留命令" }),
    "balanced"
  );
  assert.equal(
    matchContextCompressionPreset({ ...DEFAULT_CONTEXT_COMPRESSION, triggerPercent: 60 }),
    "custom"
  );
});

test("sanitizeOrphanedCalls drops both unpaired function_call and unpaired function_result", () => {
  const input = [
    { type: "user_input", content: [{ type: "text", text: "Turn 1" }] },
    { type: "function_call", id: "orphan_call", name: "run_shell", arguments: {} },
    { type: "function_result", call_id: "orphan_result", name: "run_shell", result: "stale" },
    { type: "function_call", id: "paired_1", name: "run_shell", arguments: {} },
    { type: "function_result", call_id: "paired_1", name: "run_shell", result: "ok" },
  ];
  const out = sanitizeOrphanedCalls(input);
  assert.equal(out.length, 3);
  assert.equal(out.some((s) => s.id === "orphan_call"), false);
  assert.equal(out.some((s) => s.call_id === "orphan_result"), false);
  assert.equal(out.some((s) => s.id === "paired_1"), true);
  assert.equal(out.some((s) => s.call_id === "paired_1"), true);
});

test("buildCompressionTranscript extracts model_output replies and PriorSummary markers", () => {
  const older = [
    {
      type: "user_input",
      content: [{ type: "text", text: `${CONTEXT_SUMMARY_PREFIX}\n早期摘要：已修复构建` }],
    },
    { type: "user_input", content: [{ type: "text", text: "回车还有个问题没发现吗" }] },
    {
      type: "model_output",
      content: [{ type: "text", text: "手机端点击发送后键盘收起，而且 Enter 无法换行。" }],
    },
  ];
  const transcript = buildCompressionTranscript(older);
  assert.match(transcript, /PriorSummary:/);
  assert.match(transcript, /User: 回车还有个问题没发现吗/);
  assert.match(transcript, /Assistant: 手机端点击发送后键盘收起/);
});

test("trimHistory never wipes all prior turns down to 1 step on tool-heavy 63-step history", () => {
  // Reproduce 8 turns / 63+ steps where turn 7 alone has >20 tool pairs + current user prompt at step 62
  const history: any[] = [];
  for (let t = 1; t <= 6; t++) {
    history.push({ type: "user_input", content: [{ type: "text", text: `历史第 ${t} 轮请求` }] });
    history.push({ type: "thought", signature: `sig-${t}`, summary: [{ type: "text", text: "thinking" }] });
    history.push({ type: "model_output", content: [{ type: "text", text: `历史第 ${t} 轮回复` }] });
  }
  history.push({ type: "user_input", content: [{ type: "text", text: "除了回车的问题还有个问题没发现吗" }] });
  for (let i = 0; i < 22; i++) {
    history.push({ type: "function_call", id: `c_${i}`, name: "run_shell", arguments: { i } });
    history.push({ type: "function_result", call_id: `c_${i}`, name: "run_shell", result: `out_${i}` });
  }
  history.push({
    type: "model_output",
    content: [{ type: "text", text: "发现两个问题：1. 手机软键盘换行被当成发送；2. 上下文压缩把前面忘光。" }],
  });
  history.push({ type: "user_input", content: [{ type: "text", text: "那就用opencode改" }] });

  assert.ok(history.length > 48);
  const trimmed = trimHistory(history, 48, { compactToolOutputChars: 1500 });
  assert.ok(trimmed.length <= 48);
  assert.ok(trimmed.length > 10, `expected prior turn context preserved, got ${trimmed.length} steps`);
  const allText = JSON.stringify(trimmed);
  assert.match(allText, /除了回车的问题还有个问题没发现吗/);
  assert.match(allText, /发现两个问题/);
  assert.match(allText, /那就用opencode改/);
});

test("compressContextHistory adaptively splits history by token budget and runs LLM summary", async () => {
  const rules = normalizeContextCompressionSettings({
    enabled: true,
    triggerPercent: 50,
  });

  const history: any[] = [];
  for (let t = 1; t <= 4; t++) {
    history.push({ type: "user_input", content: [{ type: "text", text: `第 ${t} 轮问题：检查构建与移动端问题` }] });
    history.push({ type: "function_call", id: `call_${t}`, name: "run_shell", arguments: { t } });
    history.push({ type: "function_result", call_id: `call_${t}`, name: "run_shell", result: `result_${t} ` + "log line ".repeat(50) });
    history.push({ type: "model_output", content: [{ type: "text", text: `第 ${t} 轮结论：已定位细节 ${t}` }] });
  }
  history.push({ type: "user_input", content: [{ type: "text", text: "除了回车的问题还有个问题没发现吗" }] });
  for (let i = 0; i < 3; i++) {
    history.push({ type: "function_call", id: `lat_${i}`, name: "read_file", arguments: { i } });
    history.push({ type: "function_result", call_id: `lat_${i}`, name: "read_file", result: `file_${i}` });
  }
  history.push({ type: "model_output", content: [{ type: "text", text: "还存在输入法换行与长上下文丢失问题。" }] });

  const adaptive = splitHistoryForSummary(history, rules, { contextWindow: 800 });
  assert.ok(adaptive.older.length > 0);
  assert.ok(adaptive.recent.length > 0);

  let capturedTranscript = "";
  const result = await compressContextHistory(history, rules, {
    contextWindow: 800,
    summarize: async (transcript) => {
      capturedTranscript = transcript;
      return "核心目标：修复移动端软键盘换行与上下文压缩丢记忆；已确认结论 1..4。";
    },
  });

  assert.equal(result.changed, true);
  assert.equal(result.strategy, "summary");
  assert.match(capturedTranscript, /Assistant: 第 1 轮结论：已定位细节 1/);
  assert.ok(result.history[0].content[0].text.startsWith(CONTEXT_SUMMARY_PREFIX));
  assert.ok(result.afterTokens < result.beforeTokens);
  assert.match(JSON.stringify(result.history), /除了回车的问题还有个问题没发现吗/);
});

test("compactToolResultText preserves both header and trailing errors strictly below limit", () => {
  const middleNoise = "INFO building chunk...\n".repeat(80);
  const rawOutput = `[build-start] Compiling src/agent/context.ts\n${middleNoise}FATAL: Error: EADDRINUSE: address already in use 127.0.0.1:3230\nExit code: 1`;
  const compacted = compactToolResultText(rawOutput, 300);
  assert.ok(compacted.length < 300, `expected < 300 chars, got ${compacted.length}`);
  assert.match(compacted, /\[build-start\] Compiling src\/agent\/context\.ts/);
  assert.match(compacted, /EADDRINUSE: address already in use 127\.0\.0\.1:3230/);
  assert.match(compacted, /\.\.\.\[omitted earlier tool output: \d+ chars\]\.\.\./);
  // Idempotent on already-folded outputs
  assert.equal(compactToolResultText(compacted, 300), compacted);
});

test("shouldCompressContext ignores prior-turn thoughts and caps in-turn hysteresis safely below 92% window", () => {
  const rules = normalizeContextCompressionSettings({
    enabled: true,
    triggerPercent: 85,
  });
  // contextWindow = 1000 => base trigger = 850 tokens; 85% * 1.15 = 978 capped at 92% = 920 tokens
  const budgets = resolveCompressionTokenBudgets(rules, { contextWindow: 1000, inTurnStep: true });
  assert.equal(budgets.triggerTokens, 850);
  assert.equal(budgets.effectiveTriggerTokens, 920);

  // Build ~600 tokens of history plus bulky prior-turn thoughts (~300 tokens)
  const historyWithOldThoughts: any[] = [
    { type: "user_input", content: [{ type: "text", text: "turn 1" }] },
    { type: "thought", signature: "old-1", text: "verbose prior reasoning ".repeat(50) },
    { type: "model_output", content: [{ type: "text", text: "word ".repeat(350) }] },
    { type: "user_input", content: [{ type: "text", text: "turn 2" }] },
  ];

  // Prior-turn thoughts are excluded from effective tokens
  const effTokens = estimateEffectiveHistoryTokens(historyWithOldThoughts);
  assert.ok(effTokens < 850, `expected < 850 effective tokens, got ${effTokens}`);
  assert.equal(shouldCompressContext(historyWithOldThoughts, rules, { contextWindow: 1000 }), false);

  // Add active-turn tokens to sit between 850 and 920 -> triggers at turn start, defers mid-turn
  const midTurnHistory = [
    ...historyWithOldThoughts,
    { type: "function_call", id: "c1", name: "run_shell", arguments: {} },
    { type: "function_result", call_id: "c1", name: "run_shell", result: "chunk ".repeat(220) },
  ];
  const midTokens = estimateEffectiveHistoryTokens(midTurnHistory);
  assert.ok(midTokens > 850 && midTokens <= 920, `expected 850 < ${midTokens} <= 920`);
  assert.equal(
    shouldCompressContext(midTurnHistory, rules, { contextWindow: 1000, inTurnStep: false }),
    true
  );
  assert.equal(
    shouldCompressContext(midTurnHistory, rules, { contextWindow: 1000, inTurnStep: true }),
    false
  );
});

test("prepareIncrementalSummaryInput & compressContextHistory merge prior summary with new delta turns", async () => {
  const rules = normalizeContextCompressionSettings({
    enabled: true,
    triggerPercent: 50,
  });

  const history = [
    {
      type: "user_input",
      content: [
        {
          type: "text",
          text: `${CONTEXT_SUMMARY_PREFIX}\n以下是较早对话的自动压缩摘要，请将其作为背景上下文继续当前任务：\n【核心目标与约束】端口固定为 3230；不可修改 .env。`,
        },
      ],
    },
    { type: "user_input", content: [{ type: "text", text: "检查 src/agent/context.ts 编译是否正常" }] },
    { type: "function_call", id: "f1", name: "run_shell", arguments: { cmd: "npm run typecheck" } },
    { type: "function_result", call_id: "f1", name: "run_shell", result: "typecheck passed " + "ok ".repeat(250) },
    { type: "model_output", content: [{ type: "text", text: "已通过类型检查，无报错。" }] },
    { type: "user_input", content: [{ type: "text", text: "补一下 Android 测试" }] },
    { type: "model_output", content: [{ type: "text", text: "正在准备构建 APK。" }] },
    { type: "user_input", content: [{ type: "text", text: "顺便检查 test/mobile-ui-contract.test.ts" }] },
    { type: "function_call", id: "f2", name: "run_shell", arguments: { cmd: "npm test" } },
    { type: "function_result", call_id: "f2", name: "run_shell", result: "305 passed" },
    { type: "user_input", content: [{ type: "text", text: "总结全部状态" }] },
  ];

  let capturedMeta: { priorSummary: string; deltaTranscript: string } | undefined;
  const res = await compressContextHistory(history, rules, {
    contextWindow: 600,
    summarize: async (_transcript, meta) => {
      capturedMeta = meta;
      return "【核心目标与约束】端口 3230。\n【已完成结论】typecheck 与 305 项测试均通过。";
    },
  });

  assert.equal(res.changed, true);
  assert.equal(res.mode, "summary");
  assert.ok(capturedMeta?.priorSummary.includes("端口固定为 3230"));
  assert.ok(capturedMeta?.deltaTranscript.includes("检查 src/agent/context.ts"));
  assert.equal(capturedMeta?.deltaTranscript.includes(CONTEXT_SUMMARY_PREFIX), false);
  assert.ok(res.beforeTokens > 0);
  assert.ok(res.afterTokens > 0 && res.afterTokens <= res.beforeTokens);
});

test("compressContextHistory falls back to zero-LLM extractive archive when summarize fails", async () => {
  const older = [
    { type: "user_input", content: [{ type: "text", text: "先排查 src/agent/loop.ts 的摘要触发" }] },
    { type: "function_call", id: "c1", name: "host_run_shell", arguments: { cmd: "rg summarize src/agent/loop.ts" } },
    { type: "function_result", call_id: "c1", name: "host_run_shell", result: "matched line 845 " + "detail ".repeat(120) },
    { type: "model_output", content: [{ type: "text", text: "已确认 src/agent/loop.ts 错误调用了 runStep。" }] },
  ];
  const fallbackText = buildExtractiveFallbackSummary(older);
  assert.match(fallbackText, /先排查 src\/agent\/loop\.ts 的摘要触发/);
  assert.match(fallbackText, /已确认 src\/agent\/loop\.ts 错误调用了 runStep/);
  assert.match(fallbackText, /host_run_shell/);

  const full = [
    ...older,
    { type: "user_input", content: [{ type: "text", text: "现在修复它" }] },
    { type: "function_call", id: "c2", name: "run_shell", arguments: {} },
    { type: "function_result", call_id: "c2", name: "run_shell", result: "done" },
    { type: "model_output", content: [{ type: "text", text: "已修复为 summarizeTurn。" }] },
    { type: "user_input", content: [{ type: "text", text: "继续验证" }] },
  ];
  const rules = normalizeContextCompressionSettings({
    enabled: true,
    triggerPercent: 50,
  });

  const res = await compressContextHistory(full, rules, {
    contextWindow: 400,
    summarize: async () => {
      throw new Error("network timeout");
    },
  });
  assert.equal(res.changed, true);
  assert.equal(res.mode, "extractive-trim");
  assert.equal(res.strategy, "trim");
  assert.ok(res.history[0].content[0].text.startsWith(CONTEXT_SUMMARY_PREFIX));
  assert.match(res.history[0].content[0].text, /先排查 src\/agent\/loop\.ts 的摘要触发/);
  assert.ok(estimateHistoryTokens(res.history) > 0);
});

test("runTask invokes model.summarizeTurn (not non-existent runStep) with tier fast model and emits usage", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loop-summary-v2-"));
  const store = createStore(tmpDir);
  const session = store.createSession({ title: "摘要端到端测试" });
  store.writeSettings({
    contextCompression: {
      enabled: true,
      triggerPercent: 50,
    },
    routing: {
      smartRouter: false,
      tiers: {
        fast: { providerId: "custom", model: "deepseek-chat" },
        medium: { providerId: "custom", model: "deepseek-chat" },
      },
    },
  });

  // Pre-seed bulky multi-turn history so total tokens exceed 50% of 8K context window
  store.saveHistory(session.id, [
    { type: "user_input", content: [{ type: "text", text: "第1步需求：端口设为 3230，并且排查一下多平台打包脚本与安卓端长文本输入表现。" }] },
    {
      type: "model_output",
      content: [
        {
          type: "text",
          text:
            "收到，端口为 3230。详细排查日志如下：\n" +
            "checked scripts/build-web.mjs and executor/executor.py ok; ".repeat(80),
        },
      ],
    },
    { type: "user_input", content: [{ type: "text", text: "第2步需求：保留 test/context.test.ts 并检查构建产物的详细校验日志。" }] },
    {
      type: "model_output",
      content: [
        {
          type: "text",
          text: "已记录 test/context.test.ts。\n" + "verified package integrity chunk; ".repeat(80),
        },
      ],
    },
    { type: "user_input", content: [{ type: "text", text: "第3步：继续" }] },
    { type: "model_output", content: [{ type: "text", text: "好的。" }] },
  ]);

  const events: any[] = [];
  const summarizeCalls: any[] = [];
  const nextTurnCalls: any[] = [];

  // Realistic ModelAdapter WITHOUT runStep — only summarizeTurn + nextTurn
  const model = {
    async summarizeTurn(opts: any) {
      summarizeCalls.push(opts);
      return {
        text: "【核心目标与约束】端口固定 3230；保留 test/context.test.ts。",
        usage: { input: 320, output: 48, cached: 0 },
        usedModel: opts.model,
      };
    },
    async nextTurn(opts: any) {
      nextTurnCalls.push(opts);
      return {
        thoughts: [],
        text: "我记得端口 3230 与 test/context.test.ts。",
        calls: [],
        outputSteps: [{ type: "model_output", content: [{ type: "text", text: "我记得端口 3230 与 test/context.test.ts。" }] }],
        usage: { input: 200, output: 20, cached: 120 },
        usedModel: opts.model,
      };
    },
  };

  try {
    const out = await runTask({
      userText: "现在还记得前面说的端口和文件吗",
      sessionId: session.id,
      deps: {
        store,
        model: model as any,
        executor: {
          async call() {
            return {
              png_base64: Buffer.from("mock-png").toString("base64"),
              width: 1440,
              height: 900,
            };
          },
        } as any,
        config: {
          defaultModel: "gemini-4-argon",
          fastModel: "gemini-4-hydrogen",
          contextWindow: 8000,
          maxSteps: 3,
          settleMs: 0,
        },
        emit: (e: any) => events.push(e),
      },
      ctrl: createControl(),
      autoRoute: false,
    });

    assert.equal(out.status, "done");
    const ctxSummarizeCalls = summarizeCalls.filter((c) =>
      String(c.systemInstruction || "").includes("context compression assistant")
    );
    assert.equal(ctxSummarizeCalls.length, 1, "expected loop to invoke model.summarizeTurn for context compression");
    assert.equal(ctxSummarizeCalls[0].sessionId, session.id);
    assert.equal(nextTurnCalls[0].sessionId, session.id);
    assert.match(ctxSummarizeCalls[0].systemInstruction, /one-time/i);
    assert.deepEqual(ctxSummarizeCalls[0].tools, []);
    assert.equal(ctxSummarizeCalls[0].model, "custom::deepseek-chat");
    const compEvt = events.find((e) => e.type === "context_compressed");
    assert.ok(compEvt);
    assert.equal(compEvt.strategy, "summary");
    assert.equal(compEvt.mode, "summary");
    assert.ok(typeof compEvt.beforeTokens === "number" && compEvt.afterTokens < compEvt.beforeTokens);
    const sumUsage = events.find((e) => e.type === "usage" && e.routeTier === "summary");
    assert.ok(sumUsage);
    assert.equal(sumUsage.model, "custom::deepseek-chat");
    assert.equal(nextTurnCalls.length, 1);
    assert.ok(nextTurnCalls[0].input[0].content[0].text.startsWith(CONTEXT_SUMMARY_PREFIX));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("estimateTextTokens weights dense JSON symbols and trimHistoryToTokenBudget trims mega-turns cleanly in O(N)", () => {
  const prose = "a".repeat(200);
  const denseJson = '{"k":1,"v":[2,3]}'.repeat(12); // ~204 chars rich in JSON punctuation/digits
  assert.ok(
    estimateTextTokens(denseJson) > estimateTextTokens(prose),
    "dense JSON must estimate higher token density than plain ASCII letters"
  );

  const megaTurn: any[] = [
    { type: "user_input", content: [{ type: "text", text: "Run 120 checks" }] },
  ];
  for (let i = 0; i < 120; i++) {
    megaTurn.push({
      type: "function_call",
      id: `call_${i}`,
      name: "run_shell",
      arguments: { cmd: `check_${i}` },
    });
    megaTurn.push({
      type: "function_result",
      call_id: `call_${i}`,
      name: "run_shell",
      result: `status=${i}; ` + "detail ".repeat(30),
    });
  }

  const trimmed = trimHistoryToTokenBudget(megaTurn, 600);
  assert.ok(estimateEffectiveHistoryTokens(trimmed) <= 600);
  assert.equal(trimmed.length, sanitizeOrphanedCalls(trimmed).length, "must leave zero orphaned tool calls");
  assert.equal(trimmed[0].type, "user_input");
});

test("runTask calibrates compression budget using real API usage.input across turns", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loop-usage-calibration-"));
  const store = createStore(tmpDir);
  store.writeSettings({
    contextCompression: {
      enabled: true,
      triggerPercent: 60,
      customInstruction: "",
    },
  });
  const session = store.createSession({ title: "Usage 校准测试" });

  let ctxSummarizeCount = 0;
  const events: any[] = [];
  const model = {
    async summarizeTurn(opts: any) {
      if (String(opts?.systemInstruction || "").includes("context compression assistant")) {
        ctxSummarizeCount += 1;
      }
      return {
        thoughts: [],
        text: "【核心目标与约束】已完成首轮校准",
        calls: [],
        outputSteps: [],
        usage: { input: 100, output: 30 },
        usedModel: "gemini-4-hydrogen",
      };
    },
    async nextTurn(opts: any) {
      return {
        thoughts: [],
        text: "收到，这是回复内容 " + "payload ".repeat(60),
        calls: [],
        outputSteps: [
          {
            type: "model_output",
            content: [{ type: "text", text: "收到，这是回复内容 " + "payload ".repeat(60) }],
          },
        ],
        // Simulate real tokenizer counting ~2x more input tokens than local heuristic
        usage: { input: 15_000, output: 120 },
        usedModel: opts.model,
      };
    },
  };

  const deps = {
    store,
    model: model as any,
    executor: {
      async call() {
        return {
          png_base64: Buffer.from("mock-png").toString("base64"),
          width: 1440,
          height: 900,
        };
      },
    } as any,
    config: {
      defaultModel: "gemini-4-argon",
      fastModel: "gemini-4-hydrogen",
      // 20,000 window @ 60% = 12,000 trigger tokens.
      // Local heuristic (~7k–8.5k) stays below 12,000 on both turns,
      // so Turn 2 only compresses thanks to Turn 1's API usage.input calibration.
      contextWindow: 20_000,
      maxSteps: 2,
      settleMs: 0,
    },
    emit: (e: any) => events.push(e),
  };

  try {
    await runTask({
      userText: "第一轮输入 " + "context ".repeat(60),
      sessionId: session.id,
      deps,
      ctrl: createControl(),
      autoRoute: false,
    });
    assert.equal(ctxSummarizeCount, 0, "first turn starts fresh before API usage arrives");

    await runTask({
      userText: "第二轮输入 " + "context ".repeat(60),
      sessionId: session.id,
      deps,
      ctrl: createControl(),
      autoRoute: false,
    });
    assert.equal(
      ctxSummarizeCount,
      1,
      "second turn must trigger summary compression once calibrated with turn 1 API usage.input"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("trimHistory preserves recent tool calls/results at the tail of a long active turn instead of leaving orphaned narration", () => {
  const history: any[] = [
    { type: "user_input", content: [{ type: "text", text: "请检测并初始化当前系统的 Bot 电脑环境" }] },
  ];
  for (let i = 0; i < 18; i++) {
    history.push({ type: "thought", signature: `sig-${i}`, summary: [{ type: "text", text: `step ${i}` }] });
    history.push({ type: "model_output", content: [{ type: "text", text: `正在执行第 ${i} 步探测…` }] });
    history.push({ type: "function_call", id: `call_${i}`, name: "host_run_shell", arguments: { step: i } });
    history.push({ type: "function_result", call_id: `call_${i}`, name: "host_run_shell", result: `result_${i}` });
  }

  const trimmed = trimHistory(history, 24, { compactToolOutputChars: 800 });
  assert.ok(trimmed.length <= 24, `expected <= 24 steps, got ${trimmed.length}`);
  assert.equal(trimmed[0].type, "user_input");
  // The immediate recent tool call & result (step 17) must remain intact so the model never loops in amnesia
  assert.ok(trimmed.some((s) => s.type === "function_call" && s.id === "call_17"));
  assert.ok(trimmed.some((s) => s.type === "function_result" && s.call_id === "call_17"));
});

test("sanitizeOrphanedCalls pairs calls 1-to-1 even when call IDs repeat across turns and drops empty IDs", () => {
  const input = [
    { type: "user_input", content: [{ type: "text", text: "Turn 1" }] },
    { type: "function_call", id: "call_1", name: "run_shell", arguments: {} },
    { type: "function_result", call_id: "call_1", name: "run_shell", result: "ok" },
    { type: "user_input", content: [{ type: "text", text: "Turn 2" }] },
    { type: "function_call", id: "call_1", name: "run_shell", arguments: {} },
    { type: "function_call", id: "", name: "run_shell", arguments: {} },
    { type: "function_result", call_id: "", name: "run_shell", result: "bad" },
  ];
  const out = sanitizeOrphanedCalls(input);
  assert.equal(out.filter((s) => s.type === "function_call").length, 1);
  assert.equal(out.filter((s) => s.type === "function_result").length, 1);
  assert.equal(out[1].id, "call_1");
  assert.equal(out[2].call_id, "call_1");
});

test("isContextOverflowError distinguishes prompt-size overflow from 429 rate-limit errors", () => {
  assert.equal(isContextOverflowError(new Error("This model's maximum context length is 128000 tokens")), true);
  assert.equal(isContextOverflowError(new Error("prompt is too long: 213462 tokens > 200000 maximum")), true);
  assert.equal(isContextOverflowError(Object.assign(new Error("Payload Too Large"), { status: 413 })), true);
  assert.equal(isContextOverflowError(Object.assign(new Error("Rate limit exceeded: too many requests"), { status: 429 })), false);
  assert.equal(isContextOverflowError(new Error("Request rate limit exceeded, please retry later")), false);
  assert.equal(isContextOverflowError(new Error("The operation was aborted due to timeout")), false);
});

test("extractFileOperationsFromSteps and compressContextHistory preserve read/modified file ledger across compactions", async () => {
  const olderHistory: any[] = [
    { type: "user_input", content: [{ type: "text", text: "读取并修改配置文件" }] },
    { type: "function_call", id: "fc1", name: "host_read_file", arguments: { path: "C:\\proj\\README.md" } },
    { type: "function_result", call_id: "fc1", name: "host_read_file", result: "readme " + "x".repeat(400) },
    { type: "function_call", id: "fc2", name: "host_write_file", arguments: { path: "C:\\proj\\src\\index.ts", content: "ok" } },
    { type: "function_result", call_id: "fc2", name: "host_write_file", result: "written" },
    { type: "model_output", content: [{ type: "text", text: "已更新 index.ts" }] },
    { type: "user_input", content: [{ type: "text", text: "继续下一步" }] },
  ];

  const ops = extractFileOperationsFromSteps(olderHistory);
  assert.deepEqual(ops.modifiedFiles, ["C:\\proj\\src\\index.ts"]);
  assert.deepEqual(ops.readFiles, ["C:\\proj\\README.md"]);

  const compressed = await compressContextHistory(
    olderHistory,
    { enabled: true, triggerPercent: 50, customInstruction: "" },
    {
      force: true,
      contextWindow: 1000,
      summarize: async () => "【核心目标与约束】更新项目配置。",
    }
  );
  assert.equal(compressed.changed, true);
  const summaryText = compressed.history[0]?.content?.[0]?.text || "";
  assert.match(summaryText, /\[File Operations\]/);
  assert.match(summaryText, /Modified files: C:\\proj\\src\\index\.ts/);
  assert.match(summaryText, /Read files: C:\\proj\\README\.md/);

  // Verify backward compatibility when extracting file ops from legacy Chinese summaries
  const legacyOps = extractFileOperationsFromSteps([
    {
      type: "user_input",
      content: [
        {
          type: "text",
          text: "[自动上下文压缩摘要]\n[文件操作记录]\n已修改文件：C:\\proj\\legacy.ts\n已读取文件：C:\\proj\\old.md",
        },
      ],
    },
  ]);
  assert.deepEqual(legacyOps.modifiedFiles, ["C:\\proj\\legacy.ts"]);
  assert.deepEqual(legacyOps.readFiles, ["C:\\proj\\old.md"]);
});

test("sanitizeSurrogates strips unpaired UTF-16 surrogates while keeping valid emoji pairs intact", () => {
  const loneHigh = String.fromCharCode(0xd83d);
  const loneLow = String.fromCharCode(0xdc00);
  assert.equal(sanitizeSurrogates(`A${loneHigh}B🙈C${loneLow}D`), "AB🙈CD");
});

test("sanitizeOrphanedCalls never pairs an earlier turn's orphaned call_id with a later turn's result", () => {
  const input = [
    { type: "user_input", content: [{ type: "text", text: "Turn 1" }] },
    { type: "function_call", id: "call_1", name: "first_orphan", arguments: {} },
    { type: "user_input", content: [{ type: "text", text: "Turn 2" }] },
    { type: "function_call", id: "call_1", name: "second_valid", arguments: {} },
    { type: "function_result", call_id: "call_1", name: "second_valid", result: "ok" },
  ];
  const out = sanitizeOrphanedCalls(input);
  assert.deepEqual(
    out.map((s) => ({ type: s.type, name: s.name })),
    [
      { type: "user_input", name: undefined },
      { type: "user_input", name: undefined },
      { type: "function_call", name: "second_valid" },
      { type: "function_result", name: "second_valid" },
    ]
  );

  // Interleaved thought/model_output within the SAME assistant turn before tool results must NOT wipe earlier calls
  const interleavedTurn = [
    { type: "user_input", content: [{ type: "text", text: "Run two tools" }] },
    { type: "thought", text: "first thought" },
    { type: "function_call", id: "c1", name: "tool_a", arguments: {} },
    { type: "thought", text: "second thought" },
    { type: "function_call", id: "c2", name: "tool_b", arguments: {} },
    { type: "model_output", content: [{ type: "text", text: "Executing both..." }] },
    { type: "function_result", call_id: "c1", name: "tool_a", result: "ok1" },
    { type: "function_result", call_id: "c2", name: "tool_b", result: "ok2" },
  ];
  const keptInterleaved = sanitizeOrphanedCalls(interleavedTurn);
  assert.equal(keptInterleaved.filter((s) => s.type === "function_call").length, 2);
  assert.equal(keptInterleaved.filter((s) => s.type === "function_result").length, 2);
});

test("getEffectiveCompressionWindow caps 1M models at 160K while keeping raw getModelContextWindow intact", () => {
  assert.equal(getModelContextWindow("deepseek-flash"), 1_000_000);
  assert.equal(getEffectiveCompressionWindow("deepseek-flash"), DEFAULT_EFFECTIVE_CONTEXT_CEILING);
  assert.equal(getEffectiveCompressionWindow("deepseek-v4-pro"), 160_000);
  assert.equal(getEffectiveCompressionWindow("deepseek-chat"), 128_000);
  assert.equal(getEffectiveCompressionWindow("custom::qwen-32k"), 32_000);
  assert.equal(getEffectiveCompressionWindow("deepseek-flash", 300_000), 300_000);
});

test("runTask freezes in-turn systemInstruction across memory_manage calls to preserve Prompt Cache", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loop-frozen-sys-"));
  const store = createStore(tmpDir);
  const session = store.createSession({ title: "缓存稳定测试" });
  const seenInstructions: string[] = [];
  let step = 0;

  const model = {
    async nextTurn(opts: any) {
      seenInstructions.push(String(opts.systemInstruction || ""));
      step += 1;
      if (step === 1) {
        return {
          thoughts: [],
          text: "",
          calls: [
            {
              id: "mem-1",
              name: "memory_manage",
              args: { action: "save", scope: "bot", name: "测试规则", content: "必须固定前缀缓存" },
            },
          ],
          outputSteps: [
            {
              type: "function_call",
              id: "mem-1",
              name: "memory_manage",
              arguments: { action: "save", scope: "bot", name: "测试规则", content: "必须固定前缀缓存" },
            },
          ],
          usage: { input: 500, output: 30 },
        };
      }
      return {
        thoughts: [],
        text: "记忆已保存。",
        calls: [],
        outputSteps: [{ type: "model_output", content: [{ type: "text", text: "记忆已保存。" }] }],
        usage: { input: 520, output: 12 },
      };
    },
  };

  try {
    const res = await runTask({
      sessionId: session.id,
      userText: "帮我保存一条缓存测试规则",
      deps: {
        store,
        model: model as any,
        executor: { async call() { return { ok: true }; } } as any,
        enableBotTools: true,
        config: { defaultModel: "gemini-4-hydrogen", maxSteps: 4, settleMs: 0 },
      },
      ctrl: createControl(),
      autoRoute: false,
    });
    assert.equal(res.status, "done");
    assert.equal(seenInstructions.length, 2);
    assert.equal(
      seenInstructions[0],
      seenInstructions[1],
      "In-turn systemInstruction must stay byte-identical after mid-turn memory_manage"
    );
    const updatedBot = store.getSession(session.id);
    assert.ok(updatedBot?.memories?.some((m: any) => m.name === "测试规则"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("successive assistant checkpoints retain a late correction on LLM and extractive paths", async () => {
  const user = (text: string) => ({ type: "user_input", content: [{ type: "text", text }] });
  const correction = "改到 2026-12-07（Asia/Shanghai），收件人小林，只准备草稿，仅这封用英文。";
  const rules = normalizeContextCompressionSettings({});
  const opts = { force: true, contextWindow: 1200 };
  const first = await compressContextHistory([
    user("周五给小陈发材料"), { type: "text", text: "旧材料".repeat(1600) }, user("继续整理"),
  ], rules, { ...opts, summarize: async () => "原计划周五给小陈发材料。" });
  for (const success of [true, false]) {
    const seen: string[] = [];
    const second = await compressContextHistory([
      ...first.history, user("材料附件信息。".repeat(500) + correction),
      { type: "text", text: "材料记录".repeat(1000) }, user("接着办"),
    ], rules, { ...opts, summarize: async (transcript) => {
      seen.push(transcript);
      if (!success) throw new Error("summary timeout");
      return transcript.includes(correction) ? correction : "材料待办。";
    } });
    assert.match(seen[0], /原计划周五给小陈/);
    assert.ok(seen[0].includes(correction), "summary request must include the trailing correction");
    assert.ok(second.history[0].content[0].text.includes(correction));
    assert.deepEqual(second.history.at(-1), user("接着办"));
  }
});

test("model summaries that expand the archived region use the bounded extractive fallback", async () => {
  const steps = ["材料寄给小林", "已备好草稿", "等我确认"].map(text => ({
    type: "user_input", content: [{ type: "text", text }],
  }));
  steps.splice(1, 0, {type: "user_input", content: [{type: "text", text: "材料细节".repeat(1000)}]});
  const result = await compressContextHistory(steps, DEFAULT_CONTEXT_COMPRESSION, {
    force: true, contextWindow: 1200, summarize: async () => "冗长摘要".repeat(5000),
  });
  assert.ok(result.afterTokens < result.beforeTokens);
  assert.equal(result.mode, "extractive-trim");
});

test("fallback dispatch admits a smaller destination before sending the wire request", async () => {
  const bodies: any[] = [];
  const routes: string[] = [];
  const model = createModel({
    providers: ["large", "small"].map((id) => ({
      id, name: id, type: "openai-compatible", models: [id], imageModels: [],
      enabled: true, apiKey: "", billingCurrency: "USD", baseUrl: `https://${id}.invalid/v1`,
    })),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (body.model === "large") {
        return Response.json({error:{message:"Model not found"}}, {status:404});
      }
      return Response.json({model:"small",choices:[{message:{role:"assistant",content:"好"},finish_reason:"stop"}]});
    },
  });
  await model.nextTurn({
    model: "large::large", fallbackModel: "small::small", input: [userStep("旧输入")],
    prepareFallbackInput: async (modelRef: string) => {
      routes.push(modelRef);
      return [userStep("压缩后的输入")];
    },
  });
  assert.deepEqual(routes, ["small::small"]);
  assert.deepEqual(bodies.map(body => body.messages.at(-1).content), ["旧输入", "压缩后的输入"]);
});

test("window budget reserves the requested output allowance independently of the compression ceiling", () => {
  const opts = { contextWindow: 8000, overheadTokens: 1000, outputReserveTokens: 2500 };
  assert.equal(resolveCompressionTokenBudgets({triggerPercent:95}, opts).historyTokenBudget, 4500);
  assert.equal(resolveCompressionTokenBudgets({triggerPercent:50}, opts).historyTokenBudget, 3000);
});

test("persisted turns keep the system and tools across midnight and replace old screenshot at its original position", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-prefix-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);
  const session = store.createSession({ title: "跨日续办" });
  const bodies: any[] = [];
  const model = createModel({
    providers: [{
      id: "test", name: "mock", type: "openai-compatible", enabled: true,
      baseUrl: "https://example.invalid/v1", apiKey: "", models: ["assistant"], imageModels: [], billingCurrency: "USD",
    }],
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({model:"assistant",choices:[{message:{role:"assistant",content:"草稿待确认。"},finish_reason:"stop"}]});
    },
  });
  for (const [sentAt, clientTimeZone] of [
    ["2026-12-01T15:59:00Z", "Asia/Shanghai"],
    ["2026-12-01T16:01:00Z", "Asia/Shanghai"],
    ["2026-12-01T16:01:00Z", "America/Los_Angeles"],
  ]) {
    const res = await runTask({
      sessionId: session.id,
      userText: "继续整理草稿",
      userMeta: { sentAt, clientTimeZone },
      modelName: "test::assistant",
      deps: { store, model, executor: { call: async () => ({png_base64: Buffer.from("screen").toString("base64")}) },
        config: { defaultModel:"test::assistant", maxSteps:1, keepScreenshots:3, settleMs:0 } },
    });
    assert.equal(res.status, "done");
  }
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[1].tools, bodies[0].tools);
  assert.deepEqual(bodies[1].messages[0], bodies[0].messages[0]);
  assert.match(bodies[1].messages[1].content, /screenshot from an earlier turn omitted/);
  assert.match(JSON.stringify(bodies[1].messages.at(-1)), /image_url/);
  assert.match(JSON.stringify(bodies[0].messages.at(-1)), /image_url/);
  assert.match(JSON.stringify(bodies[0].messages.at(-1)), /23:59/);
  assert.match(JSON.stringify(bodies[1].messages.at(-1)), /2026-12-02 00:01/);
  assert.match(JSON.stringify(bodies[2].messages.at(-1)), /2026-12-01 08:01/);
  assert.deepEqual(bodies[2].messages[0], bodies[1].messages[0]);
  assert.deepEqual(bodies[2].tools, bodies[1].tools);
});

test("smaller routed model overflow retries once with reduced history and the newest instruction", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "route-overflow-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);
  const session = store.createSession({ title: "续办" });
  store.saveHistory(session.id, [
    userStep("写给小林"), {type:"text",text:"旧事项。".repeat(600)}, userStep("周一发"),
    {type:"text",text:"先看草稿。".repeat(120)},
  ]);
  const calls: any[] = [];
  let summaries = 0;
  const res = await runTask({
    sessionId: session.id, userText:"改为等我确认", modelName:"custom::small-32k",
    deps: {store, executor:{call:async()=>({})}, config:{maxSteps:1,settleMs:0},
      model:{
        summarizeTurn:async(opts:any)=>{
          if (opts.systemInstruction.includes("context compression assistant")) summaries++;
          throw new Error("summary timed out");
        },
        nextTurn:async(opts:any)=>{
          calls.push(opts.input);
          if (calls.length === 1) throw new Error("context length exceeded");
          return {text:"已准备草稿", calls:[], outputSteps:[{type:"text",text:"已准备草稿"}]};
        },
      },
    },
  });
  assert.equal(res.status,"done");
  assert.equal(summaries,1);
  assert.equal(calls.length,2);
  assert.ok(estimateEffectiveHistoryTokens(calls[1]) < estimateEffectiveHistoryTokens(calls[0]));
  assert.match(JSON.stringify(calls[1]),/改为等我确认/);
});

test("fallback admission preserves an indivisible user request and avoids sending it to a smaller route", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "destination-admission-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);
  const session = store.createSession({ title:"容量测试" });
  store.writeSettings({ contextCompression:{enabled:false, triggerPercent:75} });
  let fallbackAttempts = 0;
  const marker = "结尾的最新指令";
  const res = await runTask({sessionId:session.id, userText:"合成材料。".repeat(5000) + marker, deps:{
    store, autoRoute:true, config:{fastModel:"large-1m", defaultModel:"small-8k",maxSteps:1},
    model:{async nextTurn(opts:any){
      await opts.prepareFallbackInput("small-8k");
      fallbackAttempts++;
      return {text:"完成",calls:[]};
    }}, executor:{call:async()=>({})},
  }});
  assert.equal(res.status,"error");
  assert.equal(fallbackAttempts,0);
  assert.match(JSON.stringify(store.loadHistory(session.id)), new RegExp(marker));
});

test("extractive compression declines replacements that increase token occupancy", async () => {
  const tiny = [userStep("一"), {type:"text",text:"好"}, userStep("二")];
  const out = await compressContextHistory(tiny, DEFAULT_CONTEXT_COMPRESSION, {
    force:true, contextWindow:100, summarize:async()=>""
  });
  assert.ok(out.afterTokens <= out.beforeTokens);
});

test("extractive checkpoints retain delivery status after subsequent reads and a store reload", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-checkpoint-"));
  t.after(() => fs.rmSync(tmpDir, { recursive:true, force:true }));
  for (const status of ["sent", "failed", "pending-confirmation"]) {
    const store = createStore(tmpDir);
    const session = store.createSession({ title:status });
    const steps = [
      userStep("给小林发材料"), {type:"function_call",id:"mail-1",name:"mail_send_message",arguments:{to:"xiaolin"}},
      {type:"function_result",call_id:"mail-1",name:"mail_send_message",result:JSON.stringify({status})},
      ...Array.from({ length: 4 }, (_, i) => [
        {type:"function_call", id:`read-${i}`, name:"read_file", arguments:{path:`note-${i}`}},
        {type:"function_result", call_id:`read-${i}`, name:"read_file", result:"普通读取内容".repeat(100)},
      ]).flat(),
      {type:"text",text:"旧材料".repeat(2000)}, userStep("请继续"),
    ];
    const reduced = await compressContextHistory(steps,DEFAULT_CONTEXT_COMPRESSION,{
      force:true, contextWindow:1000, summarize:async()=>""
    });
    store.saveHistory(session.id,reduced.history);
    const checkpoint = createStore(tmpDir).loadHistory(session.id)[0].content[0].text;
    assert.match(checkpoint,/mail-1/);
    assert.ok(checkpoint.includes(status));
    const small = buildExtractiveFallbackSummary(steps, 320);
    assert.match(small, /mail_send_message \[mail-1\]/);
    assert.ok(small.includes(status));
  }
});

test("a smaller but over-capacity summary falls back before the destination request", async () => {
  const history = [userStep("旧任务"), {type:"text",text:"记".repeat(26000)}, userStep("保留当前委托")];
  const res = await compressContextHistory(history, DEFAULT_CONTEXT_COMPRESSION, {
    force: true, contextWindow: 8000, overheadTokens: 1800, outputReserveTokens: 800,
    summarize: async () => "记".repeat(12000),
  });
  assert.equal(res.mode, "extractive-trim");
  assert.ok(res.afterTokens + 1800 + 800 <= 8000);
  assert.ok(JSON.stringify(res.history).includes("保留当前委托"));
});

test("wire schemas follow host tool grants and revocation while the clock and session stay fixed", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "context-tool-schema-"));
  t.after(() => fs.rmSync(tmpDir, {recursive:true, force:true}));
  const store = createStore(tmpDir);
  const session = store.createSession({title:"工具授权"});
  const bodies: any[] = [];
  const model = createModel({
    providers:[{id:"mock", name:"mock", type:"openai-compatible", models:["assistant"], imageModels:[],
      billingCurrency:"USD",baseUrl:"https://example.invalid/v1", apiKey:"",enabled:true}],
    fetchImpl:async (_url, init)=>{
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({choices:[{message:{role:"assistant",content:"已记录。"},finish_reason:"stop"}]});
    },
  });
  for (const mode of ["off", "always", "off"]) {
    store.writeSettings({hostComputer:{executionMode:mode}});
    const result = await runTask({
      sessionId:session.id, modelName:"mock::assistant", userText:"整理任务",
      userMeta:{sentAt:"2026-12-02T00:00:00Z",clientTimeZone:"Asia/Shanghai"},
      deps:{store, model, executor:{ call:async()=>({}) }, enableBotTools:true,
        config:{defaultModel:"mock::assistant",maxSteps:1}},
    });
    assert.equal(result.status,"done");
  }
  assert.equal(bodies.length,3);
  const declared = bodies.map(body=>body.tools.map((tool:any)=>tool.function.name));
  assert.deepEqual(declared.map(names=>names.includes("host_run_shell")), [false,true,false]);
  assert.deepEqual(bodies[0].tools, bodies[2].tools);
});

test("overflow on the selected fallback retries the fallback with a smaller history", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fallback-retry-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);
  const session = store.createSession({ title: "继续草稿" });
  store.saveHistory(session.id, [
    userStep("草拟下周一给小林的邮件"), { type: "text", text: "参考资料 ".repeat(1500) },
    userStep("不要发送"), { type: "text", text: "等确认" },
  ]);
  const attempts: {model: string; tokens: number}[] = [];
  const primary = "first-256k";
  const destination = "second-64k";
  const model = {
    async nextTurn(opts: any) {
      if (opts.model === primary) {
        attempts.push({ model: opts.model, tokens: estimateEffectiveHistoryTokens(opts.input) });
        const admitted = await opts.prepareFallbackInput(destination);
        attempts.push({ model: destination, tokens: estimateEffectiveHistoryTokens(admitted) });
        throw new Error("context length exceeded");
      }
      attempts.push({ model: opts.model, tokens: estimateEffectiveHistoryTokens(opts.input) });
      assert.match(JSON.stringify(opts.input), /继续草拟/);
      return { text: "草稿已更新", calls: [], outputSteps: [{ type: "text", text: "草稿已更新" }] };
    },
    async summarizeTurn() { return {text: "下周一给小林的邮件仍待确认"}; },
  };
  const result = await runTask({
    sessionId: session.id, userText: "继续草拟",
    deps: {store, model, autoRoute: true, config:{fastModel:primary, defaultModel:destination, maxSteps:1}},
  });
  assert.equal(result.status, "done", result.text);
  assert.deepEqual(attempts.map(row => row.model), [primary, destination, destination]);
  assert.ok(attempts[2].tokens < attempts[1].tokens);
});

test("an explicitly selected small route refuses an indivisible prompt before dispatch", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "explicit-admission-"));
  t.after(() => fs.rmSync(tmpDir, { recursive:true, force:true }));
  const store = createStore(tmpDir);
  const session = store.createSession({title:"直接选择小窗口"});
  let attempts = 0;
  const result = await runTask({
    sessionId:session.id, modelName:"custom::small-8k", userText:"合成材料。".repeat(2800),
    deps:{store, executor:{call:async()=>({})}, config:{maxSteps:1},
      model:{nextTurn:async()=>{attempts++; return {text:"完成",calls:[]};}}},
  });
  assert.equal(attempts,0);
  assert.equal(result.status,"error");
});

test("soft compression ceiling does not reject indivisible input that fits the selected model", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "soft-context-ceiling-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);
  const session = store.createSession({ title: "长材料" });
  let attempts = 0;
  const result = await runTask({
    sessionId: session.id, modelName: "custom::assistant-1m", userText: "任务材料。".repeat(5000),
    deps: { store, executor: { call: async () => ({}) }, config: { maxSteps: 1, effectiveContextCeiling: 16000 },
      model: { nextTurn: async () => { attempts++; return {text: "收到", calls: []}; } } },
  });
  assert.equal(result.status, "done", result.text);
  assert.equal(attempts, 1);
});

test("resolveCompressionTokenBudgets adapts trigger watermarks to hot, cold, and neutral cache states", () => {
  const rules = normalizeContextCompressionSettings({ enabled: true, triggerPercent: 75 });
  const baseOpts = { contextWindow: 100_000, outputReserveTokens: 4_000 };

  const neutral = resolveCompressionTokenBudgets(rules, { ...baseOpts, cacheState: "neutral" });
  assert.equal(neutral.triggerTokens, 75_000);
  assert.equal(neutral.effectiveTriggerTokens, 75_000);

  const hot = resolveCompressionTokenBudgets(rules, { ...baseOpts, cacheState: "hot" });
  assert.equal(
    hot.effectiveTriggerTokens,
    Math.min(Math.round(75_000 * HOT_CACHE_TRIGGER_MULTIPLIER), Math.round(100_000 * IN_TURN_MAX_WINDOW_RATIO), 96_000)
  );
  assert.ok(hot.effectiveTriggerTokens > neutral.effectiveTriggerTokens);

  // Near-full window respects IN_TURN_MAX_WINDOW_RATIO and contextWindow - outputReserve
  const highPctRules = normalizeContextCompressionSettings({ enabled: true, triggerPercent: 90 });
  const hotCapped = resolveCompressionTokenBudgets(highPctRules, {
    contextWindow: 100_000,
    outputReserveTokens: 10_000,
    cacheState: "hot",
  });
  assert.equal(hotCapped.effectiveTriggerTokens, 90_000);

  // Cold cache pulls trigger down to 0.75x (with 40% floor) on pre-step checks, but never mid-turn
  const cold = resolveCompressionTokenBudgets(rules, { ...baseOpts, cacheState: "cold", inTurnStep: false });
  assert.equal(cold.effectiveTriggerTokens, Math.round(75_000 * COLD_CACHE_TRIGGER_MULTIPLIER));

  const compactRules = normalizeContextCompressionSettings({ enabled: true, triggerPercent: 50 });
  const coldFloored = resolveCompressionTokenBudgets(compactRules, { ...baseOpts, cacheState: "cold", inTurnStep: false });
  assert.equal(coldFloored.effectiveTriggerTokens, Math.round(100_000 * COLD_CACHE_MIN_WINDOW_RATIO));

  const coldInTurn = resolveCompressionTokenBudgets(rules, { ...baseOpts, cacheState: "cold", inTurnStep: true });
  assert.ok(coldInTurn.effectiveTriggerTokens > neutral.effectiveTriggerTokens);
});

test("resolveCompressionCacheState handles hot continuity, model/thinking breaks, and cold idle expiry", () => {
  assert.equal(
    resolveCompressionCacheState({
      inTurnStep: false,
      isHotCache: true,
      activeModel: "deepseek-flash",
      hotCacheModel: "deepseek-flash",
      activeThinkingLevel: "low",
      hotCacheThinkingLevel: "low",
      providerCacheTtlMs: DEEPSEEK_HOT_CACHE_TTL_MS,
      hasPriorHistory: true,
    }),
    "hot"
  );

  // Model switch invalidates hot deferral
  assert.equal(
    resolveCompressionCacheState({
      inTurnStep: false,
      isHotCache: true,
      activeModel: "deepseek-v4-pro",
      hotCacheModel: "deepseek-flash",
      sessionIdleMs: 10_000,
      providerCacheTtlMs: DEEPSEEK_HOT_CACHE_TTL_MS,
      hasPriorHistory: true,
    }),
    "neutral"
  );

  // DeepSeek / Gemini thinking-level change invalidates prefix cache
  assert.equal(
    resolveCompressionCacheState({
      inTurnStep: false,
      isHotCache: true,
      activeModel: "deepseek-flash",
      hotCacheModel: "deepseek-flash",
      activeThinkingLevel: "high",
      hotCacheThinkingLevel: "low",
      providerCacheTtlMs: DEEPSEEK_HOT_CACHE_TTL_MS,
      hasPriorHistory: true,
    }),
    "neutral"
  );

  // Idle > provider TTL on step 1 with prior history returns cold
  assert.equal(
    resolveCompressionCacheState({
      inTurnStep: false,
      isHotCache: false,
      activeModel: "gpt-6.2-sol",
      sessionIdleMs: HOT_CACHE_TTL_MS + 60_000,
      providerCacheTtlMs: HOT_CACHE_TTL_MS,
      hasPriorHistory: true,
    }),
    "cold"
  );

  // Mid-turn or missing sessionIdleMs stays neutral
  assert.equal(
    resolveCompressionCacheState({
      inTurnStep: true,
      isHotCache: false,
      activeModel: "gpt-6.2-sol",
      sessionIdleMs: HOT_CACHE_TTL_MS + 60_000,
      providerCacheTtlMs: HOT_CACHE_TTL_MS,
      hasPriorHistory: true,
    }),
    "neutral"
  );
  assert.equal(
    resolveCompressionCacheState({
      inTurnStep: false,
      isHotCache: false,
      activeModel: "gpt-6.2-sol",
      sessionIdleMs: undefined,
      providerCacheTtlMs: HOT_CACHE_TTL_MS,
      hasPriorHistory: true,
    }),
    "neutral"
  );
});

test("runTask triggers early cold-cache compression when resuming after provider TTL", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cold-cache-compress-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);
  const session = store.createSession({ title: "隔夜恢复压缩" });

  // Populate history to ~6,500 tokens (~65% of a 10,000-token window):
  // neutral trigger (75% = 7,500) would NOT compress, cold trigger (75% * 0.75 = 5,625) WILL compress.
  const filler = "历史任务记录内容，包含配置路径与待确认事项。".repeat(360);
  store.saveHistory(session.id, [
    userStep("第一轮旧任务"),
    { type: "text", text: filler },
  ]);
  store.updateSession(session.id, {
    lastTurnCompletedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
  });

  let mainInputTokens = 0;
  let summarizeCalled = false;
  const events: any[] = [];
  const res = await runTask({
    sessionId: session.id,
    modelName: "openai::gpt-6.2-sol",
    userText: "继续处理",
    deps: {
      store,
      emit: (ev: any) => events.push(ev),
      executor: { call: async () => ({}) } as any,
      autoRoute: false,
      config: {
        defaultModel: "openai::gpt-6.2-sol",
        contextWindow: 10_000,
        maxSteps: 1,
        settleMs: 0,
      },
      model: {
        async nextTurn(opts: any) {
          mainInputTokens = estimateEffectiveHistoryTokens(opts.input);
          return { text: "已继续。", calls: [] };
        },
        async summarizeTurn() {
          summarizeCalled = true;
          return { text: "[Core Goals & Constraints]\n保留第一轮任务记录" };
        },
      } as any,
    },
  });

  assert.equal(res.status, "done");
  assert.equal(summarizeCalled, true, "Cold resume must trigger early summarization");
  assert.ok(events.some((e) => e.type === "context_compressed"));
  assert.ok(mainInputTokens < 5_000, `Expected compressed input < 5000 tokens, got ${mainInputTokens}`);
});

test("runTask preserves full tool declarations during trivial chat follow-up when cache is hot", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hot-cache-tool-lock-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);
  const session = store.createSession({ title: "热缓存工具锁" });
  t.after(() => clearSessionHotCache(session.id));

  // History has prior tool calls and >= 30k tokens so initialHotCache activates
  const bigToolOutput = "日志条目 ".repeat(11_000);
  store.saveHistory(session.id, [
    userStep("先检查目录文件"),
    { type: "function_call", id: "c1", name: "run_shell", arguments: { command: "ls" } },
    { type: "function_result", call_id: "c1", name: "run_shell", result: bigToolOutput },
    { type: "text", text: "检查完毕。" },
  ]);

  updateSessionHotCache(session.id, {
    cachedTokens: 65_000,
    tier: "fast",
    model: "gemini-4-hydrogen",
    updatedAt: Date.now(),
    toolProfile: "full",
    thinkingLevel: "medium",
  });

  let declaredToolNames: string[] = [];
  const res = await runTask({
    sessionId: session.id,
    userText: "谢谢",
    deps: {
      store,
      executor: { call: async () => ({}) } as any,
      enableBotTools: true,
      autoRoute: true,
      config: {
        defaultModel: "gemini-4-argon",
        deepModel: "gemini-4-carbon",
        fastModel: "gemini-4-hydrogen",
        models: ["gemini-4-carbon", "gemini-4-argon", "gemini-4-hydrogen"],
        maxSteps: 1,
        settleMs: 0,
      },
      model: {
        async nextTurn(opts: any) {
          declaredToolNames = (opts.tools || []).map((tool: any) => String(tool?.name || ""));
          return { text: "不客气！", calls: [] };
        },
      } as any,
    },
  });

  assert.equal(res.status, "done");
  assert.ok(
    declaredToolNames.includes("run_shell") && declaredToolNames.includes("read_file"),
    `Expected full tool list during hot cache, got ${declaredToolNames.join(", ")}`
  );
});
