import test from "node:test";
import assert from "node:assert/strict";

import {
  SKILL_CATEGORIES,
  VISIBLE_SKILL_CATEGORIES,
  PLATFORM_SKILLS,
  BUILTIN_SKILLS,
  VISIBLE_PLATFORM_SKILLS,
  OFFICE_SKILLS,
  MAIL_SKILL_IDS,
  INSTALLABLE_SKILL_IDS,
  DEFAULT_INSTALLED_SKILLS,
  isPlatformSkill,
  isBuiltinPlatformSkill,
  isHiddenBuiltinSkill,
  isInstallableSkill,
  isSkillSupportedOnPlatform,
  resolveInstalledSkillIds,
  resolveActiveMcpServerIds,
  inferMailServerPreset,
} from "../src/shared/skills-catalog.js";

test("resolveInstalledSkillIds defaults to both mail skills when unset (kimi-cu requires manual add)", () => {
  assert.deepEqual(resolveInstalledSkillIds(undefined), ["qqmail", "custom-mail"]);
  assert.deepEqual(resolveInstalledSkillIds({}), ["qqmail", "custom-mail"]);
  assert.deepEqual(DEFAULT_INSTALLED_SKILLS, ["qqmail", "custom-mail"]);
});

test("resolveInstalledSkillIds respects explicit lists including optional kimi-cu, dedupes and drops builtin/invalid ids", () => {
  assert.deepEqual(resolveInstalledSkillIds({ installedSkills: [] }), []);
  assert.deepEqual(
    resolveInstalledSkillIds({
      installedSkills: ["qqmail", "qqmail", "kimi-cu", "bogus", "desktop-control"],
    }),
    ["qqmail", "kimi-cu"]
  );
});

test("catalog exposes 7 built-in platform skills + 5 optional platform skills (kimi-cu, anycu, mobile-mcp, feishu-bot, telegram-bot) and 2 office skills", () => {
  assert.equal(PLATFORM_SKILLS.length, 12);
  assert.deepEqual(
    PLATFORM_SKILLS.map((s) => s.id),
    [
      "desktop-control",
      "shell-and-files",
      "ai-image",
      "multi-bot-collab",
      "interactive-cards",
      "custom-skill-manager",
      "websearch",
      "kimi-cu",
      "anycu",
      "mobile-mcp",
      "feishu-bot",
      "telegram-bot",
    ]
  );
  assert.equal(isBuiltinPlatformSkill("custom-skill-manager"), true);
  assert.equal(isInstallableSkill("custom-skill-manager"), false);
  assert.deepEqual(OFFICE_SKILLS.map((s) => s.id), MAIL_SKILL_IDS);
  assert.deepEqual(INSTALLABLE_SKILL_IDS, [
    "qqmail",
    "custom-mail",
    "kimi-cu",
    "anycu",
    "mobile-mcp",
    "feishu-bot",
    "telegram-bot",
  ]);
  assert.equal(isPlatformSkill("ai-image"), true);
  assert.equal(isBuiltinPlatformSkill("ai-image"), true);
  assert.equal(isInstallableSkill("ai-image"), false);
  assert.equal(isPlatformSkill("kimi-cu"), true);
  assert.equal(isBuiltinPlatformSkill("kimi-cu"), false);
  assert.equal(isHiddenBuiltinSkill("kimi-cu"), false);
  assert.equal(isPlatformSkill("anycu"), true);
  assert.equal(isBuiltinPlatformSkill("anycu"), false);
  assert.equal(isHiddenBuiltinSkill("anycu"), false);
  assert.equal(isInstallableSkill("anycu"), true);
  assert.equal(isSkillSupportedOnPlatform("anycu", "darwin"), true);
  assert.equal(isSkillSupportedOnPlatform("anycu", "win32"), true);
  assert.equal(isSkillSupportedOnPlatform("anycu", "linux"), true);
  assert.equal(isHiddenBuiltinSkill("feishu-bot"), false);
  assert.equal(isHiddenBuiltinSkill("telegram-bot"), false);
  assert.equal(isHiddenBuiltinSkill("desktop-control"), true);
  assert.equal(SKILL_CATEGORIES.builtin.hidden, true);
  assert.deepEqual(
    VISIBLE_SKILL_CATEGORIES.map((c) => c.id),
    ["office", "platform"]
  );
  assert.equal(BUILTIN_SKILLS.length, 7);
  assert.deepEqual(
    VISIBLE_PLATFORM_SKILLS.map((s) => s.id),
    ["kimi-cu", "anycu", "mobile-mcp", "feishu-bot", "telegram-bot"]
  );
  assert.equal(isInstallableSkill("kimi-cu"), true);
  assert.equal(isInstallableSkill("feishu-bot"), true);
  assert.equal(isInstallableSkill("telegram-bot"), true);
  assert.equal(isInstallableSkill("qqmail"), true);
  assert.equal(isInstallableSkill("bogus"), false);
});

