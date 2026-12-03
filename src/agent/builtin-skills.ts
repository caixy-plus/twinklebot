import fs from "node:fs";
import { parseCustomSkillMarkdown } from "../lib/custom-skills.js";

function loadBuiltinSkill(slug: string) {
  const filePath = `skills/${slug}/SKILL.md`;
  const text = fs.readFileSync(new URL("./" + filePath, import.meta.url), "utf8");
  const { id, name, description, instructions } = parseCustomSkillMarkdown(text, slug);
  return Object.freeze({ selector: `builtin/${slug}`, id, name, description, instructions, filePath, source: "builtin", enabled: true });
}

// Core ships these packages with the worker. User input never determines a path.
let skills: ReturnType<typeof loadBuiltinSkill>[] | undefined;
function builtinSkills() {
  return skills ??= ["create-bot", "browser-interaction"].map(loadBuiltinSkill);
}
export function getBuiltinSkill(selector: string) {
  return builtinSkills().find(skill => skill.selector === selector);
}

export function listBuiltinSkillMetadata() {
  return builtinSkills().map(({ selector, description }) => ({ selector, description }));
}
