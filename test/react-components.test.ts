import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT, renderAppHtml, ssr } from "./helpers/react-test-helpers.js";

test("reduceSessionEvent handles user, thought, tool_call/tool_result, thinking_summary, and done transitions", () => {
  let state = {
    ...ssr.createInitialState(),
    activeSessionId: "s-test",
    sessionStatus: "running",
    autoScrollPinned: false,
  };

  // 1. Live user_message appends message item, records seq, and re-pins scroll
  state = ssr.reduceSessionEvent(state, {
    type: "user_message",
    seq: 1,
    text: "帮我画一个 SVG 图标",
    at: "2026-11-16T10:00:00.000Z",
  }).next;
  assert.equal(state.autoScrollPinned, true);
  assert.equal(state.renderedSeqs.has(1), true);
  assert.ok(
    state.streamItems.some(
      (it: any) => it.kind === "message" && it.isUser === true && it.text === "帮我画一个 SVG 图标"
    )
  );

  // Duplicate seq in live mode is ignored, but allowed in replay mode
  const afterDupLive = ssr.reduceSessionEvent(state, {
    type: "user_message",
    seq: 1,
    text: "重复事件",
  }).next;
  assert.equal(afterDupLive.streamItems.length, state.streamItems.length);

  const afterDupReplay = ssr.reduceSessionEvent(
    state,
    { type: "user_message", seq: 1, text: "回放同序号事件" },
    { replay: true }
  ).next;
  assert.ok(afterDupReplay.streamItems.length > state.streamItems.length);

  // 2. thinking_summary sanitizes punctuation and updates liveThinkingSummary
  state = ssr.reduceSessionEvent(state, {
    type: "thinking_summary",
    text: "正在构思图标草稿...",
  }).next;
  assert.equal(state.liveThinkingSummary, "正在构思图标草稿");

  // 3. thought + tool_call + tool_result populate traceItems and stepCount
  state = ssr.reduceSessionEvent(state, {
    type: "thought",
    text: "先用代码直接输出 SVG",
    usedModel: "models/gemini-4-argon",
  }).next;
  assert.equal(state.lastObservedModel, "gemini-4-argon");
  assert.equal(state.traceItems.length, 1);

  state = ssr.reduceSessionEvent(state, {
    type: "tool_call",
    callId: "c-1",
    name: "run_shell",
    args: { command: "ls -la" },
  }).next;
  assert.equal(state.stepCount, 1);
  assert.equal(state.traceItems.find((item: any) => item.callId === "c-1").status, "pending");

  state = ssr.reduceSessionEvent(state, {
    type: "tool_result",
    callId: "c-1",
    name: "run_shell",
    result: { exit_code: 0, stdout: "ok" },
  }).next;
  assert.equal(state.traceItems.find((item: any) => item.callId === "c-1").status, "ok");

  // 4. answer + done append assistant message and reset liveThinkingSummary
  state = ssr.reduceSessionEvent(state, {
    type: "answer",
    seq: 2,
    text: "这是为你生成的图标：\n```svg\n<svg viewBox=\"0 0 24 24\"><circle cx=\"12\" cy=\"12\" r=\"10\"/></svg>\n```",
  }).next;
  state = ssr.reduceSessionEvent(state, {
    type: "done",
    status: "done",
  }).next;
  assert.equal(state.sessionStatus, "done");
  assert.equal(state.liveThinkingSummary, "");
  assert.ok(
    state.streamItems.some(
      (it: any) => it.kind === "message" && it.isUser === false && it.seq === 2
    )
  );
});

test("live and replayed file deliveries render the caption and card in one bubble and preserve final text", () => {
  const marker = "[文件附件: report.txt · 路径: /tmp/report.txt]";
  const caption = "配置已校验。我继续设置定时任务。";
  const delivery = { type: "file_delivered", seq: 2, deliveryId: "report-2", text: marker, caption };
  const answer = {
    type: "answer", seq: 3, fileDeliveryIds: ["report-2"],
    text: "定时任务已设置。\n\n[同一个附件](file:///tmp/report.txt)",
  };
  for (const replay of [false, true]) {
    const initial = { ...ssr.createInitialState(), activeSessionId: "files", sessionStatus: "running",
      liveThinkingSummary: "正在设置定时任务" };
    const received = ssr.reduceSessionEvent(initial, delivery, { replay }).next;
    assert.equal(received.liveThinkingSummary, initial.liveThinkingSummary);
    const card = received.streamItems.find((item: any) => item.kind === "message");
    assert.ok(card);
    assert.equal(card.text, caption);
    assert.match(ssr.renderStreamItemToStaticMarkup(card), /class="msg-bubble bot-bubble"[^>]*><p>配置已校验。我继续设置定时任务。<\/p><div class="msg-file-card"/);
    const finished = ssr.reduceSessionEvent(received, answer, { replay }).next;
    assert.deepEqual(finished.streamItems.filter((item: any) => item.kind === "message").map((item: any) => item.text),
      [caption, "定时任务已设置。"]);
  }
  const answerAlone = ssr.reduceSessionEvent(ssr.createInitialState(), answer, { replay: true }).next;
  assert.ok(answerAlone.streamItems.some((item: any) => item.text === answer.text),
    "keep the final attachment when its live event is outside the replay window");
});

test("a Windows delivery and its final file URL render a single attachment", () => {
  const marker = "[文件附件: report.txt · 路径: C:\\Documents\\report.txt]";
  const initial = { ...ssr.createInitialState(), settings: { language: "zh-CN" } };
  const received = ssr.reduceSessionEvent(initial, {
    type: "file_delivered", seq: 1, deliveryId: "windows-report", text: marker,
  }).next;
  const finished = ssr.reduceSessionEvent(received, {
    type: "answer", seq: 2, fileDeliveryIds: ["windows-report"],
    text: "报告已发送。\n\n[报告](file:///C:/Documents/report.txt)",
  }).next;
  assert.deepEqual(finished.streamItems.filter((item: any) => item.kind === "message").map((item: any) => item.text),
    ["已发送文件", "报告已发送。"]);
});

test("an attachment delivered during session selection survives an older history response", async () => {
  const session = { id: "files", title: "Files", status: "running" };
  const marker = "[文件附件: report.txt · 路径: /tmp/report.txt]";
  const caption = "报告已整理好。";
  const event = { type: "file_delivered", sessionId: session.id, seq: 2, deliveryId: "report-2", text: marker, caption };
  const oldFetch = globalThis.fetch;
  let releaseHistory!: (response: Response) => void;
  globalThis.fetch = async () => new Promise<Response>(resolve => { releaseHistory = resolve; });
  ssr.resetStoreForTest({ sessions: [session] });
  try {
    const selecting = ssr.selectSession(session.id);
    ssr.handleRealtimePayload(event);
    assert.ok(ssr.getState().streamItems.some((item: any) => item.text === caption));
    releaseHistory(Response.json({
      session, activeState: "running", events: [{ type: "user_message", seq: 1, text: "发一份报告" }],
    }));
    await selecting;
    ssr.handleRealtimePayload(event);
    const messages = ssr.getState().streamItems.filter((item: any) => item.kind === "message");
    assert.deepEqual(messages.map((item: any) => item.text), ["发一份报告", caption]);
  } finally {
    globalThis.fetch = oldFetch;
    ssr.resetStoreForTest();
  }
});

