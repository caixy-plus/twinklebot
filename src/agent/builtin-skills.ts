import fs from "node:fs";
import { parseCustomSkillMarkdown } from "../lib/custom-skills.js";

// A qualified selector keeps installed user skills with the same slug addressable.
export const CREATE_BOT_SKILL = "builtin/create-bot";

function loadCreateBotSkill() {
  const filePath = "skills/create-bot/SKILL.md";
  const text = fs.readFileSync(new URL("./" + filePath, import.meta.url), "utf8");
  const { id, name, description, instructions } = parseCustomSkillMarkdown(text, "create-bot");
  return Object.freeze({ id, name, description, instructions, filePath, source: "builtin", enabled: true });
}

// Built-ins ship with Core and stay fixed for the lifetime of its worker.
let createBotSkill: ReturnType<typeof loadCreateBotSkill> | undefined;
export function readCreateBotSkill() {
  return createBotSkill ??= loadCreateBotSkill();
}

export function createBotSkillIndexEntry() {
  return { selector: CREATE_BOT_SKILL, description: readCreateBotSkill().description };
}