test("resolveActiveMcpServerIds gates catalog MCP skills by installedSkills while auto-loading enabled non-catalog mcpServers", () => {
  // Default settings: catalog MCP servers in mcpServers are NOT loaded until installed in Skills Store,
  // while custom non-catalog MCP servers with a non-empty command auto-load automatically.
  assert.deepEqual(
    resolveActiveMcpServerIds({
      installedSkills: ["qqmail", "custom-mail"],
      mcpServers: {
        "kimi-cu": { type: "stdio", command: "/Applications/KimiCU.app/Contents/MacOS/kimi-cu", args: ["mcp"] },
        anycu: { type: "stdio", command: "/opt/bin/anycu", args: ["mcp"] },
        "mobile-mcp": { type: "stdio", command: "mcp-server-mobile", args: ["--stdio"] },
        "chrome-devtools": { type: "stdio", command: "npx", args: ["-y", "chrome-devtools-mcp"] },
        "disabled-custom": { type: "stdio", command: "npx", args: ["foo"], enabled: false },
        "empty-custom": { type: "stdio", command: "   ", args: [] },
      },
    }),
    ["chrome-devtools"]
  );

  // Installing anycu and kimi-cu enables them alongside custom MCPs; enabled: false on a catalog MCP suppresses it.
  assert.deepEqual(
    resolveActiveMcpServerIds({
      installedSkills: ["qqmail", "kimi-cu", "anycu"],
      mcpServers: {
        "kimi-cu": { type: "stdio", command: "/Applications/KimiCU.app/Contents/MacOS/kimi-cu", enabled: false },
        anycu: { type: "stdio", command: "/Users/test/anycu", args: ["mcp"] },
        "custom-fs": { type: "stdio", command: "mcp-fs", args: [] },
      },
    }),
    ["anycu", "custom-fs"]
  );
});

test("inferMailServerPreset knows 163 IMAP and POP3", () => {
  assert.deepEqual(inferMailServerPreset("a@163.com"), {
    inboundProtocol: "imap",
    inboundHost: "imap.163.com",
    inboundPort: 993,
    inboundTls: true,
    smtpHost: "smtp.163.com",
    smtpPort: 465,
    smtpSecurity: "ssl",
  });
  const pop: any = inferMailServerPreset("a@163.com", "pop3");
  assert.equal(pop.inboundHost, "pop.163.com");
  assert.equal(pop.inboundPort, 995);
});

test("inferMailServerPreset uses STARTTLS 587 for outlook", () => {
  const p: any = inferMailServerPreset("Me@Outlook.com");
  assert.equal(p.inboundHost, "outlook.office365.com");
  assert.equal(p.inboundPort, 993);
  assert.equal(p.smtpHost, "smtp.office365.com");
  assert.equal(p.smtpPort, 587);
  assert.equal(p.smtpSecurity, "starttls");
});

test("inferMailServerPreset unknown domain fallback", () => {
  const p: any = inferMailServerPreset("x@acme.cn");
  assert.equal(p.inboundHost, "imap.acme.cn");
  assert.equal(p.inboundPort, 993);
  assert.equal(p.smtpHost, "smtp.acme.cn");
  assert.equal(p.smtpPort, 465);
  const pop: any = inferMailServerPreset("x@acme.cn", "pop3");
  assert.equal(pop.inboundHost, "pop.acme.cn");
  assert.equal(pop.inboundPort, 995);
});

test("inferMailServerPreset returns null for invalid email", () => {
  assert.equal(inferMailServerPreset(""), null);
  assert.equal(inferMailServerPreset("not-an-email"), null);
  assert.equal(inferMailServerPreset("a@nodot"), null);
});