test("a file delivery without a caption still renders a reply and the attachment", () => {
  const initial = { ...ssr.createInitialState(), settings: { language: "en" } };
  const received = ssr.reduceSessionEvent(initial, {
    type: "file_delivered", seq: 1, deliveryId: "legacy-report",
    text: "[文件附件: report.txt · 路径: /tmp/report.txt]",
  }, { replay: true }).next;
  const message = received.streamItems.find((item: any) => item.kind === "message");
  assert.match(ssr.renderStreamItemToStaticMarkup(message), /File sent.*msg-file-card/s);
});

test("reduceSessionEvent manages ChoiceCard and ApprovalCard lifecycle in live vs replay mode", () => {
  let state = {
    ...ssr.createInitialState(),
    activeSessionId: "s-cards",
    sessionStatus: "idle",
  };

  // Replay of historical choice_request must NOT flip idle sessionStatus to awaiting_choice
  const replayed = ssr.reduceSessionEvent(
    state,
    {
      type: "choice_request",
      callId: "ch-old",
      questions: [{ id: "q1", question: "选择风格", options: ["扁平", "拟物"] }],
    },
    { replay: true }
  ).next;
  assert.equal(replayed.sessionStatus, "idle");

  // Live choice_request flips sessionStatus to awaiting_choice; choice_superseded marks earlier choice superseded
  state = ssr.reduceSessionEvent(state, {
    type: "choice_request",
    callId: "ch-1",
    questions: [{ id: "q1", question: "选择配色", options: ["深色", "浅色"] }],
  }).next;
  assert.equal(state.sessionStatus, "awaiting_choice");

  state = ssr.reduceSessionEvent(state, {
    type: "choice_superseded",
    callId: "ch-1",
  }).next;
  state = ssr.reduceSessionEvent(state, {
    type: "choice_request",
    callId: "ch-2",
    questions: [{ id: "q2", question: "选择尺寸", options: ["16x16", "32x32"] }],
  }).next;
  const firstChoice = state.streamItems.find((it: any) => it.callId === "ch-1");
  const secondChoice = state.streamItems.find((it: any) => it.callId === "ch-2");
  assert.equal(firstChoice.status, "superseded");
  assert.equal(secondChoice.status, "pending");

  state = ssr.reduceSessionEvent(state, {
    type: "choice_resolved",
    callId: "ch-2",
    selected: "32x32",
  }).next;
  assert.equal(
    state.streamItems.find((it: any) => it.callId === "ch-2").status,
    "resolved"
  );

  // Live approval_request -> approval_resolved
  state = ssr.reduceSessionEvent(state, {
    type: "approval_request",
    callId: "ap-1",
    name: "run_shell",
    args: { command: "rm -rf /tmp/demo" },
    reason: "敏感命令审批",
  }).next;
  assert.equal(state.sessionStatus, "awaiting_approval");

  state = ssr.reduceSessionEvent(state, {
    type: "confirmation_resolved",
    callId: "ap-1",
    allowed: true,
  }).next;
  const resolvedApproval = state.streamItems.find((it: any) => it.callId === "ap-1");
  assert.equal(resolvedApproval.resolved, true);
});

test("execution trace keeps the latest 100 entries by time and patches a live result in place", () => {
  let state = ssr.createInitialState();
  const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, second)).toISOString();
  for (let step = 1; step <= 105; step++) {
    state = ssr.reduceSessionEvent(state, {
      type: "action", callId: String(step), name: "check_" + step, at: at(step),
    }, { replay: true }).next;
  }
  assert.equal(state.traceItems.length, 100);
  assert.equal(state.traceItems[0].name, "check_105");
  assert.equal(state.traceItems.at(-1).name, "check_6");
  assert.equal(state.stepCount, 105);

  state = ssr.reduceSessionEvent(state, { type: "thought", at: at(20), text: "迟到的同秒记录" }).next;
  assert.equal(state.traceItems[0].name, "check_105");
  assert.equal(state.traceItems.findIndex((item: any) => item.text === "迟到的同秒记录"), 85);

  state = ssr.reduceSessionEvent(state, { type: "action", callId: "new", name: "new_check", at: at(106) }).next;
  const pending = state.traceItems[0];
  assert.equal(pending.status, "pending");
  state = ssr.reduceSessionEvent(state, {
    type: "result", callId: "new", name: "new_check", at: at(108), result: { ok: true },
  }).next;
  assert.equal(state.traceItems.length, 100);
  assert.equal(state.traceItems[0].id, pending.id);
  assert.equal(state.traceItems[0].status, "ok");
});

test("tool progress updates the working status without adding chat bubbles in live or replayed turns", () => {
  for (const replay of [false, true]) {
    let state = { ...ssr.createInitialState(), sessionStatus: "running" };
    const apply = (event: Record<string, unknown>) => {
      state = ssr.reduceSessionEvent(state, event, { replay }).next;
    };
    apply({ type: "user", seq: 1, text: "查一下缓存" });
    apply({ type: "thinking_summary", text: "正在核查模型缓存" });
    apply({ type: "assistant_text", text: "蔡大哥", interim: true });
    assert.equal(state.liveThinkingSummary, "正在核查模型缓存");
    apply({ type: "assistant_text", seq: 2, text: "正在查阅官方文档", interim: true });
    assert.equal(state.liveThinkingSummary, "正在查阅官方文档");
    apply({ type: "action", seq: 3, callId: "search", name: "web_search" });
    apply({ type: "assistant_text", seq: 4, text: "正在核对项目源码", interim: true });
    assert.equal(state.liveThinkingSummary, "正在核对项目源码");
    assert.equal(state.streamItems.filter((item: any) => item.kind === "message").length, 1);

    apply({ type: "answer", seq: 5, text: "结论\n\n测试方法" });
    assert.equal(state.liveThinkingSummary, "");
    const replies = state.streamItems.filter((item: any) => item.kind === "message" && !item.isUser);
    assert.deepEqual(replies.map((item: any) => item.text), ["结论\n\n测试方法"]);

    apply({ type: "assistant_text", seq: 6, text: "插话前已给出的回答", interim: true, interimKind: "partial_answer" });
    assert.equal(state.streamItems.at(-1).text, "插话前已给出的回答");

    // thinking_only folds into liveThinkingSummary without adding a chat bubble;
    // progress_update renders a visible interim bubble while keeping liveThinkingSummary active.
    let midState = { ...ssr.createInitialState(), sessionStatus: "running" };
    const applyMid = (event: Record<string, unknown>) => {
      midState = ssr.reduceSessionEvent(midState, event, { replay }).next;
    };
    applyMid({ type: "user", seq: 1, text: "排查服务问题" });
    applyMid({ type: "thinking_summary", text: "正在核查运行环境" });
    applyMid({
      type: "assistant_text",
      seq: 2,
      text: "我先查看服务配置和日志目录。",
      interim: true,
      interimKind: "progress_update",
    });
    assert.equal(midState.liveThinkingSummary, "正在核查运行环境");
    const midBubbles = midState.streamItems.filter((item: any) => item.kind === "message" && !item.isUser);
    assert.equal(midBubbles.length, 1);
    assert.equal(midBubbles[0].text, "我先查看服务配置和日志目录。");
    assert.equal(midBubbles[0].interim, true);

    applyMid({
      type: "assistant_text",
      seq: 3,
      text: "正在核对环境变量配置",
      interim: true,
      interimKind: "thinking_only",
    });
    assert.equal(midState.liveThinkingSummary, "正在核对环境变量配置");
    assert.equal(
      midState.streamItems.filter((item: any) => item.kind === "message" && !item.isUser).length,
      1
    );

    applyMid({ type: "answer", seq: 4, text: "已修复完成。" });
    assert.equal(midState.liveThinkingSummary, "");
    const finalBubbles = midState.streamItems.filter((item: any) => item.kind === "message" && !item.isUser);
    assert.deepEqual(
      finalBubbles.map((item: any) => item.text),
      ["我先查看服务配置和日志目录。", "已修复完成。"]
    );
  }
});

