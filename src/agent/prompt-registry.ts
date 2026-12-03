import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export type PromptEntryKind = "system" | "auxiliary" | "knowledge" | "store-skill";

export interface PromptManifestEntry {
  path: string;
  sha256: string;
  kind: PromptEntryKind;
}

export interface PromptManifest {
  schemaVersion: number;
  minCoreVersion: string;
  promptBuild: string;
  entries: PromptManifestEntry[];
}

export interface PromptDocument {
  id: string;
  vars: string[];
  sections: Record<string, string>;
  raw: string;
  hasFrontmatter: boolean;
  hasVarsField: boolean;
  frontmatter: Record<string, unknown>;
}

export interface PromptPreflightResult {
  ok: boolean;
  errors: string[];
  promptCount: number;
  manifest?: PromptManifest;
}

export interface OfficialPromptStoreSkill {
  id: string;
  name: string;
  nameEn?: string;
  icon?: string;
  category: string;
  description: string;
  descriptionEn?: string;
  triggers: string[];
  promptFile: string;
  minCoreVersion?: string;
  instructions?: string;
}

export type PromptTemplateVars = Record<string, string | number | boolean | undefined>;

type TemplateNode =
  | { type: "text"; value: string }
  | { type: "var"; name: string }
  | { type: "if"; flag: string; thenNodes: TemplateNode[]; elseNodes: TemplateNode[] };

const VALID_ENTRY_KINDS = new Set<string>(["system", "auxiliary", "knowledge", "store-skill"]);
const REQUIRED_BASELINE_FILES = [
  "safety-and-style.md",
  "dual-computer.md",
  "app-capabilities.md",
  "memory-and-skills.md",
  "web-grounding.md",
];

let activeOtaRoot: string | null = null;
const documentCache = new Map<string, PromptDocument>();
const parsedAstCache = new Map<string, TemplateNode[]>();
let storeSkillsCache: OfficialPromptStoreSkill[] | null = null;
const reloadListeners = new Set<() => void>();

export function registerPromptReloadListener(fn: () => void): () => void {
  reloadListeners.add(fn);
  return () => {
    reloadListeners.delete(fn);
  };
}

export function reloadPromptRegistry(otaRoot?: string | null): void {
  if (otaRoot !== undefined) {
    activeOtaRoot = otaRoot ? path.resolve(otaRoot) : null;
  }
  documentCache.clear();
  parsedAstCache.clear();
  storeSkillsCache = null;
  for (const listener of reloadListeners) {
    try {
      listener();
    } catch {
      // Reload listeners must not break registry reload.
    }
  }
}

export function getActiveOtaPromptsRoot(): string | null {
  return activeOtaRoot;
}

function getPromptsRootCandidates(includeActiveOta = true): string[] {
  const candidates: string[] = [];
  if (includeActiveOta && activeOtaRoot) {
    candidates.push(activeOtaRoot);
  }
  candidates.push(
    path.join(MODULE_DIR, "prompts"),
    path.resolve(MODULE_DIR, "..", "..", "..", "src", "agent", "prompts"),
    path.resolve(process.cwd(), "src", "agent", "prompts")
  );
  return candidates;
}

export function getBuiltInPromptsRoot(): string {
  const candidates = getPromptsRootCandidates(false);
  for (const candidate of candidates) {
    try {
      const st = fs.lstatSync(candidate);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        return candidate;
      }
    } catch {
      // Try next candidate.
    }
  }
  throw new Error(`Built-in prompts root directory not found (checked ${candidates.join(", ")})`);
}

export function getEffectivePromptsRoot(): string {
  const candidates = getPromptsRootCandidates(true);
  for (const candidate of candidates) {
    try {
      const st = fs.lstatSync(candidate);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        return candidate;
      }
    } catch {
      // Try next candidate.
    }
  }
  throw new Error(`Prompts root directory not found (checked ${candidates.join(", ")})`);
}

function assertSafeRelativePromptPath(relPath: string): string {
  const raw = String(relPath || "").trim();
  if (!raw) {
    throw new Error("Prompt relative path must not be empty");
  }
  if (raw.includes("\0") || raw.includes("\\")) {
    throw new Error(`Unsafe prompt path: ${relPath}`);
  }
  if (path.posix.isAbsolute(raw) || path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) {
    throw new Error(`Prompt path must be relative: ${relPath}`);
  }
  const normalized = path.posix.normalize(raw);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    throw new Error(`Prompt path escapes root: ${relPath}`);
  }
  return normalized;
}

