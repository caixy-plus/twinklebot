import path from "node:path";
import fs from "node:fs";
import { listBuiltinSkillMetadata } from "./builtin-skills.js";
import { readOperatorRules } from "./runtime-rules.js";
import type { McpRuntimeProfile } from "../lib/mcp-client.js";
import { renderPromptTemplate } from "./prompt-loader.js";
import { renderPromptSection } from "./prompt-registry.js";
import { normalizeMemorySettings } from "../shared/entities.js";

export const MAX_PROMPT_MEMORY_SECTION_CHARS = 2500;
export const MAX_PROMPT_VAULT_ITEMS = 20;
export const MAX_PROMPT_VAULT_SECTION_CHARS = 1800;
// Regression budget for the bundled admin instructions, before user-authored context.
export const PROMPT_BUDGET_SOFT_LIMIT_CHARS = 5500;

export function buildKimiCuPromptSection(
  profile?: McpRuntimeProfile | null,
  autoAuditEnabled = true
): string {
  const tools = Array.isArray(profile?.tools) ? profile.tools : [];
  const server = profile?.serverInfo;
  const lines = [
    `KimiCU macOS GUI control${server?.version ? ` (${server.name || "kimi-cu"} v${server.version})` : ""}:`,
    fs.readFileSync(new URL("./rules/kimi-cu/AGENTS.md", import.meta.url), "utf8").trim(),
  ];
  if (tools.length) {
    lines.push("Live tools: " + tools.map(tool => tool.fullName || `mcp__kimi_cu__${tool.name}`).join(", "));
    const click = tools.find(tool => tool.name === "click");
    if (click?.params.length) lines.push("Click fields: " + click.params.map(key => `\`${key}\``).join(", "));
  } else if (!profile) {
    lines.push("If listed, use `mcp__kimi_cu__list_apps` and `mcp__kimi_cu__get_app_state` for current snapshot_id or screenshot_id.");
  }
  const capabilities = profile?.runtimeCapabilities;
  if (capabilities?.input_mode) lines.push("Input mode: " + capabilities.input_mode);
  if (capabilities?.moves_real_pointer === false) lines.push("The physical pointer remains free.");
  if (autoAuditEnabled) lines.push('Reserve `risk: "high"` for the final irreversible action.');
  if (profile?.instructions) {
    lines.push(`  - Server instructions: ${String(profile.instructions).slice(0, 1200)}`);
  }
  return lines.join("\n");
}

export function buildActiveMcpServersPromptSection(
  profiles: Array<McpRuntimeProfile | Record<string, any>> = []
): string {
  const blocks: string[] = [];
  for (const profile of profiles) {
    if (!profile || typeof profile !== "object") continue;
    const serverId = String(profile.serverId || "").trim();
    if (!serverId) continue;
    const serverName = String(profile.serverInfo?.name || serverId).trim();
    const serverVer = String(profile.serverInfo?.version || "").trim();
    const header = `- ${serverName}${serverVer ? ` v${serverVer}` : ""} (server: \`${serverId}\`)`;
    const subLines = [header];
    const tools = Array.isArray(profile.tools) ? profile.tools : [];
    if (tools.length > 0) {
      subLines.push(
        `  Live tools: ${tools.map((t: any) => t.fullName || `mcp__${serverId.replace(/[^a-zA-Z0-9_]/g, "_")}__${t.name}`).join(", ")}`
      );
    }
    const instructions = String(profile.instructions || "").trim();
    if (instructions) {
      subLines.push(`  Server instructions: ${instructions.slice(0, 1200)}`);
    }
    blocks.push(subLines.join("\n"));
  }
  return blocks.join("\n");
}

const MEMORY_CATEGORY_LABELS: Record<string, string> = {
  identity: "身份",
  preference: "偏好",
  rule: "规则",
  context: "背景",
};

