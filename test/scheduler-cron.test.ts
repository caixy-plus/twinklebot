import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import {
  CRON_PRESETS,
  describeCronExpression,
  getNextCronDate,
  getNextCronDates,
  isValidCronExpression,
  parseCronExpression,
  resolvePresetCronExpression,
} from "../src/shared/cron.js";
import { computeInitialNextRun, computeNextRun, createScheduler } from "../src/agent/scheduler.js";
import { compressContextHistory } from "../src/agent/context.js";
import { runBotCollabTool } from "../src/agent/bot-tools.js";
import { createStore } from "../src/store/index.js";
import { createServer } from "../src/server/index.js";

test("parseCronExpression validates standard 5-field expressions, aliases, names, and rejects invalid inputs", () => {
  const validCases = [
    "0 10 */3 * *",
    "30 9 * * 1-5",
    "*/15 * * * *",
    "0 0 29 2 *",
    "0 8 1,15 JAN-JUN MON-FRI",
    "@daily",
    "@weekly",
    "@hourly",
    "0 9 * * 7",
    "0 9 * * 5-7",
  ];
  for (const expr of validCases) {
    const res = parseCronExpression(expr);
    assert.equal(res.ok, true, `Expected valid cron: ${expr}`);
    assert.equal(isValidCronExpression(expr), true);
  }

  const sunNormalized = parseCronExpression("0 9 * * 7");
  assert.equal(sunNormalized.ok, true);
  if (sunNormalized.ok) {
    assert.equal(sunNormalized.value.daysOfWeek[0], true);
  }
  const friSun = parseCronExpression("0 9 * * 5-7");
  assert.equal(friSun.ok, true);
  if (friSun.ok) {
    assert.equal(friSun.value.daysOfWeek[5], true);
    assert.equal(friSun.value.daysOfWeek[6], true);
    assert.equal(friSun.value.daysOfWeek[0], true);
  }

  const invalidCases = [
    "",
    "* * * *",
    "* * * * * *",
    "60 * * * *",
    "0 25 * * *",
    "0 0 32 * *",
    "0 0 * 13 *",
    "*/0 * * * *",
    "5-2 * * * *",
    "0 0 31 2 *",
    "not-a-cron",
  ];
  for (const expr of invalidCases) {
    const res = parseCronExpression(expr);
    assert.equal(res.ok, false, `Expected invalid cron: ${expr}`);
    assert.equal(isValidCronExpression(expr), false);
  }

  assert.ok(CRON_PRESETS.length >= 4);
  for (const p of CRON_PRESETS) {
    assert.equal(isValidCronExpression(p.expr), true);
  }
});