test("MessageGroup keeps Markdown paragraphs and rich content together in one reply bubble", () => {
  const html = ssr.renderStreamItemToStaticMarkup({
    kind: "message",
    id: "answer-1",
    seq: 1,
    text: "先看 **结论**。\n\n第二段有[来源](https://example.com)。\n\n| 项目 | 结果 |\n| --- | --- |\n| 缓存 | 命中 |\n\n```txt\nsample\n```\n\n<svg viewBox=\"0 0 10 10\">\n\n<rect width=\"10\" height=\"10\"/>\n</svg>",
    isUser: false,
  });
  assert.equal((html.match(/class="msg-bubble bot-bubble\b/g) || []).length, 1);
  assert.match(html, /<p>先看 <strong>结论<\/strong>。<\/p>/);
  assert.match(html, /<p>第二段有<a/);
  assert.match(html, /<td>命中<\/td>/);
  assert.match(html, /class="msg-code-block"/);
  assert.match(html, /data-preview-kind="svg"/);
});

test("MessageGroup, MarkdownRenderer, MarkupPreviewCard, and InteractiveCards render declarative markup", () => {
  // MarkdownRenderer: GFM table + fenced code block
  const mdHtml = ssr.renderMarkdownToStaticMarkup(
    "### 性能对比\n\n| 框架 | 耗时 |\n| --- | --- |\n| React 19 | 12ms |\n\n```ts\nconst ok = true;\n```"
  );
  assert.ok(mdHtml.includes('class="msg-table-scroll"'));
  assert.ok(mdHtml.includes("<td>React 19</td>"));
  assert.ok(mdHtml.includes('class="msg-code-block"'));

  // MarkupPreviewCard: sandboxed iframe without allow-same-origin
  const svgCardHtml = ssr.renderMarkupPreviewToStaticMarkup({
    code: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/></svg>',
    kind: "svg",
    badgeLabel: "SVG 预览",
    lang: "svg",
  });
  assert.ok(svgCardHtml.includes('data-preview-kind="svg"'));
  assert.ok(svgCardHtml.includes("SVG 预览"));
  assert.ok(svgCardHtml.includes('sandbox="allow-scripts allow-forms"'));
  assert.equal(svgCardHtml.includes("allow-same-origin"), false);

  // MessageGroup with reply quote and embedded SVG code fence (TTS, emoji reaction, feedback removed)
  const msgHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "message",
    id: "m-1",
    seq: 42,
    text: "给你画好了：\n```svg\n<svg viewBox=\"0 0 10 10\"><rect width=\"10\" height=\"10\"/></svg>\n```",
    isUser: false,
    botName: "Nori",
    replyTo: { seq: 41, author: "用户", snippet: "画个方块" },
  });
  assert.ok(msgHtml.includes('class="msg-reply-anchor"'));
  assert.ok(msgHtml.includes("画个方块"));
  assert.ok(msgHtml.includes('data-preview-kind="svg"'));
  assert.ok(msgHtml.includes('aria-label="回复此消息"'));
  assert.ok(msgHtml.includes('aria-label="复制文本"'));
  assert.equal(msgHtml.includes('aria-label="朗读此消息"'), false);
  assert.equal(msgHtml.includes('aria-label="添加表情回应"'), false);
  assert.equal(msgHtml.includes('aria-label="反馈改进此回复"'), false);

  // ChoiceCard, ApprovalCard, DraftCard, CredentialCard, BotExchangePill
  const choiceHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "choice",
    id: "c-card",
    callId: "call-ch",
    questions: [
      {
        id: "q1",
        question: "部署环境？",
        options: ["本地", "云端"],
        multiSelect: false,
        placeholder: "",
      },
    ],
    allowCustom: true,
    status: "pending",
  });
  assert.ok(choiceHtml.includes('class="choice-card"'));
  assert.ok(choiceHtml.includes("部署环境？"));

  const approvalHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "approval",
    id: "a-card",
    callId: "call-ap",
    name: "run_shell",
    args: { command: "echo test" },
    reason: "执行终端命令",
    resolved: false,
  });
  assert.ok(approvalHtml.includes('class="confirm-card"'));
  assert.ok(approvalHtml.includes("执行终端命令"));
  assert.ok(approvalHtml.includes('class="btn-always-allow"'));
  assert.ok(approvalHtml.includes('class="btn-edit-rule"'));

  const reducedNonBypass = ssr.reduceSessionEvent(ssr.createInitialState(), {
    type: "approval_request",
    callId: "call-nb",
    name: "host_run_shell",
    args: { command: "cat /tmp/ws/bots/bot-b/secret.txt" },
    reason: "Shell 命令涉及其他 Bot 的专属工作区/资料库，需用户确认后方可访问",
    nonBypassable: true,
  }).next;
  const nbItem = reducedNonBypass.streamItems.find((it: any) => it.kind === "approval" && it.callId === "call-nb");
  assert.equal(nbItem?.nonBypassable, true);

  const nonBypassApprovalHtml = ssr.renderStreamItemToStaticMarkup(nbItem);
  assert.ok(nonBypassApprovalHtml.includes('class="btn-approve"'));
  assert.ok(nonBypassApprovalHtml.includes('class="btn-deny"'));
  assert.equal(nonBypassApprovalHtml.includes('class="btn-always-allow"'), false);
  assert.equal(nonBypassApprovalHtml.includes('class="btn-edit-rule"'), false);

  const draftHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "draft",
    id: "d-card",
    callId: "call-dr",
    draftKind: "email",
    recipient: "team@example.com",
    title: "周报汇总",
    content: "本周重构完成。",
    resolved: false,
  });
  assert.ok(draftHtml.includes('class="draft-card"'));
  assert.ok(draftHtml.includes("team@example.com"));

  const credHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "credential",
    id: "cr-card",
    callId: "call-cr",
    service: "GitHub",
    label: "Personal Access Token",
    resolved: false,
  });
  assert.ok(credHtml.includes('class="credential-card"'));
  assert.ok(credHtml.includes("Personal Access Token"));

  const exHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "bot_exchange",
    id: "ex-card",
    exchangeId: "ex-1",
    messageCount: 3,
    peer: { title: "ReviewerBot" },
  });
  assert.ok(exHtml.includes("ReviewerBot"));

  // User message preserves data-client-source and data-channel-source metadata without visible badges (Issue #22 / PI-004)
  const userMsgHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "message",
    id: "u-src-1",
    seq: 43,
    text: "默认对话是发给主 bot 还是都可以",
    isUser: true,
    clientSource: { deviceKind: "desktop", platform: "darwin" },
  });
  assert.ok(userMsgHtml.includes('data-client-source="desktop"'));
  assert.equal(userMsgHtml.includes("msg-source-tag"), false);
  assert.equal(userMsgHtml.includes("电脑端"), false);

  const channelMsgHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "message",
    id: "u-src-2",
    seq: 44,
    text: "飞书发来的测试消息",
    isUser: true,
    clientSource: { deviceKind: "mobile", platform: "feishu-bot" },
    channelMeta: { channel: "feishu-bot", accountLabel: "客服助手", senderId: "ou_123" },
  });
  assert.ok(channelMsgHtml.includes('data-client-source="mobile"'));
  assert.ok(channelMsgHtml.includes('data-channel-source="feishu-bot"'));
  assert.equal(channelMsgHtml.includes("msg-channel-source-tag"), false);
  assert.equal(channelMsgHtml.includes("来自飞书"), false);

  // Inline error notice: lightweight non-dialog strip, no legacy "提示" header, collapses verbose JSON details
  const shortErrHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "error",
    id: "err-short",
    message: "请求超时，请检查网络连接",
  });
  assert.ok(shortErrHtml.includes('class="error-card"'));
  assert.ok(shortErrHtml.includes('role="alert"'));
  assert.ok(shortErrHtml.includes("请求超时，请检查网络连接"));
  assert.equal(shortErrHtml.includes("confirm-header"), false);
  assert.equal(shortErrHtml.includes("error-card-details"), false);

  const jsonErrHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "error",
    id: "err-json",
    message: 'Gemini API error (429): {"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}',
  });
  assert.ok(jsonErrHtml.includes("Gemini API error (429)：You exceeded your current quota"));
  assert.ok(jsonErrHtml.includes('class="error-card-details"'));
  assert.ok(jsonErrHtml.includes("RESOURCE_EXHAUSTED"));

  const metaErrHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "error",
    id: "err-402",
    message: '402 API error occurred: {"httpMeta":{"response":{},"request":{}}}',
  });
  assert.ok(metaErrHtml.includes("402 API error occurred（模型供应商账户余额不足或额度已用尽）"));
  assert.ok(metaErrHtml.includes('class="error-card-details"'));
  assert.ok(metaErrHtml.includes("httpMeta"));

  const arrayErrHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "error",
    id: "err-arr-402",
    message:
      '402: [{"error":{"code":402,"message":"Your prepayment credits are depleted.","status":"RESOURCE_EXHAUSTED"}}]',
  });
  assert.ok(arrayErrHtml.includes("402：Your prepayment credits are depleted."));
  assert.ok(arrayErrHtml.includes('class="error-card-details"'));
});

