// Author bundled workflows as portable Agent Skills. Older OTA runtimes require a
// flat prompt template with id/vars, checked into the release inputs as well.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { load, FAILSAFE_SCHEMA } from "js-yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src/agent");
const templates = path.join(root, "prompts/store-skills");
const write = process.argv.includes("--write");
const manifestFile = path.join(templates, "..", "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
const catalog = fs.readFileSync(path.join(templates, "index.json"), "utf8");
function checkDigest(filename, body) {
  const entry = manifest.entries.find(e => e.path === `store-skills/${filename}` && e.kind === "store-skill");
  if (!entry) throw new Error(`Register store-skills/${filename} in the prompt manifest`);
  const digest = createHash("sha256").update(body).digest("hex");
  if (entry.sha256 !== digest && !write) throw new Error(`Stale ${filename} checksum: run npm run skills:sync`);
  entry.sha256 = digest;
}
checkDigest("index.json", catalog);
for (const item of JSON.parse(catalog)) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.id) || item.id.length > 64 || item.promptFile !== `${item.id}.md`) {
    throw new Error(`Invalid bundled skill identifier or template path: ${item.id}`);
  }
  const source = fs.readFileSync(path.join(root, "store-skills", item.id, "SKILL.md"), "utf8");
  const parts = /^---\n([\s\S]*?)\n---\n([\s\S]+)$/.exec(source);
  if (!parts) throw new Error(`Missing frontmatter in ${item.id}/SKILL.md`);
  const { name, description } = load(parts[1], { schema: FAILSAFE_SCHEMA });
  if (name !== item.id || !description || description !== item.descriptionEn ||
      description.length > 1024 || !parts[2].trim()) {
    throw new Error(`Mismatched catalog metadata or empty instructions in ${item.id}/SKILL.md`);
  }
  const target = path.join(templates, item.promptFile);
  const output = `---\nid: store-skills/${item.id}\nvars: []\n---\n${parts[2]}`;
  checkDigest(item.promptFile, output);
  if (!fs.existsSync(target) || output !== fs.readFileSync(target, "utf8")) {
    if (!write) throw new Error(`Stale ${item.promptFile}: run npm run skills:sync`);
    fs.writeFileSync(target, output);
  }
}
if (write) fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
