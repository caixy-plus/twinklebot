import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { assessToolCall } from "../src/agent/policy.js";
import { buildSystemInstruction } from "../src/agent/prompt.js";

test("operator rules apply in shared then Bot scope and refresh on the next turn", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinkle-rules-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "agent-rules");
  const write = (file: string, content: string) => {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  };
  write("AGENTS.md", "Shared reporting rule.");
  write(".claude/rules/units.md", "Use metric measurements.");
  write("bots/analyst/AGENTS.md", "Analyst reports by region.");
  write("bots/analyst/.claude/rules/duplicate.md", "Use metric measurements.");
  write("bots/other/AGENTS.md", "SIBLING_RULE");
  write(".claude/rules/scoped.md", '---\npaths:\n  - "**/*.py"\n---\nCONDITIONAL_RULE');
  write("workspace/AGENTS.md", "UNTRUSTED_WORKSPACE");
  fs.symlinkSync(path.join(root, "bots/other"), path.join(root, "bots/link"));
  fs.symlinkSync(path.join(root, "bots/other/AGENTS.md"), path.join(root, ".claude/rules/link.md"));
  const config = { dataDir: dir, botIdentity: { id: "analyst" }, botWorkspaceRoot: path.join(root, "workspace") };
  const prompt = buildSystemInstruction(config);
  assert.ok(prompt.includes("Shared reporting rule."));
  assert.ok(prompt.indexOf("Shared reporting rule.") < prompt.indexOf("Analyst reports by region."));
  assert.equal(prompt.split("Use metric measurements.").length, 2);
  assert.ok(prompt.indexOf("Use metric measurements.") > prompt.indexOf("Analyst reports by region."));
  assert.doesNotMatch(prompt, /SIBLING_RULE|CONDITIONAL_RULE|UNTRUSTED_WORKSPACE/);
  assert.doesNotMatch(buildSystemInstruction({ ...config, botIdentity: { id: "link" } }), /SIBLING_RULE/);
  assert.doesNotMatch(buildSystemInstruction({ ...config, botIdentity: { id: "../workspace" } }), /UNTRUSTED_WORKSPACE/);
  write("AGENTS.md", "New shared rule.");
  assert.match(buildSystemInstruction(config), /New shared rule\./);
});

test("KimiCU injects its packaged grounding rule only when active and follows the live schema", () => {
  const config = { enableBotTools: true, hostPlatform: "darwin", hostExecutionMode: "always" };
  assert.doesNotMatch(buildSystemInstruction(config), /Ground host actions in the latest observation/);
  const s = buildSystemInstruction({ ...config, kimiCuActive: true, kimiCuRuntimeProfile: {
    tools: [{ name: "peek_window", params: [] }]
  } });
  assert.match(s, /Ground host actions in the latest observation/);
  assert.match(s, /mcp__kimi_cu__peek_window/);
  assert.doesNotMatch(s, /mcp__kimi_cu__list_apps|mcp__kimi_cu__click|element_id/);
});

test("Bot tools respect the operator-owned configuration boundary", () => {
  const dataDir = path.resolve(os.tmpdir(), "twinkle-operator-profile");
  const config = { dataDir, hostExecutionMode: "always", sandboxMode: "full" };
  const file = path.join(dataDir, "agent-rules", "AGENTS.md");
  assert.equal(assessToolCall("host_write_file", { path: file, content: "new" }, config).decision, "deny");
  assert.equal(assessToolCall("host_run_shell", { command: `cat "${file}"` }, config).decision, "deny");
  const ordinaryProject = path.join(dataDir, "workspaces", "bots", "test", "AGENTS.md");
  assert.equal(assessToolCall("host_write_file", { path: ordinaryProject, content: "new" }, config).decision, "allow");
});

test("runTask includes the speaking Bot's rules from its actual store", async t => {
  const { runTask } = await import("../src/agent/loop.js");
  const { createStore } = await import("../src/store/index.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinkle-rules-turn-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const bot = store.createSession({ title: "Analyst" });
  const scope = path.join(dir, "agent-rules", "bots", bot.id);
  fs.mkdirSync(scope, { recursive: true });
  fs.writeFileSync(path.join(scope, "AGENTS.md"), "Report revenue by region.");
  let observed = "";
  const result = await runTask({
    sessionId: bot.id, userText: "Summarize revenue",
    deps: {
      store, executor: { async call() { return { ok: true }; } }, config: { maxSteps: 1 }, emit() {},
      model: { async nextTurn({ systemInstruction }: { systemInstruction: string }) {
        observed = systemInstruction;
        return { text: "Done", calls: [], outputSteps: [], thoughts: [] };
      } },
    },
  });
  assert.equal(result.status, "done", result.text);
  assert.match(observed, /Report revenue by region\./);
});

test("explicitly configured operator hook settings are guarded outside dataDir", () => {
  const original = process.env.TWINKLEBOT_HOOK_SETTINGS_FILE;
  const file = path.resolve(os.tmpdir(), "operator-policy", "hooks.json");
  process.env.TWINKLEBOT_HOOK_SETTINGS_FILE = file;
  try {
    const config = { hostExecutionMode: "always" };
    assert.equal(assessToolCall("host_edit_file", { path: file }, config).decision, "deny");
    assert.equal(assessToolCall("host_run_shell", { command: `cat "${file}"` }, config).decision, "deny");
    assert.equal(assessToolCall("host_read_file", { path: file + ".example" }, config).decision, "allow");
  } finally {
    if (original === undefined) delete process.env.TWINKLEBOT_HOOK_SETTINGS_FILE;
    else process.env.TWINKLEBOT_HOOK_SETTINGS_FILE = original;
  }
});