test("getNextCronDate & getNextCronDates handle multi-day step, weekdays, Vixie DOM+DOW OR, leap years, and same-minute skip", () => {
  // 1. Every 3 days at 10:00 local time (DOM 1,4,7,10,...)
  const baseMultiDay = new Date(2026, 2, 1, 9, 30, 0, 0); // 2026-03-01 09:30 local
  const dates3 = getNextCronDates("0 10 */3 * *", 3, baseMultiDay);
  assert.equal(dates3.length, 3);
  assert.equal(dates3[0].getDate(), 1);
  assert.equal(dates3[0].getHours(), 10);
  assert.equal(dates3[1].getDate(), 4);
  assert.equal(dates3[2].getDate(), 7);

  // Strictly after fromDate (at 10:00:05 it must NOT double-fire at 10:00 same day)
  const exactFire = new Date(2026, 2, 1, 10, 0, 5, 0);
  const nextAfterFire = getNextCronDate("0 10 */3 * *", exactFire);
  assert.ok(nextAfterFire);
  assert.equal(nextAfterFire.getDate(), 4);
  assert.equal(nextAfterFire.getHours(), 10);
  assert.equal(nextAfterFire.getMinutes(), 0);

  // 2. Weekdays 09:30 skips Saturday & Sunday (2026-03-06 is Friday)
  const fridayAfter = new Date(2026, 2, 6, 10, 0, 0, 0);
  const monday = getNextCronDate("30 9 * * 1-5", fridayAfter);
  assert.ok(monday);
  assert.equal(monday.getDay(), 1); // Monday
  assert.equal(monday.getDate(), 9);
  assert.equal(monday.getHours(), 9);
  assert.equal(monday.getMinutes(), 30);

  // 3. Vixie Cron DOM + DOW union (15th of month OR every Monday)
  const march14Sat = new Date(2026, 2, 14, 0, 0, 0, 0); // Saturday 2026-03-14
  const unionDates = getNextCronDates("0 9 15 * 1", 2, march14Sat);
  assert.equal(unionDates.length, 2);
  assert.equal(unionDates[0].getDate(), 15); // Sunday 15th (DOM match)
  assert.equal(unionDates[1].getDate(), 16); // Monday 16th (DOW match)

  // 4. Leap year Feb 29 (2026 -> 2028-02-29)
  const leapNext = getNextCronDate("0 0 29 2 *", new Date(2026, 0, 1, 0, 0, 0, 0));
  assert.ok(leapNext);
  assert.equal(leapNext.getFullYear(), 2028);
  assert.equal(leapNext.getMonth(), 1);
  assert.equal(leapNext.getDate(), 29);

  // 5. Descriptions
  assert.equal(describeCronExpression("0 10 */3 * *"), "每 3 天 10:00");
  assert.equal(describeCronExpression("*/30 * * * *"), "每 30 分钟");
  assert.equal(describeCronExpression("30 9 * * 1-5"), "每周一至周五 09:30");
  assert.equal(describeCronExpression("@daily"), "每天 00:00");
});

