import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { computeBundleContentHash, readVersionPolicy } from "./build-web.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function formatUtcStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}` +
    `.${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`
  );
}

function copyDirRecursive(srcDir, outDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(outDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (
      ent.name === ".DS_Store" ||
      ent.name.startsWith(".env") ||
      ent.name === "prompt-meta.json"
    ) {
      continue;
    }
    const srcPath = path.join(srcDir, ent.name);
    const outPath = path.join(outDir, ent.name);
    if (ent.isDirectory()) {
      copyDirRecursive(srcPath, outPath);
    } else if (ent.isFile()) {
      fs.copyFileSync(srcPath, outPath);
    }
  }
}

// These Core assets ship beside the worker, outside the separately replaceable prompt pack.
export function stageCoreAgentAssets(outDir) {
  for (const name of ["rules", "skills"]) {
    const target = path.join(outDir, name);
    fs.rmSync(target, { recursive: true, force: true });
    copyDirRecursive(path.join(ROOT, "src", "agent", name), target);
  }
}

function copyFlatMarkdownAssets(srcDir, outDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir)) {
    if (!entry.endsWith(".md")) continue;
    fs.copyFileSync(path.join(srcDir, entry), path.join(outDir, entry));
  }
}

export function stagePromptsBundle({
  srcDir = path.join(ROOT, "src", "agent", "prompts"),
  outDir = path.join(ROOT, "dist-server", "src", "agent", "prompts"),
  clean = true,
  mirrorKnowledge = false,
} = {}) {
  const promptsSrc = path.resolve(srcDir);
  const promptsDest = path.resolve(outDir);
  const promptMetaPath = path.join(promptsDest, "prompt-meta.json");

  let preservedPromptMeta = null;
  if (fs.existsSync(promptMetaPath)) {
    try {
      preservedPromptMeta = JSON.parse(fs.readFileSync(promptMetaPath, "utf8"));
    } catch {}
  }

  if (clean) {
    fs.rmSync(promptsDest, { recursive: true, force: true });
  }
  copyDirRecursive(promptsSrc, promptsDest);

  const contentHash = computeBundleContentHash(promptsDest);
  const explicitId = String(process.env.WEB_BUILD_ID || "").trim();
  const promptBuild = explicitId
    ? `${explicitId}-${contentHash}`
    : preservedPromptMeta &&
        preservedPromptMeta.contentHash === contentHash &&
        preservedPromptMeta.promptBuild
      ? preservedPromptMeta.promptBuild
      : `${formatUtcStamp()}-${contentHash}`;
  const builtAt =
    preservedPromptMeta &&
    preservedPromptMeta.contentHash === contentHash &&
    preservedPromptMeta.builtAt &&
    !explicitId
      ? preservedPromptMeta.builtAt
      : new Date().toISOString();

  const policy = readVersionPolicy();
  let minCoreVersion = String(policy?.backend?.minCompatibleVersion || "1.0.0");
  const manifestPath = path.join(promptsSrc, "manifest.json");
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (typeof manifest?.minCoreVersion === "string" && manifest.minCoreVersion.trim()) {
        minCoreVersion = manifest.minCoreVersion.trim();
      }
    } catch {}
  }

  const meta = {
    schemaVersion: 1,
    promptBuild,
    contentHash,
    minCoreVersion,
    builtAt,
  };

  fs.writeFileSync(promptMetaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");

  if (mirrorKnowledge) {
    // Legacy knowledge directory mirror for compiled consumers and app-knowledge tests
    copyFlatMarkdownAssets(
      path.join(promptsSrc, "knowledge"),
      path.join(ROOT, "dist-server", "src", "agent", "knowledge")
    );
  }

  return {
    outDir: promptsDest,
    meta,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  stagePromptsBundle({ mirrorKnowledge: true });
  stageCoreAgentAssets(path.join(ROOT, "dist-server", "src", "agent"));
}