function assertNoSymlinksAndContained(
  resolvedRoot: string,
  resolvedTarget: string,
  relLabel: string
): void {
  let rootLstat: fs.Stats;
  try {
    rootLstat = fs.lstatSync(resolvedRoot);
  } catch (err: any) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
  if (rootLstat.isSymbolicLink()) {
    throw new Error(`Prompt root directory must not be a symlink: ${resolvedRoot}`);
  }

  const relFromRoot = path.relative(resolvedRoot, resolvedTarget);
  if (
    !relFromRoot ||
    relFromRoot === ".." ||
    relFromRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromRoot)
  ) {
    throw new Error(`Prompt path escapes root: ${relLabel}`);
  }

  const segments = relFromRoot.split(path.sep).filter(Boolean);
  let cur = resolvedRoot;
  let targetExists = true;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        targetExists = false;
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink is not allowed in prompt path: ${relLabel}`);
    }
  }

  if (targetExists) {
    const realRoot = fs.realpathSync(resolvedRoot);
    const realTarget = fs.realpathSync(resolvedTarget);
    const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    if (!realTarget.startsWith(rootPrefix)) {
      throw new Error(`Prompt path escapes root via realpath: ${relLabel}`);
    }
  }
}

export function resolvePromptPathInRoot(rootDir: string, relPath: string): string {
  const safeRel = assertSafeRelativePromptPath(relPath);
  const resolvedRoot = path.resolve(rootDir);
  const resolvedFile = path.resolve(resolvedRoot, safeRel);
  const relative = path.relative(resolvedRoot, resolvedFile);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Prompt path escapes root: ${relPath}`);
  }
  assertNoSymlinksAndContained(resolvedRoot, resolvedFile, relPath);
  return resolvedFile;
}

function stripQuotes(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((item) => stripQuotes(item))
    .filter(Boolean);
}

function parseFrontmatterBlock(
  rawText: string,
  fallbackId: string
): {
  hasFrontmatter: boolean;
  hasVarsField: boolean;
  varsValidType: boolean;
  frontmatter: Record<string, unknown>;
  vars: string[];
  id: string;
  body: string;
} {
  const normalized = String(rawText || "").replace(/\r\n/g, "\n");
  const fmMatch = /^---\n([\s\S]*?)(?:\n|^)---\n?([\s\S]*)$/.exec(normalized);
  if (!fmMatch) {
    return {
      hasFrontmatter: false,
      hasVarsField: false,
      varsValidType: true,
      frontmatter: {},
      vars: [],
      id: fallbackId,
      body: normalized,
    };
  }

  const frontmatter: Record<string, unknown> = {};
  const lines = fmMatch[1].split("\n");
  let activeListKey: string | null = null;
  let activeList: string[] = [];

  const flushList = () => {
    if (activeListKey) {
      frontmatter[activeListKey] = activeList;
      activeListKey = null;
      activeList = [];
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (activeListKey && /^-\s*(.*)$/.test(trimmed)) {
      const itemMatch = /^-\s*(.*)$/.exec(trimmed);
      const itemVal = itemMatch ? stripQuotes(itemMatch[1]) : "";
      if (itemVal) activeList.push(itemVal);
      continue;
    }

    const kvMatch = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kvMatch) {
      flushList();
      continue;
    }

    flushList();
    const key = kvMatch[1];
    const rawVal = kvMatch[2].trim();

    if (!rawVal) {
      activeListKey = key;
      activeList = [];
      frontmatter[key] = [];
    } else if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      frontmatter[key] = parseInlineArray(rawVal);
    } else {
      frontmatter[key] = stripQuotes(rawVal);
    }
  }
  flushList();

  const hasVarsField = Object.prototype.hasOwnProperty.call(frontmatter, "vars");
  const rawVars = frontmatter.vars;
  const varsValidType = !hasVarsField || Array.isArray(rawVars);
  const vars = Array.isArray(rawVars)
    ? rawVars.map((v) => String(v).trim()).filter(Boolean)
    : [];
  const id = typeof frontmatter.id === "string" && frontmatter.id.trim()
    ? frontmatter.id.trim()
    : fallbackId;

  return {
    hasFrontmatter: true,
    hasVarsField,
    varsValidType,
    frontmatter,
    vars,
    id,
    body: fmMatch[2],
  };
}

function parseSectionsFromBody(body: string): Record<string, string> {
  const normalizedBody = String(body || "").replace(/\r\n/g, "\n");
  const markerRe = /<!--\s*section:\s*([a-zA-Z0-9_-]+)\s*-->/g;
  const matches: Array<{ name: string; index: number; end: number }> = [];

  let m: RegExpExecArray | null;
  while ((m = markerRe.exec(normalizedBody)) !== null) {
    matches.push({
      name: m[1],
      index: m.index,
      end: m.index + m[0].length,
    });
  }

  const sections = Object.create(null) as Record<string, string>;
  if (matches.length === 0) {
    sections.default = normalizedBody.replace(/^\n+/, "").trimEnd();
    return sections;
  }

  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].index : normalizedBody.length;
    const slice = normalizedBody.slice(cur.end, nextStart);
    sections[cur.name] = slice.replace(/^\n+/, "").trimEnd();
  }
  return sections;
}

