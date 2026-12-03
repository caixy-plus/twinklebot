import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  normalizeCustomSkillSlug,
  isValidCustomSkillId,
  parseCustomSkillMarkdown,
  serializeCustomSkillMarkdown,
} from "../src/lib/custom-skills.js";
import { createStore } from "../src/store/index.js";
import { createServer } from "../src/server/index.js";
import { runBotCollabTool, BOT_COLLAB_TOOL_DECLARATIONS } from "../src/agent/bot-tools.js";
import { buildSystemInstruction } from "../src/agent/prompt.js";

async function bootServer(t: any) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gb-custom-skills-"));
  const store = createStore(tmpDir);
  const broadcasts: any[] = [];
  const srv = createServer({
    store,
    runner: {
      status: () => ({ sessionId: null, state: "idle" }),
      activeSessions: () => ({}),
      subscribe: () => () => {},
      broadcastGlobal: (ev: any) => broadcasts.push(ev),
    },
    executor: { health: async () => ({ ok: true }) },
    config: {
      port: 0,
      defaultModel: "gemini-4-argon",
      models: ["gemini-4-carbon", "gemini-4-argon", "gemini-3.8-flash"],
      writeRoots: [tmpDir],
    },
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${(srv.address() as any).port}`;
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const call = async (method: string, p: string, body?: any) => {
    const res = await fetch(baseUrl + p, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  };
  return { tmpDir, store, broadcasts, call };
}

test("SKILL.md markdown roundtrip preserves frontmatter and horizontal rules inside body", () => {
  assert.equal(normalizeCustomSkillSlug("Weekly Report! "), "weekly-report");
  assert.equal(isValidCustomSkillId("weekly-report_v2"), true);
  assert.equal(isValidCustomSkillId("../evil"), false);

  const md = serializeCustomSkillMarkdown({
    id: "weekly-report",
    name: "周报汇总发送",
    icon: "📊",
    description: "每周五汇总本周产出并邮件发送给团队",
    enabled: true,
    createdBy: "bot",
    createdByBotId: "bot-ops",
    createdByBotName: "运维助手",
    instructions: "## 步骤\n\n1. 收集产出\n\n---\n\n2. 邮件群发",
  });
  const parsed = parseCustomSkillMarkdown(md, "weekly-report");
  assert.equal(parsed.id, "weekly-report");
  assert.equal(parsed.name, "周报汇总发送");
  assert.equal(parsed.icon, "📊");
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.createdBy, "bot");
  assert.equal(parsed.createdByBotId, "bot-ops");
  assert.equal(parsed.createdByBotName, "运维助手");
  assert.match(parsed.instructions, /1\. 收集产出\n\n---\n\n2\. 邮件群发/);
});

test("store custom skills CRUD persists .md files, handles rename/toggle/delete, and rejects traversal", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gb-cs-store-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);

  const created = store.saveCustomSkill({
    id: "deploy-staging",
    name: "测试环境发布",
    icon: "🚀",
    description: "拉取最新代码并触发 staging 构建",
    instructions: "1. git pull\n2. npm test\n3. deploy",
    createdBy: "user",
  });
  assert.equal(created.id, "deploy-staging");
  assert.ok(fs.existsSync(path.join(tmpDir, "custom-skills", "deploy-staging.md")));

  // Slug collision on create rejected when explicit id is already used
  assert.throws(() =>
    store.saveCustomSkill({
      id: "deploy-staging",
      mode: "create",
      name: "Duplicate",
      description: "Dup",
      instructions: "Dup",
    })
  );

  // Rename slug removes old .md and writes new .md
  const renamed = store.saveCustomSkill({
    id: "deploy-staging",
    mode: "update",
    newId: "deploy-prod",
    name: "生产发布流程",
    description: "发布至生产环境",
    instructions: "1. run checks\n2. release",
  });
  assert.equal(renamed.id, "deploy-prod");
  assert.equal(fs.existsSync(path.join(tmpDir, "custom-skills", "deploy-staging.md")), false);
  assert.ok(fs.existsSync(path.join(tmpDir, "custom-skills", "deploy-prod.md")));

  // Toggle enabled/disabled
  const disabled = store.toggleCustomSkill("deploy-prod", false);
  assert.equal(disabled.enabled, false);
  assert.equal(store.listCustomSkills({ enabledOnly: true }).length, 0);
  assert.equal(store.listCustomSkills().length, 1);

  // Path traversal rejected
  assert.throws(() =>
    store.saveCustomSkill({
      id: "../../etc/passwd",
      name: "Bad",
      description: "Bad",
      instructions: "Bad",
    })
  );

  // Delete cleans up file
  const removed = store.deleteCustomSkill("deploy-prod");
  assert.equal(removed?.id, "deploy-prod");
  assert.equal(store.listCustomSkills().length, 0);
});

test("HTTP /api/custom-skills CRUD broadcasts updates and stays strictly separated from skillsCatalog", async (t) => {
  const { broadcasts, call } = await bootServer(t);

  const createRes = await call("POST", "/api/custom-skills", {
    id: "invoice-audit",
    name: "发票核验规范",
    icon: "🧾",
    description: "报销单与增值税发票字段核对 SOP",
    instructions: "### Step 1\nCheck tax ID\n### Step 2\nVerify amount",
    createdBy: "user",
  });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.json.skill.id, "invoice-audit");
  assert.ok(broadcasts.some((ev) => ev.type === "skills_updated"));

  // Listed on /api/custom-skills and /api/settings.customSkills, NEVER inside skillsCatalog
  const listRes = await call("GET", "/api/custom-skills");
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.customSkills.length, 1);

  const settingsRes = await call("GET", "/api/settings");
  assert.equal(settingsRes.status, 200);
  assert.equal(settingsRes.json.customSkills.length, 1);
  assert.equal(settingsRes.json.customSkills[0].id, "invoice-audit");
  const allStoreIds = [
    ...settingsRes.json.skillsCatalog.office.map((s: any) => s.id),
    ...settingsRes.json.skillsCatalog.platform.map((s: any) => s.id),
  ];
  assert.equal(allStoreIds.includes("invoice-audit"), false);
  assert.ok(allStoreIds.includes("custom-skill-manager"));

  // Toggle + Edit via PATCH
  const patchRes = await call("PATCH", "/api/custom-skills/invoice-audit", {
    enabled: false,
    description: "报销单与电子发票自动核对 SOP",
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.skill.enabled, false);
  assert.equal(patchRes.json.skill.description, "报销单与电子发票自动核对 SOP");

  // Delete via DELETE
  const delRes = await call("DELETE", "/api/custom-skills/invoice-audit");
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.deleted?.id, "invoice-audit");

  const afterList = await call("GET", "/api/custom-skills");
  assert.equal(afterList.json.customSkills.length, 0);
});

test("Bot tool custom_skill_manage attributes bot creator, executes CRUD, and feeds progressive-disclosure prompt", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gb-cs-bot-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);
  const bot = store.createSession({ title: "研发管家", avatar: "bot" });
  const otherBot = store.createSession({ title: "行政助手", avatar: "bot" });
  const broadcasts: any[] = [];

  assert.ok(BOT_COLLAB_TOOL_DECLARATIONS.some((d) => d.name === "custom_skill_manage"));

  // Bot creates a custom skill directly
  const created = await runBotCollabTool(
    "custom_skill_manage",
    {
      action: "create",
      name: "发布前自检清单",
      icon: "✅",
      description: "每次发版前运行单元测试与打包校验",
      instructions: "1. 运行 npm test\n2. 运行 node --check\n3. 汇报结果",
    },
    {
      store,
      senderSessionId: bot.id,
      senderBot: bot,
      broadcastGlobal: (ev: any) => broadcasts.push(ev),
    }
  );
  assert.equal(created.ok, true);
  assert.equal(created.skill.createdBy, "bot");
  assert.equal(created.skill.createdByBotId, bot.id);
  assert.equal(created.skill.createdByBotName, "研发管家");
  assert.ok(broadcasts.some((ev) => ev.type === "skills_updated"));

  // Cross-bot sharing: another Bot's system prompt sees only lightweight summary index, NOT full body
  const promptForOtherBot = buildSystemInstruction({
    enableBotTools: true,
    botIdentity: { name: otherBot.title },
    customSkills: store.listCustomSkills({ enabledOnly: true }),
    installedSkills: [],
  });
  assert.match(promptForOtherBot, /Shared Custom Workflow Skills/);
  assert.match(promptForOtherBot, /发布前自检清单/);
  assert.match(promptForOtherBot, /每次发版前运行单元测试与打包校验/);
  assert.match(promptForOtherBot, /custom_skill_manage\(action: "get"/);
  assert.equal(promptForOtherBot.includes("2. 运行 node --check"), false);
  // Auto-judgment instructions present
  assert.match(promptForOtherBot, /Memory vs\. Shared Custom Skills/);

  // Other Bot calls `get` on demand to load full instructions
  const loaded = await runBotCollabTool(
    "custom_skill_manage",
    { action: "get", skill: "发布前自检" },
    { store, senderSessionId: otherBot.id, senderBot: otherBot }
  );
  assert.equal(loaded.ok, true);
  assert.match(loaded.skill.instructions, /2\. 运行 node --check/);

  // Update, toggle, delete via tool
  const updated = await runBotCollabTool(
    "custom_skill_manage",
    { action: "update", skill: loaded.skill.id, description: "新版发版前校验 SOP" },
    { store, senderSessionId: otherBot.id, senderBot: otherBot }
  );
  assert.equal(updated.ok, true);
  assert.equal(updated.skill.description, "新版发版前校验 SOP");

  const toggled = await runBotCollabTool(
    "custom_skill_manage",
    { action: "toggle", skill: loaded.skill.id, enabled: false },
    { store, senderSessionId: otherBot.id, senderBot: otherBot }
  );
  assert.equal(toggled.ok, true);
  assert.equal(toggled.skill.enabled, false);

  const deleted = await runBotCollabTool(
    "custom_skill_manage",
    { action: "delete", skill: loaded.skill.id },
    { store, senderSessionId: otherBot.id, senderBot: otherBot }
  );
  assert.equal(deleted.ok, true);
  assert.equal(deleted.deleted, true);
  assert.equal(store.listCustomSkills().length, 0);
});

test("UI HTML & JS enforce Store vs Custom Skills separation and include CRUD editor controls", async () => {
  const { readWebDistJs, renderFullAppHtml } = await import("./helpers/react-test-helpers.js");
  const html = renderFullAppHtml();
  const appJs = readWebDistJs();

  assert.match(html, /id="skills-store-view"[\s\S]*?id="store-manage-custom-btn"/);
  assert.match(html, /id="skills-manage-view"[\s\S]*?id="custom-skills-section"[\s\S]*?id="custom-skill-editor-form"/);
  assert.match(html, /id="custom-skill-preview-toggle-btn"/);
  assert.match(html, /id="installed-plugins-grid"/);
  assert.match(html, /商店已添加\s*\d+\s*个\s*·\s*自定义\s*\d+\s*个/);

  assert.match(appJs, /\/api\/custom-skills/);
});

test("directory skill packages support scripts, bot scope filtering, rename, and HTTP script endpoints", async (t) => {
  const { tmpDir, store, call } = await bootServer(t);
  const botA = store.createSession({ title: "Bot A", avatar: "bot" });
  const botB = store.createSession({ title: "Bot B", avatar: "bot" });

  // Bot A creates a scoped skill with triggers
  const created = await runBotCollabTool(
    "custom_skill_manage",
    {
      action: "create",
      id: "csv-cleaner",
      name: "CSV 清洗脚本",
      description: "自动清洗并汇总销售 CSV",
      instructions: "运行 scripts/clean.py",
      scope: botA.id,
      triggers: ["清洗CSV", "销售报表"],
    },
    { store, senderSessionId: botA.id, senderBot: botA }
  );
  assert.equal(created.ok, true);
  assert.equal(created.skill.scope, botA.id);
  assert.deepEqual(created.skill.triggers, ["清洗CSV", "销售报表"]);
  assert.ok(fs.existsSync(path.join(tmpDir, "custom-skills", "csv-cleaner.md")));

  // Saving a script promotes single .md file to directory package <id>/SKILL.md + scripts/<name>
  const savedScript = await runBotCollabTool(
    "custom_skill_manage",
    {
      action: "save_script",
      skill: "csv-cleaner",
      script_name: "clean.py",
      script_content: "import sys\nprint('ok')\n",
    },
    { store, senderSessionId: botA.id, senderBot: botA }
  );
  assert.equal(savedScript.ok, true);
  assert.equal(savedScript.savedScript, true);
  assert.equal(fs.existsSync(path.join(tmpDir, "custom-skills", "csv-cleaner.md")), false);
  assert.ok(fs.existsSync(path.join(tmpDir, "custom-skills", "csv-cleaner", "SKILL.md")));
  assert.ok(fs.existsSync(path.join(tmpDir, "custom-skills", "csv-cleaner", "scripts", "clean.py")));

  // Path traversal or invalid extension rejected
  const badScript = await runBotCollabTool(
    "custom_skill_manage",
    {
      action: "save_script",
      skill: "csv-cleaner",
      script_name: "../evil.py",
      script_content: "print(1)",
    },
    { store, senderSessionId: botA.id, senderBot: botA }
  );
  assert.equal(badScript.ok, false);

  // Read script via tool and HTTP
  const readScript = await runBotCollabTool(
    "custom_skill_manage",
    { action: "read_script", skill: "csv-cleaner", script_name: "clean.py" },
    { store, senderSessionId: botA.id, senderBot: botA }
  );
  assert.equal(readScript.ok, true);
  assert.match(readScript.content, /print\('ok'\)/);

  const httpPut = await call("PUT", "/api/custom-skills/csv-cleaner/scripts/agg.mjs", {
    content: "console.log('agg');\n",
  });
  assert.equal(httpPut.status, 200);
  const httpGet = await call("GET", "/api/custom-skills/csv-cleaner/scripts/agg.mjs");
  assert.equal(httpGet.status, 200);
  assert.match(httpGet.json.script.content, /console\.log\('agg'\)/);

  // Prompt filtering: Bot A sees it, Bot B does not
  const skills = store.listCustomSkills({ enabledOnly: true });
  const promptA = buildSystemInstruction({
    enableBotTools: true,
    botIdentity: { id: botA.id, name: botA.title },
    customSkills: skills,
  });
  const promptB = buildSystemInstruction({
    enableBotTools: true,
    botIdentity: { id: botB.id, name: botB.title },
    customSkills: skills,
  });
  assert.match(promptA, /csv-cleaner/);
  assert.match(promptA, /2 script\(s\)/);
  assert.equal(promptB.includes("csv-cleaner"), false);

  // Rename package moves directory cleanly
  const renamed = store.saveCustomSkill({
    id: "csv-cleaner",
    mode: "update",
    newId: "csv-etl",
  });
  assert.equal(renamed.id, "csv-etl");
  assert.equal(fs.existsSync(path.join(tmpDir, "custom-skills", "csv-cleaner")), false);
  assert.ok(fs.existsSync(path.join(tmpDir, "custom-skills", "csv-etl", "scripts", "clean.py")));

  // Delete script via HTTP and delete whole package
  const httpDel = await call("DELETE", "/api/custom-skills/csv-etl/scripts/agg.mjs");
  assert.equal(httpDel.status, 200);
  assert.equal(httpDel.json.deleted, true);
  const deletedPkg = store.deleteCustomSkill("csv-etl");
  assert.equal(deletedPkg?.id, "csv-etl");
  assert.equal(fs.existsSync(path.join(tmpDir, "custom-skills", "csv-etl")), false);
});

test("Agent Skills packages use matching machine names, preserve metadata, and load text resources on demand", async (t) => {
  const { tmpDir, store } = await bootServer(t);
  const bot = store.createSession({ title: "Skill tester", avatar: "bot" });
  const skill = store.saveCustomSkill({ id: "quarterly-report", name: "季度报告", description: "Prepare reports", instructions: "Use references/checks.md" });
  const dir = path.join(tmpDir, "custom-skills", skill.id);
  const file = path.join(dir, "SKILL.md");
  assert.equal(fs.existsSync(file), true, "a newly authored skill is a portable directory package");
  const yaml = '---\nname: quarterly-report\ndescription: >-\n  Prepare quarterly reports\n  when finance asks.\nlicense: MIT\nmetadata:\n  team: finance\nallowed-tools: Read\n---\nUse references/checks.md\n';
  fs.writeFileSync(file, yaml);
  fs.mkdirSync(path.join(dir, "references"));
  fs.writeFileSync(path.join(dir, "references/checks.md"), "Reconcile totals.");
  assert.equal(store.getCustomSkill(skill.id)?.description, "Prepare quarterly reports when finance asks.");
  store.toggleCustomSkill(skill.id, true);
  const rewritten = fs.readFileSync(file, "utf8");
  assert.match(rewritten, /license: .*MIT/);
  assert.match(rewritten, /team: .*finance/);
  assert.match(rewritten, /allowed-tools: .*Read/);
  const invoke = (action: string, resource_path = "") => runBotCollabTool("custom_skill_manage",
    { action, skill: skill.id, resource_path }, { store, senderSessionId: bot.id, senderBot: bot });
  assert.ok(!JSON.stringify(await invoke("list")).includes("Reconcile totals."));
  assert.equal((await invoke("read_resource", "references/checks.md")).content, "Reconcile totals.");
  assert.equal((await invoke("read_resource", "../outside.md")).ok, false);
  fs.symlinkSync(file, path.join(dir, "references/linked.md"));
  assert.equal((await invoke("read_resource", "references/linked.md")).ok, false);
});

test("legacy slugs and permissive descriptions survive edits; older cores keep filtering private and disabled packages", t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-skill-compat-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);
  const root = path.join(tmpDir, "custom-skills");
  fs.mkdirSync(root, { recursive: true });
  const legacy = path.join(root, "老_skill.md");
  fs.writeFileSync(legacy, "---\nid: 老_skill\nname: 原技能\ndescription: workflow: details\nscope: bot-1\n---\nBody");
  assert.equal(store.getCustomSkill("老_skill")?.description, "workflow: details");
  store.saveCustomSkill({ id: "老_skill", instructions: "Updated" });
  assert.equal(store.getCustomSkill("老_skill")?.instructions, "Updated");
  const scoped = store.saveCustomSkill({ id: "private-report", name: "私有", description: "Check", instructions: "Body", scope: "bot-1", enabled: false });
  const doc = fs.readFileSync(path.join(root, scoped.id, "SKILL.md"), "utf8");
  assert.match(doc, /^scope: "bot-1"$/m);
  assert.match(doc, /^enabled: false$/m);
  assert.equal(store.listCustomSkills({ botId: "bot-2" }).length, 0);
});

test("Bot tool scopes apply to skill discovery, instructions and script reads", async t => {
  const { store } = await bootServer(t);
  const owner = store.createSession({ title: "Owner" });
  const peer = store.createSession({ title: "Peer" });
  store.saveCustomSkill({ id: "private-workflow", name: "Private", description: "Review work", instructions: "Scoped material", scope: owner.id });
  store.saveCustomSkillScript("private-workflow", "check.py", "print(1)");
  const invoke = (action: string, bot: typeof owner, extra: Record<string, any> = {}) => runBotCollabTool("custom_skill_manage",
    { action, skill: "private-workflow", script_name: "check.py", ...extra }, { store, senderSessionId: bot.id, senderBot: bot });
  assert.equal((await invoke("list", peer, { scope: "all" })).skills.some((s: any) => s.id === "private-workflow"), false);
  for (const action of ["get", "read_script", "delete"]) assert.equal((await invoke(action, peer)).ok, false);
  assert.equal((await invoke("get", owner)).skill.instructions, "Scoped material");
  const admin = store.createSession({ title: "Administrator", isAdmin: true });
  assert.equal((await invoke("get", admin)).skill.instructions, "Scoped material");
});

test("invalid portable package metadata does not hide other installed skills", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tb-skill-validation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createStore(root);
  for (const [id, field] of [["valid", "license: MIT"], ["bad-map", "metadata: text"], ["bad-compat", "compatibility: " + "A".repeat(501)]]) {
    const dir = path.join(root, "custom-skills", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: Load example\n${field}\n---\nBody`);
  }
  const missing = path.join(root, "custom-skills", "missing-header");
  fs.mkdirSync(missing);
  fs.writeFileSync(path.join(missing, "SKILL.md"), "Body without required metadata");
  assert.deepEqual(store.listCustomSkills().map(s => s.id), ["valid"]);
});

