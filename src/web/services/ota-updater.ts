import {
  CURRENT_API_CAPABILITIES,
  DEFAULT_GITHUB_REPO,
  OTA_CHANNEL_TAG,
  compareSemver,
  evaluateConnectedNodeStatus,
  evaluateUpdateCompatibility,
  nodeSupportsCapability,
  type CompatibilityDecision,
  type DesktopArchKey,
  type LocalUpdateEnv,
  type PlatformBinaryAsset,
  type UpdateTargetPlatform,
  type VersionManifest,
} from "/shared/versioning.js";
import {
  confirmMobileWebOtaReady,
  downloadAndApplyMobileWebOta,
  fetchMobileGithubJson,
  getMobilePlatform,
  getMobileWebUpdaterState,
  isMobileAppTarget,
  isNativeMobileContainer,
  onMobileWebOtaProgress,
} from "../mobile-bridge.js";
import { getState, setState } from "../state/store.js";
import { apiJson } from "./api-client.js";
import { getActiveLocale, tr } from "./i18n.js";

const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const COLD_START_CHECK_COOLDOWN_MS = 60 * 1000;
const LOCAL_META_TTL_MS = 30 * 1000;
const LAST_CHECK_STORAGE_KEY = "twinkle_update_last_checked_at";
const LAST_MANIFEST_STORAGE_KEY = "twinkle_update_last_manifest";
const DISMISSED_KEY_STORAGE_KEY = "twinkle_update_dismissed_key";

let unsubDesktopProgress: (() => void) | null = null;
let unsubMobileProgress: (() => void) | null = null;
let checkInFlight: Promise<any> | null = null;
let sessionLastSilentCheckAt = 0;
let webMetaCache: { value: Record<string, any> | null; ts: number } | null = null;
let webMetaInFlight: Promise<Record<string, any> | null> | null = null;
let localMetaInFlight: Promise<any> | null = null;
let lastLocalMetaSyncAt = 0;

export function invalidateLocalUpdateMetadataCache() {
  webMetaCache = null;
  lastLocalMetaSyncAt = 0;
}

