import fs from "node:fs";
import path from "node:path";
import { load, FAILSAFE_SCHEMA } from "js-yaml";
import { formatSkillDocument, skillPackageName, targetSkillPackageName, type SkillFrontmatter } from "../shared/agent-skill-format.js";

const SAFE_SLUG_RE = /^[a-z0-9\u4e00-\u9fa5][a-z0-9\u4e00-\u9fa5_-]{0,63}$/i;
export const SAFE_SCRIPT_NAME_RE =
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.(py|mjs|js|sh|ts)$/i;
const MAX_SCRIPT_BYTES = 128 * 1024;

export interface CustomSkillScriptMeta {
  name: string;
  path: string;
  sizeBytes: number;
}

export interface CustomSkill {
  id: string;
  name: string;
  icon: string;
  description: string;
  instructions: string;
  enabled: boolean;
  scope?: string;
  triggers?: string[];
  scripts?: CustomSkillScriptMeta[];
  isPackage?: boolean;
  createdBy: "bot" | "user";
  createdByBotId: string;
  createdByBotName: string;
  createdAt: string;
  updatedAt: string;
  filePath?: string;
  packageFields?: Pick<SkillFrontmatter, "license" | "compatibility" | "allowed-tools" | "metadata">;
}

function writeTextAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmpFile, String(content || ""), "utf-8");
  fs.renameSync(tmpFile, filePath);
}

/**
 * Normalizes a human skill name or slug into a safe filename slug without
 * path separators or traversal sequences.
 */
export function normalizeCustomSkillSlug(raw = "", fallback = "custom-skill"): string {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[\/\\?%*:|"<>.\s]+/g, "-")
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gi, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 64);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  return cleaned;
}

export function isValidCustomSkillId(id: unknown = ""): boolean {
  const s = String(id || "").trim();
  return Boolean(s) && SAFE_SLUG_RE.test(s) && !s.includes("..");
}

export function isValidCustomSkillScriptName(name: unknown = ""): boolean {
  const s = String(name || "").trim();
  return (
    Boolean(s) &&
    SAFE_SCRIPT_NAME_RE.test(s) &&
    !s.includes("..") &&
    !s.includes("/") &&
    !s.includes("\\")
  );
}

function normalizeTriggers(raw: unknown): string[] {
  let list: string[] = [];
  if (Array.isArray(raw)) {
    list = raw.map((x) => String(x || "").trim());
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          list = parsed.map((x) => String(x || "").trim());
        }
      } catch {
        list = trimmed.slice(1, -1).split(/[,，]/).map((x) => x.trim());
      }
    } else if (trimmed) {
      list = trimmed.split(/[,，]/).map((x) => x.trim());
    }
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const clean = item.slice(0, 48);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(clean);
    if (unique.length >= 12) break;
  }
  return unique;
}

function normalizeScope(raw: unknown): string {
  const s = String(raw || "").trim();
  if (!s || s.toLowerCase() === "global") return "global";
  return s.slice(0, 80);
}

function parseSkillHeader(raw: string, legacyLayout: boolean): Record<string, unknown> {
  try {
    const fields = load(raw, { schema: FAILSAFE_SCHEMA });
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("Invalid skill frontmatter");
    return fields as Record<string, unknown>;
  } catch (err) {
    // Early TwinkleBot files accepted unquoted colons, e.g. "description: flow: details".
    // Keep the permissive line reader only for files identified by their legacy id.
    if (!legacyLayout && !/^id:\s*\S/m.test(raw)) throw err;
    return Object.fromEntries(raw.split("\n").flatMap(line => {
      const entry = /^([a-zA-Z0-9_]+)\s*:\s*(.*)$/.exec(line);
      if (!entry) return [];
      let value = entry[2].trim();
      try { value = JSON.parse(value); } catch { value = value.replace(/^'(.*)'$/, "$1").replace(/''/g, "'"); }
      return [[entry[1], value]];
    }));
  }
}