test("Mobile chat list clears only the completed chat's running badge on a realtime update", () => {
  const rowFor = (title: string) => renderAppHtml(ssr.getState())
    .match(/<button[^>]*class="session-item[^"]*"[^>]*>[\s\S]*?<\/button>/g)
    ?.find(row => row.includes(`>${title}</span>`));

  ssr.resetStoreForTest({
    isMobileClient: true,
    mobileView: "list",
    settings: { language: "zh-CN" },
    sessions: [
      { id: "primary", title: "Primary Bot", pinned: true },
      { id: "replacement", title: "Other task", status: "running" },
      { id: "finished", title: "Finishing task", status: "running" },
    ],
    activeSessionId: "replacement",
    sessionStatus: "running",
    activeMap: { replacement: "running", finished: "running" },
  });
  try {
    assert.match(rowFor("Finishing task") ?? "", /working-pill-badge">执行中/);

    ssr.handleRealtimePayload({
      type: "answer", sessionId: "finished", seq: 10, text: "已完成任务",
    });
    ssr.handleRealtimePayload({ type: "status", sessionId: "finished", seq: 11, status: "done" });

    const finishedRow = rowFor("Finishing task") ?? "";
    assert.match(finishedRow, /已完成任务/);
    assert.doesNotMatch(finishedRow, /working-pill-badge/);
    assert.match(rowFor("Other task") ?? "", /working-pill-badge">执行中/);
    assert.equal(ssr.getState().mobileView, "list");
  } finally {
    ssr.resetStoreForTest();
  }
});

test("App dialogs expose the shared close control with a cancel-safe button type", () => {
  const html = renderAppHtml({
    sessions: [{ id: "bot_modal", title: "Fixture Bot", type: "bot" }],
    activeSessionId: "bot_modal",
    primarySessionId: "bot_modal",
    diagnostics: { apiCapabilities: ["core-v1", "vault-inline-v1"] },
    settingsModal: { open: true, tab: "general" },
    appsModalOpen: true,
  });
  for (const id of [
    "app-confirm-close-btn", "onboarding-close-btn", "close-search-modal-btn",
    "close-bot-memory-modal-btn", "close-schedule-modal-btn", "close-settings-modal-btn",
    "close-apps-modal-btn", "close-lightbox-btn", "close-html-preview-dialog-btn",
    "close-shortcuts-dialog-btn", "close-cloud-account-modal-btn", "desktop-pairing-dismiss-btn",
    "composer-vault-close-btn", "mobile-inspector-close-btn", "mobile-settings-close-btn",
    "mobile-node-close-btn", "mobile-pair-close-btn", "mobile-lan-offline-close-btn",
    "mobile-bot-editor-close-btn", "close-exchange-sheet-btn", "close-trace-drawer-btn",
    "exit-fullscreen-btn", "close-avatar-editor-btn", "bot-persona-close-btn",
    "mobile-inspector-persona-close-btn", "mobile-settings-modal-back-btn", "mobile-apps-back-btn",
  ]) {
    const button = html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`))?.[0];
    assert.ok(button, `missing close button: ${id}`);
    assert.match(button, /type="button"/);
    assert.match(button, /data-dialog-close="true"/);
    assert.match(button, /aria-label="[^"]+"/);
  }
});

test("Native <dialog> elements, Settings 7 tabs, Skills Store 3 views, and App shell data attributes", async () => {
  const html = renderAppHtml({
    sidebarCompact: true,
    inspectorOpen: false,
    mobileView: "chat",
    accentColor: "blue",
    appsModalOpen: true,
    skillsView: "manage",
    settingsModal: { open: true, tab: "permissions" },
  });

  // App shell root data-* state reflection
  assert.ok(html.includes('data-sidebar-compact="true"'));
  assert.ok(html.includes('data-inspector-open="false"'));
  assert.ok(html.includes('data-mobile-view="chat"'));
  assert.ok(html.includes('data-accent-color="blue"'));

  // Native <dialog> elements must NOT add redundant role="dialog" or aria-modal="true"
  for (const dialogId of [
    "app-confirm-dialog",
    "html-preview-dialog",
    "shortcuts-help-dialog",
  ]) {
    const match = html.match(new RegExp(`<dialog[^>]*id="${dialogId}"[^>]*>`));
    assert.ok(match, `missing native <dialog id="${dialogId}">`);
    assert.equal(match[0].includes('role="dialog"'), false, `${dialogId} must not set role="dialog"`);
    assert.equal(match[0].includes("aria-modal="), false, `${dialogId} must not set aria-modal`);
  }

  // All 7 Settings tabs & panes present, and active tab is permissions
  for (const tab of [
    "general",
    "models",
    "computer",
    "permissions",
    "vault",
    "usage",
    "updates",
  ]) {
    assert.ok(html.includes(`data-settings-tab="${tab}"`), `missing settings tab ${tab}`);
    assert.ok(html.includes(`data-settings-pane="${tab}"`), `missing settings pane ${tab}`);
  }
  assert.match(html, /data-settings-pane="permissions"(?![^>]*hidden)/);
  assert.ok(
    !html.includes("settings-content is-usage-pane-active"),
    "non-usage settings tabs must keep standard .settings-content padding"
  );

  const usageHtml = renderAppHtml({
    settingsModal: { open: true, tab: "usage", standaloneBotSessionId: "s-1" },
  });
  assert.ok(
    usageHtml.includes("settings-content is-usage-pane-active"),
    "usage settings tab must apply is-usage-pane-active to avoid stacking outer and inner padding"
  );

  // Skills Store manage view visible while store & detail views are hidden
  assert.match(html, /id="skills-manage-view"(?![^>]*hidden)/);
  assert.match(html, /id="skills-store-view"[^>]*hidden=""/);
  assert.match(html, /id="skill-detail-view"[^>]*hidden=""/);

  // Diagnostics pane renders exact /api/system/diagnostics fields without any "undefined"
  const diagHtml = renderAppHtml({
    settingsModal: { open: true, tab: "updates" },
    diagnostics: {
      appVersion: "1.2.0",
      nodeVersion: "v24.22.2",
      platform: "darwin/arm64",
      llmConfigured: true,
      geminiKeyConfigured: true,
      deployEnv: "local",
      executorOnline: true,
      executorLatencyMs: 3,
      executorUrl: "http://127.0.0.1:7300",
      models: ["gemini-4-argon"],
      writeRoots: ["/tmp/ws"],
      sessionCount: 7,
    },
  });
  assert.ok(diagHtml.includes("TwinkleBot v1.2.0 (darwin/arm64)"));
  assert.ok(diagHtml.includes("Node.js v24.22.2 · 当前管理 7 个会话"));
  assert.ok(diagHtml.includes("模型已就绪"));
  assert.ok(diagHtml.includes("在线 (http://127.0.0.1:7300) · 响应延迟 3ms"));
  assert.equal(diagHtml.includes("undefined"), false, "Diagnostics markup must never contain 'undefined'");

  assert.equal(html.includes('id="tier-tts-select"'), false);
  assert.equal(html.includes('id="provider-tts-models-input"'), false);
  assert.equal(html.includes('id="voice-select"'), false);
  assert.equal(html.includes('id="reaction-picker-popover"'), false);

  const { formatClientRouteLabel } = await import("../src/web/state/helpers.js");
  assert.equal(formatClientRouteLabel("极速对话 · Flash", "gemini-4-argon"), "极速对话 · Flash");
  assert.equal(formatClientRouteLabel("中等档 · deepseek-v4-pro", "gemini-4-argon"), "中等档 · deepseek-v4-pro");
});

test("Bot preset avatars preserve all 13 shapes x 11 colors with Astro-Visor mascot lineage and zero tilted Grok eyes", async () => {
  const { BOT_SHAPES, BOT_COLORS, getMascotFaceElements } = await import("../src/web/avatars.js");

  assert.deepEqual(
    BOT_SHAPES.map((s) => s.key),
    [
      "blob",
      "cloud",
      "square",
      "sparkle",
      "clover",
      "heart",
      "flower",
      "teardrop",
      "tablet",
      "wedge",
      "house",
      "star",
      "hex",
    ]
  );
  assert.equal(BOT_COLORS.length, 11);

  // Primary Mascot #1 ('blob') uses Astro-Visor face aligned with the App Icon
  assert.equal(BOT_SHAPES[0].key, "blob");
  assert.equal(BOT_SHAPES[0].face, "visor");
  const visorEls = getMascotFaceElements(BOT_SHAPES[0], "#ffffff");
  assert.equal(visorEls.length, 3); // visor window + 2 upright capsule eyes

  // All 4 coordinated facial expression families are covered across the 13 shapes
  const faceKinds = new Set(BOT_SHAPES.map((s) => s.face));
  assert.deepEqual([...faceKinds].sort(), ["focused", "happy", "star", "visor"]);

  // SSR render with all 13 shapes in sidebar + Avatar Editor open in RightInspector
  const sessions = BOT_SHAPES.map((s, idx) => ({
    id: `s-${s.key}`,
    title: `Bot ${s.label}`,
    status: "idle",
    kind: "direct" as const,
    avatar: { type: "mascot" as const, shape: s.key, color: BOT_COLORS[idx % BOT_COLORS.length].key },
    updatedAt: new Date(Date.now() - idx * 1000).toISOString(),
  }));

  const html = renderAppHtml({
    sessions,
    activeSessionId: "s-blob",
    inspectorOpen: true,
    avatarEditor: { open: true, tab: "bot" },
  });

  assert.ok(html.includes('data-shape-key="blob"'));
  assert.ok(html.includes('data-shape-key="hex"'));
  assert.equal(
    html.includes("rotate(-24"),
    false,
    "Rendered UI must not contain legacy Grok -24deg tilted eye slits"
  );
});

test("Sidebar and mobile topbar show blue cloud-download update button only when update is available", () => {
  const noUpdateHtml = renderAppHtml({
    updateState: {
      checking: false,
      lastCheckedAt: 1,
      error: "",
      localMeta: {
        platform: "desktop",
        nativeVersion: "1.2.0",
        activeWebBuild: "20261117.100018-abcdef1234",
        usingBuiltIn: true,
        lastRollbackReason: "",
      },
      latestManifest: null,
      decision: { status: "up-to-date", sourceKind: "github", latestWebBuild: "20261117.100018-abcdef1234" },
      connectedNodeStatus: null,
      progress: null,
      applying: false,
      dismissedVersionKey: "",
    },
  });
  assert.equal(noUpdateHtml.includes('id="sidebar-update-btn"'), false);
  assert.equal(noUpdateHtml.includes('id="compact-update-btn"'), false);
  assert.equal(noUpdateHtml.includes('id="mobile-update-btn"'), false);

  const hasUpdateHtml = renderAppHtml({
    updateState: {
      checking: false,
      lastCheckedAt: 1,
      error: "",
      localMeta: {
        platform: "desktop",
        nativeVersion: "1.2.0",
        activeWebBuild: "20261117.090000-1111111111",
        usingBuiltIn: true,
        lastRollbackReason: "",
      },
      latestManifest: null,
      decision: {
        status: "ota-available",
        sourceKind: "github",
        latestWebBuild: "20261117.100018-abcdef1234",
        otaBundle: {
          target: "desktop",
          webBuild: "20261117.100018-abcdef1234",
          bundleUrl: "https://github.com/caixy-plus/twinklebot-releases/releases/download/ota-20261117.1/twinklebot-web-desktop.tar.gz",
          sha256: "a".repeat(64),
          sizeBytes: 421000,
        },
      },
      connectedNodeStatus: null,
      progress: null,
      applying: false,
      dismissedVersionKey: "",
    },
  });
  assert.ok(hasUpdateHtml.includes('id="sidebar-update-btn"'));
  assert.ok(hasUpdateHtml.includes('id="compact-update-btn"'));
  assert.ok(hasUpdateHtml.includes('id="mobile-update-btn"'));
  assert.ok(hasUpdateHtml.includes("sidebar-update-btn"));
  assert.ok(hasUpdateHtml.includes("mobile-update-btn"));
});

test("compiled mobile.css preserves flex/inline-flex layout on mobile-only bars and circle buttons", () => {
  const mobileCssPath = path.resolve(process.cwd(), "public", "mobile.css");
  const css = fs.readFileSync(mobileCssPath, "utf8");
  assert.match(
    css,
    /\.mobile-list-topbar\.mobile-only,\s*\.mobile-list-bottombar\.mobile-only\s*\{\s*display:\s*flex\s*!important;/
  );
  assert.match(
    css,
    /\.mobile-circle-btn\.mobile-only\s*\{\s*display:\s*inline-flex\s*!important;/
  );
});

test("vite frontend production bundle is minified and ships zero source maps", () => {
  const distDir = path.resolve(process.cwd(), "public", "dist");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(distDir);
  const mapFiles = files.filter((f) => f.endsWith(".map"));
  assert.deepEqual(mapFiles, [], "production public/dist must not emit .map sourcemaps");
  const appJs = fs.readFileSync(path.join(distDir, "app.js"), "utf8");
  assert.equal(appJs.includes("sourceMappingURL="), false);
  assert.equal(appJs.includes("triggerLanUnreachableFallback"), false, "internal identifiers must be mangled");
});

test("Cross-client error dismissal: replay filtering, live WS removal, and optimistic POST", async () => {
  const sid = "sess-err-sync-1";

  // 1. Replay of error + error_dismissed removes dismissed error on a fresh client (no localStorage)
  // while preserving other undismissed errors in the same session.
  let state = ssr.createInitialState();
  state = { ...state, activeSessionId: sid };
  const replayEvents = [
    { type: "user", seq: 1, text: "hello" },
    { type: "error", seq: 2, message: "First failure" },
    { type: "error", seq: 3, message: "Second failure" },
    { type: "error_dismissed", seq: 4, targetSeq: 2, dismissKey: `${sid}:2:First failure` },
    // Legacy error without seq matched via dismissKey
    { type: "error", message: "Legacy failure without seq" },
    { type: "error_dismissed", seq: 5, dismissKey: `${sid}::Legacy failure without seq` },
  ];
  for (const ev of replayEvents) {
    state = ssr.reduceSessionEvent(state, ev, { replay: true }).next;
  }
  const remainingErrors = state.streamItems.filter((it: any) => it.kind === "error");
  assert.equal(remainingErrors.length, 1);
  assert.equal(remainingErrors[0].seq, 3);
  assert.equal(remainingErrors[0].message, "Second failure");

  // 2. Live error_dismissed broadcast removes active error immediately on another open client
  ssr.resetStoreForTest({
    activeSessionId: sid,
    streamItems: state.streamItems,
    renderedSeqs: new Set([1, 2, 3, 4, 5]),
  });
  ssr.handleRealtimePayload({
    sessionId: sid,
    type: "error_dismissed",
    targetSeq: 3,
    dismissKey: `${sid}:3:Second failure`,
    seq: 6,
  });
  assert.equal(
    ssr.getState().streamItems.filter((it: any) => it.kind === "error").length,
    0,
    "live error_dismissed payload must remove the matching error card immediately"
  );
  assert.equal(ssr.getState().renderedSeqs.has(6), true);

  // 3. dismissSessionErrorCard removes optimistically and POSTs to server (skips clientOnly errors)
  const calls: Array<{ url: string; method: string; body: any }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    calls.push({
      url: String(input),
      method: String(init?.method || "GET"),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as any;
  try {
    ssr.resetStoreForTest({
      activeSessionId: sid,
      activeBaseUrl: "http://127.0.0.1:3230",
      streamItems: [
        {
          kind: "error",
          id: "err-server-10",
          seq: 10,
          message: "Server error",
          dismissKey: `${sid}:10:Server error`,
        },
        {
          kind: "error",
          id: "err-local-1",
          message: "发送失败",
          dismissKey: `${sid}::发送失败`,
          clientOnly: true,
        },
      ],
    });
    ssr.dismissSessionErrorCard("err-server-10", `${sid}:10:Server error`, 10, false);
    assert.equal(ssr.getState().streamItems.length, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `http://127.0.0.1:3230/api/sessions/${sid}/errors/dismiss`);
    assert.equal(calls[0].method, "POST");
    assert.deepEqual(calls[0].body, {
      seq: 10,
      dismissKey: `${sid}:10:Server error`,
    });

    // clientOnly error dismisses locally without sending a server POST
    ssr.dismissSessionErrorCard("err-local-1", `${sid}::发送失败`, undefined, true);
    assert.equal(ssr.getState().streamItems.length, 0);
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("reduceSessionEvent & MessageGroup render channel inbound user image attachments without duplicating web uploads", () => {
  const imgPath = "/tmp/tb/workspaces/bots/admin/uploads/1795939512_photo.jpg";
  const imgUrl = `/api/workspace/file?path=${encodeURIComponent(imgPath)}`;
  const att = {
    type: "image",
    name: "photo.jpg",
    path: imgPath,
    url: imgUrl,
    mimeType: "image/jpeg",
    size: 12345,
    isMedia: true,
    width: 1280,
    height: 960,
  };

  // 1. Live & replay reduceSessionEvent preserve attachments on pure-image user event
  let state = ssr.createInitialState();
  state = ssr.reduceSessionEvent(state, {
    type: "user",
    seq: 201,
    text: "",
    attachments: [att],
    channelMeta: { channel: "telegram-bot", chatId: "chat_1" },
  }).next;
  assert.equal(state.streamItems.length, 1);
  assert.deepEqual(state.streamItems[0].attachments, [att]);

  const replayed = ssr.reduceSessionEvent(
    ssr.createInitialState(),
    {
      type: "user",
      seq: 201,
      text: "",
      attachments: [att],
    },
    { replay: true }
  ).next;
  assert.deepEqual(replayed.streamItems[0].attachments, [att]);

  // 2. Pure-image channel user message renders <img> inside .msg-media-grid (never empty black bubble)
  const pureImgHtml = ssr.renderStreamItemToStaticMarkup(state.streamItems[0]);
  assert.ok(pureImgHtml.includes('class="msg-media-grid"'));
  assert.ok(pureImgHtml.includes(`src="${imgUrl}"`));
  assert.ok(pureImgHtml.includes('alt="photo.jpg"'));

  // 3. Channel image + caption renders both image and caption text
  const capHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "message",
    id: "m-tg-cap",
    seq: 202,
    text: "帮我看看这张图",
    isUser: true,
    attachments: [att],
  });
  assert.ok(capHtml.includes('class="msg-media-grid"'));
  assert.ok(capHtml.includes(`src="${imgUrl}"`));
  assert.ok(capHtml.includes("帮我看看这张图"));

  // 4. Web UI message that already embeds [图片附件: ...](url) in text does NOT render a duplicate <img>
  const webHtml = ssr.renderStreamItemToStaticMarkup({
    kind: "message",
    id: "m-web-att",
    seq: 203,
    text: `[图片附件: photo.jpg](${imgUrl})\n(工作区路径: ${imgPath})\n请分析`,
    isUser: true,
    attachments: [att],
  });
  const imgMatches = webHtml.match(/<img\b/g) || [];
  assert.equal(imgMatches.length, 1);
  assert.ok(webHtml.includes("请分析"));
});

test("SettingsModal and SkillsStoreModal lazy-mount in browser while keeping full SSR parity and tab-flush hooks", async () => {
  const { readWebSourceTs } = await import("./helpers/react-test-helpers.js");
  const webSrc = readWebSourceTs();

  // Closed SSR state still renders full Settings & Skills panes so SSR contracts stay intact
  const closedSsrHtml = renderAppHtml({
    settingsModal: { open: false, tab: "general", standaloneBotSessionId: null, openNewMemoryOnMount: false },
    appsModalOpen: false,
  });
  for (const tab of ["general", "models", "computer", "permissions", "vault", "usage", "updates"]) {
    assert.ok(closedSsrHtml.includes(`data-settings-pane="${tab}"`), `SSR must include pane ${tab}`);
  }
  assert.ok(closedSsrHtml.includes('id="apps-modal-backdrop"'));
  assert.ok(closedSsrHtml.includes('id="skills-store-view"'));

  // Browser lazy-mounting guards and per-tab rendering exist in compiled TS source
  assert.ok(webSrc.includes("SettingsModalBody"), "SettingsModal must split body for browser lazy mount");
  assert.ok(webSrc.includes("SkillsStoreModalBody"), "SkillsStoreModal must split body for browser lazy mount");
  assert.ok(webSrc.includes("prevTabForFlushRef"), "SettingsModalBody must flush dirty drafts when switching tabs");
});

test("Cross-client session deletion: session_deleted WS sync, 404 selectSession recovery, and 404 delete cleanup", async () => {
  const admin = { id: "bot-admin", title: "Twinkle", isAdmin: true, pinned: true, status: "idle" };
  const ghost1 = { id: "bot-ghost-1", title: "老婆", isAdmin: false, status: "done", unreadCount: 2 };
  const ghost2 = { id: "bot-ghost-2", title: "阿里云管理员", isAdmin: false, status: "done", unreadCount: 1 };

  const origFetch = globalThis.fetch;
  const origDocument = (globalThis as any).document;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    const method = String(init?.method || "GET").toUpperCase();
    if (url.endsWith(`/api/sessions/${admin.id}`) && method === "GET") {
      return new Response(JSON.stringify({ session: admin, events: [], queueLength: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes(`/api/sessions/${ghost1.id}`) || url.includes(`/api/sessions/${ghost2.id}`)) {
      return new Response(JSON.stringify({ error: "session not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as any;

  try {
    // 1. Live session_deleted removes ghost session, activeMap, group speaker, context menu, and switches back to admin
    ssr.resetStoreForTest({
      activeBaseUrl: "http://127.0.0.1:3230",
      sessions: [admin, ghost1, ghost2],
      activeSessionId: ghost1.id,
      activeMap: { [ghost1.id]: "running", [ghost2.id]: "idle" },
      groupActiveSpeakerBySession: { [ghost1.id]: "bot-x" },
      sidebarContextMenu: { x: 10, y: 20, sessionId: ghost1.id },
    });

    ssr.handleRealtimePayload({ type: "session_deleted", sessionId: ghost1.id });
    await new Promise((r) => setTimeout(r, 30));

    let st = ssr.getState();
    assert.deepEqual(st.sessions.map((s: any) => s.id), [admin.id, ghost2.id]);
    assert.equal(st.activeMap[ghost1.id], undefined);
    assert.equal(st.groupActiveSpeakerBySession[ghost1.id], undefined);
    assert.equal(st.sidebarContextMenu.sessionId, null);
    assert.equal(st.activeSessionId, admin.id);

    // Idempotent replay of the same session_deleted event does nothing / does not throw
    ssr.handleRealtimePayload({ type: "session_deleted", sessionId: ghost1.id });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ssr.getState().activeSessionId, admin.id);

    // 2. Selecting a stale ghost session that returns 404 cleans it up and falls back to admin
    await assert.doesNotReject(() => ssr.selectSession(ghost2.id));
    st = ssr.getState();
    assert.deepEqual(st.sessions.map((s: any) => s.id), [admin.id]);
    assert.equal(st.activeSessionId, admin.id);
    assert.equal(st.sessionLoading, false);

    // 3. Confirming deletion of a stale ghost session returning 404 self-heals instead of leaving ghost
    (globalThis as any).document = {
      getElementById: () => null,
      querySelector: () => null,
      documentElement: { dataset: {}, style: { setProperty: () => {} } },
    };
    ssr.resetStoreForTest({
      activeBaseUrl: "http://127.0.0.1:3230",
      sessions: [admin, ghost2],
      activeSessionId: admin.id,
    });
    const delPromise = ssr.deleteSessionWithConfirm(ghost2.id);
    await new Promise((r) => setTimeout(r, 10));
    ssr.runtimeRefs.confirmResolve?.(true);
    const deleted = await delPromise;
    assert.equal(deleted, true);
    assert.deepEqual(ssr.getState().sessions.map((s: any) => s.id), [admin.id]);
  } finally {
    globalThis.fetch = origFetch;
    if (origDocument === undefined) {
      delete (globalThis as any).document;
    } else {
      (globalThis as any).document = origDocument;
    }
  }
});

test("Usage UI optimization: standalone header alignment, token-only views, strict model filtering, and DeepSeek balance in Providers pane", () => {
  const styleCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/style.css"), "utf8");
  assert.match(
    styleCss,
    /\.settings-modal\.is-standalone-pane\s+\.settings-content\.is-usage-pane-active\s*\{[^}]*padding-top:\s*0/s,
    "standalone usage modal must reset outer 54px top padding so header aligns cleanly"
  );
  assert.match(
    styleCss,
    /\.settings-pane\[data-settings-pane="usage"\]\s+\.vault-header-row\s*\{[^}]*padding:\s*16px 60px 14px 28px/s,
    "usage modal header row top padding must align with close button"
  );

  // 1. Standalone Usage modal renders tokens only, hides 0-tok models, and omits RMB/balance cards
  const html = renderAppHtml({
    settingsModal: {
      open: true,
      tab: "usage",
      standaloneBotSessionId: "bot-mm",
      openNewMemoryOnMount: false,
    },
    usageScope: "session",
    usageScopeSessionId: "bot-mm",
    activeSessionId: "bot-mm",
    sessions: [
      { id: "bot-mm", title: "阿栖", type: "bot", status: "idle" },
    ],
    settings: {
      providers: [
        {
          id: "prov-mm",
          type: "minimax",
          name: "MiniMax",
          enabled: true,
          models: ["MiniMax-M4", "MiniMax-M3.1-Flash"],
        },
      ],
    },
    sessionUsageByProviderModel: {
      "prov-mm::MiniMax-M4": { input: 6_492_364, output: 20_694, cached: 5_892_768, thoughts: 12_165, calls: 101 },
      "prov-ds-old::deepseek-chat": { input: 46_000_000, output: 100_000, calls: 50 },
    },
    lastGlobalUsagePayload: {
      scope: "all",
      totalTokens: 6_513_058,
      inputTokens: 6_492_364,
      outputTokens: 20_694,
      byModel: [],
      bySession: [],
    },
    lastSessionUsagePayloads: {
      "bot-mm": {
        scope: "session",
        session: { id: "bot-mm", title: "阿栖", type: "bot" },
        totalTokens: 6_513_058,
        inputTokens: 6_492_364,
        outputTokens: 20_694,
        cachedTokens: 5_892_768,
        thoughtTokens: 12_165,
        estimatedCostCny: 999.99,
        byModel: [
          {
            model: "MiniMax-M4",
            label: "MiniMax M4",
            accent: "violet",
            inputTokens: 6_492_364,
            outputTokens: 20_694,
            cachedTokens: 5_892_768,
            thoughtTokens: 12_165,
            totalTokens: 6_513_058,
            calls: 101,
            costCny: 5.18,
            sharePct: 100,
          },
          {
            model: "MiniMax-M3.1-Flash",
            label: "MiniMax M3.1 Flash",
            accent: "emerald",
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtTokens: 0,
            totalTokens: 0,
            calls: 0,
            costCny: 0,
            sharePct: 0,
          },
        ],
      },
    },
  });

  assert.ok(html.includes("6,513,058"));
  assert.ok(html.includes("MiniMax M4"));
  assert.ok(!html.includes("MiniMax M3.1 Flash"), "unused 0-tok model must be hidden");
  assert.ok(!html.includes("¥5.18"), "per-model cost must not appear");
  assert.ok(!html.includes("¥999.99"), "hero estimated cost must not appear");
  assert.ok(!html.includes("¥5/M"), "per-model pricing rates must not appear");
  assert.ok(!html.includes('id="usage-merged-balance-card"'));
  assert.ok(!html.includes('id="usage-provider-balance-list"'));
  assert.ok(!html.includes('id="session-cost-badge"'));

  // Sidebar, Mobile drawer, and chat usage chip must show tokens without CNY
  const sidebarTokMatch = html.match(/id="account-usage-pct"[^>]*>([^<]+)</);
  assert.ok(sidebarTokMatch && sidebarTokMatch[1].includes("6,513,058 tok"));
  assert.ok(sidebarTokMatch && !sidebarTokMatch[1].includes("¥"));

  const mobileTokMatch = html.match(/id="mobile-settings-usage-sub"[^>]*>([^<]+)</);
  assert.ok(mobileTokMatch && mobileTokMatch[1].includes("6,513,058 tok"));
  assert.ok(mobileTokMatch && !mobileTokMatch[1].includes("¥"));

  const inspectorTokMatch = html.match(/id="token-usage"[^>]*>([^<]+)</);
  assert.ok(inspectorTokMatch && inspectorTokMatch[1].includes("6,513,058 tok"));

  // 2. Client helper computeClientSessionSummary strictly filters removed/disabled providers
  const clientSummary = ssr.computeClientSessionSummary({
    providers: [
      {
        id: "prov-mm",
        type: "minimax",
        enabled: true,
        models: ["MiniMax-M4"],
      },
      {
        id: "prov-ds-off",
        type: "deepseek",
        enabled: false,
        models: ["deepseek-chat"],
      },
    ],
    sessionUsageByProviderModel: {
      "prov-mm::MiniMax-M4": { input: 1000, output: 200, calls: 2 },
      "prov-mm::MiniMax-M3": { input: 5000, output: 500, calls: 3 },
      "prov-ds-off::deepseek-chat": { input: 9000, output: 1000, calls: 4 },
      "prov-deleted::gpt-4o": { input: 7000, output: 300, calls: 1 },
    },
    sessionUsageByModel: {},
    usage: { input: 22000, output: 2000 },
    lastObservedModel: "MiniMax-M4",
  });
  assert.equal(clientSummary.byModel.length, 1);
  assert.equal(clientSummary.byModel[0].model, "minimax-m4");
  assert.equal(clientSummary.totalTokens, 1200);

  // 3. Model Providers pane shows live DeepSeek balance + refresh ONLY for enabled DeepSeek providers
  const providersHtml = renderAppHtml({
    settingsModal: { open: true, tab: "models", standaloneBotSessionId: null, openNewMemoryOnMount: false },
    settings: {
      providers: [
        { id: "ds-on", type: "deepseek", name: "DeepSeek On", enabled: true, models: ["deepseek-chat"] },
        { id: "ds-off", type: "deepseek", name: "DeepSeek Off", enabled: false, models: ["deepseek-reasoner"] },
        { id: "oa-on", type: "openai", name: "OpenAI", enabled: true, models: ["gpt-4o"] },
      ],
    },
    providerBilling: {
      providers: [
        {
          providerId: "ds-on",
          remainingCny: 42.75,
          grantedCny: 10,
          toppedUpCny: 32.75,
          status: "live_ok",
          liveAvailable: true,
          autoRefreshMinutes: 30,
          lastRefreshedAt: Date.now(),
        },
      ],
    },
  });
  assert.ok(providersHtml.includes('data-provider-balance-id="ds-on"'));
  assert.ok(providersHtml.includes('data-provider-balance-refresh="ds-on"'));
  assert.ok(providersHtml.includes("¥42.75"));
  assert.ok(!providersHtml.includes('data-provider-balance-id="ds-off"'));
  assert.ok(!providersHtml.includes('data-provider-balance-id="oa-on"'));
});

test("Client apiUrl, apiFetch, and apiJson support query-routed relay base URLs and HTML 404 camouflage resilience", async () => {
  const origFetch = globalThis.fetch;
  try {
    // 1. Pure-path activeBaseUrl compatibility
    ssr.resetStoreForTest({
      activeBaseUrl: "https://caixy.xin/geminibot",
      activeAuthToken: "tok-pure",
      accountsState: {
        activeAccountId: "cloud-pure",
        accounts: [{ id: "cloud-pure", type: "cloud", name: "Pure", baseUrl: "https://caixy.xin/geminibot", authToken: "tok-pure" }],
      },
    });
    assert.equal(ssr.apiUrl("/api/system/health"), "https://caixy.xin/geminibot/api/system/health");
    assert.equal(
      ssr.apiUrl("/api/workspace/file?path=a.txt"),
      "https://caixy.xin/geminibot/api/workspace/file?path=a.txt&token=tok-pure"
    );

    // 2. Query-routed activeBaseUrl (?source=mac)
    ssr.resetStoreForTest({
      activeBaseUrl: "https://caixy.xin/twinklebot?source=mac",
      activeAuthToken: "tok-mac",
      accountsState: {
        activeAccountId: "cloud-mac",
        accounts: [
          {
            id: "cloud-mac",
            type: "cloud",
            name: "Mac Relay",
            baseUrl: "https://caixy.xin/twinklebot?source=mac",
            authToken: "tok-mac",
          },
        ],
      },
    });
    assert.equal(ssr.apiUrl("/api/system/health"), "https://caixy.xin/twinklebot/api/system/health?source=mac");
    assert.equal(
      ssr.apiUrl("/api/workspace/file?path=a.txt"),
      "https://caixy.xin/twinklebot/api/workspace/file?source=mac&path=a.txt&token=tok-mac"
    );
    assert.equal(
      ssr.apiUrl("/api/screens/1"),
      "https://caixy.xin/twinklebot/api/screens/1?source=mac&token=tok-mac"
    );
    assert.equal(
      ssr.apiUrl("/api/screens/1?token=override-tok"),
      "https://caixy.xin/twinklebot/api/screens/1?source=mac&token=override-tok"
    );
    assert.equal(
      ssr.apiUrl("https://caixy.xin/twinklebot/api/screens/2"),
      "https://caixy.xin/twinklebot/api/screens/2?source=mac&token=tok-mac"
    );

    // 3. HTML 404 camouflage triggers friendly error without JSON SyntaxError and marks auth_failed
    globalThis.fetch = (async () =>
      new Response("<!doctype html><html><body>404 Not Found</body></html>", {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      })) as any;

    await assert.rejects(
      () => ssr.apiJson("/api/sessions"),
      (err: any) => err?.status === 404 && err?.isHtml404 === true && /404/.test(err?.message || "")
    );
    assert.equal(ssr.getState().networkHealth.status, "offline");
    assert.equal(ssr.getState().networkHealth.reason, "auth_failed");

    // 4. Legitimate JSON 404 (e.g. deleted session) does NOT falsely mark auth_failed
    ssr.resetStoreForTest({
      activeBaseUrl: "https://caixy.xin/twinklebot?source=mac",
      activeAuthToken: "tok-mac",
      accountsState: {
        activeAccountId: "cloud-mac",
        accounts: [
          {
            id: "cloud-mac",
            type: "cloud",
            name: "Mac Relay",
            baseUrl: "https://caixy.xin/twinklebot?source=mac",
            authToken: "tok-mac",
          },
        ],
      },
    });
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "session not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      })) as any;

    await assert.rejects(
      () => ssr.apiJson("/api/sessions/missing-id"),
      (err: any) => err?.status === 404 && !err?.isHtml404 && err?.message === "session not found"
    );
    assert.notEqual(ssr.getState().networkHealth.reason, "auth_failed");
  } finally {
    globalThis.fetch = origFetch;
  }
});