function readStorageStr(key: string): string {
  try {
    return localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function writeStorageStr(key: string, val: string) {
  try {
    localStorage.setItem(key, val);
  } catch {}
}

function readCachedManifest(): VersionManifest | null {
  try {
    const raw = readStorageStr(LAST_MANIFEST_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.schemaVersion === 1 && parsed.shells) {
      return parsed as VersionManifest;
    }
  } catch {}
  return null;
}

function writeCachedManifest(manifest: VersionManifest) {
  try {
    writeStorageStr(LAST_MANIFEST_STORAGE_KEY, JSON.stringify(manifest));
  } catch {}
}

async function readLocalWebMeta(force = false): Promise<Record<string, any> | null> {
  const now = Date.now();
  if (!force && webMetaCache && now - webMetaCache.ts < LOCAL_META_TTL_MS) {
    return webMetaCache.value;
  }
  if (!force && webMetaInFlight) {
    return await webMetaInFlight;
  }
  const run = (async () => {
    try {
      const res = await fetch("./web-meta.json", { cache: "no-store" });
      if (!res.ok) return null;
      const json = (await res.json()) as Record<string, any>;
      webMetaCache = { value: json, ts: Date.now() };
      return json;
    } catch {
      return null;
    }
  })().finally(() => {
    if (webMetaInFlight === run) webMetaInFlight = null;
  });
  webMetaInFlight = run;
  return await run;
}

function resolveCurrentPlatform(): UpdateTargetPlatform {
  if (typeof window !== "undefined" && window.twinklebotDesktop?.isElectron) {
    return "desktop";
  }
  if (isNativeMobileContainer() || isMobileAppTarget()) {
    const mp = getMobilePlatform();
    if (mp === "android" || mp === "ios") return mp;
    return "android";
  }
  return "web";
}

function detectBrowserDesktopArch(): string {
  if (typeof window !== "undefined" && window.twinklebotDesktop?.platform) {
    return `${window.twinklebotDesktop.platform}-${window.twinklebotDesktop.arch || "arm64"}`;
  }
  const ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "").toLowerCase() : "";
  if (ua.includes("win")) return "win32-x64";
  if (ua.includes("linux")) return "linux-x64";
  return "darwin-arm64";
}

export function computeUpdateDecisionKey(decision: CompatibilityDecision | null): string {
  if (!decision || decision.status === "up-to-date") return "";
  if (decision.status === "ota-available") {
    if (decision.otaKind === "core" && decision.coreBundle?.coreBuild) {
      return `core:${decision.coreBundle.coreBuild}`;
    }
    if (decision.otaBundle?.webBuild) {
      return `ota:${decision.otaBundle.webBuild}`;
    }
  }
  if (decision.status === "shell-update-required" && decision.shellUpdate?.latestVersion) {
    return `shell:${decision.shellUpdate.latestVersion}:${decision.shellUpdate.latestBuildCode || 0}`;
  }
  return `${decision.status}:${decision.latestCoreBuild || decision.latestWebBuild || decision.releaseTag || ""}`;
}

/**
 * Runtime feature gate for multi-node deployments (e.g. mobile switching between a v1.2.0 LAN server
 * and a v1.3.0 Cloud server). Baseline v1.2.0 capabilities are always enabled on >=1.2.0 nodes.
 */
export function hasConnectedNodeCapability(
  capability: string,
  stateSnapshot: { diagnostics?: any } | null = getState()
): boolean {
  return nodeSupportsCapability(capability, stateSnapshot?.diagnostics);
}

/**
 * Re-evaluates the connected backend node's version status whenever `/api/system/diagnostics`
 * completes (such as after switching between LAN and Cloud accounts), without re-querying GitHub.
 */
export function syncConnectedNodeStatusWithManifest(diagnosticsOverride?: any) {
  const s = getState();
  const diag = diagnosticsOverride !== undefined ? diagnosticsOverride : s.diagnostics;
  const manifest = s.updateState?.latestManifest as VersionManifest | null;
  const connectedNodeStatus = evaluateConnectedNodeStatus(manifest, diag);
  setState((prev) => ({
    updateState: {
      ...prev.updateState,
      connectedNodeStatus,
    },
  }));
}

function areLocalMetaEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.platform === b.platform &&
    a.desktopArch === b.desktopArch &&
    a.githubRepo === b.githubRepo &&
    a.nativeVersion === b.nativeVersion &&
    a.nativeBuildCode === b.nativeBuildCode &&
    a.activeWebBuild === b.activeWebBuild &&
    a.usingBuiltIn === b.usingBuiltIn &&
    a.lastRollbackReason === b.lastRollbackReason &&
    a.supportsCoreOta === b.supportsCoreOta &&
    a.activeCoreBuild === b.activeCoreBuild &&
    a.activeCoreVersion === b.activeCoreVersion &&
    (a.deferredSwitch?.buildId || "") === (b.deferredSwitch?.buildId || "") &&
    Number(a.deferredSwitch?.activeRunCount || 0) === Number(b.deferredSwitch?.activeRunCount || 0)
  );
}