export function formatBoundedMemoryLines(
  memories: any[] = [],
  maxChars = MAX_PROMPT_MEMORY_SECTION_CHARS
): string {
  const ordered = [...memories].sort((a, b) => {
    const aAuto = a?.source === "auto" ? 1 : 0;
    const bAuto = b?.source === "auto" ? 1 : 0;
    return aAuto - bAuto;
  });
  const lines: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const m of ordered) {
    if (!m || m.enabled === false) continue;
    const body = String(m.instruction || m.content || m.desc || "").trim();
    if (!body) continue;
    const catLabel =
      typeof m.category === "string" ? MEMORY_CATEGORY_LABELS[m.category] || "" : "";
    const prefix = catLabel ? `[${catLabel}] ` : "";
    const line = `- ${prefix}${m.name}: ${body}`;
    if (lines.length > 0 && used + line.length + 1 > maxChars) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (omitted > 0) {
    lines.push(
      `- ... (${omitted} more memories omitted; call \`memory_manage(action: "list")\` to view all)`
    );
  }
  return lines.join("\n");
}

export function formatBoundedVaultLines(
  vaultItems: any[] = [],
  maxItems = MAX_PROMPT_VAULT_ITEMS,
  maxChars = MAX_PROMPT_VAULT_SECTION_CHARS
): string {
  const lines: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const v of vaultItems) {
    if (!v || typeof v !== "object") continue;
    const id = typeof v.id === "string" ? v.id.trim() : "";
    const title = String(v.title || v.label || v.subtitle || v.account || id || "").trim();
    const sub = String(v.subtitle || v.account || "").trim();
    const rawNote = String(v.notes || v.note || "").trim();
    const note = rawNote.length > 120 ? `${rawNote.slice(0, 119)}…` : rawNote;
    const kind =
      typeof v.kind === "string" && v.kind.trim()
        ? v.kind.trim()
        : typeof v.category === "string" && v.category.trim()
          ? v.category.trim()
          : "";
    const status = v.status === "staging" ? "staging" : "";
    const envVarName =
      typeof v.envVarName === "string" && v.envVarName.trim() ? v.envVarName.trim() : "";
    const hasSecret = Boolean(v.hasSecret ?? v.hasPassword);
    const extraFieldKeys = Array.isArray(v.extraFieldKeys)
      ? v.extraFieldKeys.map((k: any) => String(k || "").trim()).filter(Boolean)
      : [];
    if (!title && !sub && !id) continue;

    const tagParts = [kind, status].filter(Boolean);
    const prefixTag = tagParts.length > 0 ? `[${tagParts.join(", ")}] ` : "";
    let secretTag = "";
    if (hasSecret) {
      if (id) {
        const metaParts = [
          `use \`{{vault:${id}}}\``,
          envVarName ? `env: \`${envVarName}\`` : "",
          extraFieldKeys.length > 0 ? `fields: ${extraFieldKeys.join(", ")}` : "",
          "or vault_manage get_secret",
        ].filter(Boolean);
        secretTag = ` [encrypted secret saved; ${metaParts.join(", ")}]`;
      } else {
        secretTag = " [encrypted password saved; use vault_manage get_secret]";
      }
    } else if (id) {
      secretTag = ` [id: \`${id}\`]`;
    }
    const line = `- ${prefixTag}${title}${sub && sub !== title ? `: \`${sub}\`` : ""}${note ? ` (${note})` : ""}${secretTag}`;
    if (lines.length >= maxItems || (lines.length > 0 && used + line.length + 1 > maxChars)) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (omitted > 0) {
    lines.push(
      `- ... (${omitted} more vault items omitted; call \`vault_manage(action: "list")\` to view all)`
    );
  }
  return lines.join("\n");
}

