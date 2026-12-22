import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  getBuiltInPromptsRoot,
  listOfficialPromptStoreSkills,
  preflightValidatePromptDir,
  reloadPromptRegistry,
} from "../agent/prompt-registry.js";
import {
  compareSemver,
  compareWebBuild,
  type PromptOtaBundleInfo,
  type VersionManifest,
} from "../shared/versioning.js";
import {
  fetchLatestGithubManifest,
  isTrustedGithubReleaseUrl,
} from "./github-releases.js";
import { extractTarGzSafely } from "./tar-gzip.js";

export interface PromptOtaState {
  builtInAppVersion: string;
  builtInPromptBuild: string;
  activeBuild: string | null;
  lastGoodBuild: string | null;
  lastCheckAt: string;
  lastRollbackReason: string;
  lastError: string;
  updatedAt: string;
}

export interface PromptOtaStatus extends PromptOtaState {
  usingBuiltIn: boolean;
  activePromptBuild: string;
  effectivePromptsRoot: string;
  activeMeta: Record<string, any> | null;
}

export interface PromptOtaCheckResult {
  ok: boolean;
  updated: boolean;
  reason?: string;
  error?: string;
  status: PromptOtaStatus;
}

export interface PromptOtaManagerOptions {
  dataDir: string;
  appVersion: string;
  builtInPromptsDir?: string;
  projectRoot?: string;
  allowLoopbackForTest?: boolean;
  fetchImpl?: typeof globalThis.fetch;
  pollIntervalMs?: number;
  onReloaded?: (status: PromptOtaStatus) => void;
  onSkillsChanged?: (info: {
    prevSkillIds: string[];
    nextSkillIds: string[];
    status: PromptOtaStatus;
  }) => void;
  onError?: (err: Error) => void;
}

const DEFAULT_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000;