export async function refreshLocalUpdateMetadata(opts: { force?: boolean } = {}) {
  const force = Boolean(opts.force);
  const existingLocalMeta = getState().updateState?.localMeta;
  if (!force && existingLocalMeta && Date.now() - lastLocalMetaSyncAt < LOCAL_META_TTL_MS) {
    return existingLocalMeta;
  }
  if (!force && localMetaInFlight) {
    return await localMetaInFlight;
  }

  const run = (async () => {
    const platform = resolveCurrentPlatform();
    const webMeta = await readLocalWebMeta(force);
    const diag = getState().diagnostics;

    let desktopArch = detectBrowserDesktopArch();
    let nativeVersion = String(webMeta?.appVersion || diag?.appVersion || "1.0.0");
    let nativeBuildCode: number | undefined;
    let activeWebBuild = String(webMeta?.webBuild || diag?.webBuild || "");
    let usingBuiltIn = true;
    let lastRollbackReason = "";
    let supportsCoreOta = false;
    let activeCoreBuild = "";
    let activeCoreVersion = "";
    let deferredSwitch: {
      buildId: string;
      queuedAt?: number;
      activeRunCount: number;
    } | null = null;

    if (platform === "desktop" && window.twinklebotDesktop?.getOtaStatus) {
      try {
        const st = await window.twinklebotDesktop.getOtaStatus();
        if (st) {
          if (st.platformArch) desktopArch = String(st.platformArch);
          nativeVersion = String(st.builtInAppVersion || nativeVersion);
          usingBuiltIn = st.usingBuiltIn !== false;
          lastRollbackReason = String(st.lastRollbackReason || "");
          supportsCoreOta = Boolean(st.supportsCoreOta);
          if (st.activeCoreBuild) {
            activeCoreBuild = String(st.activeCoreBuild);
          }
          if (st.activeCoreVersion) {
            activeCoreVersion = String(st.activeCoreVersion);
          }
          if (st.deferredSwitch && typeof st.deferredSwitch === "object" && st.deferredSwitch.buildId) {
            deferredSwitch = {
              buildId: String(st.deferredSwitch.buildId),
              queuedAt: Number(st.deferredSwitch.queuedAt || 0) || undefined,
              activeRunCount: Number(st.deferredSwitch.activeRunCount || 0),
            };
          }
          if (st.activeWebMeta?.webBuild) {
            activeWebBuild = String(st.activeWebMeta.webBuild);
          } else if (st.activeBuild) {
            activeWebBuild = String(st.activeBuild);
          }
        }
      } catch {}
    } else if ((platform === "ios" || platform === "android") && isNativeMobileContainer()) {
      const st = await getMobileWebUpdaterState();
      if (st) {
        nativeVersion = String(st.nativeVersion || nativeVersion);
        if (typeof st.nativeBuildCode === "number") {
          nativeBuildCode = st.nativeBuildCode;
        }
        usingBuiltIn = st.usingBuiltIn !== false;
        lastRollbackReason = String(st.lastRollbackReason || "");
        if (st.activeWebBuild) {
          activeWebBuild = String(st.activeWebBuild);
        }
      }
    }

    const githubRepo = String(webMeta?.githubRepo || DEFAULT_GITHUB_REPO).trim() || DEFAULT_GITHUB_REPO;
    const resolvedWebBuild = activeWebBuild || `${nativeVersion}-builtin`;
    const localMeta = {
      platform,
      desktopArch,
      githubRepo,
      nativeVersion,
      nativeBuildCode,
      activeWebBuild: resolvedWebBuild,
      usingBuiltIn,
      lastRollbackReason,
      supportsCoreOta,
      activeCoreBuild: activeCoreBuild || (supportsCoreOta ? resolvedWebBuild : ""),
      activeCoreVersion: activeCoreVersion || nativeVersion,
      deferredSwitch,
    };

    lastLocalMetaSyncAt = Date.now();
    setState((prev) => {
      const manifestToEval =
        (prev.updateState.latestManifest as VersionManifest | null) || readCachedManifest();
      const nextDismissedKey =
        prev.updateState.dismissedVersionKey || readStorageStr(DISMISSED_KEY_STORAGE_KEY);
      if (
        areLocalMetaEqual(prev.updateState.localMeta, localMeta) &&
        prev.updateState.latestManifest === manifestToEval &&
        prev.updateState.dismissedVersionKey === nextDismissedKey
      ) {
        return prev;
      }
      const decision = manifestToEval
        ? evaluateUpdateCompatibility(manifestToEval, {
            platform: localMeta.platform,
            desktopArch: localMeta.desktopArch,
            nativeVersion: localMeta.nativeVersion,
            nativeBuildCode: localMeta.nativeBuildCode,
            activeWebBuild: localMeta.activeWebBuild,
            supportsCoreOta: localMeta.supportsCoreOta,
            activeCoreBuild: localMeta.activeCoreBuild || undefined,
            locale: getActiveLocale(),
          })
        : prev.updateState.decision;
      return {
        updateState: {
          ...prev.updateState,
          localMeta,
          latestManifest: manifestToEval,
          decision,
          connectedNodeStatus: evaluateConnectedNodeStatus(
            manifestToEval,
            prev.diagnostics
          ),
          dismissedVersionKey: nextDismissedKey,
        },
      };
    });
    return localMeta;
  })().finally(() => {
    if (localMetaInFlight === run) localMetaInFlight = null;
  });
  localMetaInFlight = run;
  return await run;
}

/**
 * Confirms to the Desktop / Mobile native watchdog that the booted frontend rendered cleanly.
 * Clears the 5-second auto-rollback timer if an OTA update is pending verification.
 */