test("createScheduler.tick advances due cron jobs without disabling and scheduler helpers honor cron field", () => {
  const start = new Date(2026, 2, 1, 9, 0, 0, 0);
  const initNext = computeInitialNextRun(
    {
      repeat: "cron",
      cron: "0 10 */3 * *",
      scheduleLabel: "每 3 天 10:00",
    },
    start
  );
  assert.equal(new Date(initNext).getDate(), 1);
  assert.equal(new Date(initNext).getHours(), 10);

  const afterFirst = computeNextRun("cron", new Date(initNext), "每 3 天 10:00", "0 10 */3 * *");
  assert.ok(afterFirst);
  assert.equal(new Date(afterFirst).getDate(), 4);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-cron-tick-"));
  try {
    const store = createStore(tmpDir);
    const adminBot = store.ensureAdminBot();
    const pastIso = new Date(Date.now() - 2000).toISOString();
    store.writeSchedules([
      {
        id: "sched-cron-1",
        sessionId: adminBot.id,
        title: "每3天检查",
        prompt: "检查订阅",
        repeat: "cron",
        cron: "0 10 */3 * *",
        scheduleLabel: "每 3 天 10:00",
        nextRunAt: pastIso,
        enabled: true,
      },
    ]);

    const startedCalls: string[] = [];
    const scheduler = createScheduler({
      store,
      runner: {
        isSessionBusy: () => false,
        start: (sid: string, msg: string) => {
          startedCalls.push(`${sid}:${msg}`);
        },
      },
    });
    const fired = scheduler.tick();
    assert.deepEqual(fired, ["sched-cron-1"]);
    assert.equal(startedCalls.length, 1);

    const saved = store.readSchedules()[0];
    assert.equal(saved.enabled, true, "cron schedule must stay enabled after firing");
    assert.ok(Date.parse(saved.nextRunAt) > Date.now(), "nextRunAt must advance into the future");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("HTTP /api/schedules & schedule_manage tool support cron creation, validation, and PATCH recomputation", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-cron-api-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = createStore(tmpDir);
  const adminBot = store.ensureAdminBot();
  const srv = createServer({
    config: {
      port: 0,
      host: "127.0.0.1",
      dataDir: tmpDir,
      deployEnv: "local",
      models: ["gemini-4-hydrogen"],
      defaultModel: "gemini-4-hydrogen",
      writeRoots: [tmpDir],
      screen: { width: 1440, height: 900 },
    },
    store,
    executor: { health: async () => ({ ok: true }), call: async () => ({ ok: true }) } as any,
    runner: {
      isSessionBusy: () => false,
      start: () => {},
      subscribe: () => () => {},
      broadcastGlobal: () => {},
      mcpManager: { listConfigured: () => [] },
    } as any,
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  // 1. Invalid cron rejected with 400 on POST
  const badPost = await fetch(`${baseUrl}/api/schedules`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: adminBot.id,
      title: "非法Cron",
      prompt: "do nothing",
      repeat: "cron",
      cron: "99 * * *",
    }),
  });
  assert.equal(badPost.status, 400);

  // 2. Valid cron created via POST & exposes normalized cron + auto-label
  const goodPost: any = await (
    await fetch(`${baseUrl}/api/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: adminBot.id,
        title: "JMS 每3天",
        prompt: "刷新节点",
        repeat: "cron",
        cron: "0 10 */3 * *",
      }),
    })
  ).json();
  assert.equal(goodPost.repeat, "cron");
  assert.equal(goodPost.cron, "0 10 */3 * *");
  assert.equal(goodPost.scheduleLabel, "每 3 天 10:00");
  assert.ok(Date.parse(goodPost.nextRunAt) > Date.now());

  // 3. Invalid cron rejected on PATCH
  const badPatch = await fetch(`${baseUrl}/api/schedules/${goodPost.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cron: "bad-expr" }),
  });
  assert.equal(badPatch.status, 400);

  // 4. PATCH updating cron recomputes nextRunAt cleanly; PATCH switching back to daily clears cron
  const prevNext = goodPost.nextRunAt;
  const patchCron: any = await (
    await fetch(`${baseUrl}/api/schedules/${goodPost.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cron: "7 * * * *", scheduleLabel: "每小时第 7 分" }),
    })
  ).json();
  assert.equal(patchCron.cron, "7 * * * *");
  assert.notEqual(patchCron.nextRunAt, prevNext);

  const patchDaily: any = await (
    await fetch(`${baseUrl}/api/schedules/${goodPost.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repeat: "daily", scheduleLabel: "每天 08:30" }),
    })
  ).json();
  assert.equal(patchDaily.repeat, "daily");
  assert.equal(patchDaily.cron, "30 8 * * *");

  // 4b. resolvePresetCronExpression & POST/PATCH preset Cron backing (once clears cron)
  assert.equal(resolvePresetCronExpression("daily", { scheduleLabel: "每天 10:00" }), "0 10 * * *");
  assert.equal(resolvePresetCronExpression("daily", { time: "08:30" }), "30 8 * * *");
  assert.equal(resolvePresetCronExpression("hourly"), "0 * * * *");
  assert.equal(resolvePresetCronExpression("hourly", { scheduleLabel: "每小时第 15 分" }), "15 * * * *");
  assert.equal(resolvePresetCronExpression("weekly", { scheduleLabel: "每周五 09:00" }), "0 9 * * 5");
  assert.equal(resolvePresetCronExpression("once"), null);

  const presetHourlyPost: any = await (
    await fetch(`${baseUrl}/api/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: adminBot.id,
        title: "整点巡检",
        prompt: "检查服务",
        repeat: "hourly",
      }),
    })
  ).json();
  assert.equal(presetHourlyPost.repeat, "hourly");
  assert.equal(presetHourlyPost.cron, "0 * * * *");

  const patchOnce: any = await (
    await fetch(`${baseUrl}/api/schedules/${presetHourlyPost.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repeat: "once", scheduleLabel: "单次执行" }),
    })
  ).json();
  assert.equal(patchOnce.repeat, "once");
  assert.equal(patchOnce.cron, undefined);

  const later = "2030-01-07T10:00:00+08:00";
  const moved = await fetch(`${baseUrl}/api/schedules/${presetHourlyPost.id}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nextRunAt: later }),
  });
  const movedItem: any = await moved.json();
  assert.equal(movedItem.scheduleLabel, `单次 ${later}`);
  assert.equal(movedItem.nextRunAt, later);

  // 5. Bot tool schedule_manage supports create/update/list with cron, preset-to-cron, & blocks bad cron
  const toolBad: any = await runBotCollabTool(
    "schedule_manage",
    { action: "create", title: "坏Cron", prompt: "test", repeat: "cron", cron: "60 0 * * *" },
    { store, senderSessionId: adminBot.id, senderBot: adminBot }
  );
  assert.equal(toolBad.ok, false);

  const toolPresetWeekly: any = await runBotCollabTool(
    "schedule_manage",
    {
      action: "create",
      title: "每周五周报",
      prompt: "整理周报",
      repeat: "weekly",
      schedule_label: "每周五 17:30",
    },
    { store, senderSessionId: adminBot.id, senderBot: adminBot }
  );
  assert.equal(toolPresetWeekly.ok, true);
  assert.equal(toolPresetWeekly.schedule.repeat, "weekly");
  assert.equal(toolPresetWeekly.schedule.cron, "30 17 * * 5");

  const toolCreate: any = await runBotCollabTool(
    "schedule_manage",
    {
      action: "create",
      title: "工作日早报",
      prompt: "发送早报",
      cron: "30 9 * * 1-5",
    },
    { store, senderSessionId: adminBot.id, senderBot: adminBot }
  );
  assert.equal(toolCreate.ok, true);
  assert.equal(toolCreate.schedule.repeat, "cron");
  assert.equal(toolCreate.schedule.cron, "30 9 * * 1-5");
  assert.equal(toolCreate.schedule.scheduleLabel, "每周一至周五 09:30");

  const toolUpdate: any = await runBotCollabTool(
    "schedule_manage",
    {
      action: "update",
      schedule: "工作日早报",
      cron: "0 10 */3 * *",
    },
    { store, senderSessionId: adminBot.id, senderBot: adminBot }
  );
  assert.equal(toolUpdate.ok, true);
  assert.equal(toolUpdate.schedule.cron, "0 10 */3 * *");
});

test("Phase 3 P2-3: scheduler enqueues busy sessions when available or records 5m deferred_busy status", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-sched-busy-"));
  try {
    const store = createStore(tmpDir);
    const adminBot = store.ensureAdminBot();
    const pastIso = new Date(Date.now() - 5000).toISOString();

    // 1. Busy session with runner.enqueue queues & marks queued_busy
    store.writeSchedules([
      {
        id: "sched-busy-q",
        sessionId: adminBot.id,
        title: "忙时排队任务",
        prompt: "执行汇总",
        repeat: "cron",
        cron: "0 10 * * *",
        nextRunAt: pastIso,
        enabled: true,
      },
    ]);
    const queuedCalls: string[] = [];
    const schedQueue = createScheduler({
      store,
      runner: {
        isSessionBusy: () => true,
        enqueue: (sid: string, msg: string) => {
          queuedCalls.push(`${sid}:${msg}`);
        },
        start: () => {
          throw new Error("should not call start when busy");
        },
      },
    });
    assert.deepEqual(schedQueue.tick(), ["sched-busy-q"]);
    assert.equal(queuedCalls.length, 1);
    const afterQueue = store.readSchedules()[0];
    assert.equal(afterQueue.lastRunStatus, "queued_busy");
    assert.ok(Date.parse(afterQueue.nextRunAt) > Date.now());

    // 2. Busy session without runner.enqueue records deferred_busy then skipped_busy_timeout after 5m
    store.writeSchedules([
      {
        id: "sched-busy-def",
        sessionId: adminBot.id,
        title: "无队列忙任务",
        prompt: "检查状态",
        repeat: "cron",
        cron: "0 12 * * *",
        nextRunAt: pastIso,
        enabled: true,
      },
    ]);
    const schedDefer = createScheduler({
      store,
      runner: {
        isSessionBusy: () => true,
        start: () => {},
      },
    });
    assert.deepEqual(schedDefer.tick(), []);
    const deferred = store.readSchedules()[0];
    assert.equal(deferred.lastRunStatus, "deferred_busy");
    assert.ok(deferred.deferredUntil);

    // Expire the 5-minute window and re-tick
    store.writeSchedules([
      {
        ...deferred,
        deferredUntil: new Date(Date.now() - 1000).toISOString(),
      },
    ]);
    assert.deepEqual(schedDefer.tick(), []);
    const timedOut = store.readSchedules()[0];
    assert.equal(timedOut.lastRunStatus, "skipped_busy_timeout");
    assert.ok(timedOut.lastRunError);
    assert.ok(Date.parse(timedOut.nextRunAt) > Date.now());
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 4 P0-6: scheduler tracks async completion status and schedules 1 delayed retry on error", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-sched-async-"));
  try {
    const store = createStore(tmpDir);
    const adminBot = store.ensureAdminBot();
    const pastIso = new Date(Date.now() - 5000).toISOString();
    store.writeSchedules([
      {
        id: "sched-async-err",
        sessionId: adminBot.id,
        title: "异步失败检查",
        prompt: "拉取状态",
        repeat: "daily",
        cron: "0 9 * * *",
        nextRunAt: pastIso,
        enabled: true,
      },
    ]);

    let capturedOnComplete: ((res: any) => void) | null = null;
    const sched = createScheduler({
      store,
      runner: {
        isSessionBusy: () => false,
        start: (_sid: string, _msg: string, _meta?: any, opts?: any) => {
          capturedOnComplete = opts?.onComplete || null;
        },
      },
    });

    assert.deepEqual(sched.tick(), ["sched-async-err"]);
    assert.ok(capturedOnComplete);
    (capturedOnComplete as any)({ status: "error", error: "HTTP 402 Payment Required" });

    const afterErr = store.readSchedules()[0];
    assert.equal(afterErr.lastRunStatus, "error");
    assert.equal(afterErr.lastRunError, "HTTP 402 Payment Required");
    assert.equal(afterErr.retryCount, 1);
    assert.ok(Date.parse(afterErr.nextRunAt) <= Date.now() + 3 * 60_000);

    // Succeeding afterwards resets retryCount
    (capturedOnComplete as any)({ status: "done", text: "ok" });
    const afterOk = store.readSchedules()[0];
    assert.equal(afterOk.lastRunStatus, "done");
    assert.equal(afterOk.retryCount, 0);
    assert.equal(afterOk.lastRunError, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 6 P2-4: fixed N-day interval avoids month-end jitter, admin schedule scope='all', and diagnostics runtimeInfo", async () => {
  // 1. 3-day fixed interval anchored at 2026-01-30 10:00 -> advances to 2026-02-02 10:00 (not 2026-02-01!)
  const anchorLocal = new Date(2026, 0, 30, 10, 0, 0, 0);
  const nextIso = computeNextRun("daily", anchorLocal, "每 3 天 10:00", "", {
    intervalDays: 3,
    anchorAt: anchorLocal.toISOString(),
  });
  assert.ok(nextIso);
  const nextDate = new Date(nextIso!);
  assert.equal(nextDate.getMonth(), 1); // Feb
  assert.equal(nextDate.getDate(), 2); // Feb 2

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-p24-"));
  try {
    const store = createStore(tmpDir);
    const admin = store.createSession({ title: "Twinkle", isAdmin: true });
    const worker = store.createSession({ title: "Nori" });
    await runBotCollabTool(
      "schedule_manage",
      { action: "create", title: "Worker每3天任务", prompt: "执行同步", time: "10:00", interval_days: 3 },
      { store, senderSessionId: worker.id, senderBot: worker }
    );

    // Non-admin scope='all' denied
    const deniedList: any = await runBotCollabTool(
      "schedule_manage",
      { action: "list", scope: "all" },
      { store, senderSessionId: worker.id, senderBot: worker }
    );
    assert.equal(deniedList.ok, false);

    // Admin scope='all' sees all bots' schedules
    const adminList: any = await runBotCollabTool(
      "schedule_manage",
      { action: "list", scope: "all" },
      { store, senderSessionId: admin.id, senderBot: admin }
    );
    assert.equal(adminList.ok, true);
    assert.equal(adminList.scope, "all");
    assert.equal(adminList.count, 1);
    assert.equal(adminList.schedules[0].intervalDays, 3);
    assert.equal(adminList.schedules[0].botName, "Nori");

    // system_diagnostics exposes runtimeInfo (dataDir, logDir, coreBuild, webBuild)
    const diag: any = await runBotCollabTool(
      "system_diagnostics",
      { action: "status" },
      {
        store,
        senderSessionId: admin.id,
        senderBot: admin,
        executor: { call: async () => ({ ok: true }) },
        config: { coreBuild: "20261127.01", webBuild: "20261127.02", appVersion: "1.0.6" },
      }
    );
    assert.equal(diag.ok, true);
    assert.equal(diag.runtimeInfo.dataDir, store.dataDir);
    assert.ok(diag.runtimeInfo.logDir.endsWith("logs"));
    assert.ok(typeof diag.runtimeInfo.coreBuild === "string");
    assert.ok(typeof diag.runtimeInfo.webBuild === "string");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("rescheduled one-shot draft reminder survives reload and fires only on the corrected date", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tb-reschedule-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const store = createStore(tmp);
  const bot = store.ensureAdminBot();
  const ctx = { store, senderSessionId: bot.id, senderBot: bot };
  const friday = "2026-12-04T09:00:00+08:00";
  const monday = "2026-12-07T09:00:00+08:00";
  const created = await runBotCollabTool("schedule_manage", {
    action: "create", repeat: "once", time: friday, title: "邮件", prompt: "准备材料",
  }, ctx);
  assert.equal(created.ok, true);
  const updated = await runBotCollabTool("schedule_manage", {
    action: "update", schedule: created.schedule.id, time: monday, prompt: "只起草给小林的邮件，等我确认",
  }, ctx);
  assert.equal(updated.ok, true);
  const archived = await compressContextHistory([
    { type: "user_input", content: [{ type: "text", text: `Original date ${friday}. ${"Original notes. ".repeat(150)}` }] },
    { type: "user_input", content: [{ type: "text", text: `改为 ${monday}，只起草给小林的邮件，等我确认。` }] },
    { type: "function_call", id: "update-1", name: "schedule_manage", arguments: { action: "update" } },
    { type: "function_result", call_id: "update-1", name: "schedule_manage", result: JSON.stringify(updated) },
    { type: "text", text: "整理过程中的其他资料。".repeat(600) },
    { type: "user_input", content: [{ type: "text", text: "查看近况。" }] },
  ], { enabled: true, triggerPercent: 50, customInstruction: "" }, { force: true, contextWindow: 1200 });
  assert.ok(archived.changed);
  store.saveHistory(bot.id, archived.history);
  const reopened = createStore(tmp);
  const [reminder] = reopened.readSchedules();
  assert.equal(reminder.nextRunAt, new Date(monday).toISOString());
  assert.equal(reminder.scheduleLabel, `单次 ${monday}`);
  const recovered = reopened.loadHistory(bot.id);
  const latestRequest = recovered.flatMap(step => step.content ?? [])
    .map(part => part.text ?? "").join("\n");
  assert.ok(latestRequest.includes(monday));
  assert.match(latestRequest, /只起草给小林的邮件/);
  const calls: string[] = [];
  const runner = { start: (_sid: string, prompt: string) => calls.push(prompt) };
  const scheduler = createScheduler({ store: reopened, runner });
  const clock = t.mock.method(Date, "now", () => Date.parse(friday));
  assert.deepEqual(scheduler.tick(), []);
  clock.mock.mockImplementation(() => Date.parse(monday));
  assert.deepEqual(scheduler.tick(), [reminder.id]);
  assert.deepEqual(createScheduler({ store: createStore(tmp), runner }).tick(), []);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /只起草给小林的邮件，等我确认/);
});
