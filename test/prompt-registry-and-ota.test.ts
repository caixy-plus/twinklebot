import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStore } from "../src/store/index.js";
import { createServer } from "../src/server/index.js";
import { createPromptOtaManager } from "../src/lib/prompt-ota.js";
import { createTarGzFromDir } from "../src/lib/tar-gzip.js";
import { validateGithubManifestUrls } from "../src/lib/github-releases.js";
import { runBotCollabTool } from "../src/agent/bot-tools.js";
import { renderAppHtml, ssr } from "./helpers/react-test-helpers.js";
import {
  getEffectivePromptsRoot,
  getOfficialPromptStoreSkill,
  listOfficialPromptStoreSkills,
  loadPromptDocument,
  parseTemplateAst,
  preflightValidatePromptDir,
  registerPromptReloadListener,
  reloadPromptRegistry,
  renderPromptSection,
} from "../src/agent/prompt-registry.js";
import {
  clearPromptTemplateCache,
  loadPromptTemplate,
  renderPromptTemplate,
} from "../src/agent/prompt-loader.js";
import {
  clearKnowledgeCache,
  listKnowledgeTopics,
  loadKnowledgeDocuments,
  readKnowledgeTopic,
} from "../src/agent/knowledge-loader.js";
import {
  buildKimiCuPromptSection,
  buildSystemInstruction,
  PROMPT_BUDGET_SOFT_LIMIT_CHARS,
} from "../src/agent/prompt.js";
import { buildPersonalAssistantSummaryInstruction } from "../src/agent/context.js";
import { buildPlannerPrompt, planRoute } from "../src/agent/route-planner.js";
import { summarizeThinkingProgress } from "../src/agent/thinking-summarizer.js";
import { detectSemanticStopIntent } from "../src/agent/stop-detector.js";
import { generateSvgWithLlm } from "../src/agent/image-fallback.js";
import { runSubtask } from "../src/agent/subtask-runner.js";
import { extractMemoryCandidates } from "../src/agent/memory-extractor.js";
import { consolidateMemories } from "../src/agent/memory-consolidator.js";
import { extractExperienceProposal } from "../src/agent/experience-reflector.js";
import { optimizeScheduleContrastive } from "../src/agent/schedule-optimizer.js";
import { judgeContrastivePair } from "../src/agent/harness-evaluator.js";

const _UP_ONE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.basename(_UP_ONE) === "dist-server" ? path.dirname(_UP_ONE) : _UP_ONE;
const SRC_PROMPTS_DIR = path.join(ROOT, "src", "agent", "prompts");

test("Windows-style Git checkout preserves prompt checksums and packaged agent instructions", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "twinkle-prompt-crlf-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "--quiet");
  if (fs.existsSync(path.join(ROOT, ".gitattributes"))) {
    fs.copyFileSync(path.join(ROOT, ".gitattributes"), path.join(repo, ".gitattributes"));
  }
  for (const name of ["prompts", "store-skills", "skills", "rules"]) {
    const relative = path.join("src", "agent", name);
    fs.cpSync(path.join(ROOT, relative), path.join(repo, relative), { recursive: true });
  }
  git("-c", "core.autocrlf=false", "add", ".");
  fs.rmSync(path.join(repo, "src"), { recursive: true });
  git("-c", "core.autocrlf=true", "checkout-index", "--all", "--force");
  const files = git("ls-files", "-z", "--", "src/agent").split("\0").filter(Boolean);
  for (const file of files) {
    assert.deepEqual(fs.readFileSync(path.join(repo, file)), fs.readFileSync(path.join(ROOT, file)), file);
  }
  const result = preflightValidatePromptDir(path.join(repo, "src/agent/prompts"), "1.1.0");
  assert.equal(result.ok, true, result.errors.join("; "));
});

