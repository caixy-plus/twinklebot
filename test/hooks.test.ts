import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createTurnHookState,
  type ToolHookContext,
  runPreToolHooks,
  runPostToolHooks,
  verifyWrittenContent,
} from "../src/agent/hooks.js";

test("PreToolUse mechanical loop guard blocks 3rd consecutive identical failing call and resets on arg change or success", () => {
  const state = createTurnHookState();
  const ctx = {
    sessionId: "s-1",
    toolName: "run_shell",
    args: { command: "cat /missing.txt" },
    stepNo: 1,
  };

  assert.equal(runPreToolHooks(state, ctx).action, "pass");
  runPostToolHooks(state, ctx, { ok: false, error: "No such file or directory" });

  assert.equal(runPreToolHooks(state, ctx).action, "pass");
  runPostToolHooks(state, { ...ctx, stepNo: 2 }, { ok: false, error: "No such file or directory" });

  // 3rd identical retry must be blocked
  const third = runPreToolHooks(state, { ...ctx, stepNo: 3 });
  assert.equal(third.action, "block");
  assert.match(String(third.reason || ""), /连续 2 次|相同/);

  // Different args are allowed
  const changed = runPreToolHooks(state, { ...ctx, args: { command: "ls -la /tmp" }, stepNo: 3 });
  assert.equal(changed.action, "pass");

  // Once a call succeeds, identical call is allowed again later
  runPostToolHooks(state, { ...ctx, stepNo: 4 }, { ok: true, stdout: "ok" });
  assert.equal(runPreToolHooks(state, { ...ctx, stepNo: 5 }).action, "pass");
});

test("PostToolUse error-signature hinting injects targeted recovery hints", () => {
  const state = createTurnHookState();

  const tabHook = runPostToolHooks(
    state,
    { sessionId: "s-1", toolName: "browser_tabs", args: { action: "switch", target_id: "t9" }, stepNo: 1 },
    { ok: false, error: "target_id not found", tabs: [{ target_id: "t1" }] }
  );
  assert.match(String(tabHook.hint || ""), /browser_tabs/);

  const challengeHook = runPostToolHooks(
    state,
    { sessionId: "s-1", toolName: "browser_snapshot", args: { url: "https://example.com" }, stepNo: 2 },
    { ok: true, challenge_detected: true }
  );
  assert.match(String(challengeHook.hint || ""), /取得控制权/);

  const iframeHook = runPostToolHooks(
    state,
    { sessionId: "s-1", toolName: "browser_snapshot", args: {}, stepNo: 3 },
    { ok: true, iframes: [{ src: "https://appleid.apple.com", cross_origin: true }] }
  );
  assert.match(String(iframeHook.hint || ""), /cross_origin|screenshot/);

  const shellHook = runPostToolHooks(
    state,
    { sessionId: "s-1", toolName: "host_run_shell", args: { command: "foo-cli" }, stepNo: 4 },
    { ok: false, exit_code: 127, stderr: "zsh: command not found: foo-cli" }
  );
  assert.match(String(shellHook.hint || ""), /单条命令/);
});

test("PostToolUse write verification flags broken JSON, SVG, HTML, and SKILL.md frontmatter while passing valid writes", (t) => {
  assert.match(String(verifyWrittenContent("/tmp/out.json", "{ bad json") || ""), /JSON/);
  assert.equal(verifyWrittenContent("/tmp/out.json", '{"ok":true}'), undefined);

  assert.match(String(verifyWrittenContent("/tmp/icon.svg", "<svg><circle/>") || ""), /svg/i);
  assert.equal(verifyWrittenContent("/tmp/icon.svg", "<svg><circle/></svg>"), undefined);

  assert.match(String(verifyWrittenContent("/tmp/page.html", "<html><script>alert(1)</html>") || ""), /<script>/);
  assert.equal(verifyWrittenContent("/tmp/page.html", "<html><script>alert(1)</script></html>"), undefined);

  assert.match(String(verifyWrittenContent("/tmp/custom-skills/demo/SKILL.md", "---\nname: demo\n# missing close") || ""), /frontmatter/);
  assert.equal(verifyWrittenContent("/tmp/custom-skills/demo/SKILL.md", "---\nname: demo\n---\nBody"), undefined);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-hook-verify-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const badJsonPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(badJsonPath, "{broken:", "utf8");

  const state = createTurnHookState();
  const postHostEdit = runPostToolHooks(
    state,
    { sessionId: "s-1", toolName: "host_edit_file", args: { path: badJsonPath }, stepNo: 1 },
    { ok: true, path: badJsonPath }
  );
  assert.match(String(postHostEdit.verifyWarning || ""), /JSON/);
});