export function parseTemplateAst(template: string): TemplateNode[] {
  const rootNodes: TemplateNode[] = [];
  const stack: Array<{
    flag: string;
    thenNodes: TemplateNode[];
    elseNodes: TemplateNode[];
    inElse: boolean;
  }> = [];

  const currentNodes = (): TemplateNode[] => {
    if (stack.length === 0) return rootNodes;
    const top = stack[stack.length - 1];
    return top.inElse ? top.elseNodes : top.thenNodes;
  };

  const tokenRe = /\{\{([^}]*)\}\}/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(template)) !== null) {
    if (match.index > lastIndex) {
      currentNodes().push({ type: "text", value: template.slice(lastIndex, match.index) });
    }
    lastIndex = tokenRe.lastIndex;

    const inner = match[1].trim();
    if (inner.startsWith("#if")) {
      const ifMatch = /^#if\s+([a-zA-Z0-9_]+)$/.exec(inner);
      if (!ifMatch) {
        throw new Error(`Invalid conditional directive: {{${match[1]}}}`);
      }
      stack.push({
        flag: ifMatch[1],
        thenNodes: [],
        elseNodes: [],
        inElse: false,
      });
    } else if (inner === "else") {
      if (stack.length === 0) {
        throw new Error("Stray {{else}} without matching {{#if}}");
      }
      const top = stack[stack.length - 1];
      if (top.inElse) {
        throw new Error(`Duplicate {{else}} in {{#if ${top.flag}}}`);
      }
      top.inElse = true;
    } else if (inner === "/if") {
      if (stack.length === 0) {
        throw new Error("Stray {{/if}} without matching {{#if}}");
      }
      const frame = stack.pop()!;
      currentNodes().push({
        type: "if",
        flag: frame.flag,
        thenNodes: frame.thenNodes,
        elseNodes: frame.elseNodes,
      });
    } else if (/^[a-zA-Z0-9_]+$/.test(inner)) {
      currentNodes().push({ type: "var", name: inner });
    } else {
      currentNodes().push({ type: "text", value: match[0] });
    }
  }

  if (lastIndex < template.length) {
    currentNodes().push({ type: "text", value: template.slice(lastIndex) });
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1];
    throw new Error(`Unclosed {{#if ${unclosed.flag}}}`);
  }

  return rootNodes;
}

function collectAstReferences(nodes: TemplateNode[], out = new Set<string>()): Set<string> {
  for (const node of nodes) {
    if (node.type === "var") {
      out.add(node.name);
    } else if (node.type === "if") {
      out.add(node.flag);
      collectAstReferences(node.thenNodes, out);
      collectAstReferences(node.elseNodes, out);
    }
  }
  return out;
}

function evaluateAst(nodes: TemplateNode[], vars: PromptTemplateVars): string {
  const out: string[] = [];
  for (const node of nodes) {
    if (node.type === "text") {
      out.push(node.value);
    } else if (node.type === "var") {
      const val = Object.hasOwn(vars, node.name) ? vars[node.name] : undefined;
      out.push(val === undefined || val === null ? "" : String(val));
    } else {
      const cond = Object.hasOwn(vars, node.flag) ? Boolean(vars[node.flag]) : false;
      out.push(evaluateAst(cond ? node.thenNodes : node.elseNodes, vars));
    }
  }
  return out.join("");
}

function parsePromptDocumentContent(
  rawText: string,
  relPath: string
): PromptDocument & { varsValidType: boolean } {
  const fallbackId = relPath.replace(/\.md$/i, "");
  const parsedFm = parseFrontmatterBlock(rawText, fallbackId);
  const sections = parseSectionsFromBody(parsedFm.body);
  const raw = String(rawText || "").replace(/\r\n/g, "\n").trimEnd();

  return {
    id: parsedFm.id,
    vars: parsedFm.vars,
    sections,
    raw,
    hasFrontmatter: parsedFm.hasFrontmatter,
    hasVarsField: parsedFm.hasVarsField,
    frontmatter: parsedFm.frontmatter,
    varsValidType: parsedFm.varsValidType,
  };
}

function validateDeclaredVarsOnDoc(doc: PromptDocument & { varsValidType?: boolean }, relPath: string): void {
  if (!doc.hasFrontmatter || !doc.hasVarsField) return;
  if (doc.varsValidType === false) {
    throw new Error(`Invalid frontmatter vars field in ${relPath}: expected list`);
  }
  const allowed = new Set(doc.vars);
  for (const [sectionName, sectionBody] of Object.entries(doc.sections)) {
    const ast = parseTemplateAst(sectionBody);
    const refs = collectAstReferences(ast);
    for (const ref of refs) {
      if (!allowed.has(ref)) {
        throw new Error(
          `Undeclared template variable "${ref}" in ${relPath} (section "${sectionName}")`
        );
      }
    }
  }
}