test("unlisted skill files reserve their ids and cannot be overwritten by creation or rename", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tb-skill-occupied-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createStore(root);
  const dir = path.join(root, "custom-skills");
  const raw = Buffer.from("---\nname: report\ndescription: [unterminated\n---\nKeep my draft!\n");
  fs.mkdirSync(path.join(dir, "report"), { recursive: true });
  fs.writeFileSync(path.join(dir, "report", "SKILL.md"), raw);
  const original = path.join(root, "external-draft.md");
  fs.writeFileSync(original, raw);
  fs.symlinkSync(original, path.join(dir, "report-2.md"));
  const fields = { name: "Report", description: "Create report", instructions: "Run." };
  assert.deepEqual(store.listCustomSkills(), []);
  assert.throws(() => store.saveCustomSkill({ ...fields, id: "report", mode: "create" }));
  const created = store.saveCustomSkill(fields);
  assert.equal(created.id, "report-3");
  for (const newId of ["report", "report-2"]) {
    assert.throws(() => store.saveCustomSkill({ id: created.id, newId, mode: "update" }));
  }
  assert.deepEqual(fs.readFileSync(path.join(dir, "report", "SKILL.md")), raw);
  assert.equal(fs.lstatSync(path.join(dir, "report-2.md")).isSymbolicLink(), true);
  assert.deepEqual(fs.readFileSync(path.join(dir, "report-2.md")), raw);
});