test("browser lock recovery is limited to sandbox Chrome errors, outside the standing prompt", () => {
  const run = (name: string, error: string, mode: string) => runPostToolHooks(
    createTurnHookState(), { sessionId: "s", toolName: name, args: {}, stepNo: 1, browserMode: mode } as ToolHookContext,
    { ok: false, error }
  ).hint || "";
  assert.match(run("browser_snapshot", "profile SingletonLock", "bot_computer"), /systemctl restart twinklebot-browser/);
  assert.doesNotMatch(run("browser_snapshot", "profile SingletonLock", "local_debug"), /systemctl/);
  assert.doesNotMatch(run("browser_snapshot", "timeout", "bot_computer"), /systemctl/);
});

test("operator hooks reject unsupported or remote configurations and never execute commands", async () => {
  const { parseOperatorHooks } = await import("../src/agent/operator-hooks.js");
  for (const handler of [
    { type: "command", command: "exit 0" },
    { type: "http", url: "http://example.com/hook" },
    { type: "http", url: "http://127.0.0.1:8080/local", headers: { Authorization: "unsupported" } },
  ]) {
    assert.throws(() => parseOperatorHooks(JSON.stringify({ hooks: { PreToolUse: [{ hooks: [handler] }] } })));
  }
  assert.deepEqual(parseOperatorHooks(undefined), []);
  assert.throws(() => parseOperatorHooks('{"hooks":{"Stop":[]}}'));
});

test("operator hook transport bounds responses and deadlines, rejects redirects and preserves stop", async (t) => {
  const { createServer } = await import("node:http");
  const { parseOperatorHooks, dispatchOperatorHooks } = await import("../src/agent/operator-hooks.js");
  const visits: string[] = [];
  const server = createServer((req, res) => {
    visits.push(req.url!);
    if (req.url === "/redirect") res.writeHead(307, { Location: "/followed" }).end();
    else if (req.url === "/large") res.end(" ".repeat(8193));
    else if (req.url === "/invalid") res.end("[]");
    else if (req.url === "/typo") res.end('{"hookSpecificOutput":{"hookEventName":"PreToolUse","permisionDecision":"deny"}}');
    else if (req.url === "/slow") return;
    else res.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  for (const suffix of ["redirect", "large", "slow", "invalid", "typo"]) {
    const hooks = parseOperatorHooks(JSON.stringify({ hooks: { PreToolUse: [
      { matcher: "read_file|browser_.*", hooks: [{ type: "http", url: origin + "/" + suffix, timeout: 0.1 }] },
    ] } }));
    const signal = new AbortController().signal;
    assert.deepEqual(await dispatchOperatorHooks(hooks, "PreToolUse", "write_file", "s", signal), {});
    assert.match((await dispatchOperatorHooks(hooks, "PreToolUse", "browser_click", "s", signal)).deny!, /failed/);
    assert.deepEqual(await dispatchOperatorHooks(hooks, "PreToolUse", "read_file", "s", AbortSignal.abort()), {});
  }
  assert.deepEqual(visits, ["/redirect", "/large", "/slow", "/invalid", "/typo"]);
});

test("opaque pages and verification challenges on host Chrome use host controls", () => {
  for (const result of [{ challenge_detected: true }, { iframes: [{ cross_origin: true }] }]) {
    const hint = runPostToolHooks(createTurnHookState(), {
      sessionId: "s", toolName: "browser_snapshot", args: {}, stepNo: 1, browserMode: "local_debug",
    }, { ok: true, ...result }).hint;
    assert.match(hint || "", /host Chrome/);
    assert.doesNotMatch(hint || "", /Bot 的电脑|screenshot → click/);
  }
});

test("only explicit bounded operator files outside agent write roots supply hook definitions", async (t) => {
  const { loadOperatorHooks: load } = await import("../src/agent/operator-hooks.js");
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-operator-hooks-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "workspace");
  fs.mkdirSync(root);
  const cfg = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "http", url: "http://127.0.0.1:8765/policy" }] }] } });
  const file = path.join(dir, "hooks.json");
  fs.writeFileSync(file, cfg);
  const fromFile = (p: string) => load({ TWINKLEBOT_HOOK_SETTINGS_FILE: p }, [root]);
  assert.equal(fromFile(file).length, 1);
  fs.writeFileSync(path.join(root, "hooks.json"), cfg);
  assert.throws(() => fromFile(path.join(root, "hooks.json")));
  fs.symlinkSync(file, path.join(dir, "link"));
  assert.throws(() => fromFile(path.join(dir, "link")));
  assert.throws(() => fromFile("hooks.json"));
  assert.throws(() => fromFile(dir));
  assert.throws(() => load({TWINKLEBOT_HOOK_SETTINGS: cfg, TWINKLEBOT_HOOK_SETTINGS_FILE: file}, [root]));
  fs.writeFileSync(file, " ".repeat(16385));
  assert.throws(() => fromFile(file));
});