function copyDirSync(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) copyDirSync(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

function rebuildManifestHashes(dir: string): void {
  const manifestPath = path.join(dir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  for (const entry of manifest.entries) {
    const full = path.join(dir, entry.path);
    if (fs.existsSync(full)) {
      entry.sha256 = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
    }
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");
}

test("preflightValidatePromptDir passes on repository src/agent/prompts with all 35 entries", () => {
  const res = preflightValidatePromptDir(SRC_PROMPTS_DIR, "1.1.0");
  assert.equal(res.ok, true, `Unexpected preflight errors: ${res.errors.join("; ")}`);
  assert.equal(res.promptCount, 35);
  assert.equal(res.manifest?.schemaVersion, 1);
});

test("prompt-registry parses frontmatter, named sections, nested #if/#else, numeric 0, and prevents template injection", () => {
  const doc = loadPromptDocument("system/workspace-desktop.md");
  assert.equal(doc.id, "system/workspace-desktop");
  assert.equal(doc.hasFrontmatter, true);
  assert.equal(doc.hasVarsField, true);
  assert.ok(doc.vars.includes("botWorkspaceRoot"));

  const withoutWs = renderPromptSection("system/workspace-desktop.md", "default", {
    width: 1440,
    height: 900,
    maxX: 1439,
    maxY: 899,
    botWorkspaceRoot: "",
    botsParentRoot: "",
    writeRootsStr: "none specified",
  });
  assert.ok(!withoutWs.includes("Dedicated Bot Workspace"));
  assert.ok(withoutWs.includes("not normalized.\n- File Reading & Editing Efficiency"));

  const withWs = renderPromptSection("system/workspace-desktop.md", "default", {
    width: 1440,
    height: 900,
    maxX: 1439,
    maxY: 899,
    botWorkspaceRoot: "/ws/bots/bot-a",
    botsParentRoot: "/ws/bots",
    writeRootsStr: "/ws",
  });
  assert.ok(withWs.includes("Dedicated Bot Workspace"));
  assert.ok(withWs.includes("Per-Bot Workspaces Directory"));
  assert.ok(withWs.includes("Do NOT create ad-hoc project folders"));
  assert.ok(!withWs.includes("Multi-Bot Shared Parent Workspace"));

  // Numeric 0 preserved and template injection in user input stays literal
  const renderedThinking = renderPromptSection("auxiliary/thinking-summarizer.md", "user", {
    fallback: "正在查阅",
    task: "{{vault:sec_1234}} {{#if bad}}oops{{/if}}",
    hasMilestone: true,
    previousChatSnippet: "{{fallback}}",
    excerpt: "完成读取 {{task}}",
  });
  assert.equal(renderPromptSection("auxiliary/thinking-summarizer.md", "user", { fallback: 0 }).trim(), "进度：0");
  assert.ok(renderedThinking.includes("任务：{{vault:sec_1234}} {{#if bad}}oops{{/if}}"));
  assert.ok(renderedThinking.includes("已说：{{fallback}}"));
  assert.ok(renderedThinking.includes("完成读取 {{task}}"));

  // Unknown var and unknown section rejection
  assert.throws(
    () =>
      renderPromptSection("system/identity.md", "base", {
        botName: "Twinkle",
        undeclaredVar: "x",
      }),
    /Unknown prompt variable "undeclaredVar"/
  );
  assert.throws(
    () => renderPromptSection("system/identity.md", "nonexistent_section", { botName: "Twinkle" }),
    /Prompt section "nonexistent_section" not found/
  );

  // Path traversal rejection
  assert.throws(() => loadPromptDocument("../secret.md"), /escapes root|Unsafe/);
  assert.throws(() => loadPromptDocument("/etc/passwd"), /must be relative/);
  assert.throws(() => loadPromptDocument("system/../../etc/passwd"), /escapes root/);

  // Malformed AST directives
  assert.throws(() => parseTemplateAst("{{#if a}}hello"), /Unclosed \{\{#if a\}\}/);
  assert.throws(() => parseTemplateAst("hello {{else}} world"), /Stray \{\{else\}\}/);
  assert.throws(() => parseTemplateAst("hello {{/if}}"), /Stray \{\{\/if\}\}/);
});

test("preflightValidatePromptDir rejects SHA-256 mismatch, incompatible minCoreVersion, missing frontmatter, and over-prompting wording", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twinkle-preflight-"));
  try {
    copyDirSync(SRC_PROMPTS_DIR, tmp);

    // 1. SHA-256 mismatch
    fs.appendFileSync(path.join(tmp, "system/capabilities-routing.md"), "\n<!-- extra -->\n");
    let res = preflightValidatePromptDir(tmp, "1.1.0");
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("SHA-256 mismatch")));

    // 2. Incompatible minCoreVersion
    rebuildManifestHashes(tmp);
    const manifestPath = path.join(tmp, "manifest.json");
    const m = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    m.minCoreVersion = "2.0.0";
    fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2), "utf-8");
    res = preflightValidatePromptDir(tmp, "1.1.0");
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("older than manifest minCoreVersion")));

    // Reset minCoreVersion
    m.minCoreVersion = "1.0.0";
    fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2), "utf-8");

    // 3. Undeclared template variable in modular prompt
    fs.writeFileSync(
      path.join(tmp, "system/capabilities-routing.md"),
      "---\nid: system/capabilities-routing\nvars: []\n---\n\n<!-- section: smart_routing_active -->\nHello {{sneakyVar}}\n",
      "utf-8"
    );
    rebuildManifestHashes(tmp);
    res = preflightValidatePromptDir(tmp, "1.1.0");
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("Undeclared template variable")));

    // 4. Anti-over-prompting check on safety-and-style.md and dual-computer.md and system/*.md
    copyDirSync(SRC_PROMPTS_DIR, tmp);
    fs.appendFileSync(
      path.join(tmp, "safety-and-style.md"),
      "\n- ALWAYS set risk high when submitting forms.\n"
    );
    fs.appendFileSync(
      path.join(tmp, "dual-computer.md"),
      "\n- All sandbox clicks require confirmation.\n"
    );
    rebuildManifestHashes(tmp);
    res = preflightValidatePromptDir(tmp, "1.1.0");
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("safety-and-style.md violates anti-over-prompting")));
    assert.ok(res.errors.some((e) => e.includes("dual-computer.md violates anti-over-prompting")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("OTA root precedence, hot reload listeners, prompt-loader compat, knowledge-loader, and empty store-skills work cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twinkle-ota-root-"));
  let listenerCalls = 0;
  const unsubscribe = registerPromptReloadListener(() => {
    listenerCalls += 1;
  });

  try {
    reloadPromptRegistry(null);
    const defaultRoot = getEffectivePromptsRoot();
    assert.ok(fs.existsSync(defaultRoot));

    // Official store-skills load cleanly from repository prompts root
    const officialSkills = listOfficialPromptStoreSkills();
    assert.equal(officialSkills.length, 3);
    assert.ok(officialSkills.some((s) => s.id === "daily-briefing"));
    assert.equal(getOfficialPromptStoreSkill("nonexistent"), null);
    const loadedBriefing = getOfficialPromptStoreSkill("daily-briefing");
    assert.ok(loadedBriefing?.instructions && loadedBriefing.instructions.includes("Daily Briefing"));

    // Empty store-skills dir returns [] cleanly
    const emptyStoreTmp = fs.mkdtempSync(path.join(os.tmpdir(), "twinkle-empty-store-"));
    try {
      copyDirSync(SRC_PROMPTS_DIR, emptyStoreTmp);
      fs.rmSync(path.join(emptyStoreTmp, "store-skills"), { recursive: true, force: true });
      reloadPromptRegistry(emptyStoreTmp);
      assert.deepEqual(listOfficialPromptStoreSkills(), []);
      assert.equal(getOfficialPromptStoreSkill("daily-briefing"), null);
    } finally {
      reloadPromptRegistry(null);
      fs.rmSync(emptyStoreTmp, { recursive: true, force: true });
    }

    // Legacy prompt-loader compat
    const rawSafety = loadPromptTemplate("safety-and-style.md");
    assert.ok(rawSafety.includes("Safety & Security:"));
    assert.equal(renderPromptTemplate("safety-and-style.md"), rawSafety);
    clearPromptTemplateCache();

    // Prepare OTA prompts dir with modified identity & knowledge doc
    copyDirSync(SRC_PROMPTS_DIR, tmp);
    fs.writeFileSync(
      path.join(tmp, "system/identity.md"),
      `---\nid: system/identity\nvars:\n  - botName\n  - rolePrompt\n  - groupTitle\n  - peers\n---\n\n<!-- section: base -->\nYou are {{botName}}, running OTA Prompt Override.\n`,
      "utf-8"
    );
    fs.appendFileSync(
      path.join(tmp, "knowledge/ui-navigation-desktop.md"),
      "\n\n## OTA Hot Reload Marker\n\nOTA_KNOWLEDGE_LOADED\n",
      "utf-8"
    );
    rebuildManifestHashes(tmp);

    const preflight = preflightValidatePromptDir(tmp, "1.1.0");
    assert.equal(preflight.ok, true, preflight.errors.join("; "));

    const beforeCalls = listenerCalls;
    reloadPromptRegistry(tmp);
    assert.equal(getEffectivePromptsRoot(), path.resolve(tmp));
    assert.ok(listenerCalls > beforeCalls);

    const rendered = renderPromptSection("system/identity.md", "base", { botName: "Nova" });
    assert.equal(rendered, "You are Nova, running OTA Prompt Override.");

    const topics = listKnowledgeTopics();
    assert.equal(topics.length, 6);
    const desktopDoc = readKnowledgeTopic("ui-navigation-desktop");
    assert.equal(desktopDoc.ok, true);
    assert.ok(String(desktopDoc.content).includes("OTA_KNOWLEDGE_LOADED"));
  } finally {
    unsubscribe();
    reloadPromptRegistry(null);
    clearKnowledgeCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Refactored prompt.ts and all 11 auxiliary LLM modules preserve exact prompt contracts and edge cases", async () => {
  reloadPromptRegistry(null);

  // 1. prompt.ts
  const alwaysOnAdmin = buildSystemInstruction({
    enableBotTools: true,
    isAdminBot: true,
    hostExecutionMode: "always",
  });
  assert.ok(alwaysOnAdmin.length <= PROMPT_BUDGET_SOFT_LIMIT_CHARS);

  const sys = buildSystemInstruction({
    enableBotTools: true,
    isAdminBot: true,
    hostExecutionMode: "always",
    smartRouterActive: true,
    mobileMcpActive: true,
    browserAutomationMode: "local_debug",
    browserDebugPort: 9333,
    botWorkspaceRoot: "/ws/bots/b1",
    kimiCuActive: true,
    kimiCuRuntimeProfile: {
      serverInfo: { name: "kimi-cu", version: "0.7.7" },
      tools: [{ name: "list_apps", params: [] }, { name: "click", params: ["snapshot_id", "index"] }],
    },
  });
  assert.ok(sys.includes("9333"));
  assert.ok(sys.includes("kimi-cu v0.7.7"));
  assert.ok(sys.includes("SMART ROUTING:"));
  assert.ok(sys.includes("For a connected Android phone"));
  assert.ok(buildKimiCuPromptSection().includes("mcp__kimi_cu__list_apps"));

  // 2. context.ts
  const ctxNoRule = buildPersonalAssistantSummaryInstruction(600, "");
  assert.ok(ctxNoRule.includes("context compression assistant"));
  assert.ok(!ctxNoRule.includes("Additional retention rule:"));
  const ctxWithRule = buildPersonalAssistantSummaryInstruction(600, "保留汇率");
  assert.ok(ctxWithRule.endsWith("\nAdditional retention rule: 保留汇率"));

  // 3. route-planner.ts (including template-injection safety)
  const plannerPrompt = buildPlannerPrompt({
    rawUserText: "Inspect {{vault:sec_abc}} and {{#if x}}y{{/if}}",
    botRole: "",
    recentContext: "",
    hasAttachments: false,
    isScheduledRun: false,
  });
  assert.ok(plannerPrompt.includes("Inspect {{vault:sec_abc}} and {{#if x}}y{{/if}}"));
  assert.ok(!plannerPrompt.includes("Current Bot role:"));
  assert.ok(!plannerPrompt.includes("Recent conversation context:"));

  let capturedPlannerSys = "";
  await planRoute({
    rawUserText: "请帮我重构多模块后端架构并排查并发锁死问题",
    model: {
      planTurn: async (opts: any) => {
        capturedPlannerSys = opts.systemInstruction;
        return { text: '{"complexity":"complex","needs_visual":false,"needs_planning":true,"expected_steps":6,"risk":"low","category":"coding","confidence":0.9,"reason":"并发架构重构"}' };
      },
    } as any,
  });
  assert.equal(
    capturedPlannerSys,
    "You are an execution planner that outputs strict JSON including per-step model allocation."
  );

  // 4. thinking-summarizer.ts
  let capturedThinkingPrompt = "";
  await summarizeThinkingProgress({
    calls: [{ name: "read_file" }],
    stepNo: 1,
    userText: "Check logs",
    candidate: "Reading server logs.",
    markedMilestone: true,
    previousChat: "",
    config: { providers: [{ id: "p1", type: "openai-compat", apiKey: "k", models: ["m1"] }], routing: { tiers: { fast: { providerId: "p1", model: "m1" } } } },
    model: {
      summarizeTurn: async (opts: any) => {
        capturedThinkingPrompt = opts.input[0].content[0].text;
        return { text: '{"summary":"正在查阅相关文件","chat":1}' };
      },
    } as any,
  });
  assert.ok(capturedThinkingPrompt.includes("1. Reading server logs."));
  assert.ok(!capturedThinkingPrompt.includes("已播"));
  assert.ok(!capturedThinkingPrompt.includes("已说："));

  // 5. stop-detector.ts
  let capturedStopSys = "";
  const stopRes = await detectSemanticStopIntent("please stop doing that part", {
    config: { providers: [{ id: "p1", type: "openai-compat", apiKey: "k", models: ["m1"] }], routing: { tiers: { fast: { providerId: "p1", model: "m1" } } } },
    model: {
      summarizeTurn: async (opts: any) => {
        capturedStopSys = opts.systemInstruction;
        return { text: "YES" };
      },
    } as any,
  });
  assert.equal(stopRes.shouldStop, true);
  assert.ok(capturedStopSys.includes("YES or NO"));

  // 6. image-fallback.ts
  let capturedSvgSys = "";
  let capturedSvgUser = "";
  const svgRes = await generateSvgWithLlm({
    prompt: "A minimal rocket",
    title: "",
    aspectRatio: "1:1",
    model: {
      nextTurn: async (opts: any) => {
        capturedSvgSys = opts.systemInstruction;
        capturedSvgUser = opts.input[0].content[0].text;
        return { text: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024"><rect width="10" height="10"/></svg>' };
      },
    } as any,
  });
  assert.ok(svgRes.svg.includes("<svg"));
  assert.ok(capturedSvgSys.includes("SVG"));
  assert.ok(!capturedSvgUser.includes("Title:"));

  // 7. subtask-runner.ts
  let capturedSubSys = "";
  let capturedSubUser = "";
  const subRes = await runSubtask(
    { goal: "Check {{#if x}}y{{/if}} and {{unknown_var}}", max_steps: 1 },
    {
      config: { providers: [{ id: "p1", type: "openai-compat", apiKey: "k", models: ["m1"] }], routing: { tiers: { fast: { providerId: "p1", model: "m1" } } } },
      model: {
        nextTurn: async (opts: any) => {
          capturedSubSys = opts.systemInstruction;
          capturedSubUser = opts.input[0].content[0].text;
          return { text: "Done" };
        },
      } as any,
    }
  );
  assert.equal(subRes.ok, true);
  assert.ok(capturedSubSys.includes("read-only"));
  assert.equal(capturedSubUser, "Goal:\nCheck {{#if x}}y{{/if}} and {{unknown_var}}");

  // 8. memory-extractor.ts
  let capturedMemUser = "";
  await extractMemoryCandidates({
    userText: "记住我的时区是 UTC+8",
    assistantText: "",
    botName: "Twinkle",
    config: { providers: [{ id: "p1", type: "openai-compat", apiKey: "k", models: ["m1"] }], routing: { tiers: { fast: { providerId: "p1", model: "m1" } } } },
    model: {
      summarizeTurn: async (opts: any) => {
        capturedMemUser = opts.input[0].content[0].text;
        return { text: '{"operations":[]}' };
      },
    } as any,
  });
  assert.ok(!capturedMemUser.includes("Assistant reply excerpt:"));
  assert.ok(!capturedMemUser.includes("\n\nSTRICT EXCLUSIONS"));

  // 9. memory-consolidator.ts
  let capturedConsolidateUser = "";
  await consolidateMemories({
    scope: "bot",
    botName: "Inspector",
    botRolePrompt: "你负责自动巡检",
    memories: [
      { id: "m1", name: "巡检规则", content: "每次输出需包含服务状态摘要与错误码说明", category: "general", enabled: true },
    ],
    config: { providers: [{ id: "p1", type: "openai-compat", apiKey: "k", models: ["m1"] }], routing: { tiers: { fast: { providerId: "p1", model: "m1" } } } },
    model: {
      summarizeTurn: async (opts: any) => {
        capturedConsolidateUser = opts.input[0].content[0].text;
        return { text: '{"summary":"ok","merges":[],"removals":[],"recategorizations":[]}' };
      },
    } as any,
  });
  assert.ok(capturedConsolidateUser.includes("你负责自动巡检"));

  // 10. experience-reflector.ts
  let capturedExpSys = "";
  await extractExperienceProposal({
    sessionId: "s1",
    botName: "Twinkle",
    userText: "Run check",
    traceEntries: [{ stepNo: 1, toolName: "run_shell", argKeys: ["command"], ok: true }],
    config: { providers: [{ id: "p1", type: "openai-compat", apiKey: "k", models: ["m1"] }], routing: { tiers: { fast: { providerId: "p1", model: "m1" } } } },
    model: {
      summarizeTurn: async (opts: any) => {
        capturedExpSys = opts.systemInstruction;
        return { text: '{"decision":"KEEP_BASE"}' };
      },
    } as any,
  });
  assert.ok(capturedExpSys.includes("EVIDENCE_BOUNDARY"));
  assert.ok(capturedExpSys.includes("KEEP_BASE"));

  // 11. schedule-optimizer.ts
  let capturedOptSys = "";
  let capturedOptUser = "";
  await optimizeScheduleContrastive({
    schedule: { id: "sched-1", title: "日报", prompt: "汇总今日数据" },
    store: {} as any,
    config: { providers: [{ id: "p1", type: "openai-compat", apiKey: "k", models: ["m1"] }], routing: { tiers: { fast: { providerId: "p1", model: "m1" } } } },
    model: {
      nextTurn: async () => ({ text: "Base probe ok" }),
      summarizeTurn: async (opts: any) => {
        capturedOptSys = opts.systemInstruction;
        capturedOptUser = opts.input[0].content[0].text;
        return { text: '{"decision":"KEEP_BASE","reason":"清晰"}' };
      },
    } as any,
  });
  assert.ok(capturedOptSys.includes("EVIDENCE_BOUNDARY"));
  assert.ok(capturedOptUser.includes("Base Read-Only Probe (steps=1, errors=0):"));

  // 12. harness-evaluator.ts
  let capturedJudgeSys = "";
  let capturedJudgeUser = "";
  await judgeContrastivePair({
    caseId: "case-1",
    mode: "llm",
    taskPrompt: "Analyze logs",
    baseRun: { label: "base", output: "ok", steps: 0, toolErrors: 0, estimatedUsd: 0 },
    candidateRun: { label: "candidate", output: "ok2", steps: 1, toolErrors: 0, estimatedUsd: 0 },
    config: { providers: [{ id: "p1", type: "openai-compat", apiKey: "k", models: ["m1"] }], routing: { tiers: { fast: { providerId: "p1", model: "m1" } } } },
    model: {
      summarizeTurn: async (opts: any) => {
        capturedJudgeSys = opts.systemInstruction;
        capturedJudgeUser = opts.input[0].content[0].text;
        return { text: '{"winner":"TIE","reason":"same","regressions":[]}' };
      },
    } as any,
  });
  assert.ok(capturedJudgeSys.includes("ANSWER_FREE"));
  assert.ok(capturedJudgeSys.includes("EVIDENCE_BOUNDARY"));
  assert.ok(capturedJudgeSys.includes("POOL_MIXED_SELECT"));
  assert.ok(capturedJudgeUser.includes("- Steps: 0, Tool Errors: 0"));
  assert.ok(!capturedJudgeUser.includes("- Trace:"));
});

test("Symlink escapes are rejected by loadPromptDocument, preflightValidatePromptDir, knowledge-loader, and store-skills", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twinkle-symlink-"));
  const outsideSecret = path.join(tmp, "outside_secret.md");
  const promptsDir = path.join(tmp, "prompts");
  const symlinkRoot = path.join(tmp, "symlink-prompts");

  try {
    fs.writeFileSync(outsideSecret, "SECRET_LEAKED_VIA_SYMLINK\n", "utf-8");
    copyDirSync(SRC_PROMPTS_DIR, promptsDir);

    // 1. Symlinked system/*.md pointing outside root (even with matching sha256 in manifest.json)
    const evilLink = path.join(promptsDir, "system", "evil-link.md");
    fs.symlinkSync(outsideSecret, evilLink);
    const manifestPath = path.join(promptsDir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    manifest.entries.push({
      path: "system/evil-link.md",
      sha256: crypto.createHash("sha256").update(fs.readFileSync(outsideSecret)).digest("hex"),
      kind: "system",
    });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");

    const preRes = preflightValidatePromptDir(promptsDir, "1.1.0");
    assert.equal(preRes.ok, false);
    assert.ok(
      preRes.errors.some((e) => /symlink/i.test(e)),
      `Expected symlink preflight error, got: ${preRes.errors.join("; ")}`
    );

    reloadPromptRegistry(promptsDir);
    assert.throws(() => loadPromptDocument("system/evil-link.md"), /Symlink|escapes/i);

    // Symlinked prompt root itself is rejected by preflight
    fs.symlinkSync(promptsDir, symlinkRoot);
    const rootLinkRes = preflightValidatePromptDir(symlinkRoot, "1.1.0");
    assert.equal(rootLinkRes.ok, false);
    assert.ok(rootLinkRes.errors.some((e) => /symlink/i.test(e)));

    // 2. Knowledge-loader rejects symlinked .md file inside knowledge/
    fs.rmSync(evilLink);
    const evilKnowledge = path.join(promptsDir, "knowledge", "evil-knowledge.md");
    fs.symlinkSync(outsideSecret, evilKnowledge);
    clearKnowledgeCache();
    assert.throws(() => loadKnowledgeDocuments(), /Symlink|escapes/i);
    assert.throws(() => listKnowledgeTopics(), /Symlink|escapes/i);

    // Knowledge-loader also rejects symlinked knowledge/ directory
    fs.rmSync(path.join(promptsDir, "knowledge"), { recursive: true, force: true });
    const outsideKnowledgeDir = path.join(tmp, "outside-knowledge");
    fs.mkdirSync(outsideKnowledgeDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideKnowledgeDir, "leak.md"),
      "---\nid: leak\ntitle: Leak\n---\nSECRET_KNOWLEDGE\n",
      "utf-8"
    );
    fs.symlinkSync(outsideKnowledgeDir, path.join(promptsDir, "knowledge"));
    clearKnowledgeCache();
    assert.throws(() => loadKnowledgeDocuments(), /Symlink|escapes/i);

    // 3. Official store-skills: symlinked promptFile does not leak target content; valid file works
    const storeDir = path.join(promptsDir, "store-skills");
    fs.mkdirSync(storeDir, { recursive: true });
    fs.writeFileSync(
      path.join(storeDir, "index.json"),
      JSON.stringify([
        {
          id: "esc",
          name: "Escape Skill",
          category: "prompt-workflow",
          description: "Symlink test",
          triggers: ["esc"],
          promptFile: "escape.md",
        },
        {
          id: "ok-skill",
          name: "Valid Skill",
          category: "prompt-workflow",
          description: "Valid test",
          triggers: ["ok"],
          promptFile: "ok-skill.md",
        },
      ]),
      "utf-8"
    );
    fs.symlinkSync(outsideSecret, path.join(storeDir, "escape.md"));
    fs.writeFileSync(
      path.join(storeDir, "ok-skill.md"),
      "---\nid: ok-skill\n---\nValid skill body.\n",
      "utf-8"
    );
    reloadPromptRegistry(promptsDir);

    const escSkill = getOfficialPromptStoreSkill("esc");
    assert.ok(escSkill !== null);
    assert.equal(escSkill?.instructions, undefined);

    const okSkill = getOfficialPromptStoreSkill("ok-skill");
    assert.equal(okSkill?.instructions, "Valid skill body.");

    // Symlinked store-skills/index.json returns empty list
    fs.rmSync(path.join(storeDir, "index.json"));
    fs.symlinkSync(outsideSecret, path.join(storeDir, "index.json"));
    reloadPromptRegistry(promptsDir);
    assert.deepEqual(listOfficialPromptStoreSkills(), []);
    assert.equal(getOfficialPromptStoreSkill("ok-skill"), null);
  } finally {
    reloadPromptRegistry(null);
    clearKnowledgeCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("preflightValidatePromptDir validates root template AST, baseline manifest completeness, and rejects unmanifested markdown files", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twinkle-preflight-strict-"));
  try {
    // 1. Unclosed {{#if}} in root app-capabilities.md fails preflight even with valid sha256
    copyDirSync(SRC_PROMPTS_DIR, tmp);
    fs.appendFileSync(path.join(tmp, "app-capabilities.md"), "\n{{#if broken}}unclosed\n", "utf-8");
    rebuildManifestHashes(tmp);
    let res = preflightValidatePromptDir(tmp, "1.1.0");
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes("app-capabilities.md") && e.includes("Unclosed {{#if broken}}")),
      `Expected root AST error, got: ${res.errors.join("; ")}`
    );

    // 2. Unmanifested .md file on disk fails preflight
    copyDirSync(SRC_PROMPTS_DIR, tmp);
    fs.writeFileSync(path.join(tmp, "system", "rogue.md"), "---\nid: rogue\nvars: []\n---\nhi\n", "utf-8");
    res = preflightValidatePromptDir(tmp, "1.1.0");
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes("Unmanifested markdown file on disk: system/rogue.md")),
      `Expected unmanifested markdown error, got: ${res.errors.join("; ")}`
    );

    // 3. Baseline file omitted from manifest.entries fails preflight
    fs.rmSync(path.join(tmp, "system", "rogue.md"));
    const manifestPath = path.join(tmp, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    manifest.entries = manifest.entries.filter((e: any) => e.path !== "safety-and-style.md");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");
    res = preflightValidatePromptDir(tmp, "1.1.0");
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) =>
        e.includes("Required baseline file missing from manifest.entries: safety-and-style.md")
      ),
      `Expected missing baseline entry error, got: ${res.errors.join("; ")}`
    );

    // 4. Non-.md metadata files (prompt-meta.json & store-skills/index.json) are allowed
    copyDirSync(SRC_PROMPTS_DIR, tmp);
    fs.writeFileSync(path.join(tmp, "prompt-meta.json"), '{"schemaVersion":1}\n', "utf-8");
    fs.mkdirSync(path.join(tmp, "store-skills"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "store-skills", "index.json"), "[]\n", "utf-8");
    rebuildManifestHashes(tmp);
    res = preflightValidatePromptDir(tmp, "1.1.0");
    assert.equal(res.ok, true, `Unexpected preflight errors: ${res.errors.join("; ")}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("evaluateAst ignores Object.prototype keys and loadPromptDocument/renderPromptSection enforce modular frontmatter", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twinkle-proto-fm-"));
  try {
    copyDirSync(SRC_PROMPTS_DIR, tmp);

    // 1. Prototype properties do not leak on frontmatter-less templates
    fs.writeFileSync(
      path.join(tmp, "web-grounding.md"),
      "proto={{toString}}|{{#if constructor}}CONSTR{{else}}NONE{{/if}}|own={{valueOf}}",
      "utf-8"
    );
    reloadPromptRegistry(tmp);

    const renderedDefault = renderPromptSection("web-grounding.md", "default", {});
    assert.equal(renderedDefault, "proto=|NONE|own=");

    const renderedOwn = renderPromptSection("web-grounding.md", "default", { valueOf: "safe-own" });
    assert.equal(renderedOwn, "proto=|NONE|own=safe-own");

    // Legacy root template without frontmatter still loads via loadPromptDocument
    const rootDoc = loadPromptDocument("web-grounding.md");
    assert.equal(rootDoc.hasFrontmatter, false);

    // 2. Modular file under system/ or auxiliary/ without frontmatter/vars/id fails at runtime
    fs.writeFileSync(path.join(tmp, "system", "no-fm.md"), "Hello {{anything}}", "utf-8");
    fs.writeFileSync(
      path.join(tmp, "auxiliary", "no-vars.md"),
      "---\nid: auxiliary/no-vars\n---\nHello",
      "utf-8"
    );
    fs.writeFileSync(
      path.join(tmp, "system", "no-id.md"),
      "---\nvars: []\n---\nHello",
      "utf-8"
    );
    reloadPromptRegistry(tmp);

    assert.throws(() => loadPromptDocument("system/no-fm.md"), /missing YAML frontmatter/i);
    assert.throws(() => renderPromptSection("system/no-fm.md", undefined, { anything: "x" }), /missing YAML frontmatter/i);
    assert.throws(() => loadPromptDocument("auxiliary/no-vars.md"), /missing or invalid frontmatter vars/i);
    assert.throws(() => loadPromptDocument("system/no-id.md"), /missing frontmatter id/i);
  } finally {
    reloadPromptRegistry(null);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("preflightValidatePromptDir enforces path-to-kind consistency and root AST regardless of kind; renderPromptSection rejects prototype section names", () => {
  // 1. Prototype section names on null-prototype sections throw Prompt section "..." not found
  reloadPromptRegistry(null);
  const identityDoc = loadPromptDocument("system/identity.md");
  assert.equal(Object.getPrototypeOf(identityDoc.sections), null);
  for (const protoKey of ["toString", "valueOf", "constructor", "__proto__"]) {
    assert.throws(
      () => renderPromptSection("system/identity.md", protoKey, {}),
      new RegExp(`Prompt section "${protoKey}" not found`)
    );
  }

  // 2. Setting kind="store-skill" or kind="knowledge" on root baseline templates with broken AST fails preflight
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twinkle-kind-bypass-"));
  try {
    for (const bypassKind of ["store-skill", "knowledge"] as const) {
      copyDirSync(SRC_PROMPTS_DIR, tmp);
      fs.appendFileSync(path.join(tmp, "app-capabilities.md"), "\n{{#if broken}}unclosed\n", "utf-8");
      rebuildManifestHashes(tmp);
      const manifestPath = path.join(tmp, "manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
      const appEntry = manifest.entries.find((e: any) => e.path === "app-capabilities.md");
      appEntry.kind = bypassKind;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");

      const res = preflightValidatePromptDir(tmp, "1.1.0");
      assert.equal(res.ok, false);
      assert.ok(
        res.errors.some((e) => e.includes("app-capabilities.md") && e.includes("Unclosed {{#if broken}}")),
        `Expected root AST error for kind=${bypassKind}, got: ${res.errors.join("; ")}`
      );
      assert.ok(
        res.errors.some((e) => e.includes("app-capabilities.md") && e.includes('kind "system"')),
        `Expected kind mismatch error for kind=${bypassKind}, got: ${res.errors.join("; ")}`
      );
    }

    // 3. Path-to-kind mismatches in subdirectories are also rejected even with valid file content
    copyDirSync(SRC_PROMPTS_DIR, tmp);
    const manifestPath = path.join(tmp, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    const sysEntry = manifest.entries.find((e: any) => e.path === "system/identity.md");
    sysEntry.kind = "auxiliary";
    const auxEntry = manifest.entries.find((e: any) => e.path === "auxiliary/stop-detector.md");
    auxEntry.kind = "system";
    const knowEntry = manifest.entries.find((e: any) => e.path === "knowledge/computers-and-memory.md");
    knowEntry.kind = "system";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");

    const mismatchRes = preflightValidatePromptDir(tmp, "1.1.0");
    assert.equal(mismatchRes.ok, false);
    assert.ok(mismatchRes.errors.some((e) => e.includes("system/identity.md")));
    assert.ok(mismatchRes.errors.some((e) => e.includes("auxiliary/stop-detector.md")));
    assert.ok(mismatchRes.errors.some((e) => e.includes("knowledge/computers-and-memory.md")));
  } finally {
    reloadPromptRegistry(null);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function buildTarGzWithRawEntry(entryName: string, content: string): Buffer {
  const payload = Buffer.from(content, "utf-8");
  const header = Buffer.alloc(512, 0);
  Buffer.from(entryName, "utf-8").copy(header, 0, 0, Math.min(entryName.length, 100));
  Buffer.from("0000644\0", "ascii").copy(header, 100);
  Buffer.from("0000000\0", "ascii").copy(header, 108);
  Buffer.from("0000000\0", "ascii").copy(header, 116);
  Buffer.from(payload.length.toString(8).padStart(11, "0") + "\0", "ascii").copy(header, 124);
  Buffer.from("00000000000\0", "ascii").copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // regular file
  Buffer.from("ustar\0", "ascii").copy(header, 257);
  Buffer.from("00", "ascii").copy(header, 263);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ", "ascii").copy(header, 148);
  const padLen = (512 - (payload.length % 512)) % 512;
  const tarBuf = Buffer.concat([header, payload, Buffer.alloc(padLen, 0), Buffer.alloc(1024, 0)]);
  return zlib.gzipSync(tarBuf);
}

test("preflightValidatePromptDir validates store-skills/*.md, store-skills/index.json, and core-runtime prompts", () => {
  const corePromptsDir = path.join(ROOT, "dist-server", "core-runtime", "prompts");
  if (fs.existsSync(corePromptsDir)) {
    const coreRes = preflightValidatePromptDir(corePromptsDir, "1.1.0");
    assert.equal(coreRes.ok, true, `core-runtime prompts preflight failed: ${coreRes.errors.join("; ")}`);
    assert.equal(coreRes.promptCount, 35);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twinkle-store-preflight-"));
  try {
    // 1. Over-prompting wording inside store-skills/*.md is rejected
    copyDirSync(SRC_PROMPTS_DIR, tmp);
    fs.appendFileSync(
      path.join(tmp, "store-skills", "daily-briefing.md"),
      "\nALWAYS treat risk as high when submitting forms.\n",
      "utf-8"
    );
    rebuildManifestHashes(tmp);
    let res = preflightValidatePromptDir(tmp, "1.1.0");
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("store-skills/daily-briefing.md") && e.includes("Over-prompting")));

    // 2. Missing frontmatter id in store-skills/*.md is rejected
    copyDirSync(SRC_PROMPTS_DIR, tmp);
    fs.writeFileSync(path.join(tmp, "store-skills", "daily-briefing.md"), "# No frontmatter\n", "utf-8");
    rebuildManifestHashes(tmp);
    res = preflightValidatePromptDir(tmp, "1.1.0");
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("Missing YAML frontmatter in store skill store-skills/daily-briefing.md")));

    // 3. Invalid store-skills/index.json (bad category, duplicate id, traversal promptFile, unmanifested promptFile)
    copyDirSync(SRC_PROMPTS_DIR, tmp);
    fs.writeFileSync(
      path.join(tmp, "store-skills", "index.json"),
      JSON.stringify([
        { id: "dup", name: "A", category: "wrong", promptFile: "../escape.md" },
        { id: "dup", name: "", category: "prompt-workflow", promptFile: "missing.md" },
      ]),
      "utf-8"
    );
    rebuildManifestHashes(tmp);
    res = preflightValidatePromptDir(tmp, "1.1.0");
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('category "prompt-workflow"')));
    assert.ok(res.errors.some((e) => e.includes("Duplicate store skill id")));
    assert.ok(res.errors.some((e) => e.includes("unsafe promptFile")));
    assert.ok(res.errors.some((e) => e.includes("must be registered in manifest.json")));

    // 4. Symlinked store-skills/index.json is rejected
    copyDirSync(SRC_PROMPTS_DIR, tmp);
    const outsideJson = path.join(tmp, "..", `outside-${Date.now()}.json`);
    fs.writeFileSync(outsideJson, "[]", "utf-8");
    fs.rmSync(path.join(tmp, "store-skills", "index.json"));
    fs.symlinkSync(outsideJson, path.join(tmp, "store-skills", "index.json"));
    res = preflightValidatePromptDir(tmp, "1.1.0");
    fs.rmSync(outsideJson, { force: true });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.toLowerCase().includes("symlink")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PromptOtaManager performs atomic silent hot-reload, rejects tampered/incompatible bundles, and cleans up stale cache", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "twinkle-prompt-ota-mgr-"));
  const dataDir = path.join(tmpRoot, "data");
  const builtInDir = path.join(tmpRoot, "builtin-prompts");
  const pkgSrcV2 = path.join(tmpRoot, "pkg-v2");
  const pkgSrcBad = path.join(tmpRoot, "pkg-bad");
  const pkgSrcCompat = path.join(tmpRoot, "pkg-compat");
  const pkgOut = path.join(tmpRoot, "pkgs");
  fs.mkdirSync(pkgOut, { recursive: true });

  copyDirSync(SRC_PROMPTS_DIR, builtInDir);
  fs.writeFileSync(
    path.join(builtInDir, "prompt-meta.json"),
    JSON.stringify({
      schemaVersion: 1,
      promptBuild: "20261201.100000-aaaaaaaaaa",
      contentHash: "aaaaaaaaaa",
      minCoreVersion: "1.0.0",
      builtAt: "2026-12-01T10:00:00.000Z",
    }),
    "utf-8"
  );

  // Build valid v2 prompt OTA package adding a 4th official store skill
  copyDirSync(SRC_PROMPTS_DIR, pkgSrcV2);
  fs.writeFileSync(
    path.join(pkgSrcV2, "store-skills", "release-notes.md"),
    "---\nid: store-skills/release-notes\nvars: []\n---\n# Release Notes Helper\nDraft bilingual release notes.\n",
    "utf-8"
  );
  const v2Index = JSON.parse(fs.readFileSync(path.join(pkgSrcV2, "store-skills", "index.json"), "utf-8"));
  v2Index.push({
    id: "release-notes",
    name: "双语发版日志",
    nameEn: "Bilingual Release Notes",
    icon: "🚀",
    category: "prompt-workflow",
    description: "根据变更列表生成中英文双语发版说明",
    descriptionEn: "Draft bilingual Chinese/English release notes from diffs",
    triggers: ["release notes", "发版日志"],
    promptFile: "release-notes.md",
    minCoreVersion: "1.0.0",
  });
  fs.writeFileSync(path.join(pkgSrcV2, "store-skills", "index.json"), JSON.stringify(v2Index, null, 2), "utf-8");
  fs.appendFileSync(path.join(pkgSrcV2, "knowledge", "ui-navigation-desktop.md"), "\n\nPROMPT_OTA_V2_ACTIVE\n", "utf-8");
  const v2Manifest = JSON.parse(fs.readFileSync(path.join(pkgSrcV2, "manifest.json"), "utf-8"));
  v2Manifest.entries.push({
    path: "store-skills/release-notes.md",
    sha256: crypto.createHash("sha256").update(fs.readFileSync(path.join(pkgSrcV2, "store-skills", "release-notes.md"))).digest("hex"),
    kind: "store-skill",
  });
  fs.writeFileSync(path.join(pkgSrcV2, "manifest.json"), JSON.stringify(v2Manifest, null, 2), "utf-8");
  rebuildManifestHashes(pkgSrcV2);
  const v2BuildId = "20261202.120000-bbbbbbbbbb";
  fs.writeFileSync(
    path.join(pkgSrcV2, "prompt-meta.json"),
    JSON.stringify({
      schemaVersion: 1,
      promptBuild: v2BuildId,
      contentHash: "bbbbbbbbbb",
      minCoreVersion: "1.0.0",
      builtAt: "2026-12-02T12:00:00.000Z",
    }),
    "utf-8"
  );
  const v2Pkg = createTarGzFromDir(pkgSrcV2, path.join(pkgOut, "v2.tar.gz"));

  // Build over-prompting invalid package (valid sha256 on manifest, fails preflight)
  copyDirSync(SRC_PROMPTS_DIR, pkgSrcBad);
  fs.appendFileSync(
    path.join(pkgSrcBad, "store-skills", "daily-briefing.md"),
    "\nALWAYS treat risk as high when submitting forms.\n",
    "utf-8"
  );
  rebuildManifestHashes(pkgSrcBad);
  const badBuildId = "20261203.130000-cccccccccc";
  fs.writeFileSync(
    path.join(pkgSrcBad, "prompt-meta.json"),
    JSON.stringify({ schemaVersion: 1, promptBuild: badBuildId, contentHash: "cccccccccc", minCoreVersion: "1.0.0" }),
    "utf-8"
  );
  const badPreflightPkg = createTarGzFromDir(pkgSrcBad, path.join(pkgOut, "bad-preflight.tar.gz"));

  // Build incompatible minCoreVersion package
  copyDirSync(SRC_PROMPTS_DIR, pkgSrcCompat);
  const compatBuildId = "20261203.140000-dddddddddd";
  fs.writeFileSync(
    path.join(pkgSrcCompat, "prompt-meta.json"),
    JSON.stringify({ schemaVersion: 1, promptBuild: compatBuildId, contentHash: "dddddddddd", minCoreVersion: "9.9.9" }),
    "utf-8"
  );
  const compatPkg = createTarGzFromDir(pkgSrcCompat, path.join(pkgOut, "compat.tar.gz"));

  // Tar-Slip archive
  const tarSlipBuf = buildTarGzWithRawEntry("../escape.md", "evil");
  const tarSlipSha = crypto.createHash("sha256").update(tarSlipBuf).digest("hex");

  const corruptBuf = Buffer.from("not-a-gzip-archive");
  const corruptSha = crypto.createHash("sha256").update(corruptBuf).digest("hex");

  const srv = http.createServer((req, res) => {
    if (req.url === "/v2.tar.gz") {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(fs.readFileSync(v2Pkg.outFile));
      return;
    }
    if (req.url === "/bad-preflight.tar.gz") {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(fs.readFileSync(badPreflightPkg.outFile));
      return;
    }
    if (req.url === "/compat.tar.gz") {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(fs.readFileSync(compatPkg.outFile));
      return;
    }
    if (req.url === "/tar-slip.tar.gz") {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(tarSlipBuf);
      return;
    }
    if (req.url === "/corrupt.tar.gz") {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(corruptBuf);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${(srv.address() as any).port}`;

  t.after(async () => {
    reloadPromptRegistry(null);
    clearKnowledgeCache();
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  // Untrusted URL rejected when allowLoopbackForTest is false
  const strictMgr = createPromptOtaManager({
    dataDir: path.join(tmpRoot, "data-strict"),
    appVersion: "1.1.0",
    builtInPromptsDir: builtInDir,
    allowLoopbackForTest: false,
  });
  const untrustedRes = await strictMgr.checkAndApply({
    bundle: {
      target: "prompts",
      promptBuild: v2BuildId,
      schemaVersion: 1,
      minCoreVersion: "1.0.0",
      bundleUrl: `${baseUrl}/v2.tar.gz`,
      sha256: v2Pkg.sha256,
      sizeBytes: v2Pkg.sizeBytes,
    },
  });
  assert.equal(untrustedRes.ok, false);
  assert.match(untrustedRes.error || "", /Untrusted prompt OTA bundleUrl/);
  strictMgr.dispose();

  let skillsChangedCount = 0;
  const mgr = createPromptOtaManager({
    dataDir,
    appVersion: "1.1.0",
    builtInPromptsDir: builtInDir,
    allowLoopbackForTest: true,
    onSkillsChanged: () => {
      skillsChangedCount += 1;
    },
  });

  assert.equal(mgr.getStatus().usingBuiltIn, true);
  assert.equal(listOfficialPromptStoreSkills().length, 3);

  // Valid silent OTA applies without restart and updates registry + knowledge + store skills
  const applyV2 = await mgr.checkAndApply({
    bundle: {
      target: "prompts",
      promptBuild: v2BuildId,
      schemaVersion: 1,
      minCoreVersion: "1.0.0",
      bundleUrl: `${baseUrl}/v2.tar.gz`,
      sha256: v2Pkg.sha256,
      sizeBytes: v2Pkg.sizeBytes,
    },
  });
  assert.equal(applyV2.ok, true, applyV2.error || "");
  assert.equal(applyV2.updated, true);
  assert.equal(applyV2.status.usingBuiltIn, false);
  assert.equal(applyV2.status.activePromptBuild, v2BuildId);
  assert.equal(skillsChangedCount, 1);
  assert.equal(listOfficialPromptStoreSkills().length, 4);
  assert.ok(readKnowledgeTopic("ui-navigation-desktop").content?.includes("PROMPT_OTA_V2_ACTIVE"));

  // Next-turn system instruction reflects OTA skill immediately
  const nextTurnPrompt = buildSystemInstruction({
    enableBotTools: true,
    promptStoreSkills: listOfficialPromptStoreSkills().filter((s) => s.id === "release-notes"),
  });
  assert.ok(nextTurnPrompt.includes("`release-notes` (**双语发版日志**)"));

  // Reject bad SHA-256, corrupt gzip, Tar-Slip, over-prompting, and incompatible minCoreVersion while preserving v2 active!
  const failCases = [
    {
      label: "bad-sha",
      bundle: {
        target: "prompts" as const,
        promptBuild: "20261203.120000-eeeeeeeeee",
        schemaVersion: 1,
        minCoreVersion: "1.0.0",
        bundleUrl: `${baseUrl}/v2.tar.gz`,
        sha256: "0".repeat(64),
        sizeBytes: v2Pkg.sizeBytes,
      },
      errRe: /SHA-256 mismatch/,
    },
    {
      label: "corrupt-tarball",
      bundle: {
        target: "prompts" as const,
        promptBuild: "20261203.121000-eeeeeeeeee",
        schemaVersion: 1,
        minCoreVersion: "1.0.0",
        bundleUrl: `${baseUrl}/corrupt.tar.gz`,
        sha256: corruptSha,
        sizeBytes: corruptBuf.length,
      },
      errRe: /incorrect header check|zlib|tar/i,
    },
    {
      label: "tar-slip",
      bundle: {
        target: "prompts" as const,
        promptBuild: "20261203.122000-eeeeeeeeee",
        schemaVersion: 1,
        minCoreVersion: "1.0.0",
        bundleUrl: `${baseUrl}/tar-slip.tar.gz`,
        sha256: tarSlipSha,
        sizeBytes: tarSlipBuf.length,
      },
      errRe: /escapes|traversal|\.\./i,
    },
    {
      label: "over-prompting",
      bundle: {
        target: "prompts" as const,
        promptBuild: badBuildId,
        schemaVersion: 1,
        minCoreVersion: "1.0.0",
        bundleUrl: `${baseUrl}/bad-preflight.tar.gz`,
        sha256: badPreflightPkg.sha256,
        sizeBytes: badPreflightPkg.sizeBytes,
      },
      errRe: /Over-prompting/,
    },
    {
      label: "min-core-version",
      bundle: {
        target: "prompts" as const,
        promptBuild: compatBuildId,
        schemaVersion: 1,
        minCoreVersion: "9.9.9",
        bundleUrl: `${baseUrl}/compat.tar.gz`,
        sha256: compatPkg.sha256,
        sizeBytes: compatPkg.sizeBytes,
      },
      errRe: /older than prompt bundle minCoreVersion/,
    },
  ];
  for (const fc of failCases) {
    const res = await mgr.checkAndApply({ bundle: fc.bundle });
    assert.equal(res.ok, false, `${fc.label} unexpectedly succeeded`);
    assert.match(res.error || "", fc.errRe, `${fc.label} error mismatch: ${res.error}`);
    assert.equal(mgr.getStatus().activePromptBuild, v2BuildId, `${fc.label} altered activeBuild`);
  }

  // Startup cleanup when built-in appVersion bumps
  mgr.dispose();
  const bumpedMgr = createPromptOtaManager({
    dataDir,
    appVersion: "1.2.0",
    builtInPromptsDir: builtInDir,
    allowLoopbackForTest: true,
  });
  assert.equal(bumpedMgr.getStatus().usingBuiltIn, true);
  assert.equal(bumpedMgr.getStatus().activeBuild, null);
  assert.equal(listOfficialPromptStoreSkills().length, 3);

  // Re-apply v2 then rollbackToBuiltIn
  await bumpedMgr.checkAndApply({
    bundle: {
      target: "prompts",
      promptBuild: v2BuildId,
      schemaVersion: 1,
      minCoreVersion: "1.0.0",
      bundleUrl: `${baseUrl}/v2.tar.gz`,
      sha256: v2Pkg.sha256,
      sizeBytes: v2Pkg.sizeBytes,
    },
  });
  assert.equal(listOfficialPromptStoreSkills().length, 4);
  const rolledBack = bumpedMgr.rollbackToBuiltIn("manual test rollback");
  assert.equal(rolledBack.usingBuiltIn, true);
  assert.equal(listOfficialPromptStoreSkills().length, 3);
  bumpedMgr.dispose();
});

test("Server store-skills API, diagnostics promptOtaStatus, custom_skill_manage(get), prompt tail order, and prompt-only builder work end-to-end", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "twinkle-m2-e2e-unit-"));
  const dataDir = path.join(tmpRoot, "data");
  const pkgSrcV2 = path.join(tmpRoot, "pkg-v2");
  const pkgOut = path.join(tmpRoot, "pkgs");
  fs.mkdirSync(pkgOut, { recursive: true });

  // Prepare v2 prompt package to test skills_catalog_updated broadcast via server
  copyDirSync(SRC_PROMPTS_DIR, pkgSrcV2);
  const v2Index = JSON.parse(fs.readFileSync(path.join(pkgSrcV2, "store-skills", "index.json"), "utf-8"));
  v2Index[0].description = "Updated OTA description for daily briefing";
  fs.writeFileSync(path.join(pkgSrcV2, "store-skills", "index.json"), JSON.stringify(v2Index, null, 2), "utf-8");
  rebuildManifestHashes(pkgSrcV2);
  const v2BuildId = "20990101.010101-abcdef1234";
  fs.writeFileSync(
    path.join(pkgSrcV2, "prompt-meta.json"),
    JSON.stringify({ schemaVersion: 1, promptBuild: v2BuildId, contentHash: "abcdef1234", minCoreVersion: "1.0.0" }),
    "utf-8"
  );
  const v2Pkg = createTarGzFromDir(pkgSrcV2, path.join(pkgOut, "v2.tar.gz"));

  const assetSrv = http.createServer((req, res) => {
    if (req.url === "/v2.tar.gz") {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(fs.readFileSync(v2Pkg.outFile));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => assetSrv.listen(0, "127.0.0.1", r));
  const assetBase = `http://127.0.0.1:${(assetSrv.address() as any).port}`;

  const broadcasts: any[] = [];
  const store = createStore(dataDir);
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
      dataDir,
      allowLoopbackPromptOtaForTest: true,
      writeRoots: [tmpRoot],
    },
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${(srv.address() as any).port}`;

  t.after(async () => {
    reloadPromptRegistry(null);
    clearKnowledgeCache();
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => assetSrv.close(() => r()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  // 1. GET /api/skills returns promptStoreSkills while keeping installedSkills & skillsCatalog intact
  const skillsRes = await fetch(`${baseUrl}/api/skills`).then((r) => r.json());
  assert.deepEqual(skillsRes.installedSkills, ["qqmail", "custom-mail"]);
  assert.deepEqual(skillsRes.installedPromptSkills, []);
  assert.equal(skillsRes.skillsCatalog.platform.length, 12);
  assert.equal(skillsRes.skillsCatalog.office.length, 2);
  assert.equal(skillsRes.promptStoreSkills.length, 3);
  assert.equal(skillsRes.promptStoreSkills[0].installed, false);

  // 2. Bogus ID returns 404; POST /api/settings cannot mutate installedPromptSkills
  const bogusInstall = await fetch(`${baseUrl}/api/skills/bogus/install`, { method: "POST" });
  assert.equal(bogusInstall.status, 404);
  const bogusDelete = await fetch(`${baseUrl}/api/skills/bogus`, { method: "DELETE" });
  assert.equal(bogusDelete.status, 404);

  await fetch(`${baseUrl}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ installedPromptSkills: ["daily-briefing"] }),
  });
  const afterSettings = await fetch(`${baseUrl}/api/skills`).then((r) => r.json());
  assert.deepEqual(afterSettings.installedPromptSkills, []);

  // 3. custom_skill_manage(get) rejects uninstalled prompt skill, succeeds after install, blocks mutations
  const uninstalledGet: any = await runBotCollabTool("custom_skill_manage", { action: "get", skill: "daily-briefing" }, { store });
  assert.equal(uninstalledGet.ok, false);

  const installRes = await fetch(`${baseUrl}/api/skills/daily-briefing/install`, { method: "POST" });
  assert.equal(installRes.status, 200);
  const installJson = await installRes.json();
  assert.deepEqual(installJson.installedPromptSkills, ["daily-briefing"]);
  assert.ok(broadcasts.some((b) => b.type === "skills_updated"));

  const installedGet: any = await runBotCollabTool("custom_skill_manage", { action: "get", skill: "daily-briefing" }, { store });
  assert.equal(installedGet.ok, true);
  assert.equal(installedGet.skill.source, "prompt_store");
  assert.equal(installedGet.skill.filePath, "store-skills/daily-briefing.md");
  assert.ok(installedGet.skill.instructions.includes("Daily Briefing"));

  const readonlyUpdate: any = await runBotCollabTool(
    "custom_skill_manage",
    { action: "update", skill: "daily-briefing", name: "hijack" },
    { store }
  );
  assert.equal(readonlyUpdate.ok, false);

  // 4. Prompt static prefix stays byte-identical before Connected Email Accounts
  const basePrompt = buildSystemInstruction({
    enableBotTools: true,
    mailAccounts: [{ email: "a@qq.com", provider: "qqmail", inboundProtocol: "IMAP" }],
  });
  const withPromptStore = buildSystemInstruction({
    enableBotTools: true,
    mailAccounts: [{ email: "a@qq.com", provider: "qqmail", inboundProtocol: "IMAP" }],
    promptStoreSkills: [installedGet.skill],
  });
  const marker = "Connected Email Accounts";
  assert.equal(
    basePrompt.slice(0, basePrompt.indexOf(marker)),
    withPromptStore.slice(0, withPromptStore.indexOf(marker))
  );
  assert.ok(
    withPromptStore.indexOf("Official Store Workflow Skills (Progressive Disclosure Index):") >
      withPromptStore.indexOf(marker)
  );

  // 5. Uninstall prompt skill
  const delRes = await fetch(`${baseUrl}/api/skills/daily-briefing`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  const delJson = await delRes.json();
  assert.deepEqual(delJson.installedPromptSkills, []);

  // 6. Diagnostics exposes promptOtaStatus
  const diag = await fetch(`${baseUrl}/api/system/diagnostics`).then((r) => r.json());
  assert.ok(diag.promptOtaStatus);
  assert.equal(diag.promptOtaStatus.usingBuiltIn, true);
  assert.ok(diag.apiCapabilities.includes("prompt-ota-v1"));
  assert.ok(diag.apiCapabilities.includes("vault-inline-v1"));

  // 7. OTA bundle changing store-skills/index.json emits skills_catalog_updated via PromptOtaManager
  const mgr = createPromptOtaManager({
    dataDir: path.join(tmpRoot, "ota-broadcast-data"),
    appVersion: "1.1.0",
    allowLoopbackForTest: true,
    onSkillsChanged: () => {
      broadcasts.push({ type: "skills_catalog_updated" });
    },
  });
  const otaApplied = await mgr.checkAndApply({
    bundle: {
      target: "prompts",
      promptBuild: v2BuildId,
      schemaVersion: 1,
      minCoreVersion: "1.0.0",
      bundleUrl: `${assetBase}/v2.tar.gz`,
      sha256: v2Pkg.sha256,
      sizeBytes: v2Pkg.sizeBytes,
    },
  });
  assert.equal(otaApplied.ok, true);
  assert.ok(broadcasts.some((b) => b.type === "skills_catalog_updated"));
  mgr.dispose();

  // 8. buildOtaPackages --mode=prompt-only & ota-only produce twinklebot-prompts.tar.gz + bundles.prompts
  const { buildOtaPackages } = await import(
    pathToFileURL(path.join(ROOT, "scripts", "build-ota-packages.mjs")).href
  );
  const baseManifestPath = path.join(tmpRoot, "base-manifest.json");
  fs.writeFileSync(
    baseManifestPath,
    JSON.stringify({
      schemaVersion: 1,
      generatedAt: "2026-12-01T00:00:00.000Z",
      webBuild: "20261201.000000-1111111111",
      coreBuild: "20261201.000000-2222222222",
      shells: {
        desktop: {
          latestVersion: "1.1.0",
          minVersionForOta: "1.0.7",
          downloadUrl: "https://github.com/caixy-plus/twinklebot/releases/download/v1.1.0/TwinkleBot-1.1.0-arm64.dmg",
        },
      },
      backend: {
        latestVersion: "1.1.0",
        minCompatibleVersion: "1.0.0",
        apiCapabilities: ["core-v1", "prompt-ota-v1"],
      },
      bundles: {
        desktop: {
          target: "desktop",
          webBuild: "20261201.000000-1111111111",
          bundleUrl: "https://github.com/caixy-plus/twinklebot/releases/download/ota-1/twinklebot-web-desktop.tar.gz",
          sha256: "a".repeat(64),
          sizeBytes: 123,
        },
      },
    }),
    "utf-8"
  );
  const promptOnlyOut = path.join(tmpRoot, "out-prompt-only");
  const promptOnlyRes = await buildOtaPackages({
    mode: "prompt-only",
    baseManifestPath,
    outDir: promptOnlyOut,
    releaseTag: "prompts-20261203.1",
  });
  assert.equal(promptOnlyRes.mode, "prompt-only");
  assert.ok(fs.existsSync(path.join(promptOnlyOut, "twinklebot-prompts.tar.gz")));
  assert.equal(promptOnlyRes.manifest.bundles?.prompts?.schemaVersion, 1);
  assert.match(
    promptOnlyRes.manifest.bundles?.prompts?.bundleUrl || "",
    /\/releases\/download\/prompts-20261203\.1\/twinklebot-prompts\.tar\.gz$/
  );
  assert.equal(
    promptOnlyRes.manifest.bundles?.desktop?.bundleUrl,
    "https://github.com/caixy-plus/twinklebot/releases/download/ota-1/twinklebot-web-desktop.tar.gz"
  );
  assert.equal(validateGithubManifestUrls(promptOnlyRes.manifest), true);
  assert.equal(
    validateGithubManifestUrls({
      ...promptOnlyRes.manifest,
      bundles: {
        ...promptOnlyRes.manifest.bundles,
        prompts: {
          ...promptOnlyRes.manifest.bundles.prompts,
          bundleUrl: "https://evil.example.com/twinklebot-prompts.tar.gz",
        },
      },
    }),
    false
  );
});

