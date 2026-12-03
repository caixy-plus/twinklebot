import fs from "node:fs";
import path from "node:path";

const MAX_RULE_BYTES = 16 * 1024;
const MAX_SCOPE_BYTES = 32 * 1024;

function realDirectory(dir: string): boolean {
  return Boolean(fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory());
}

function readPlainRule(file: string): string {
  let fd: number | undefined;
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return "";
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_RULE_BYTES) return "";
    const bytes = Buffer.alloc(stat.size);
    const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
    return bytes.subarray(0, size).toString("utf8").trim();
  } catch {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readScope(dir: string): string[] {
  if (!realDirectory(dir)) return [];
  const contents = [readPlainRule(path.join(dir, "AGENTS.md"))];
  const claude = path.join(dir, ".claude");
  const modules = path.join(claude, "rules");
  if (realDirectory(claude) && realDirectory(modules)) {
    const files = fs.readdirSync(modules, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith(".md"))
      .map(entry => entry.name)
      .sort()
      .slice(0, 32);
    let size = Buffer.byteLength(contents[0]);
    for (const file of files) {
      const rule = readPlainRule(path.join(modules, file));
      // This loader implements unconditional Markdown. Never widen a path-scoped rule.
      if (!rule || /^---(?:\r?\n|$)/u.test(rule)) continue;
      const bytes = Buffer.byteLength(rule);
      if (size + bytes > MAX_SCOPE_BYTES) continue;
      contents.push(rule);
      size += bytes;
    }
  }
  return contents.filter(Boolean);
}

export function readOperatorRules(dataDir: unknown, botId: unknown): string {
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) return "";
  try {
    const root = path.join(dataDir, "agent-rules");
    if (!realDirectory(root)) return "";
    const rules = readScope(root);
    const bots = path.join(root, "bots");
    if (typeof botId === "string" && /^[a-zA-Z0-9_-]+$/.test(botId) && realDirectory(bots)) {
      rules.push(...readScope(path.join(bots, botId)));
    }
    // Keep the most specific occurrence so deduplication preserves override order.
    const body = [...new Set(rules.reverse())].reverse().join("\n\n");
    return body ? "Operator rules (shared, then Bot-specific). Follow the user's current request and runtime permission policy first.\n" + body : "";
  } catch {
    // An unreadable or concurrently removed rules directory must not interrupt a turn.
    return "";
  }
}