test("executor snapshot evidence on browser actions triggers mode-specific guidance and optional skill lookup", () => {
  const challenge = { type: "cloudflare", reason: "Cloudflare human verification / challenge page detected" };
  const run = (toolName: string, browserMode: string, fields: object, skillToolAvailable = true) =>
    runPostToolHooks(createTurnHookState(), {
      sessionId: "s", toolName, args: {}, stepNo: 1, browserMode, skillToolAvailable,
    } as ToolHookContext, { ok: true, ...fields }).hint || "";

  for (const tool of ["browser_snapshot", "browser_click", "browser_type", "browser_wait", "browser_scroll", "browser_select", "browser_upload_file"]) {
    for (const [mode, route] of [
      ["bot_computer", /取得控制权/], ["local_debug", /visible host Chrome/], ["local_headless", /switch.*visible/i],
    ] as const) {
      const evidence = { challenge_detected: challenge, iframes: [{ cross_origin: true }] };
      const hint = run(tool, mode, evidence);
      assert.match(hint, route);
      assert.match(hint, /custom_skill_manage.*get.*builtin\/browser-interaction/);
      const noSkill = run(tool, mode, evidence, false);
      assert.match(noSkill, route);
      assert.doesNotMatch(noSkill, /custom_skill_manage|builtin\//);
      assert.doesNotMatch(hint, /screenshot/);
    }
    const frame = { iframes: [{ cross_origin: true }] };
    assert.match(run(tool, "bot_computer", frame), /screenshot.*custom_skill_manage/);
    for (const mode of ["bot_computer", "local_debug", "local_headless"]) {
      assert.match(run(tool, mode, frame), /content.*unverified/i);
    }
    assert.doesNotMatch(run(tool, "bot_computer", frame, false), /custom_skill_manage/);
  }

  for (const value of [false, null, {}, [], "true", { type: true, reason: "x" }, { type: "captcha", reason: " " }]) {
    assert.equal(run("browser_click", "bot_computer", { challenge_detected: value }), "");
  }
  assert.equal(run("read_file", "bot_computer", { challenge_detected: challenge }), "");
  assert.equal(run("browser_click", "bot_computer", { text_excerpt: "CAPTCHA iframe human verification" }), "");
  assert.equal(run("browser_type", "bot_computer", { iframes: [{ cross_origin: "true" }] }), "");
});