export function buildSystemInstruction(config: Record<string, any> = {}): string {
  const width = config.screen?.width ?? 1440;
  const height = config.screen?.height ?? 900;
  const writeRoots = Array.isArray(config.writeRoots) ? config.writeRoots : [];
  const writeRootsStr = writeRoots.length > 0 ? writeRoots.join(", ") : "none specified";

  const botIdentity = config.botIdentity || null;
  const botName = botIdentity?.name || "Twinkle";
  const uiLocale = config.uiLocale === "en" ? "en" : "zh-CN";

  const sections: string[] = [
    renderPromptSection("system/identity.md", "base", { botName }),
    renderPromptSection("system/identity.md", uiLocale === "en" ? "locale_en" : "locale_zh"),
  ];

  if (botIdentity?.rolePrompt) {
    sections.push(
      renderPromptSection("system/identity.md", "role_prompt", {
        rolePrompt: botIdentity.rolePrompt,
      })
    );
  }

  if (botIdentity?.isGroup && Array.isArray(botIdentity.groupMembers)) {
    const peers = botIdentity.groupMembers
      .map((m: any) => `- ${m.title}${m.rolePrompt ? ` (${m.rolePrompt})` : ""}`)
      .join("\n");
    sections.push(
      renderPromptSection("system/identity.md", "group_context", {
        groupTitle: botIdentity.groupTitle || "Bot Group",
        peers,
        botName,
      })
    );
  }

  const botWorkspaceRoot =
    typeof config.botWorkspaceRoot === "string" ? config.botWorkspaceRoot.trim() : "";
  const botsParentRoot = botWorkspaceRoot ? path.dirname(botWorkspaceRoot) : "";

  sections.push(
    renderPromptSection("system/workspace-desktop.md", "default", {
      width,
      height,
      maxX: width - 1,
      maxY: height - 1,
      botWorkspaceRoot,
      botsParentRoot,
      writeRootsStr,
    })
  );

  if (config.enableBotTools) {
    const configuredImageModel = config?.routing?.tiers?.image?.model || "";
    const enabledGeminiImageProvider = Array.isArray(config?.providers)
      ? config.providers.find(
          (p: any) =>
            p &&
            p.enabled !== false &&
            p.type === "gemini" &&
            (p.apiKey || p.hasApiKey) &&
            Array.isArray(p.imageModels) &&
            p.imageModels.length > 0
        )
      : null;
    const activeImageModelLabel =
      configuredImageModel || enabledGeminiImageProvider?.imageModels?.[0] || "";
    const serverPort = Number(config?.port) > 0 ? Number(config.port) : 3230;
    const imageGenPromptLine = renderPromptSection("system/capabilities-image.md", "default", {
      activeImageModelLabel,
      serverPort,
    });

    sections.push(
      renderPromptTemplate("app-capabilities.md", {
        imageGenPromptLine,
      })
    );

    const installedSkills: string[] = Array.isArray(config.installedSkills)
      ? config.installedSkills
      : ["qqmail", "custom-mail"];
    const hasMailSkill = installedSkills.some((id) => id === "qqmail" || id === "custom-mail");
    if (hasMailSkill) {
      sections.push(renderPromptSection("system/capabilities-mail.md", "connected_mail_tools"));
    }

    const skillsSummary = Array.isArray(config.skillsSummary) ? config.skillsSummary : [];
    const addedLine = skillsSummary.length
      ? skillsSummary
          .map(
            (s: any) =>
              `${s.name} (${s.accountCount > 0 ? `${s.accountCount} account(s) configured` : "added, not yet configured"})`
          )
          .join(", ")
      : "none (all office skills have been removed in the Skills Store)";
    const hostExecutionMode = config.hostExecutionMode || "always";
    const browserAutomationMode = config.browserAutomationMode || "bot_computer";
    const browserDebugPort = Number(config.browserDebugPort) || 9223;
    const browserEngineLine =
      browserAutomationMode === "local_headless"
        ? renderPromptSection("system/capabilities-browser.md", "local_headless")
        : browserAutomationMode === "local_debug"
          ? renderPromptSection("system/capabilities-browser.md", "local_debug", {
              browserDebugPort,
            })
          : renderPromptSection("system/capabilities-browser.md", "bot_computer");
    const kimiAdded = installedSkills.includes("kimi-cu");
    const kimiActive = Boolean(config.kimiCuActive ?? kimiAdded) && hostExecutionMode !== "off";

    const hostPlatform = config.hostPlatform || process.platform;
    const isWinHost = hostPlatform === "win32";
    const hostDisplayLabel = isWinHost
      ? "User's Local Windows PC"
      : hostPlatform === "darwin"
        ? "User's Local Mac"
        : "User's Local Computer";

    const adminProvisioningLine = renderPromptSection(
      "system/capabilities-host.md",
      config.isAdminBot ? "admin_provisioning" : "non_admin_provisioning"
    );

    let hostComputerLine = "";
    let kimiCuLine = "";

    if (hostExecutionMode === "off") {
      hostComputerLine = renderPromptSection("system/capabilities-host.md", "host_off", {
        hostDisplayLabel,
      });
    } else {
      const autoAuditEnabled = config.policy?.autoAudit !== false;
      const modeNoteSection =
        hostExecutionMode === "always"
          ? autoAuditEnabled
            ? "mode_note_always_audit"
            : "mode_note_always_no_audit"
          : "mode_note_ask";
      const modeNote = renderPromptSection("system/capabilities-host.md", modeNoteSection);
      hostComputerLine = renderPromptSection(
        "system/capabilities-host.md",
        isWinHost ? "host_windows" : "host_unix",
        {
          hostDisplayLabel,
          hostExecutionMode,
          modeNote,
        }
      );

      if (kimiActive) {
        const kimiCuDynamicToolsTable = buildKimiCuPromptSection(
          config.kimiCuRuntimeProfile,
          autoAuditEnabled
        );
        kimiCuLine = renderPromptSection("system/capabilities-mcp.md", "kimi_active", {
          kimiCuDynamicToolsTable,
        });
      } else if (isWinHost) {
        kimiCuLine = renderPromptSection("system/capabilities-mcp.md", "kimi_windows_unsupported");
      } else if (kimiAdded) {
        kimiCuLine = renderPromptSection("system/capabilities-mcp.md", "kimi_unavailable", {
          mcpStatusNote: config.mcpStatusNote || "no live tools",
        });
      } else {
        kimiCuLine = renderPromptSection("system/capabilities-mcp.md", "kimi_not_added");
      }
    }

    sections.push(
      renderPromptTemplate("dual-computer.md", {
        width,
        height,
        botWorkspaceDesc: botWorkspaceRoot
          ? `\`${botWorkspaceRoot}\``
          : "scoped per Bot under `writeRoots[0]/bots/<botId>`",
        adminProvisioningLine,
        hostComputerLine,
        kimiCuLine,
      }).trim() + `\n${browserEngineLine}`
    );

    const memoryAutoMode = normalizeMemorySettings(config?.memorySettings).autoMode;
    const memoryModeLine =
      memoryAutoMode === "explicit_only"
        ? "Memory Auto-Extract Policy is EXPLICIT ONLY: save with memory_manage(action: 'save', trigger: 'explicit') whenever the user explicitly asks or confirms to remember/save/update a rule, preference, or fact (even in casual phrasing or follow-up confirmations like '存全局'); NEVER auto-save unprompted chatter."
        : "Save explicit requests immediately with trigger: 'explicit'; use trigger: 'auto' only for clear, durable cross-session preferences/rules.";

    sections.push(
      renderPromptTemplate("memory-and-skills.md", {
        addedLine,
        memoryModeLine,
      })
    );
    const workflowIndex = listBuiltinSkillMetadata()
      .map(skill => `${skill.selector} — ${skill.description}`)
      .join("\n");
    sections.push(
      `Read matching workflows with custom_skill_manage(action: "get", skill: "<selector>"):\n${workflowIndex}`
    );

    sections.push(renderPromptSection("system/capabilities-vault.md", "vault_guidance"));

    if (config.mobileMcpActive && hostExecutionMode !== "off") {
      sections.push(renderPromptSection("system/capabilities-mcp.md", "mobile_mcp_active"));
    }

    const activeMcpProfiles = Array.isArray(config.activeMcpProfiles)
      ? config.activeMcpProfiles
      : [];
    if (activeMcpProfiles.length > 0 && hostExecutionMode !== "off") {
      const activeMcpServersSection = buildActiveMcpServersPromptSection(activeMcpProfiles);
      if (activeMcpServersSection) {
        sections.push(
          renderPromptSection("system/capabilities-mcp.md", "custom_mcp_active", {
            activeMcpServersSection,
          })
        );
      }
    }
  }

  const smartRoutingLine = config.smartRouterActive
    ? "\n" + renderPromptSection("system/capabilities-routing.md", "smart_routing_active")
    : "";

  if (config.enableBotTools) {
    if (smartRoutingLine) sections.push(smartRoutingLine.trim());
  } else {
    // Standalone callers have browser tools but no workflow reader.
    sections.push(renderPromptTemplate("web-grounding.md", { width, height, smartRoutingLine }));
  }

  sections.push(renderPromptTemplate("safety-and-style.md"));

  // Dynamic per-session/per-user state goes at the tail so static instruction prefixes remain cacheable across turns.
  if (config.enableBotTools) {
    const mailAccounts = Array.isArray(config.mailAccounts) ? config.mailAccounts : [];
    if (mailAccounts.length > 0) {
      const acctLines = mailAccounts
        .map(
          (m: any) =>
            `- ${m.isDefault ? "[default] " : ""}\`${m.email}\` (${m.label || m.provider}, ID: \`${m.id || m.provider}\`) [${m.inboundProtocol} + SMTP connected]`
        )
        .join("\n");
      sections.push(
        renderPromptSection("system/capabilities-mail.md", "connected_mail_accounts", {
          count: mailAccounts.length,
          acctLines,
        })
      );
    }

    const vaultItems = Array.isArray(config.vaultItems) ? config.vaultItems : [];
    if (vaultItems.length > 0) {
      const vaultLines = formatBoundedVaultLines(vaultItems);
      if (vaultLines) {
        sections.push(
          renderPromptSection("system/capabilities-vault.md", "saved_vault_items", {
            vaultLines,
          })
        );
      }
    }
  }

  const rawCustomSkills = config.enableBotTools && Array.isArray(config.customSkills) ? config.customSkills : [];
  const currentBotId = typeof botIdentity?.id === "string" ? botIdentity.id.trim() : "";
  const enabledCustomSkills = rawCustomSkills.filter((s: any) => {
    if (!s || s.enabled === false || !s.id || !s.name) return false;
    const scope = typeof s.scope === "string" ? s.scope.trim() : "global";
    if (!scope || scope === "global") return true;
    return Boolean(currentBotId && scope === currentBotId);
  });
  if (enabledCustomSkills.length > 0) {
    const skillIndexLines = enabledCustomSkills
      .map((s: any) => {
        const triggerTag =
          Array.isArray(s.triggers) && s.triggers.length > 0
            ? ` (triggers: ${s.triggers.slice(0, 4).join(", ")})`
            : "";
        const scriptTag =
          Array.isArray(s.scripts) && s.scripts.length > 0
            ? ` [${s.scripts.length} script(s)]`
            : "";
        return `- \`${s.id}\` (**${s.name}**)${scriptTag}: ${s.description || ""}${triggerTag}`;
      })
      .join("\n");
    sections.push(
      `Shared Custom Workflow Skills (Progressive Disclosure Index):\n${skillIndexLines}`
    );
  }

  const rawPromptStoreSkills = config.enableBotTools && Array.isArray(config.promptStoreSkills) ? config.promptStoreSkills : [];
  const enabledPromptStoreSkills = rawPromptStoreSkills.filter(
    (s: any) => s && s.id && s.name
  );
  if (enabledPromptStoreSkills.length > 0) {
    const promptStoreLines = enabledPromptStoreSkills
      .map((s: any) => {
        const triggerTag =
          Array.isArray(s.triggers) && s.triggers.length > 0
            ? ` (triggers: ${s.triggers.slice(0, 4).join(", ")})`
            : "";
        return `- \`${s.id}\` (**${s.name}**): ${s.description || ""}${triggerTag}`;
      })
      .join("\n");
    sections.push(
      `Official Store Workflow Skills (Progressive Disclosure Index):\n${promptStoreLines}`
    );
  }

  const rawMemories = Array.isArray(config.globalMemories)
    ? config.globalMemories
    : Array.isArray(config.privateSkills)
      ? config.privateSkills
      : [];
  const enabledMemories = rawMemories.filter(
    (m: any) => m && m.enabled !== false && (m.instruction || m.content || m.desc)
  );
  if (enabledMemories.length > 0) {
    const memoryLines = formatBoundedMemoryLines(enabledMemories);
    if (memoryLines) {
      sections.push(`Global Memory ("全局记忆"):\n${memoryLines}`);
    }
  }

  const botMemories = Array.isArray(botIdentity?.memories)
    ? botIdentity.memories.filter(
        (m: any) => m && m.enabled !== false && (m.instruction || m.content || m.desc)
      )
    : [];
  if (botMemories.length > 0) {
    const botMemoryLines = formatBoundedMemoryLines(botMemories);
    if (botMemoryLines) {
      sections.push(
        `Your Dedicated Bot Memory (${botName} — Managed by you, shown under "专属记忆"):\n${botMemoryLines}`
      );
    }
  }

  const operatorRules = readOperatorRules(config.dataDir, botIdentity?.id);
  if (operatorRules) sections.push(operatorRules);

  return sections.join("\n\n");
}
