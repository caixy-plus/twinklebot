// The package name is portable across Agent Skills hosts. TwinkleBot's localized title
// and lifecycle state belong in the optional string-valued metadata map.
export function skillPackageName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 64).replace(/^-+|-+$/g, "") || "custom-skill";
}

// Existing legacy ids stay addressable until an explicit rename. Auto-generated
// names avoid occupied ids; explicit ids surface a conflict to the caller.
export function targetSkillPackageName(
  name: string, requested: string, existing: string | undefined,
  occupied: (id: string) => boolean
): string {
  if (existing && (!requested || requested === existing)) return existing;
  const base = skillPackageName(requested || name);
  if (requested) return base;
  let candidate = base;
  let suffix = 2;
  while (occupied(candidate)) candidate = `${base.slice(0, 56).replace(/-+$/, "")}-${suffix++}`;
  return candidate;
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  "allowed-tools"?: string;
  metadata?: Record<string, string>;
}

export function formatSkillDocument(header: SkillFrontmatter, body: string): string {
  // JSON strings are YAML double-quoted scalars. Plain CJK titles are safe as-is.
  const scalar = (s: string) => /^[\u3400-\u9fff]+$/u.test(s) ? s : JSON.stringify(s);
  const rows = [`name: ${scalar(header.name)}`, `description: ${scalar(header.description)}`];
  for (const key of ["license", "compatibility", "allowed-tools"] as const) {
    if (header[key]) rows.push(`${key}: ${scalar(header[key]!)}`);
  }
  if (header.metadata && Object.keys(header.metadata).length) {
    rows.push("metadata:");
    for (const [key, value] of Object.entries(header.metadata)) {
      const safeKey = /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(key) ? key : JSON.stringify(key);
      rows.push(`  ${safeKey}: ${scalar(value)}`);
    }
  }
  return ["---", ...rows, "---", "", body.trim(), ""].join("\n");
}
