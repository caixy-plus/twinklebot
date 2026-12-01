const MAX_SUMMARY_CHARS = 15;

const SUMMARY_LEAK_RE =
  /(\brun_shell\b|\bhost_run_shell\b|\bmcp__[a-z0-9_]+\b|\bread_file\b|\bwrite_file\b|\bhost_read_file\b|\bhost_write_file\b|\bbrowser_snapshot\b|\bfunction_call\b|https?:\/\/|\/Users\/|\/etc\/|\/var\/|\/tmp\/|&&|\|\||sudo\s)/i;

export function compactThinkingSummary(rawText = ""): string {
  const line = String(rawText || "").split(/\r?\n/).map(part => part.trim()).find(Boolean);
  if (!line || SUMMARY_LEAK_RE.test(line)) return "";

  const text = line
    .replace(/[`*_~#>]/g, "")
    .replace(/^\d+[.)、]\s*/, "")
    .replace(/^["'“‘「『]+|["'”’」』]+$/g, "")
    .replace(/[。.!！？?]+$/u, "")
    .replace(/\s+/g, " ")
    .trim()
    .normalize("NFC");
  const characters = Array.from(text);
  if (characters.length <= MAX_SUMMARY_CHARS) return text;

  const firstClause = text.split(/[，,。！？!?;；、…—]/, 1)[0].trim();
  const clauseLength = Array.from(firstClause).length;
  if (clauseLength >= 3 && clauseLength <= MAX_SUMMARY_CHARS) return firstClause;

  const prefix = characters.slice(0, MAX_SUMMARY_CHARS - 1).join("");
  const wordBoundary = prefix.lastIndexOf(" ");
  const splitsWord = /[a-z0-9]$/i.test(prefix) && /^[a-z0-9]/i.test(characters[MAX_SUMMARY_CHARS - 1]);
  return (splitsWord && wordBoundary >= 5 ? prefix.slice(0, wordBoundary) : prefix).trimEnd() + "…";
}