function sanitizePromptBuildId(raw: string): string {
  const clean = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9._+-]/g, "_");
  if (!clean || clean === "." || clean === "..") {
    throw new Error(`Invalid promptBuild identifier: "${raw}"`);
  }
  return clean;
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function isAllowedPromptOtaUrl(rawUrl: string, allowLoopback = false): boolean {
  if (isTrustedGithubReleaseUrl(rawUrl)) return true;
  if (!allowLoopback) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol === "http:") {
      const h = u.hostname.toLowerCase();
      return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

function readBuiltInPromptBuild(dir: string): string {
  const meta = readJsonSafe<{ promptBuild?: string }>(path.join(dir, "prompt-meta.json"));
  if (meta?.promptBuild && String(meta.promptBuild).trim()) {
    return String(meta.promptBuild).trim();
  }
  const manifest = readJsonSafe<{ promptBuild?: string }>(path.join(dir, "manifest.json"));
  return String(manifest?.promptBuild || "").trim();
}

function snapshotStoreSkillsCatalog(promptsDir: string): {
  digest: string;
  skillIds: string[];
} {
  let indexHash = "";
  try {
    const indexPath = path.join(promptsDir, "store-skills", "index.json");
    const st = fs.lstatSync(indexPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      indexHash = crypto.createHash("sha256").update(fs.readFileSync(indexPath)).digest("hex");
    }
  } catch {
    indexHash = "";
  }
  const skills = listOfficialPromptStoreSkills();
  const skillIds = skills.map((s) => s.id);
  const digest = crypto
    .createHash("sha256")
    .update(indexHash)
    .update("\0")
    .update(JSON.stringify(skills))
    .digest("hex");
  return { digest, skillIds };
}

export function createPromptOtaManager(options: PromptOtaManagerOptions) {
  const dataDir = path.resolve(options.dataDir);
  const appVersion = String(options.appVersion || "1.0.0").trim();
  const builtInPromptsDir = path.resolve(
    options.builtInPromptsDir || getBuiltInPromptsRoot()
  );
  const builtInPromptBuild = readBuiltInPromptBuild(builtInPromptsDir);

  const otaRoot = path.join(dataDir, "ota-prompts");
  const releasesDir = path.join(otaRoot, "releases");
  const stagingDir = path.join(otaRoot, "staging");
  const statePath = path.join(otaRoot, "state.json");
  const fetchFn = options.fetchImpl || globalThis.fetch;
  const allowLoopback = Boolean(options.allowLoopbackForTest);

  const PROMPT_OTA_DOWNLOAD_TIMEOUT_MS = 30_000;
  const MAX_PROMPT_OTA_BUNDLE_BYTES = 20 * 1024 * 1024;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let inFlightCheck: Promise<PromptOtaCheckResult> | null = null;
  let disposed = false;
  let stateGeneration = 0;

  function releaseDirFor(buildId: string): string {
    return path.join(releasesDir, sanitizePromptBuildId(buildId));
  }

  function hasValidRelease(buildId: string | null): boolean {
    if (!buildId) return false;
    try {
      const dir = releaseDirFor(buildId);
      const preflight = preflightValidatePromptDir(dir, appVersion);
      if (!preflight.ok) return false;
      const meta = readJsonSafe<{ promptBuild?: string; minCoreVersion?: string }>(
        path.join(dir, "prompt-meta.json")
      );
      if (meta?.minCoreVersion && compareSemver(appVersion, meta.minCoreVersion) < 0) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function saveState(next: PromptOtaState): PromptOtaState {
    state = next;
    writeJsonAtomic(statePath, state);
    return state;
  }

  function initState(): PromptOtaState {
    fs.mkdirSync(releasesDir, { recursive: true });
    const loaded = readJsonSafe<Partial<PromptOtaState>>(statePath);
    const cachedRef = String(
      loaded?.activeBuild || loaded?.lastGoodBuild || loaded?.builtInPromptBuild || ""
    ).trim();
    const builtInNewerOrEqual =
      Boolean(builtInPromptBuild) &&
      Boolean(cachedRef) &&
      compareWebBuild(builtInPromptBuild, cachedRef) >= 0;

    if (!loaded || loaded.builtInAppVersion !== appVersion || builtInNewerOrEqual) {
      try {
        fs.rmSync(releasesDir, { recursive: true, force: true });
        fs.rmSync(stagingDir, { recursive: true, force: true });
        fs.mkdirSync(releasesDir, { recursive: true });
      } catch {}
      const fresh: PromptOtaState = {
        builtInAppVersion: appVersion,
        builtInPromptBuild,
        activeBuild: null,
        lastGoodBuild: null,
        lastCheckAt: "",
        lastRollbackReason: "",
        lastError: "",
        updatedAt: new Date().toISOString(),
      };
      writeJsonAtomic(statePath, fresh);
      reloadPromptRegistry(null);
      return fresh;
    }

    let activeBuild = loaded.activeBuild || null;
    let lastGoodBuild = loaded.lastGoodBuild || null;
    let lastRollbackReason = String(loaded.lastRollbackReason || "");

    if (lastGoodBuild && !hasValidRelease(lastGoodBuild)) {
      lastGoodBuild = null;
    }
    if (activeBuild && !hasValidRelease(activeBuild)) {
      const failed = activeBuild;
      const fallback = lastGoodBuild && hasValidRelease(lastGoodBuild) ? lastGoodBuild : null;
      lastRollbackReason = `Prompt OTA bundle ${failed} failed startup validation; reverted to ${
        fallback || "built-in"
      }`;
      activeBuild = fallback;
      try {
        fs.rmSync(releaseDirFor(failed), { recursive: true, force: true });
      } catch {}
    }

    const next: PromptOtaState = {
      builtInAppVersion: appVersion,
      builtInPromptBuild,
      activeBuild,
      lastGoodBuild,
      lastCheckAt: String(loaded.lastCheckAt || ""),
      lastRollbackReason,
      lastError: String(loaded.lastError || ""),
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(statePath, next);
    reloadPromptRegistry(activeBuild ? releaseDirFor(activeBuild) : null);
    return next;
  }

  let state = initState();

  function getActivePromptDir(): string {
    if (state.activeBuild && hasValidRelease(state.activeBuild)) {
      return releaseDirFor(state.activeBuild);
    }
    return builtInPromptsDir;
  }

  function getStatus(): PromptOtaStatus {
    const effectiveDir = getActivePromptDir();
    const activeMeta = readJsonSafe<Record<string, any>>(
      path.join(effectiveDir, "prompt-meta.json")
    );
    const activePromptBuild = String(
      activeMeta?.promptBuild ||
        state.activeBuild ||
        builtInPromptBuild ||
        `${appVersion}-builtin`
    );
    return {
      ...state,
      usingBuiltIn: !state.activeBuild || effectiveDir === builtInPromptsDir,
      activePromptBuild,
      effectivePromptsRoot: effectiveDir,
      activeMeta,
    };
  }

  function pruneStaleReleases(keepBuilds: Array<string | null>): void {
    const keep = new Set(keepBuilds.filter(Boolean).map((b) => sanitizePromptBuildId(b!)));
    try {
      for (const ent of fs.readdirSync(releasesDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        if (!keep.has(ent.name)) {
          fs.rmSync(path.join(releasesDir, ent.name), { recursive: true, force: true });
        }
      }
    } catch {}
  }

  async function applyBundle(
    bundle: PromptOtaBundleInfo,
    expectedGen = stateGeneration
  ): Promise<PromptOtaCheckResult> {
    const nowIso = new Date().toISOString();
    if (!bundle || typeof bundle !== "object") {
      throw new Error("Missing bundles.prompts payload");
    }
    if (bundle.schemaVersion !== 1) {
      throw new Error(`Unsupported prompt bundle schemaVersion: ${String(bundle.schemaVersion)}`);
    }
    const minCoreVersion = String(bundle.minCoreVersion || "").trim();
    if (!minCoreVersion) {
      throw new Error("Prompt bundle missing minCoreVersion");
    }
    if (compareSemver(appVersion, minCoreVersion) < 0) {
      throw new Error(
        `App version ${appVersion} is older than prompt bundle minCoreVersion ${minCoreVersion}`
      );
    }

    const rawBuild = String(bundle.promptBuild || "").trim();
    if (!rawBuild) {
      throw new Error("Prompt bundle missing promptBuild");
    }
    const cleanBuild = sanitizePromptBuildId(rawBuild);

    const currentStatus = getStatus();
    if (compareWebBuild(cleanBuild, currentStatus.activePromptBuild) <= 0) {
      saveState({
        ...state,
        lastCheckAt: nowIso,
        lastError: "",
        updatedAt: nowIso,
      });
      return {
        ok: true,
        updated: false,
        reason: "already-up-to-date",
        status: getStatus(),
      };
    }

    const expectedSha = String(bundle.sha256 || "").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
      throw new Error(`Invalid prompt bundle sha256: ${String(bundle.sha256 || "")}`);
    }

    const bundleUrl = String(bundle.bundleUrl || "").trim();
    if (!isAllowedPromptOtaUrl(bundleUrl, allowLoopback)) {
      throw new Error(`Untrusted prompt OTA bundleUrl: ${bundleUrl}`);
    }

    const dlCtrl = new AbortController();
    const dlTimer = setTimeout(() => dlCtrl.abort(new Error("Prompt OTA download timed out")), PROMPT_OTA_DOWNLOAD_TIMEOUT_MS);
    dlTimer.unref?.();
    let buf: Buffer;
    try {
      const res = await fetchFn(bundleUrl, { signal: dlCtrl.signal });
      const finalUrl = res.url || bundleUrl;
      if (!isAllowedPromptOtaUrl(finalUrl, allowLoopback)) {
        throw new Error(`Prompt OTA redirected to untrusted URL: ${finalUrl}`);
      }
      if (!res.ok) {
        throw new Error(`Prompt OTA download failed with HTTP ${res.status}`);
      }
      const contentLenHeader = res.headers?.get?.("content-length");
      if (contentLenHeader) {
        const declaredLen = Number(contentLenHeader);
        if (Number.isFinite(declaredLen) && declaredLen > MAX_PROMPT_OTA_BUNDLE_BYTES) {
          throw new Error(
            `Prompt OTA bundle exceeds max size (${declaredLen} > ${MAX_PROMPT_OTA_BUNDLE_BYTES} bytes)`
          );
        }
      }
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            totalBytes += value.byteLength;
            if (totalBytes > MAX_PROMPT_OTA_BUNDLE_BYTES) {
              try {
                await reader.cancel();
              } catch {}
              throw new Error(
                `Prompt OTA bundle exceeds max size (${MAX_PROMPT_OTA_BUNDLE_BYTES} bytes)`
              );
            }
            chunks.push(Buffer.from(value));
          }
        }
        buf = Buffer.concat(chunks);
      } else {
        const ab = await res.arrayBuffer();
        if (ab.byteLength > MAX_PROMPT_OTA_BUNDLE_BYTES) {
          throw new Error(
            `Prompt OTA bundle exceeds max size (${ab.byteLength} > ${MAX_PROMPT_OTA_BUNDLE_BYTES} bytes)`
          );
        }
        buf = Buffer.from(ab);
      }
    } finally {
      clearTimeout(dlTimer);
    }
    if (disposed || expectedGen !== stateGeneration) {
      return {
        ok: false,
        updated: false,
        reason: "superseded-by-rollback",
        status: getStatus(),
      };
    }
    const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
    if (actualSha !== expectedSha) {
      throw new Error(`Prompt OTA SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`);
    }

    fs.mkdirSync(stagingDir, { recursive: true });
    const tmpExtract = path.join(
      stagingDir,
      `${cleanBuild}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    );
    fs.mkdirSync(tmpExtract, { recursive: true });

    try {
      extractTarGzSafely(buf, tmpExtract);

      const extractedMetaPath = path.join(tmpExtract, "prompt-meta.json");
      let metaExists = false;
      try {
        const st = fs.lstatSync(extractedMetaPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error("prompt-meta.json in prompt OTA bundle must not be a symlink");
        }
        metaExists = true;
      } catch (err: any) {
        if (err?.code !== "ENOENT") throw err;
      }
      if (metaExists) {
        const meta = JSON.parse(fs.readFileSync(extractedMetaPath, "utf8")) as Record<string, any>;
        if (meta?.promptBuild && sanitizePromptBuildId(String(meta.promptBuild)) !== cleanBuild) {
          throw new Error(
            `Prompt OTA prompt-meta.json promptBuild (${meta.promptBuild}) does not match manifest (${cleanBuild})`
          );
        }
        if (
          meta?.minCoreVersion &&
          compareSemver(appVersion, String(meta.minCoreVersion)) < 0
        ) {
          throw new Error(
            `App version ${appVersion} is older than prompt-meta minCoreVersion ${meta.minCoreVersion}`
          );
        }
      }

      const preflight = preflightValidatePromptDir(tmpExtract, appVersion);
      if (!preflight.ok) {
        throw new Error(`Prompt OTA preflight validation failed: ${preflight.errors.join("; ")}`);
      }
      if (disposed || expectedGen !== stateGeneration) {
        return {
          ok: false,
          updated: false,
          reason: "superseded-by-rollback",
          status: getStatus(),
        };
      }

      const prevSkills = snapshotStoreSkillsCatalog(getActivePromptDir());
      const prevState = { ...state };
      const targetDir = releaseDirFor(cleanBuild);

      fs.rmSync(targetDir, { recursive: true, force: true });
      fs.renameSync(tmpExtract, targetDir);

      try {
        const nextState: PromptOtaState = {
          builtInAppVersion: appVersion,
          builtInPromptBuild,
          activeBuild: cleanBuild,
          lastGoodBuild: prevState.activeBuild,
          lastCheckAt: nowIso,
          lastRollbackReason: "",
          lastError: "",
          updatedAt: nowIso,
        };
        saveState(nextState);
        reloadPromptRegistry(targetDir);
        pruneStaleReleases([nextState.activeBuild, nextState.lastGoodBuild]);

        const nextStatus = getStatus();
        const nextSkills = snapshotStoreSkillsCatalog(targetDir);
        options.onReloaded?.(nextStatus);
        if (nextSkills.digest !== prevSkills.digest) {
          options.onSkillsChanged?.({
            prevSkillIds: prevSkills.skillIds,
            nextSkillIds: nextSkills.skillIds,
            status: nextStatus,
          });
        }

        return {
          ok: true,
          updated: true,
          status: nextStatus,
        };
      } catch (switchErr: any) {
        // Restore previous active build cleanly on switch error
        const fallback =
          prevState.activeBuild && hasValidRelease(prevState.activeBuild)
            ? prevState.activeBuild
            : prevState.lastGoodBuild && hasValidRelease(prevState.lastGoodBuild)
              ? prevState.lastGoodBuild
              : null;
        saveState({
          ...prevState,
          activeBuild: fallback,
          lastCheckAt: nowIso,
          lastRollbackReason: switchErr?.message || String(switchErr),
          lastError: switchErr?.message || String(switchErr),
          updatedAt: new Date().toISOString(),
        });
        reloadPromptRegistry(fallback ? releaseDirFor(fallback) : null);
        try {
          fs.rmSync(targetDir, { recursive: true, force: true });
        } catch {}
        throw switchErr;
      }
    } finally {
      try {
        fs.rmSync(tmpExtract, { recursive: true, force: true });
      } catch {}
    }
  }

  async function checkAndApply(opts: {
    manifest?: VersionManifest;
    bundle?: PromptOtaBundleInfo;
    force?: boolean;
    projectRoot?: string;
  } = {}): Promise<PromptOtaCheckResult> {
    if (disposed) {
      return {
        ok: false,
        updated: false,
        error: "PromptOtaManager is disposed",
        status: getStatus(),
      };
    }
    if (inFlightCheck) return inFlightCheck;

    const myGen = stateGeneration;
    let run!: Promise<PromptOtaCheckResult>;
    run = (async (): Promise<PromptOtaCheckResult> => {
      const nowIso = new Date().toISOString();
      try {
        let bundle = opts.bundle;
        if (!bundle) {
          let manifest = opts.manifest;
          if (!manifest) {
            const fetched = await fetchLatestGithubManifest({
              projectRoot: opts.projectRoot || options.projectRoot,
              currentAppVersion: appVersion,
              fetchImpl: fetchFn,
              force: Boolean(opts.force),
            });
            manifest = fetched.manifest;
          }
          bundle = manifest?.bundles?.prompts;
        }
        if (disposed || myGen !== stateGeneration) {
          return {
            ok: false,
            updated: false,
            reason: "superseded-by-rollback",
            status: getStatus(),
          };
        }
        if (!bundle) {
          saveState({
            ...state,
            lastCheckAt: nowIso,
            lastError: "",
            updatedAt: nowIso,
          });
          return {
            ok: true,
            updated: false,
            reason: "no-prompt-bundle",
            status: getStatus(),
          };
        }
        return await applyBundle(bundle, myGen);
      } catch (err: any) {
        const message = err?.message || String(err);
        if (!disposed && myGen === stateGeneration) {
          saveState({
            ...state,
            lastCheckAt: nowIso,
            lastError: message,
            updatedAt: nowIso,
          });
        }
        options.onError?.(err instanceof Error ? err : new Error(message));
        return {
          ok: false,
          updated: false,
          error: message,
          status: getStatus(),
        };
      } finally {
        if (inFlightCheck === run) {
          inFlightCheck = null;
        }
      }
    })();

    inFlightCheck = run;
    return run;
  }

  function rollbackToBuiltIn(reason = ""): PromptOtaStatus {
    stateGeneration += 1;
    inFlightCheck = null;
    const prevSkills = snapshotStoreSkillsCatalog(getActivePromptDir());
    try {
      fs.rmSync(releasesDir, { recursive: true, force: true });
      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.mkdirSync(releasesDir, { recursive: true });
    } catch {}
    const next: PromptOtaState = {
      builtInAppVersion: appVersion,
      builtInPromptBuild,
      activeBuild: null,
      lastGoodBuild: null,
      lastCheckAt: state.lastCheckAt,
      lastRollbackReason: reason,
      lastError: "",
      updatedAt: new Date().toISOString(),
    };
    saveState(next);
    reloadPromptRegistry(null);
    const nextStatus = getStatus();
    const nextSkills = snapshotStoreSkillsCatalog(builtInPromptsDir);
    options.onReloaded?.(nextStatus);
    if (nextSkills.digest !== prevSkills.digest) {
      options.onSkillsChanged?.({
        prevSkillIds: prevSkills.skillIds,
        nextSkillIds: nextSkills.skillIds,
        status: nextStatus,
      });
    }
    return nextStatus;
  }

  function startPolling(intervalMs = options.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS): void {
    if (disposed || pollTimer) return;
    const ms = Math.max(1_000, Number(intervalMs) || DEFAULT_POLL_INTERVAL_MS);
    void checkAndApply().catch(() => {});
    pollTimer = setInterval(() => {
      if (disposed) return;
      void checkAndApply().catch(() => {});
    }, ms);
    pollTimer.unref?.();
  }

  function dispose(): void {
    disposed = true;
    stateGeneration += 1;
    inFlightCheck = null;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  return {
    getStatus,
    getActivePromptDir,
    checkAndApply,
    rollbackToBuiltIn,
    startPolling,
    dispose,
  };
}