/** Read both portable Agent Skills and existing TwinkleBot frontmatter. */
export function parseCustomSkillMarkdown(rawText = "", fallbackId = "", legacyLayout = false): CustomSkill {
  const text = String(rawText || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const match = text.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/);
  if (!match && !legacyLayout) throw new Error("Missing SKILL.md YAML frontmatter");
  const header = match ? parseSkillHeader(match[1], legacyLayout) : {};
  const metadata = Object.fromEntries(Object.entries(header.metadata ?? {}).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  const meta: Record<string, unknown> = { ...header };
  for (const key of ["name", "icon", "enabled", "scope", "triggers", "createdBy", "createdByBotId", "createdByBotName", "createdAt", "updatedAt"]) {
    if (Object.hasOwn(metadata, `twinklebot-${key}`)) meta[key] = metadata[`twinklebot-${key}`];
  }
  const body = (match ? match[2] : text).trim();
  const id = fallbackId || String(header.id || header.name || "");
  if (match && !legacyLayout && !Object.hasOwn(header, "id")) {
    if (typeof header.name !== "string" || skillPackageName(header.name) !== header.name ||
        (fallbackId && header.name !== fallbackId) || typeof header.description !== "string" ||
        !header.description.trim() || header.description.length > 1024) {
      throw new Error("Invalid Agent Skills package name or description");
    }
    if (header.metadata !== undefined && (!header.metadata || typeof header.metadata !== "object" ||
        Array.isArray(header.metadata) || Object.values(header.metadata).some(v => typeof v !== "string"))) {
      throw new Error("Agent Skills metadata requires string keys and values");
    }
    for (const key of ["license", "compatibility", "allowed-tools"]) {
      if (header[key] !== undefined && (typeof header[key] !== "string" || !header[key].trim())) {
        throw new Error(`Invalid Agent Skills ${key}`);
      }
    }
    if (typeof header.compatibility === "string" && header.compatibility.length > 500) {
      throw new Error("Agent Skills compatibility exceeds 500 characters");
    }
  }
  const packageFields: CustomSkill["packageFields"] = { metadata };
  for (const key of ["license", "compatibility", "allowed-tools"] as const) {
    if (typeof header[key] === "string") packageFields[key] = header[key];
  }
  const scope = normalizeScope(meta.scope);
  const triggers = normalizeTriggers(meta.triggers);

  return {
    id,
    packageFields,
    name: String(meta.name || id).trim().slice(0, 64) || id,
    icon: String(meta.icon || "🧩").trim().slice(0, 8) || "🧩",
    description: String(meta.description || "").trim().slice(0, 1024),
    instructions: body,
    enabled: meta.enabled !== false && meta.enabled !== "false",
    ...(scope !== "global" ? { scope } : { scope: "global" }),
    ...(triggers.length > 0 ? { triggers } : {}),
    createdBy: meta.createdBy === "bot" ? "bot" : "user",
    createdByBotId: String(meta.createdByBotId || "").trim(),
    createdByBotName: String(meta.createdByBotName || "").trim(),
    createdAt: String(meta.createdAt || "").trim(),
    updatedAt: String(meta.updatedAt || "").trim(),
  };
}

/**
 * Serializes a custom skill object to standard SKILL.md text (YAML frontmatter + Markdown body).
 */
export function serializeCustomSkillMarkdown(skill: Partial<CustomSkill> = {}): string {
  const id = skill.id || skillPackageName(skill.name || "");
  const name = String(skill.name || id).trim().slice(0, 64) || id;
  const icon = String(skill.icon || "🧩").trim().slice(0, 8) || "🧩";
  const description = String(skill.description || "").trim().slice(0, 1024);
  const instructions = String(skill.instructions || "").replace(/\r\n/g, "\n").trim();
  const enabled = skill.enabled !== false;
  const scope = normalizeScope(skill.scope);
  const triggers = normalizeTriggers(skill.triggers);
  const createdBy = skill.createdBy === "bot" ? "bot" : "user";
  const createdByBotId = String(skill.createdByBotId || "").trim();
  const createdByBotName = String(skill.createdByBotName || "").trim();
  const createdAt = String(skill.createdAt || new Date().toISOString());
  const updatedAt = String(skill.updatedAt || createdAt);

  const metadata: Record<string, string> = { ...skill.packageFields?.metadata };
  for (const [key, value] of Object.entries({
    name, icon, enabled: String(enabled), createdBy, createdByBotId, createdByBotName, createdAt, updatedAt,
    scope: scope !== "global" ? scope : "", triggers: triggers.length ? JSON.stringify(triggers) : "",
  })) {
    if (value) metadata[`twinklebot-${key}`] = value;
    else delete metadata[`twinklebot-${key}`];
  }
  return formatSkillDocument({ ...skill.packageFields, name: id, description, metadata }, instructions);
}

/** Old cores only see top-level enabled/scope. Preserve their restrictions on
 * managed storage; portable serialization above always uses the standard keys. */
function managedSkillMarkdown(skill: CustomSkill): string {
  const guards: string[] = [];
  if (skill.scope && skill.scope !== "global") guards.push(`scope: ${JSON.stringify(skill.scope)}`);
  if (!skill.enabled) guards.push("enabled: false");
  if (skill.id !== skillPackageName(skill.id)) guards.push(`id: ${JSON.stringify(skill.id)}`);
  return serializeCustomSkillMarkdown(skill).replace(/^---\n/, ["---", ...guards, ""].join("\n"));
}

function findMatchingSkill(skills: CustomSkill[], selector: unknown): CustomSkill | null {
  const needle = String(selector || "").trim().toLowerCase();
  if (!needle) return null;
  const byId = skills.find((s) => s.id.toLowerCase() === needle);
  if (byId) return byId;
  const byName = skills.find((s) => s.name.trim().toLowerCase() === needle);
  if (byName) return byName;
  const matches = skills.filter(
    (s) =>
      s.id.toLowerCase().includes(needle) ||
      s.name.toLowerCase().includes(needle) ||
      s.description.toLowerCase().includes(needle)
  );
  return matches.length === 1 ? matches[0] : matches[0] || null;
}

/**
 * Creates a file-backed custom skills repository stored under:
 * - `custom-skills/<slug>.md` (plain skill)
 * - `custom-skills/<slug>/SKILL.md` + `scripts/<name>` (skill package with scripts)
 */
export function createCustomSkillsRepo(
  customSkillsDir: string,
  { getIsoNow = () => new Date().toISOString() }: { getIsoNow?: () => string } = {}
) {
  const rootDir = path.resolve(customSkillsDir);

  function rejectSymlink(target: string): string {
    const relative = path.relative(rootDir, target);
    let cursor = rootDir;
    for (const component of ["", ...relative.split(path.sep)]) {
      cursor = path.join(cursor, component);
      if (fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error("技能路径不支持符号链接");
      }
    }
    return target;
  }

  function assertValidId(id: string): void {
    if (!isValidCustomSkillId(id)) {
      throw new Error("无效的自定义技能标识（id）");
    }
  }

  function skillFilePath(id: string): string {
    assertValidId(id);
    const target = path.resolve(rootDir, `${id}.md`);
    if (!target.startsWith(rootDir + path.sep)) {
      throw new Error("非法的技能文件路径");
    }
    return rejectSymlink(target);
  }

  function packageDirPath(id: string): string {
    assertValidId(id);
    const target = path.resolve(rootDir, id);
    if (!target.startsWith(rootDir + path.sep)) {
      throw new Error("非法的技能目录路径");
    }
    return rejectSymlink(target);
  }

  function packageSkillFilePath(id: string): string {
    return rejectSymlink(path.join(packageDirPath(id), "SKILL.md"));
  }

  function packageScriptsDir(id: string): string {
    return rejectSymlink(path.join(packageDirPath(id), "scripts"));
  }

  function packageScriptPath(id: string, scriptName: string): string {
    const cleanName = String(scriptName || "").trim();
    if (!isValidCustomSkillScriptName(cleanName)) {
      throw new Error(
        "无效的脚本文件名（仅允许字母/数字开头，扩展名为 .py/.mjs/.js/.sh/.ts，且不允许路径符号）"
      );
    }
    const scriptsDir = packageScriptsDir(id);
    const target = path.resolve(scriptsDir, cleanName);
    if (!target.startsWith(scriptsDir + path.sep)) {
      throw new Error("非法的技能脚本路径");
    }
    return rejectSymlink(target);
  }

  function scanPackageScripts(id: string): CustomSkillScriptMeta[] {
    const dir = packageScriptsDir(id);
    if (!fs.existsSync(dir)) return [];
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const scripts: CustomSkillScriptMeta[] = [];
      for (const ent of entries) {
        if (!ent.isFile() || !isValidCustomSkillScriptName(ent.name)) continue;
        const fullPath = path.join(dir, ent.name);
        const st = fs.statSync(fullPath);
        scripts.push({
          name: ent.name,
          path: fullPath,
          sizeBytes: st.size,
        });
      }
      scripts.sort((a, b) => a.name.localeCompare(b.name));
      return scripts;
    } catch {
      return [];
    }
  }

  function readSkillEntry(slug: string, isPkg: boolean): CustomSkill | null {
    try {
      const filePath = isPkg ? packageSkillFilePath(slug) : skillFilePath(slug);
      if (!fs.lstatSync(filePath, { throwIfNoEntry: false })?.isFile()) return null;
      const raw = fs.readFileSync(filePath, "utf-8");
      const parsed = parseCustomSkillMarkdown(raw, slug, !isPkg);
      const stat = fs.statSync(filePath);
      if (!parsed.createdAt) parsed.createdAt = stat.mtime.toISOString();
      if (!parsed.updatedAt) parsed.updatedAt = stat.mtime.toISOString();
      parsed.filePath = isPkg
        ? `custom-skills/${slug}/SKILL.md`
        : `custom-skills/${slug}.md`;
      parsed.isPackage = isPkg;
      if (isPkg) {
        const scripts = scanPackageScripts(slug);
        if (scripts.length > 0) {
          parsed.scripts = scripts;
        }
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function listCustomSkills({
    query = "",
    enabledOnly = false,
    botId = "",
  }: { query?: string; enabledOnly?: boolean; botId?: string } = {}): CustomSkill[] {
    if (!fs.existsSync(rootDir)) return [];
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    const byId = new Map<string, CustomSkill>();

    // Scan directory packages first (canonical when both exist), then single .md files
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const slug = ent.name;
      if (!isValidCustomSkillId(slug)) continue;
      const parsed = readSkillEntry(slug, true);
      if (parsed) byId.set(parsed.id, parsed);
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
      const slug = ent.name.slice(0, -3);
      if (!isValidCustomSkillId(slug)) continue;
      if (byId.has(slug)) continue;
      const parsed = readSkillEntry(slug, false);
      if (parsed && !byId.has(parsed.id)) byId.set(parsed.id, parsed);
    }

    const list = Array.from(byId.values());
    list.sort(
      (a, b) => (Date.parse(b.updatedAt || "0") || 0) - (Date.parse(a.updatedAt || "0") || 0)
    );

    let filtered = enabledOnly ? list.filter((s) => s.enabled !== false) : list;
    const scopeBotId = String(botId || "").trim();
    if (scopeBotId) {
      filtered = filtered.filter(
        (s) => !s.scope || s.scope === "global" || s.scope === scopeBotId
      );
    }
    const q = String(query || "").trim().toLowerCase();
    if (q) {
      filtered = filtered.filter((s) =>
        `${s.id} ${s.name} ${s.description} ${s.instructions} ${(s.triggers || []).join(" ")} ${s.createdByBotName || ""}`
          .toLowerCase()
          .includes(q)
      );
    }
    return filtered;
  }

  function getCustomSkill(selector: unknown): CustomSkill | null {
    const all = listCustomSkills();
    return findMatchingSkill(all, selector);
  }

  function saveCustomSkill(input: Record<string, any> = {}): CustomSkill & { updated: boolean } {
    const all = listCustomSkills();
    const existing = input.id && input.mode !== "create"
      ? all.find((s) => s.id === input.id)
      : null;
    const isUpdate = Boolean(existing);

    const name = String(
      input.name !== undefined ? input.name : existing?.name || ""
    )
      .trim()
      .slice(0, 64);
    const description = String(
      input.description !== undefined
        ? input.description
        : input.desc !== undefined
          ? input.desc
          : existing?.description || ""
    )
      .trim()
      .slice(0, 1024);
    const instructions = String(
      input.instructions !== undefined
        ? input.instructions
        : input.content !== undefined
          ? input.content
          : existing?.instructions || ""
    ).trim();

    if (!name) throw new Error("请填写技能名称（name）");
    if (!description) throw new Error("请填写技能触发场景或简介（description）");
    if (!instructions) throw new Error("请填写技能操作步骤正文（instructions）");

    const occupied = (id: string) => Boolean(
      all.some(skill => skill.id === id) ||
      fs.lstatSync(path.join(rootDir, id), { throwIfNoEntry: false }) ||
      fs.lstatSync(path.join(rootDir, id + ".md"), { throwIfNoEntry: false })
    );
    const requested = String(input.newId ?? (existing ? "" : input.slug || input.id || "")).trim();
    if (/[\/\\]|\.\./.test(requested)) throw new Error("非法的技能标识，不允许包含路径符号");
    const targetId = targetSkillPackageName(name, requested, existing?.id, occupied);
    if (targetId !== existing?.id && occupied(targetId)) throw new Error(`技能标识「${targetId}」已存在`);
    if (input.mode === "update" && !existing) throw new Error("未找到待修改的技能");

    const scope =
      input.scope !== undefined
        ? normalizeScope(input.scope)
        : normalizeScope(existing?.scope);
    const triggers =
      input.triggers !== undefined
        ? normalizeTriggers(input.triggers)
        : existing?.triggers || [];

    const nowIso = getIsoNow();
    const nextSkill: CustomSkill = {
      id: targetId,
      packageFields: existing?.packageFields,
      name,
      icon:
        String(input.icon !== undefined ? input.icon : existing?.icon || "🧩")
          .trim()
          .slice(0, 8) || "🧩",
      description,
      instructions,
      enabled:
        input.enabled !== undefined
          ? Boolean(input.enabled)
          : existing
            ? existing.enabled !== false
            : true,
      scope,
      ...(triggers.length > 0 ? { triggers } : {}),
      createdBy: existing?.createdBy || (input.createdBy === "bot" ? "bot" : "user"),
      createdByBotId: existing?.createdByBotId || String(input.createdByBotId || "").trim(),
      createdByBotName: existing?.createdByBotName || String(input.createdByBotName || "").trim(),
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
    };

    // Preserve a legacy id until the owner explicitly renames it to a portable slug.
    if (existing && targetId !== skillPackageName(targetId)) {
      const legacyPath = existing.isPackage ? packageSkillFilePath(targetId) : skillFilePath(targetId);
      writeTextAtomic(legacyPath, managedSkillMarkdown(nextSkill));
      return { ...existing, ...nextSkill, updated: true };
    }

    // Keep legacy flat consumers working for plain skills. The flat file links to
    // the package's inode and is retired once a helper script is attached.
    const keepFlat = !existing || (isUpdate && fs.existsSync(skillFilePath(existing.id)));
    const oldId = isUpdate && existing ? existing.id : targetId;
    const targetDir = packageDirPath(targetId);
    if (isUpdate && existing?.isPackage && oldId !== targetId) {
      fs.renameSync(packageDirPath(oldId), targetDir);
    } else if (!existing?.isPackage) {
      fs.mkdirSync(rootDir, { recursive: true });
      fs.mkdirSync(targetDir);
    }
    const out = packageSkillFilePath(targetId);
    writeTextAtomic(out, managedSkillMarkdown(nextSkill));
    if (keepFlat) refreshFlatLink(targetId);
    if (oldId !== targetId) fs.rmSync(skillFilePath(oldId), { force: true });
    const scripts = scanPackageScripts(targetId);
    return { ...nextSkill, isPackage: true, ...(scripts.length ? { scripts } : {}),
      filePath: `custom-skills/${targetId}/SKILL.md`, updated: isUpdate };
  }

  function refreshFlatLink(id: string): void {
    const flat = skillFilePath(id);
    const temp = `${flat}.${process.pid}.link`;
    try {
      try {
        fs.linkSync(packageSkillFilePath(id), temp);
      } catch (error: any) {
        if (!["ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV"].includes(error?.code)) throw error;
        fs.copyFileSync(packageSkillFilePath(id), temp, fs.constants.COPYFILE_EXCL);
      }
      fs.renameSync(temp, flat);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  function toggleCustomSkill(selector: unknown, enabled?: boolean): CustomSkill {
    const existing = getCustomSkill(selector);
    if (!existing) {
      throw new Error(`未找到自定义技能「${String(selector)}」`);
    }
    const nextEnabled =
      enabled !== undefined ? Boolean(enabled) : !(existing.enabled !== false);
    const updated: CustomSkill = {
      ...existing,
      enabled: nextEnabled,
      updatedAt: getIsoNow(),
    };
    const isPkg = Boolean(existing.isPackage);
    const targetPath = isPkg
      ? packageSkillFilePath(existing.id)
      : skillFilePath(existing.id);
    writeTextAtomic(targetPath, managedSkillMarkdown(updated));
    if (isPkg && fs.existsSync(skillFilePath(existing.id))) refreshFlatLink(existing.id);
    return {
      ...updated,
      isPackage: isPkg,
      filePath: isPkg
        ? `custom-skills/${existing.id}/SKILL.md`
        : `custom-skills/${existing.id}.md`,
    };
  }

  function deleteCustomSkill(selector: unknown): CustomSkill | null {
    const existing = getCustomSkill(selector);
    if (!existing) return null;
    if (existing.isPackage) {
      const pkgDir = packageDirPath(existing.id);
      if (fs.existsSync(pkgDir)) {
        fs.rmSync(pkgDir, { recursive: true, force: true });
      }
    }
    const targetPath = skillFilePath(existing.id);
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
    return existing;
  }

  function saveCustomSkillScript(
    selector: unknown,
    scriptName: unknown,
    content: unknown
  ): { skill: CustomSkill; script: CustomSkillScriptMeta } {
    const existing = getCustomSkill(selector);
    if (!existing) {
      throw new Error(`未找到自定义技能「${String(selector)}」`);
    }
    const cleanName = String(scriptName || "").trim();
    const targetPath = packageScriptPath(existing.id, cleanName);
    if (typeof content !== "string" || !content.trim()) {
      throw new Error("脚本内容（script_content）不能为空");
    }
    const byteLen = Buffer.byteLength(content, "utf-8");
    if (byteLen > MAX_SCRIPT_BYTES) {
      throw new Error(`脚本体积超过上限（最大 ${MAX_SCRIPT_BYTES} 字节）`);
    }

    // Promote plain <id>.md skill to directory package <id>/SKILL.md + scripts/
    if (!existing.isPackage) {
      const nowIso = getIsoNow();
      const promoted: CustomSkill = {
        ...existing,
        updatedAt: nowIso,
      };
      writeTextAtomic(
        packageSkillFilePath(existing.id),
        managedSkillMarkdown(promoted)
      );
      const legacyFile = skillFilePath(existing.id);
      if (fs.existsSync(legacyFile)) {
        fs.unlinkSync(legacyFile);
      }
    }

    writeTextAtomic(targetPath, content);
    fs.rmSync(skillFilePath(existing.id), { force: true });
    const st = fs.statSync(targetPath);
    const updatedSkill = getCustomSkill(existing.id)!;
    return {
      skill: updatedSkill,
      script: {
        name: cleanName,
        path: targetPath,
        sizeBytes: st.size,
      },
    };
  }

  function readCustomSkillScript(
    selector: unknown,
    scriptName: unknown
  ): { skillId: string; name: string; path: string; content: string; sizeBytes: number } {
    const existing = getCustomSkill(selector);
    if (!existing) {
      throw new Error(`未找到自定义技能「${String(selector)}」`);
    }
    const cleanName = String(scriptName || "").trim();
    const targetPath = packageScriptPath(existing.id, cleanName);
    if (!fs.existsSync(targetPath)) {
      throw new Error(`技能「${existing.id}」中不存在脚本「${cleanName}」`);
    }
    const content = fs.readFileSync(targetPath, "utf-8");
    const st = fs.statSync(targetPath);
    return {
      skillId: existing.id,
      name: cleanName,
      path: targetPath,
      content,
      sizeBytes: st.size,
    };
  }

  function readCustomSkillResource(id: string, relative: string): string {
    const parts = relative.split("/");
    if (!["references", "assets"].includes(parts[0]) || parts.length < 2 ||
        parts.some((s) => !s || s === "." || s === ".." || /[\\:\x00-\x1f]/.test(s))) {
      throw new Error("资源路径必须位于技能的 references/ 或 assets/ 内");
    }
    const target = rejectSymlink(path.join(packageDirPath(id), ...parts));
    const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size > MAX_SCRIPT_BYTES) throw new Error("仅支持 128 KiB 以内的普通文本文件");
      const buffer = Buffer.alloc(st.size);
      const count = fs.readSync(fd, buffer);
      const bytes = buffer.subarray(0, count);
      if (bytes.includes(0)) throw new Error("仅支持 UTF-8 文本资源");
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } finally {
      fs.closeSync(fd);
    }
  }

  function deleteCustomSkillScript(
    selector: unknown,
    scriptName: unknown
  ): { deleted: boolean; skill: CustomSkill } {
    const existing = getCustomSkill(selector);
    if (!existing) {
      throw new Error(`未找到自定义技能「${String(selector)}」`);
    }
    const cleanName = String(scriptName || "").trim();
    const targetPath = packageScriptPath(existing.id, cleanName);
    let deleted = false;
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
      deleted = true;
    }
    const updatedSkill = getCustomSkill(existing.id)!;
    return { deleted, skill: updatedSkill };
  }

  return {
    listCustomSkills,
    getCustomSkill,
    saveCustomSkill,
    toggleCustomSkill,
    deleteCustomSkill,
    saveCustomSkillScript,
    readCustomSkillScript,
    readCustomSkillResource,
    deleteCustomSkillScript,
  };
}