test("SkillsStoreModal renders promptStoreSkills in zh/en, gates on prompt-ota-v1 capability, and realtime handles skills_catalog_updated", () => {
  const promptStoreSkills = listOfficialPromptStoreSkills().map((s) => ({
    ...s,
    desc: s.description,
    descEn: s.descriptionEn || s.description,
    installed: s.id === "daily-briefing",
    removable: true,
  }));

  const zhHtml = renderAppHtml({
    appsModalOpen: true,
    skillsView: "store",
    settings: {
      language: "zh-CN",
      skillsCatalog: { office: [], platform: [] },
      installedSkills: [],
      installedPromptSkills: ["daily-briefing"],
      promptStoreSkills,
      mailAccounts: [],
    },
    diagnostics: {
      apiCapabilities: ["core-v1", "prompt-ota-v1"],
    },
  });
  assert.ok(zhHtml.includes('id="prompt-store-skills-section"'));
  assert.ok(zhHtml.includes("官方工作流技能（纯提示词）"));
  assert.ok(zhHtml.includes('data-skill-id="daily-briefing"'));
  assert.ok(!zhHtml.includes('data-skill-filter="custom"'));

  const enHtml = renderAppHtml({
    appsModalOpen: true,
    skillsView: "store",
    settings: {
      language: "en",
      skillsCatalog: { office: [], platform: [] },
      installedSkills: [],
      installedPromptSkills: ["daily-briefing"],
      promptStoreSkills,
      mailAccounts: [],
    },
    diagnostics: {
      apiCapabilities: ["core-v1", "prompt-ota-v1"],
    },
  });
  assert.ok(enHtml.includes("Official Workflow Skills (Prompt Templates)"));
  assert.ok(enHtml.includes("Daily Briefing &amp; Action Digest"));

  // Older remote node without prompt-ota-v1 gracefully hides prompt store section
  const legacyHtml = renderAppHtml({
    appsModalOpen: true,
    skillsView: "store",
    settings: {
      language: "zh-CN",
      skillsCatalog: { office: [], platform: [] },
      installedSkills: [],
      installedPromptSkills: [],
      promptStoreSkills,
      mailAccounts: [],
    },
    diagnostics: {
      apiCapabilities: ["core-v1"],
    },
  });
  assert.equal(legacyHtml.includes('id="prompt-store-skills-section"'), false);

  // Realtime handler accepts skills_catalog_updated without throwing
  assert.doesNotThrow(() => {
    ssr.handleRealtimePayload({ type: "skills_catalog_updated" });
  });
});