export function loadPromptDocument(relPath: string): PromptDocument {
  const safeRel = assertSafeRelativePromptPath(relPath);
  const root = getEffectivePromptsRoot();
  const cacheKey = `${root}::${safeRel}`;
  const cached = documentCache.get(cacheKey);
  if (cached) return cached;

  const fullPath = resolvePromptPathInRoot(root, safeRel);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(fullPath);
  } catch {
    throw new Error(`Prompt template not found: ${safeRel} (root: ${root})`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Symlink is not allowed in prompt path: ${safeRel}`);
  }
  if (!st.isFile()) {
    throw new Error(`Prompt template not found: ${safeRel} (root: ${root})`);
  }

  const rawText = fs.readFileSync(fullPath, "utf-8");
  const doc = parsePromptDocumentContent(rawText, safeRel);

  const isModularPrompt =
    safeRel.startsWith("system/") || safeRel.startsWith("auxiliary/");
  if (isModularPrompt) {
    if (!doc.hasFrontmatter) {
      throw new Error(`Modular prompt missing YAML frontmatter: ${safeRel}`);
    }
    if (
      typeof doc.frontmatter.id !== "string" ||
      !doc.frontmatter.id.trim() ||
      doc.id.length === 0
    ) {
      throw new Error(`Modular prompt missing frontmatter id: ${safeRel}`);
    }
    if (!doc.hasVarsField || !doc.varsValidType) {
      throw new Error(`Modular prompt missing or invalid frontmatter vars list: ${safeRel}`);
    }
  }

  validateDeclaredVarsOnDoc(doc, safeRel);

  const cleanDoc: PromptDocument = {
    id: doc.id,
    vars: doc.vars,
    sections: doc.sections,
    raw: doc.raw,
    hasFrontmatter: doc.hasFrontmatter,
    hasVarsField: doc.hasVarsField,
    frontmatter: doc.frontmatter,
  };
  documentCache.set(cacheKey, cleanDoc);
  return cleanDoc;
}

export function renderPromptSection(
  relPath: string,
  section?: string,
  vars: PromptTemplateVars = {}
): string {
  const safeRel = assertSafeRelativePromptPath(relPath);
  const doc = loadPromptDocument(safeRel);
  const sectionName = section || "default";
  if (!Object.hasOwn(doc.sections, sectionName)) {
    const available = Object.keys(doc.sections).join(", ");
    throw new Error(
      `Prompt section "${sectionName}" not found in ${safeRel} (available: ${available})`
    );
  }
  const template = doc.sections[sectionName];

  if (doc.hasFrontmatter && doc.hasVarsField) {
    const allowed = new Set(doc.vars);
    for (const key of Object.keys(vars || {})) {
      if (!allowed.has(key)) {
        throw new Error(
          `Unknown prompt variable "${key}" for ${safeRel} (allowed: ${doc.vars.join(", ")})`
        );
      }
    }
  }

  const astKey = `${doc.id}::${sectionName}::${template}`;
  let ast = parsedAstCache.get(astKey);
  if (!ast) {
    ast = parseTemplateAst(template);
    parsedAstCache.set(astKey, ast);
  }
  return evaluateAst(ast, vars || {});
}

function parseSemver(version: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(String(version || "").trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemverLocal(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function collectDiskMarkdownAndRejectSymlinks(
  rootDir: string,
  currentDir: string,
  diskMdFiles: Set<string>,
  errors: string[]
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch (err: any) {
    errors.push(`Failed to read prompt directory ${currentDir}: ${err?.message || String(err)}`);
    return;
  }
  for (const ent of entries) {
    const fullPath = path.join(currentDir, ent.name);
    const relOs = path.relative(rootDir, fullPath);
    const relPosix = relOs.split(path.sep).join("/");
    if (ent.isSymbolicLink()) {
      errors.push(`Symlink is not allowed in prompt directory: ${relPosix}`);
      continue;
    }
    if (ent.isDirectory()) {
      collectDiskMarkdownAndRejectSymlinks(rootDir, fullPath, diskMdFiles, errors);
    } else if (ent.isFile() && relPosix.endsWith(".md")) {
      diskMdFiles.add(relPosix);
    }
  }
}

export function preflightValidatePromptDir(
  dir: string,
  currentCoreVersion?: string
): PromptPreflightResult {
  const errors: string[] = [];
  const resolvedDir = path.resolve(dir);

  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(resolvedDir);
  } catch {
    return {
      ok: false,
      errors: [`Prompt directory does not exist: ${resolvedDir}`],
      promptCount: 0,
    };
  }
  if (dirStat.isSymbolicLink()) {
    return {
      ok: false,
      errors: [`Prompt directory must not be a symlink: ${resolvedDir}`],
      promptCount: 0,
    };
  }
  if (!dirStat.isDirectory()) {
    return {
      ok: false,
      errors: [`Prompt directory does not exist: ${resolvedDir}`],
      promptCount: 0,
    };
  }

  let manifestPath = "";
  try {
    manifestPath = resolvePromptPathInRoot(resolvedDir, "manifest.json");
  } catch (err: any) {
    return {
      ok: false,
      errors: [err?.message || `Invalid manifest.json path in ${resolvedDir}`],
      promptCount: 0,
    };
  }
  let manifestStat: fs.Stats;
  try {
    manifestStat = fs.lstatSync(manifestPath);
  } catch {
    return {
      ok: false,
      errors: [`Missing manifest.json in ${resolvedDir}`],
      promptCount: 0,
    };
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    return {
      ok: false,
      errors: [`Invalid manifest.json in ${resolvedDir}`],
      promptCount: 0,
    };
  }

  let manifestRaw: any;
  try {
    manifestRaw = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch (err: any) {
    return {
      ok: false,
      errors: [`Invalid manifest.json JSON: ${err?.message || String(err)}`],
      promptCount: 0,
    };
  }

  if (!manifestRaw || typeof manifestRaw !== "object") {
    return { ok: false, errors: ["manifest.json must be an object"], promptCount: 0 };
  }

  if (manifestRaw.schemaVersion !== 1) {
    errors.push(`manifest.schemaVersion must be 1 (got ${String(manifestRaw.schemaVersion)})`);
  }
  if (typeof manifestRaw.promptBuild !== "string" || !manifestRaw.promptBuild.trim()) {
    errors.push("manifest.promptBuild must be a non-empty string");
  }
  if (
    typeof manifestRaw.minCoreVersion !== "string" ||
    !parseSemver(manifestRaw.minCoreVersion)
  ) {
    errors.push(`manifest.minCoreVersion is not a valid semver: ${String(manifestRaw.minCoreVersion)}`);
  } else if (currentCoreVersion) {
    if (!parseSemver(currentCoreVersion)) {
      errors.push(`Invalid currentCoreVersion: ${currentCoreVersion}`);
    } else if (compareSemverLocal(currentCoreVersion, manifestRaw.minCoreVersion) < 0) {
      errors.push(
        `Current core version ${currentCoreVersion} is older than manifest minCoreVersion ${manifestRaw.minCoreVersion}`
      );
    }
  }

  if (!Array.isArray(manifestRaw.entries) || manifestRaw.entries.length === 0) {
    errors.push("manifest.entries must be a non-empty array");
  }

  const diskMdFiles = new Set<string>();
  collectDiskMarkdownAndRejectSymlinks(resolvedDir, resolvedDir, diskMdFiles, errors);

  const seenPaths = new Set<string>();
  const entryKindByPath = new Map<string, string>();
  const entries = Array.isArray(manifestRaw.entries) ? manifestRaw.entries : [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") {
      errors.push(`manifest.entries[${i}] must be an object`);
      continue;
    }
    const kind = String(entry.kind || "");
    if (!VALID_ENTRY_KINDS.has(kind)) {
      errors.push(`manifest.entries[${i}] invalid kind: ${kind}`);
    }

    let safeRel = "";
    try {
      safeRel = assertSafeRelativePromptPath(String(entry.path || ""));
    } catch (err: any) {
      errors.push(`manifest.entries[${i}] ${err?.message || "invalid path"}`);
      continue;
    }

    if (seenPaths.has(safeRel)) {
      errors.push(`Duplicate manifest entry path: ${safeRel}`);
      continue;
    }
    seenPaths.add(safeRel);
    entryKindByPath.set(safeRel, kind);

    const isRequiredBaseline = REQUIRED_BASELINE_FILES.includes(safeRel);
    if (kind === "store-skill" && !safeRel.startsWith("store-skills/")) {
      errors.push(`Manifest entry ${safeRel} cannot use kind "store-skill" outside store-skills/`);
    }
    if (kind === "knowledge" && !safeRel.startsWith("knowledge/")) {
      errors.push(`Manifest entry ${safeRel} cannot use kind "knowledge" outside knowledge/`);
    }
    if (kind === "auxiliary" && !safeRel.startsWith("auxiliary/")) {
      errors.push(`Manifest entry ${safeRel} cannot use kind "auxiliary" outside auxiliary/`);
    }
    if (safeRel.startsWith("system/") && kind !== "system") {
      errors.push(`Manifest entry ${safeRel} must have kind "system" (got "${kind}")`);
    }
    if (isRequiredBaseline && kind !== "system") {
      errors.push(`Required baseline file ${safeRel} must have kind "system" (got "${kind}")`);
    }
    if (safeRel.startsWith("auxiliary/") && safeRel.endsWith(".md") && kind !== "auxiliary") {
      errors.push(`Manifest entry ${safeRel} must have kind "auxiliary" (got "${kind}")`);
    }
    if (safeRel.startsWith("knowledge/") && safeRel.endsWith(".md") && kind !== "knowledge") {
      errors.push(`Manifest entry ${safeRel} must have kind "knowledge" (got "${kind}")`);
    }
    if (safeRel.startsWith("store-skills/") && safeRel.endsWith(".md") && kind !== "store-skill") {
      errors.push(`Manifest entry ${safeRel} must have kind "store-skill" (got "${kind}")`);
    }

    const sha256 = String(entry.sha256 || "");
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      errors.push(`Invalid sha256 format for ${safeRel}`);
    }

    let fullPath = "";
    try {
      fullPath = resolvePromptPathInRoot(resolvedDir, safeRel);
    } catch (err: any) {
      errors.push(`Path escape in manifest entry ${safeRel}: ${err?.message || err}`);
      continue;
    }

    let entryStat: fs.Stats | null = null;
    try {
      entryStat = fs.lstatSync(fullPath);
    } catch {
      entryStat = null;
    }
    if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isFile()) {
      errors.push(`Manifest entry missing on disk: ${safeRel}`);
      continue;
    }

    const fileBytes = fs.readFileSync(fullPath);
    const actualSha = crypto.createHash("sha256").update(fileBytes).digest("hex");
    if (/^[a-f0-9]{64}$/.test(sha256) && actualSha !== sha256) {
      errors.push(`SHA-256 mismatch for ${safeRel}: expected ${sha256}, got ${actualSha}`);
    }

    if (!safeRel.endsWith(".md")) continue;

    const text = fileBytes.toString("utf-8");
    const isModularPrompt =
      safeRel.startsWith("system/") || safeRel.startsWith("auxiliary/");

    if (isModularPrompt) {
      let doc: PromptDocument & { varsValidType: boolean };
      try {
        doc = parsePromptDocumentContent(text, safeRel);
      } catch (err: any) {
        errors.push(`Failed to parse ${safeRel}: ${err?.message || String(err)}`);
        continue;
      }

      if (!doc.hasFrontmatter) {
        errors.push(`Missing YAML frontmatter in ${safeRel}`);
      }
      if (!doc.frontmatter.id || typeof doc.frontmatter.id !== "string" || !String(doc.frontmatter.id).trim()) {
        errors.push(`Missing frontmatter id in ${safeRel}`);
      }
      if (!doc.hasVarsField || !doc.varsValidType) {
        errors.push(`Missing or invalid frontmatter vars list in ${safeRel}`);
        for (const [sectionName, sectionBody] of Object.entries(doc.sections)) {
          try {
            parseTemplateAst(sectionBody);
          } catch (err: any) {
            errors.push(
              `Invalid template AST in ${safeRel} (section "${sectionName}"): ${err?.message || String(err)}`
            );
          }
        }
      } else {
        try {
          validateDeclaredVarsOnDoc(doc, safeRel);
        } catch (err: any) {
          errors.push(err?.message || String(err));
        }
      }

      if (safeRel.startsWith("system/")) {
        if (/\bALWAYS\b.*risk/.test(text) || /submitting forms/i.test(text)) {
          errors.push(`Over-prompting invariant violation in ${safeRel}`);
        }
        if (/sandbox.*clicks.*require confirmation/i.test(text)) {
          errors.push(`Sandbox over-prompting invariant violation in ${safeRel}`);
        }
      }
    } else if (safeRel.startsWith("knowledge/")) {
      const doc = parsePromptDocumentContent(text, safeRel);
      if (!doc.hasFrontmatter) {
        errors.push(`Missing YAML frontmatter in knowledge doc ${safeRel}`);
      }
      if (!doc.frontmatter.id || !String(doc.frontmatter.id).trim()) {
        errors.push(`Missing frontmatter id in knowledge doc ${safeRel}`);
      }
      if (!doc.frontmatter.title || !String(doc.frontmatter.title).trim()) {
        errors.push(`Missing frontmatter title in knowledge doc ${safeRel}`);
      }
    } else if (safeRel.startsWith("store-skills/")) {
      let doc: PromptDocument & { varsValidType: boolean };
      try {
        doc = parsePromptDocumentContent(text, safeRel);
      } catch (err: any) {
        errors.push(`Failed to parse ${safeRel}: ${err?.message || String(err)}`);
        continue;
      }
      if (!doc.hasFrontmatter) {
        errors.push(`Missing YAML frontmatter in store skill ${safeRel}`);
      }
      if (!doc.frontmatter.id || typeof doc.frontmatter.id !== "string" || !String(doc.frontmatter.id).trim()) {
        errors.push(`Missing frontmatter id in store skill ${safeRel}`);
      }
      if (doc.hasFrontmatter && doc.hasVarsField) {
        try {
          validateDeclaredVarsOnDoc(doc, safeRel);
        } catch (err: any) {
          errors.push(err?.message || String(err));
        }
      } else {
        for (const [sectionName, sectionBody] of Object.entries(doc.sections)) {
          try {
            parseTemplateAst(sectionBody);
          } catch (err: any) {
            errors.push(
              `Invalid template AST in ${safeRel} (section "${sectionName}"): ${err?.message || String(err)}`
            );
          }
        }
      }
      if (/\bALWAYS\b.*risk/.test(text) || /submitting forms/i.test(text)) {
        errors.push(`Over-prompting invariant violation in ${safeRel}`);
      }
      if (/sandbox.*clicks.*require confirmation/i.test(text)) {
        errors.push(`Sandbox over-prompting invariant violation in ${safeRel}`);
      }
    } else {
      let doc: PromptDocument & { varsValidType: boolean };
      try {
        doc = parsePromptDocumentContent(text, safeRel);
      } catch (err: any) {
        errors.push(`Failed to parse ${safeRel}: ${err?.message || String(err)}`);
        continue;
      }
      if (doc.hasFrontmatter && doc.hasVarsField) {
        try {
          validateDeclaredVarsOnDoc(doc, safeRel);
        } catch (err: any) {
          errors.push(err?.message || String(err));
        }
      } else {
        for (const [sectionName, sectionBody] of Object.entries(doc.sections)) {
          try {
            parseTemplateAst(sectionBody);
          } catch (err: any) {
            errors.push(
              `Invalid template AST in ${safeRel} (section "${sectionName}"): ${err?.message || String(err)}`
            );
          }
        }
      }
    }
  }

  // Validate store-skills/index.json when present on disk or when store-skill entries exist in manifest
  const hasStoreSkillManifestEntry = Array.from(entryKindByPath.values()).includes("store-skill");
  let storeIndexDiskExists = false;
  let storeIndexPathResolved = "";
  try {
    storeIndexPathResolved = resolvePromptPathInRoot(resolvedDir, "store-skills/index.json");
    const st = fs.lstatSync(storeIndexPathResolved);
    storeIndexDiskExists = true;
    if (st.isSymbolicLink() || !st.isFile()) {
      errors.push("store-skills/index.json must be a regular non-symlink file");
    }
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      errors.push(`Invalid store-skills/index.json: ${err?.message || String(err)}`);
    }
  }

  if (hasStoreSkillManifestEntry || storeIndexDiskExists) {
    let storeDirResolved = "";
    let storeDirValid = false;
    try {
      storeDirResolved = resolvePromptPathInRoot(resolvedDir, "store-skills");
      const storeDirStat = fs.lstatSync(storeDirResolved);
      if (storeDirStat.isSymbolicLink() || !storeDirStat.isDirectory()) {
        errors.push("store-skills must be a regular non-symlink directory");
      } else {
        storeDirValid = true;
      }
    } catch (err: any) {
      errors.push(`Missing or invalid store-skills directory: ${err?.message || String(err)}`);
    }

    if (!storeIndexDiskExists) {
      errors.push("Missing store-skills/index.json when store-skill entries exist in manifest.json");
    } else if (storeIndexPathResolved) {
      try {
        const indexStat = fs.lstatSync(storeIndexPathResolved);
        if (!indexStat.isSymbolicLink() && indexStat.isFile()) {
          const parsedIndex = JSON.parse(fs.readFileSync(storeIndexPathResolved, "utf-8"));
          const items = Array.isArray(parsedIndex)
            ? parsedIndex
            : Array.isArray(parsedIndex?.skills)
              ? parsedIndex.skills
              : null;
          if (!items) {
            errors.push("store-skills/index.json must be an array or { skills: [...] }");
          } else {
            const seenSkillIds = new Set<string>();
            for (let idx = 0; idx < items.length; idx += 1) {
              const item = items[idx];
              if (!item || typeof item !== "object" || Array.isArray(item)) {
                errors.push(`store-skills/index.json[${idx}] must be an object`);
                continue;
              }
              const sid = typeof item.id === "string" ? item.id.trim() : "";
              if (!sid) {
                errors.push(`store-skills/index.json[${idx}] missing non-empty id`);
              } else if (seenSkillIds.has(sid)) {
                errors.push(`Duplicate store skill id in store-skills/index.json: ${sid}`);
              } else {
                seenSkillIds.add(sid);
              }
              const sname = typeof item.name === "string" ? item.name.trim() : "";
              if (!sname) {
                errors.push(`store-skills/index.json[${idx}] (${sid || "unknown"}) missing non-empty name`);
              }
              if (item.category !== "prompt-workflow") {
                errors.push(
                  `store-skills/index.json[${idx}] (${sid || "unknown"}) must have category "prompt-workflow" (got ${String(item.category)})`
                );
              }
              if (item.minCoreVersion !== undefined && !parseSemver(String(item.minCoreVersion))) {
                errors.push(
                  `store-skills/index.json[${idx}] (${sid || "unknown"}) invalid minCoreVersion: ${String(item.minCoreVersion)}`
                );
              }
              const rawPromptFile = typeof item.promptFile === "string" ? item.promptFile.trim() : "";
              if (!rawPromptFile) {
                errors.push(`store-skills/index.json[${idx}] (${sid || "unknown"}) missing promptFile`);
                continue;
              }
              let safePromptFile = "";
              try {
                safePromptFile = assertSafeRelativePromptPath(rawPromptFile);
              } catch (err: any) {
                errors.push(
                  `store-skills/index.json[${idx}] (${sid || "unknown"}) unsafe promptFile "${rawPromptFile}": ${err?.message || err}`
                );
                continue;
              }
              if (safePromptFile.startsWith("store-skills/")) {
                errors.push(
                  `store-skills/index.json[${idx}] (${sid || "unknown"}) promptFile must be relative to store-skills/ (got "${rawPromptFile}")`
                );
                continue;
              }
              if (storeDirValid) {
                try {
                  const targetPromptPath = resolvePromptPathInRoot(storeDirResolved, safePromptFile);
                  const targetStat = fs.lstatSync(targetPromptPath);
                  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
                    errors.push(
                      `store-skills/index.json[${idx}] (${sid || "unknown"}) promptFile must be a regular file: ${safePromptFile}`
                    );
                  }
                } catch (err: any) {
                  errors.push(
                    `store-skills/index.json[${idx}] (${sid || "unknown"}) missing or invalid promptFile "${safePromptFile}": ${err?.message || err}`
                  );
                }
              }
              const manifestRel = `store-skills/${safePromptFile}`;
              if (!seenPaths.has(manifestRel) || entryKindByPath.get(manifestRel) !== "store-skill") {
                errors.push(
                  `store-skills/index.json[${idx}] (${sid || "unknown"}) promptFile "${manifestRel}" must be registered in manifest.json with kind "store-skill"`
                );
              }
            }
          }
        }
      } catch (err: any) {
        errors.push(`Invalid store-skills/index.json JSON: ${err?.message || String(err)}`);
      }
    }
  }

  for (const baseFile of REQUIRED_BASELINE_FILES) {
    let basePath = "";
    try {
      basePath = resolvePromptPathInRoot(resolvedDir, baseFile);
    } catch (err: any) {
      errors.push(`Invalid required baseline file ${baseFile}: ${err?.message || err}`);
      continue;
    }
    let baseStat: fs.Stats | null = null;
    try {
      baseStat = fs.lstatSync(basePath);
    } catch {
      baseStat = null;
    }
    if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isFile()) {
      errors.push(`Missing required baseline file: ${baseFile}`);
    }
    if (!seenPaths.has(baseFile)) {
      errors.push(`Required baseline file missing from manifest.entries: ${baseFile}`);
    }
  }

  for (const diskRel of Array.from(diskMdFiles).sort()) {
    if (!seenPaths.has(diskRel)) {
      errors.push(`Unmanifested markdown file on disk: ${diskRel}`);
    }
  }

  // Policy-invariant anti-over-prompting checks on baseline files
  try {
    const safetyFile = resolvePromptPathInRoot(resolvedDir, "safety-and-style.md");
    const safetyStat = fs.lstatSync(safetyFile);
    if (!safetyStat.isSymbolicLink() && safetyStat.isFile()) {
      const safetyText = fs.readFileSync(safetyFile, "utf-8");
      if (/\bALWAYS\b.*risk/.test(safetyText)) {
        errors.push("safety-and-style.md violates anti-over-prompting rule (/\\bALWAYS\\b.*risk/)");
      }
      if (/submitting forms/i.test(safetyText)) {
        errors.push("safety-and-style.md violates anti-over-prompting rule (/submitting forms/i)");
      }
    }
  } catch {
    // Missing or symlinked safety-and-style.md already reported above.
  }

  try {
    const dualFile = resolvePromptPathInRoot(resolvedDir, "dual-computer.md");
    const dualStat = fs.lstatSync(dualFile);
    if (!dualStat.isSymbolicLink() && dualStat.isFile()) {
      const dualText = fs.readFileSync(dualFile, "utf-8");
      if (/submitting forms|sandbox.*clicks.*require confirmation/i.test(dualText)) {
        errors.push("dual-computer.md violates anti-over-prompting rule");
      }
    }
  } catch {
    // Missing or symlinked dual-computer.md already reported above.
  }

  const manifest: PromptManifest | undefined =
    typeof manifestRaw.schemaVersion === "number" &&
    typeof manifestRaw.promptBuild === "string" &&
    typeof manifestRaw.minCoreVersion === "string" &&
    Array.isArray(manifestRaw.entries)
      ? (manifestRaw as PromptManifest)
      : undefined;

  return {
    ok: errors.length === 0,
    errors,
    promptCount: entries.length,
    ...(manifest ? { manifest } : {}),
  };
}

export function listOfficialPromptStoreSkills(): OfficialPromptStoreSkill[] {
  if (storeSkillsCache) return storeSkillsCache;
  let root: string;
  try {
    root = getEffectivePromptsRoot();
  } catch {
    return [];
  }
  let indexPath: string;
  try {
    indexPath = resolvePromptPathInRoot(root, "store-skills/index.json");
    const st = fs.lstatSync(indexPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return [];
    }
  } catch {
    return [];
  }
  try {
    const raw = JSON.parse(fs.readFileSync(indexPath, "utf-8"));
    const items = Array.isArray(raw) ? raw : Array.isArray(raw?.skills) ? raw.skills : [];
    const normalized: OfficialPromptStoreSkill[] = items
      .filter((item: any) => item && typeof item === "object" && typeof item.id === "string" && item.id.trim())
      .map((item: any) => ({
        id: String(item.id).trim(),
        name: String(item.name || item.id).trim(),
        ...(typeof item.nameEn === "string" ? { nameEn: item.nameEn } : {}),
        ...(typeof item.icon === "string" ? { icon: item.icon } : {}),
        category: String(item.category || "prompt-workflow"),
        description: String(item.description || ""),
        ...(typeof item.descriptionEn === "string" ? { descriptionEn: item.descriptionEn } : {}),
        triggers: Array.isArray(item.triggers) ? item.triggers.map((t: any) => String(t)) : [],
        promptFile: String(item.promptFile || `${item.id}.md`).trim(),
        ...(typeof item.minCoreVersion === "string" ? { minCoreVersion: item.minCoreVersion } : {}),
      }));
    storeSkillsCache = normalized;
    return normalized;
  } catch {
    return [];
  }
}

export function getOfficialPromptStoreSkill(selector: string): OfficialPromptStoreSkill | null {
  const clean = String(selector || "").trim().toLowerCase();
  if (!clean) return null;
  const skills = listOfficialPromptStoreSkills();
  if (skills.length === 0) return null;

  const found = skills.find(
    (s) =>
      s.id.toLowerCase() === clean ||
      s.name.toLowerCase() === clean ||
      (s.nameEn && s.nameEn.toLowerCase() === clean)
  );
  if (!found) return null;

  try {
    const root = getEffectivePromptsRoot();
    const storeDir = resolvePromptPathInRoot(root, "store-skills");
    if (!fs.lstatSync(storeDir).isDirectory()) {
      return { ...found };
    }
    const safeRel = assertSafeRelativePromptPath(found.promptFile);
    const fullPath = resolvePromptPathInRoot(storeDir, safeRel);
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ...found };
    }
    const rawText = fs.readFileSync(fullPath, "utf-8");
    const fm = parseFrontmatterBlock(rawText, found.id);
    return {
      ...found,
      instructions: fm.body.trim(),
    };
  } catch {
    return { ...found };
  }
}
