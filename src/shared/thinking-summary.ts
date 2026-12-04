const MIN_SUMMARY_CHARS = 8;
const MAX_SUMMARY_CHARS = 15;

const CLAUSE_SEPARATOR = /[，,。！？!?;；、]/u;
const FIRST_PERSON_PROGRESS = /^我(?:正在|接着|先|再|来|会)\s*/u;
const SUMMARY_LEAK_RE =
  /(\brun_shell\b|\bhost_run_shell\b|\bmcp__[a-z0-9_]+\b|\bread_file\b|\bwrite_file\b|\bhost_read_file\b|\bhost_write_file\b|\bbrowser_snapshot\b|\bfunction_call\b|https?:\/\/|\/Users\/|\/etc\/|\/var\/|\/tmp\/|&&|\|\||sudo\s)/i;

export function containsInternalProgressDetails(text: string): boolean {
  return SUMMARY_LEAK_RE.test(text);
}

export function compactThinkingSummary(rawText = ""): string {
  const line = String(rawText || "").split(/\r?\n/).map(part => part.trim()).find(Boolean);
  if (!line || containsInternalProgressDetails(line)) return "";

  const cleaned = line
    .replace(/[`*_~#>]/g, "")
    .replace(/^\d+[.)、]\s*/, "")
    .replace(/^["'“‘「『]+|["'”’」』]+$/g, "")
    .replace(/[。.!！？?]+$/u, "")
    .replace(/\s+/g, " ")
    .trim()
    .normalize("NFC");
  const text = /\p{Script=Han}/u.test(cleaned)
    ? cleaned.split(CLAUSE_SEPARATOR)
        .map(clause => clause.trim().replace(FIRST_PERSON_PROGRESS, "正在"))
        .find(clause => clause.startsWith("正在") && Array.from(clause).length >= MIN_SUMMARY_CHARS) || ""
    : cleaned;
  const characters = Array.from(text);
  if (characters.length < MIN_SUMMARY_CHARS) return "";
  if (characters.length <= MAX_SUMMARY_CHARS) return text;

  const prefix = characters.slice(0, MAX_SUMMARY_CHARS - 1).join("");
  const wordBoundary = prefix.lastIndexOf(" ");
  const splitsWord = /[a-z0-9]$/i.test(prefix) && /^[a-z0-9]/i.test(characters[MAX_SUMMARY_CHARS - 1]);
  return (splitsWord && wordBoundary >= MIN_SUMMARY_CHARS ? prefix.slice(0, wordBoundary) : prefix).trimEnd() + "…";
}