export async function confirmBootedWebBundleReady() {
  const webMeta = await readLocalWebMeta();
  const webBuild = webMeta?.webBuild ? String(webMeta.webBuild) : undefined;
  const platform = resolveCurrentPlatform();

  if (platform === "desktop" && window.twinklebotDesktop?.confirmWebOta) {
    try {
      await window.twinklebotDesktop.confirmWebOta(webBuild);
    } catch {}
  } else if ((platform === "ios" || platform === "android") && isNativeMobileContainer()) {
    await confirmMobileWebOtaReady(webBuild);
  }

  await refreshLocalUpdateMetadata();
}

function synthesizeFromReleasesArray(releases: any[]): VersionManifest | null {
  if (!Array.isArray(releases) || releases.length === 0) return null;
  const semverRels = releases
    .filter((r) => r && !r.draft && /^v\d+\.\d+\.\d+/i.test(String(r.tag_name || "")))
    .sort((a, b) =>
      compareSemver(String(b.tag_name || "0.0.0"), String(a.tag_name || "0.0.0"))
    );
  const top = semverRels[0] || releases.find((r) => !r.draft) || releases[0];
  if (!top) return null;
  const tag = String(top.tag_name || "v1.0.0");
  const ver = /^v\d+\.\d+\.\d+/i.test(tag) ? tag.replace(/^v/i, "") : "1.0.0";
  const releaseUrl = String(
    top.html_url || `https://github.com/${DEFAULT_GITHUB_REPO}/releases`
  );
  const allAssets = [
    ...(Array.isArray(top.assets) ? top.assets : []),
    ...releases.flatMap((r) => (Array.isArray(r?.assets) ? r.assets : [])),
  ];

  const desktopAssets: Partial<Record<DesktopArchKey, PlatformBinaryAsset>> = {};
  const findAsset = (re: RegExp) =>
    allAssets.find((a: any) => re.test(String(a?.name || "")) && a?.browser_download_url);
  const macArm = findAsset(/arm64.*\.dmg$/i);
  const winExe = findAsset(/\.exe$/i);
  const linuxApp = findAsset(/\.AppImage$/i);
  if (macArm) {
    desktopAssets["darwin-arm64"] = {
      fileName: String(macArm.name),
      downloadUrl: String(macArm.browser_download_url),
      sizeBytes: Number(macArm.size || 0) || undefined,
    };
  }
  if (winExe) {
    desktopAssets["win32-x64"] = {
      fileName: String(winExe.name),
      downloadUrl: String(winExe.browser_download_url),
      sizeBytes: Number(winExe.size || 0) || undefined,
    };
  }
  if (linuxApp) {
    desktopAssets["linux-x64"] = {
      fileName: String(linuxApp.name),
      downloadUrl: String(linuxApp.browser_download_url),
      sizeBytes: Number(linuxApp.size || 0) || undefined,
    };
  }
  const apk = findAsset(/release\.apk$/i) || findAsset(/\.apk$/i);

  return {
    schemaVersion: 1,
    generatedAt: String(top.published_at || new Date().toISOString()),
    releaseTag: tag,
    releaseUrl,
    releaseNotes: String(top.body || "").trim() || tr("ota.releaseNotesFallback", { tag }),
    webBuild: `${ver}-release`,
    shells: {
      desktop: {
        latestVersion: ver,
        minVersionForOta: "1.0.0",
        downloadUrl: releaseUrl,
        assets: desktopAssets,
      },
      android: {
        latestVersion: ver,
        minVersionForOta: "1.0.0",
        fileName: apk?.name,
        downloadUrl: apk?.browser_download_url || releaseUrl,
      },
      ios: { latestVersion: ver, minVersionForOta: "1.0.0" },
    },
    backend: {
      latestVersion: ver,
      minCompatibleVersion: "1.0.0",
      apiCapabilities: [...CURRENT_API_CAPABILITIES],
    },
    bundles: {},
  };
}

function makeUpdaterError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

async function fetchGithubManifestAuthoritative(
  platform: UpdateTargetPlatform,
  force: boolean,
  githubRepo = DEFAULT_GITHUB_REPO
): Promise<VersionManifest> {
  // 1. Desktop Electron Main IPC: direct Node fetch against zero-quota GitHub CDN
  if (platform === "desktop" && window.twinklebotDesktop?.checkGithubManifest) {
    const res = await window.twinklebotDesktop.checkGithubManifest({ force });
    if (res?.manifest && res.manifest.schemaVersion === 1) {
      return res.manifest as VersionManifest;
    }
    if (res && res.ok === false) {
      throw makeUpdaterError(
        String(res.code || "GITHUB_UNREACHABLE"),
        String(res.error || tr("ota.errCheckFailed"))
      );
    }
  }

  // 2. Native iOS / Android: direct URLSession / HttpURLConnection against zero-quota GitHub CDN (zero CORS, works even before pairing any host!)
  if ((platform === "ios" || platform === "android") && isNativeMobileContainer()) {
    const bucket = Math.floor(Date.now() / 60_000);
    const cdnUrls = [
      `https://github.com/${githubRepo}/releases/download/${OTA_CHANNEL_TAG}/version-manifest.json?cb=${bucket}`,
      `https://github.com/${githubRepo}/releases/latest/download/version-manifest.json?cb=${bucket}`,
    ];
    for (const url of cdnUrls) {
      try {
        const parsed = await fetchMobileGithubJson(url);
        if (parsed && parsed.schemaVersion === 1 && parsed.shells) {
          return parsed as VersionManifest;
        }
      } catch {}
    }
    try {
      const releases = await fetchMobileGithubJson(
        `https://api.github.com/repos/${githubRepo}/releases?per_page=6`
      );
      if (Array.isArray(releases)) {
        for (const rel of releases) {
          const asset = (rel?.assets || []).find(
            (a: any) => String(a?.name || "").toLowerCase() === "version-manifest.json"
          );
          if (asset?.browser_download_url) {
            try {
              const m = await fetchMobileGithubJson(asset.browser_download_url);
              if (m && m.schemaVersion === 1 && m.shells) return m as VersionManifest;
            } catch {}
          }
        }
        const synth = synthesizeFromReleasesArray(releases);
        if (synth) return synth;
        throw makeUpdaterError(
          "NO_PUBLISHED_RELEASE",
          tr("ota.errNoPublishedRelease", { repo: githubRepo })
        );
      }
    } catch (mobileErr: any) {
      if (mobileErr?.code === "NO_PUBLISHED_RELEASE") throw mobileErr;
      const msg = String(mobileErr?.message || "");
      if (msg.includes("404")) {
        throw makeUpdaterError(
          "NO_PUBLISHED_RELEASE",
          tr("ota.errNoPublicRelease", { repo: githubRepo })
        );
      }
      if (msg.includes("403") || msg.includes("429")) {
        throw makeUpdaterError("GITHUB_RATE_LIMITED", tr("ota.errGithubRateLimit"));
      }
    }
  }

  // 3. Connected backend proxy (/api/system/updates/check) for Web Browser or fallback
  const s = getState();
  if (platform === "web" || Boolean(s.activeBaseUrl && !s.lanNodeOffline)) {
    let proxyRes: any = null;
    try {
      proxyRes = await apiJson(
        `/api/system/updates/check${force ? "?force=1" : ""}`,
        { suppressLanOfflineModal: true }
      );
    } catch {
      proxyRes = null;
    }
    if (proxyRes?.ok && proxyRes?.manifest && proxyRes.manifest.schemaVersion === 1) {
      return proxyRes.manifest as VersionManifest;
    }
    if (proxyRes && proxyRes.ok === false) {
      throw makeUpdaterError(
        String(proxyRes.code || "GITHUB_UNREACHABLE"),
        String(proxyRes.error || tr("ota.errCheckFailed"))
      );
    }
  }

  // 4. Direct browser REST fallback (only when no backend proxy responded)
  const apiRes = await fetch(
    `https://api.github.com/repos/${githubRepo}/releases?per_page=6`,
    {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (!apiRes.ok) {
    if (apiRes.status === 404) {
      throw makeUpdaterError(
        "NO_PUBLISHED_RELEASE",
        tr("ota.errNoPublicRelease", { repo: githubRepo })
      );
    }
    if (apiRes.status === 403 || apiRes.status === 429) {
      throw makeUpdaterError("GITHUB_RATE_LIMITED", tr("ota.errGithubRateLimit"));
    }
    throw makeUpdaterError(
      "GITHUB_UNREACHABLE",
      tr("ota.errGithubHttp", { status: apiRes.status })
    );
  }
  const releases = (await apiRes.json()) as any[];
  const synth = synthesizeFromReleasesArray(releases);
  if (!synth) {
    throw makeUpdaterError("NO_PUBLISHED_RELEASE", tr("ota.errGithubEmpty"));
  }
  return synth;
}

export async function checkForAppUpdates({
  force = false,
  silent = false,
}: { force?: boolean; silent?: boolean } = {}) {
  if (checkInFlight) return await checkInFlight;

  const nowBefore = Date.now();
  const lastStored = Number(readStorageStr(LAST_CHECK_STORAGE_KEY) || 0);
  if (!force && silent) {
    if (sessionLastSilentCheckAt > 0 && nowBefore - sessionLastSilentCheckAt < AUTO_CHECK_INTERVAL_MS) {
      return await refreshLocalUpdateMetadata();
    }
    if (lastStored > 0 && nowBefore - lastStored < COLD_START_CHECK_COOLDOWN_MS) {
      sessionLastSilentCheckAt = lastStored;
      return await refreshLocalUpdateMetadata();
    }
  }

  const run = async () => {
    setState((prev) => ({
      updateState: {
        ...prev.updateState,
        checking: true,
        error: "",
        errorCode: "",
      },
    }));

    try {
      const localMeta = await refreshLocalUpdateMetadata({ force: true });
      const manifest = await fetchGithubManifestAuthoritative(
        localMeta.platform,
        force,
        localMeta.githubRepo || DEFAULT_GITHUB_REPO
      );

      const env: LocalUpdateEnv = {
        platform: localMeta.platform,
        desktopArch: localMeta.desktopArch,
        nativeVersion: localMeta.nativeVersion,
        nativeBuildCode: localMeta.nativeBuildCode,
        activeWebBuild: localMeta.activeWebBuild,
        supportsCoreOta: localMeta.supportsCoreOta,
        activeCoreBuild: localMeta.activeCoreBuild || undefined,
        locale: getActiveLocale(),
      };
      const decision = evaluateUpdateCompatibility(manifest, env);
      const connectedNodeStatus = evaluateConnectedNodeStatus(
        manifest,
        getState().diagnostics
      );
      const now = Date.now();
      sessionLastSilentCheckAt = now;
      writeStorageStr(LAST_CHECK_STORAGE_KEY, String(now));
      writeCachedManifest(manifest);

      setState((prev) => ({
        updateState: {
          ...prev.updateState,
          checking: false,
          lastCheckedAt: now,
          error: "",
          errorCode: "",
          latestManifest: manifest,
          decision,
          connectedNodeStatus,
        },
      }));
      return decision;
    } catch (err: any) {
      setState((prev) => ({
        updateState: {
          ...prev.updateState,
          checking: false,
          lastCheckedAt: Date.now(),
          error: String(err?.message || tr("ota.errCheckFailed")),
          errorCode: String(err?.code || "GITHUB_UNREACHABLE"),
        },
      }));
      return null;
    } finally {
      checkInFlight = null;
    }
  };

  checkInFlight = run();
  return await checkInFlight;
}

function attachDesktopOtaProgressListener() {
  unsubDesktopProgress?.();
  unsubDesktopProgress =
    window.twinklebotDesktop?.onOtaProgress?.((ev: any) => {
      const phase = String(ev?.phase || "downloading");
      const isWaitingIdle = phase === "waiting_idle";
      const isSwitching = phase === "applying" || phase === "rollback";
      setState((prev) => ({
        updateState: {
          ...prev.updateState,
          applying: isWaitingIdle ? false : isSwitching ? true : prev.updateState.applying,
          coreSwitchInProgress: isSwitching
            ? true
            : phase === "error"
              ? false
              : prev.updateState.coreSwitchInProgress,
          localMeta:
            isWaitingIdle && prev.updateState.localMeta
              ? {
                  ...prev.updateState.localMeta,
                  deferredSwitch: {
                    buildId: String(
                      ev?.coreBuild ||
                        ev?.webBuild ||
                        prev.updateState.localMeta.deferredSwitch?.buildId ||
                        ""
                    ),
                    activeRunCount: Number(ev?.activeRunCount || 0),
                  },
                }
              : prev.updateState.localMeta,
          progress: {
            phase,
            percent: Number(ev?.percent || 0),
            message: String(ev?.message || ""),
            activeRunCount:
              typeof ev?.activeRunCount === "number" ? ev.activeRunCount : undefined,
            coreBuild: ev?.coreBuild ? String(ev.coreBuild) : undefined,
            webBuild: ev?.webBuild ? String(ev.webBuild) : undefined,
          },
        },
      }));
    }) || null;
}

export async function applyAvailableOtaUpdate(): Promise<{
  queuedForIdle?: boolean;
  activeRunCount?: number;
} | void> {
  const st = getState().updateState;
  const decision = st.decision as CompatibilityDecision | null;
  if (!decision) return;

  if (decision.status === "reload-required") {
    window.location.reload();
    return;
  }

  if (decision.status !== "ota-available" || (!decision.otaBundle && !decision.coreBundle)) {
    throw new Error(decision.reason || tr("ota.errNoOtaBundle"));
  }

  const platform = st.localMeta?.platform || resolveCurrentPlatform();
  const isCoreOta =
    platform === "desktop" &&
    decision.otaKind === "core" &&
    Boolean(decision.coreBundle) &&
    Boolean(window.twinklebotDesktop?.applyCoreOta || window.twinklebotDesktop?.applyWebOta);

  setState((prev) => ({
    updateState: {
      ...prev.updateState,
      applying: true,
      coreSwitchInProgress: false,
      error: "",
      progress: {
        phase: "downloading",
        percent: 10,
        message: isCoreOta
          ? tr("ota.downloadingCore")
          : tr("ota.downloadingWeb"),
      },
    },
  }));

  let shouldKeepDesktopProgress = false;
  try {
    if (isCoreOta && decision.coreBundle) {
      attachDesktopOtaProgressListener();
      const applyFn =
        window.twinklebotDesktop?.applyCoreOta || window.twinklebotDesktop?.applyWebOta;
      const res = await applyFn({
        bundleUrl: decision.coreBundle.bundleUrl,
        sha256: decision.coreBundle.sha256,
        coreBuild: decision.coreBundle.coreBuild,
        webBuild: decision.coreBundle.webBuild,
      });
      if (res?.queuedForIdle) {
        shouldKeepDesktopProgress = true;
        const activeRunCount = Number(res.activeRunCount || 1);
        setState((prev) => ({
          updateState: {
            ...prev.updateState,
            applying: false,
            coreSwitchInProgress: false,
            localMeta: prev.updateState.localMeta
              ? {
                  ...prev.updateState.localMeta,
                  deferredSwitch: res.deferredSwitch || {
                    buildId: decision.coreBundle!.coreBuild,
                    activeRunCount,
                  },
                }
              : prev.updateState.localMeta,
            progress: {
              phase: "waiting_idle",
              percent: 90,
              activeRunCount,
              coreBuild: decision.coreBundle!.coreBuild,
              webBuild: decision.coreBundle!.webBuild,
              message: tr("ota.waitingIdle", { count: activeRunCount }),
            },
          },
        }));
        return { queuedForIdle: true, activeRunCount };
      }
      return { queuedForIdle: false, activeRunCount: 0 };
    } else if (platform === "desktop" && decision.otaBundle && window.twinklebotDesktop?.applyWebOta) {
      attachDesktopOtaProgressListener();
      await window.twinklebotDesktop.applyWebOta({
        bundleUrl: decision.otaBundle.bundleUrl,
        sha256: decision.otaBundle.sha256,
        webBuild: decision.otaBundle.webBuild,
      });
    } else if (
      (platform === "ios" || platform === "android") &&
      isNativeMobileContainer() &&
      decision.otaBundle
    ) {
      const bundle = decision.otaBundle;
      unsubMobileProgress?.();
      unsubMobileProgress = onMobileWebOtaProgress((ev: any) => {
        setState((prev) => ({
          updateState: {
            ...prev.updateState,
            progress: {
              phase: String(ev?.phase || "downloading"),
              percent: Number(ev?.percent || 0),
              message: String(ev?.message || ""),
            },
          },
        }));
      });
      await downloadAndApplyMobileWebOta({
        url: bundle.bundleUrl,
        sha256: bundle.sha256,
        webBuild: bundle.webBuild,
      });
    } else {
      throw new Error(tr("ota.errUnsupportedEnv"));
    }
  } catch (err: any) {
    setState((prev) => ({
      updateState: {
        ...prev.updateState,
        applying: false,
        coreSwitchInProgress: false,
        progress: null,
        error: String(err?.message || tr("ota.errOtaFailed")),
      },
    }));
    throw err;
  } finally {
    if (!shouldKeepDesktopProgress) {
      unsubDesktopProgress?.();
      unsubDesktopProgress = null;
    }
    unsubMobileProgress?.();
    unsubMobileProgress = null;
    invalidateLocalUpdateMetadataCache();
  }
}

export async function forceSwitchCoreOtaNow() {
  if (!window.twinklebotDesktop?.forceSwitchCoreOta) {
    throw new Error(tr("ota.errForceSwitchUnsupported"));
  }
  attachDesktopOtaProgressListener();
  setState((prev) => ({
    updateState: {
      ...prev.updateState,
      applying: true,
      coreSwitchInProgress: true,
      error: "",
      progress: {
        phase: "applying",
        percent: 92,
        message: tr("ota.forceSwitching"),
      },
    },
  }));
  try {
    return await window.twinklebotDesktop.forceSwitchCoreOta();
  } catch (err: any) {
    setState((prev) => ({
      updateState: {
        ...prev.updateState,
        applying: false,
        coreSwitchInProgress: false,
        progress: null,
        error: String(err?.message || tr("ota.errForceSwitchFailed")),
      },
    }));
    unsubDesktopProgress?.();
    unsubDesktopProgress = null;
    throw err;
  }
}

export async function cancelDeferredCoreOta() {
  unsubDesktopProgress?.();
  unsubDesktopProgress = null;
  try {
    await window.twinklebotDesktop?.cancelDeferredCoreOta?.();
  } finally {
    setState((prev) => ({
      updateState: {
        ...prev.updateState,
        applying: false,
        coreSwitchInProgress: false,
        localMeta: prev.updateState.localMeta
          ? { ...prev.updateState.localMeta, deferredSwitch: null }
          : prev.updateState.localMeta,
        progress: null,
      },
    }));
  }
}

export async function downloadOrOpenFullShellUpdate() {
  const st = getState().updateState;
  const decision = st.decision as CompatibilityDecision | null;
  const resolved = decision?.resolvedAsset;
  const shell = decision?.shellUpdate || decision?.optionalShellUpdate;
  const downloadUrl =
    resolved?.downloadUrl ||
    shell?.downloadUrl ||
    decision?.releaseUrl ||
    `https://github.com/${DEFAULT_GITHUB_REPO}/releases`;
  const fileName = resolved?.fileName || shell?.fileName;
  const sha256 = resolved?.sha256 || shell?.sha256;

  if (
    st.localMeta?.platform === "desktop" &&
    window.twinklebotDesktop?.downloadFullInstaller &&
    /\.(dmg|exe|appimage|zip|tar\.gz)$/i.test(downloadUrl)
  ) {
    setState((prev) => ({
      updateState: {
        ...prev.updateState,
        applying: true,
        error: "",
        progress: {
          phase: "downloading",
          percent: 15,
          message: tr("ota.downloadingInstaller", { fileName: fileName || "" }),
        },
      },
    }));
    unsubDesktopProgress?.();
    unsubDesktopProgress = window.twinklebotDesktop.onOtaProgress?.((ev: any) => {
      setState((prev) => ({
        updateState: {
          ...prev.updateState,
          progress: {
            phase: String(ev?.phase || "downloading"),
            percent: Number(ev?.percent || 0),
            message: String(ev?.message || ""),
          },
        },
      }));
    });
    let autoInstalling = false;
    try {
      const res = await window.twinklebotDesktop.downloadFullInstaller({
        downloadUrl,
        fileName,
        sha256,
      });
      if (res?.autoInstall) {
        autoInstalling = true;
        setState((prev) => ({
          updateState: {
            ...prev.updateState,
            applying: true,
            progress: {
              phase: "restarting",
              percent: 100,
              message: tr("ota.restartingForShellUpdate"),
            },
          },
        }));
      }
      return res;
    } finally {
      unsubDesktopProgress?.();
      unsubDesktopProgress = null;
      if (!autoInstalling) {
        setState((prev) => ({
          updateState: { ...prev.updateState, applying: false },
        }));
      }
    }
  }

  window.open(downloadUrl, "_blank", "noopener");
  return { ok: true, autoInstall: false };
}

export function dismissCurrentUpdateNotice() {
  const decision = getState().updateState?.decision as CompatibilityDecision | null;
  const key = computeUpdateDecisionKey(decision);
  if (!key) return;
  writeStorageStr(DISMISSED_KEY_STORAGE_KEY, key);
  setState((prev) => ({
    updateState: {
      ...prev.updateState,
      dismissedVersionKey: key,
    },
  }));
}
