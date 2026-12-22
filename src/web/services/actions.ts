import { startTransition } from "react";
import type { VaultItemKind } from "/shared/entities.js";
import {
  formatLanguageOptionLabel,
  normalizeLanguagePreference,
  type LanguagePreference,
} from "/shared/i18n.js";
import {
  getActiveLocale,
  readStoredLanguagePreference,
  setLocalLanguageState,
  syncLanguageToDomAndStorage,
  tr,
} from "./i18n.js";
import { initializeMobileNotificationPermission, initializeNativeNotificationNavigation } from "./native-notifications.js";
import { initializeMobileAutomationPermissionGuide } from "./mobile-automation-activity.js";
import {
  getResolvedColorMeta,
  normalizeHexColor,
  resolveBotAvatar,
} from "../avatars.js";
import {
  LOCAL_ACCOUNT_ID,
  buildWsUrlFromBase,
  joinBaseUrlAndPath,
  normalizeAccountsState,
  normalizeBaseUrl,
  parseRelayInvite,
  probeRemoteNodeIdentity,
  removeCloudAccount,
  setActiveAccount,
  upsertCloudAccount,
  upsertLanAccount,
} from "/accounts-store.js";
import {
  discoverLanDevices,
  getMobilePlatform,
  isMobileAppTarget,
  onAppForeground,
  scanSubnetForDevices,
  setScreenOrientation,
  storageGet,
  storageSet,
  syncMobileStatusBarStyle,
} from "../mobile-bridge.js";
import {
  isMobileViewport,
  syncMobileChatBottomMetrics,
} from "../mobile-ui.js";
import {
  ACCOUNTS_STORAGE_KEY,
  buildBotComputerSelfHealPrompt,
  getBotComputerInitPrompt,
  getFileManagerLabel,
} from "../state/constants.js";
import {
  computeClientSessionSummary,
  getConfigurableSkillFromSettings,
  isSessionCurrentlyBusy,
  teardownAllPreviewFrames,
} from "../state/helpers.js";
import {
  applySessionRedactedToState,
  dismissErrorCard,
  finalizeOrphanedInteractiveItems,
  getActiveSessionFromState,
  getPrimarySessionFromState,
  getState,
  nextStreamItemId,
  reduceSessionEvent,
  runtimeRefs,
  setState,
  writeUiPrefs,
  type AppState,
  type StreamItem,
} from "../state/store.js";
import {
  apiFetch,
  apiJson,
  apiUrl,
  dismissLanOfflineModal,
  markLanReachable,
} from "./api-client.js";
import {
  connectRealtimeTransport,
  disconnectRealtimeTransport,
  probeActiveTransportOnResume,
  reconnectRealtimeNow,
  syncSessionsAndActiveOnReconnect,
} from "./realtime.js";
import {
  getActiveAccountMeta,
  getNetworkThresholds,
  handleBrowserOnlineChange,
  inspectNavigatorConnectionHint,
  isMobileAccountEnvironment,
  isRemoteAccountOffline,
  isRemoteAccountType,
  markActiveAccountOffline,
  resetNetworkHealthForAccountSwitch,
  shouldShowAccountDisconnectedGate,
} from "./network-monitor.js";
import {
  checkForAppUpdates,
  confirmBootedWebBundleReady,
  hasConnectedNodeCapability,
  invalidateLocalUpdateMetadataCache,
  refreshLocalUpdateMetadata,
  syncConnectedNodeStatusWithManifest,
} from "./ota-updater.js";

/* ==================== SETTINGS METADATA TTL & IN-FLIGHT DEDUP ==================== */
const SETTINGS_REFRESH_TTL_MS = 8_000;
const VAULT_REFRESH_TTL_MS = 8_000;
const DIAGNOSTICS_REFRESH_TTL_MS = 15_000;
const USAGE_REFRESH_TTL_MS = 6_000;
const BILLING_REFRESH_TTL_MS = 8_000;
const DISPLAYS_REFRESH_TTL_MS = 8_000;

let settingsCacheEpoch = -1;
let lastSettingsFetchedAt = 0;
let inflightSettingsRefresh: Promise<void> | null = null;

let vaultCacheEpoch = -1;
let lastVaultFetchedAt = 0;
let inflightVaultRefresh: Promise<void> | null = null;

let diagnosticsCacheEpoch = -1;
let lastDiagnosticsFetchedAt = 0;
let inflightDiagnosticsRefresh: Promise<void> | null = null;

let usageCacheEpoch = -1;
let lastGlobalUsageFetchedAt = 0;
let inflightGlobalUsageRefresh: Promise<void> | null = null;

let billingCacheEpoch = -1;
let lastBillingFetchedAt = 0;
let inflightBillingRefresh: Promise<any> | null = null;

let displaysCacheEpoch = -1;
let lastDisplaysFetchedAt = 0;
let inflightDisplaysRefresh: Promise<void> | null = null;

function resetSettingsDataCaches() {
  lastSettingsFetchedAt = 0;
  inflightSettingsRefresh = null;
  lastVaultFetchedAt = 0;
  inflightVaultRefresh = null;
  lastDiagnosticsFetchedAt = 0;
  inflightDiagnosticsRefresh = null;
  lastGlobalUsageFetchedAt = 0;
  inflightGlobalUsageRefresh = null;
  lastBillingFetchedAt = 0;
  inflightBillingRefresh = null;
  lastDisplaysFetchedAt = 0;
  inflightDisplaysRefresh = null;
  deferredSettingsTasks.clear();
  invalidateLocalUpdateMetadataCache();
}

/* ==================== SETTINGS SCROLL-IDLE DEFERRED UPDATES (`scrollend`) ==================== */
const activeSettingsScrollers = new Set<Element>();
const deferredSettingsTasks = new Map<string, () => void>();
const fallbackScrollTimers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

function flushDeferredSettingsTasks() {
  if (activeSettingsScrollers.size > 0 || deferredSettingsTasks.size === 0) return;
  const tasks = Array.from(deferredSettingsTasks.values());
  deferredSettingsTasks.clear();
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      startTransition(() => {
        for (const fn of tasks) {
          try {
            fn();
          } catch {}
        }
      });
    });
  } else {
    for (const fn of tasks) {
      try {
        fn();
      } catch {}
    }
  }
}

export function bindScrollEndTracking(scroller: Element | null) {
  if (!scroller || (scroller as any).__settingsScrollTracked) return;
  (scroller as any).__settingsScrollTracked = true;

  const markEnded = () => {
    const prevTimer = fallbackScrollTimers.get(scroller);
    if (prevTimer) {
      clearTimeout(prevTimer);
      fallbackScrollTimers.delete(scroller);
    }
    if (activeSettingsScrollers.delete(scroller)) {
      flushDeferredSettingsTasks();
    }
  };

  scroller.addEventListener(
    "scroll",
    () => {
      activeSettingsScrollers.add(scroller);
      const prevTimer = fallbackScrollTimers.get(scroller);
      if (prevTimer) clearTimeout(prevTimer);
      const supportsNativeScrollEnd = typeof window !== "undefined" && "onscrollend" in window;
      const delayMs = supportsNativeScrollEnd ? 420 : 120;
      fallbackScrollTimers.set(
        scroller,
        setTimeout(() => {
          if (!supportsNativeScrollEnd) {
            scroller.dispatchEvent(new CustomEvent("scrollend"));
          } else {
            markEnded();
          }
        }, delayMs)
      );
    },
    { passive: true }
  );

  scroller.addEventListener("scrollend", markEnded, { passive: true });
}

export function isSettingsScrollActive(): boolean {
  const s = getState();
  if (!s.settingsModal.open && !s.mobileSheets.settingsOpen) {
    activeSettingsScrollers.clear();
    return false;
  }
  return activeSettingsScrollers.size > 0;
}

export function runWhenSettingsScrollIdle(key: string, fn: () => void) {
  if (!isSettingsScrollActive()) {
    deferredSettingsTasks.delete(key);
    fn();
    return;
  }
  deferredSettingsTasks.set(key, fn);
}

/* ==================== TOAST & CONFIRM DIALOG ==================== */
export function showToast(msg: unknown) {
  const text = String(msg || "");
  setState({ toast: { open: true, message: text } });
  if (runtimeRefs.toastTimer) clearTimeout(runtimeRefs.toastTimer);
  runtimeRefs.toastTimer = setTimeout(() => {
    setState((prev) => ({ toast: { ...prev.toast, open: false } }));
  }, 2400);
}

export interface ConfirmDialogOptions {
  title?: string;
  message: string;
  detail?: string;
  confirmText?: string;
  cancelText?: string;
  tone?: "danger" | "primary";
}

export function resolveConfirmDialog(confirmed: boolean) {
  const finish = runtimeRefs.confirmResolve;
  runtimeRefs.confirmResolve = null;
  setState((prev) => ({
    confirmDialog: { ...prev.confirmDialog, open: false },
  }));
  finish?.(confirmed);
}

export function showConfirmDialog({
  title = tr("common.confirmAction"),
  message,
  detail = "",
  confirmText = tr("common.confirm"),
  cancelText = tr("common.cancel"),
  tone = "danger",
}: ConfirmDialogOptions): Promise<boolean> {
  if (typeof document === "undefined") {
    return Promise.resolve(false);
  }
  if (runtimeRefs.confirmResolve) {
    const prev = runtimeRefs.confirmResolve;
    runtimeRefs.confirmResolve = null;
    prev(false);
  }
  const resolvedTone = tone === "primary" ? "primary" : "danger";
  return new Promise<boolean>((resolve) => {
    runtimeRefs.confirmResolve = resolve;
    setState({
      confirmDialog: {
        open: true,
        title,
        message,
        detail: String(detail || "").trim(),
        confirmText,
        cancelText,
        tone: resolvedTone,
      },
    });
  });
}

/* ==================== THEME, ACCENT & POPOVERS ==================== */
export function closeAllPopovers() {
  setState({
    openPopover: null,
    selectionToolbar: { open: false, x: 0, y: 0, snippet: "" },
  });
}

export function syncDerivedAccent() {
  const s = getState();
  const primary = getPrimarySessionFromState(s);
  const primaryId = primary?.id || s.primarySessionId || null;
  const active = getActiveSessionFromState(s);
  const av = resolveBotAvatar(active, primaryId);
  const rawColorKey = active?.type === "group" ? "blue" : av.color;
  const rawCustomColor = active?.type === "group" ? null : av.customColor || null;
  const useBotAccent = s.settings?.accentMode === "bot";
  const effectiveKey = useBotAccent ? rawCustomColor || rawColorKey : "black";

  if (s.accentColor !== effectiveKey || s.primarySessionId !== primaryId) {
    setState({
      accentColor: effectiveKey,
      primarySessionId: primaryId,
    });
  }

  if (typeof document !== "undefined") {
    const color = useBotAccent
      ? getResolvedColorMeta(rawColorKey, rawCustomColor)
      : getResolvedColorMeta("black");
    document.documentElement.style.setProperty("--bot-bright-bg", color.bright || "");
    document.documentElement.style.setProperty("--bot-bright-fg", color.brightFg || "");
    document.documentElement.style.setProperty("--bot-bubble-bg", color.bubble || "");
    document.documentElement.style.setProperty("--bot-bubble-fg", color.bubbleFg || "");
  }
}

function syncThemeToDomAndStorage(themeValue: string) {
  if (typeof document === "undefined") return;
  const meta = document.querySelector('meta[name="color-scheme"]') as HTMLMetaElement | null;
  if (meta) {
    meta.content = themeValue === "light" || themeValue === "dark" ? themeValue : "light dark";
  }
  void syncMobileStatusBarStyle(themeValue);
  try {
    if (themeValue === "light" || themeValue === "dark") {
      localStorage.setItem("color-scheme", themeValue);
    } else {
      localStorage.removeItem("color-scheme");
    }
  } catch {}
}

export function applyServerSettingsSnapshot(
  saved: Record<string, any> | null | undefined,
  { isMutation = false }: { isMutation?: boolean } = {}
) {
  if (!saved || typeof saved !== "object") return;
  if (isMutation) {
    runtimeRefs.settingsMutationSeq += 1;
    deferredSettingsTasks.delete("settings");
  }
  const hasServerSpellcheck = typeof saved.spellcheckEnabled === "boolean";
  const serverTheme =
    typeof saved.theme === "string" &&
    (saved.theme === "light" || saved.theme === "dark" || saved.theme === "system")
      ? saved.theme
      : null;
  if (typeof saved.language === "string" && !readStoredLanguagePreference()) {
    syncLanguageToDomAndStorage(normalizeLanguagePreference(saved.language), false);
  }

  setState((prev) => ({
    settings: { ...prev.settings, ...saved },
    ...(hasServerSpellcheck ? { spellcheckEnabled: saved.spellcheckEnabled } : {}),
  }));
  if (hasServerSpellcheck) {
    writeUiPrefs({ spellcheckEnabled: saved.spellcheckEnabled });
  }
  if (serverTheme) {
    syncThemeToDomAndStorage(serverTheme);
  }
  syncDerivedAccent();
}

export async function commitSettingsPatch(
  patch: Record<string, any>,
  opts: { silentError?: boolean } = {}
): Promise<any> {
  const reqEpoch = getState().accountEpoch;
  const mutSeq = ++runtimeRefs.settingsMutationSeq;
  runtimeRefs.settingsMutationsInFlight += 1;
  deferredSettingsTasks.delete("settings");
  try {
    const saved = await apiJson("/api/settings", {
      method: "POST",
      body: JSON.stringify(patch),
    });
    if (reqEpoch === getState().accountEpoch && mutSeq === runtimeRefs.settingsMutationSeq) {
      applyServerSettingsSnapshot(saved, { isMutation: false });
      settingsCacheEpoch = reqEpoch;
      lastSettingsFetchedAt = Date.now();
    } else {
      lastSettingsFetchedAt = 0;
    }
    return saved;
  } catch (err) {
    if (!opts.silentError) throw err;
    return null;
  } finally {
    runtimeRefs.settingsMutationsInFlight = Math.max(
      0,
      runtimeRefs.settingsMutationsInFlight - 1
    );
  }
}

export function applyLanguagePreference(
  languageValue: string,
  persist = false
) {
  const norm: LanguagePreference = normalizeLanguagePreference(languageValue);
  const resolved = setLocalLanguageState(norm);
  if (persist) {
    void commitSettingsPatch({ language: norm }, { silentError: true });
    showToast(
      tr("lang.switchedToast", {
        label: formatLanguageOptionLabel(norm, resolved),
      })
    );
  }
  return resolved;
}

export function applyThemePreference(themeValue: string, persist = false) {
  syncThemeToDomAndStorage(themeValue);
  setState((prev) => ({
    settings: { ...prev.settings, theme: themeValue },
  }));
  syncDerivedAccent();

  if (persist) {
    void commitSettingsPatch({ theme: themeValue }, { silentError: true });
  }
}

export function setSpellcheckPreference(enabled: boolean) {
  const next = Boolean(enabled);
  writeUiPrefs({ spellcheckEnabled: next });
  setState((prev) => ({
    spellcheckEnabled: next,
    settings: { ...prev.settings, spellcheckEnabled: next },
  }));
  void commitSettingsPatch({ spellcheckEnabled: next }, { silentError: true });
}

/* ==================== SCROLL PINNING ==================== */
let pendingScrollBottomRaf = 0;
let pendingScrollBottomTimer = 0;

export function scrollChatStreamToBottom(opts: { guardMs?: number; settle?: boolean } = {}) {
  if (typeof document === "undefined") return;
  const streamEl = document.getElementById("event-stream");
  if (!streamEl) return;
  syncMobileChatBottomMetrics();
  const effectiveGuardMs = Math.max(120, Number(opts?.guardMs) || 0);
  const nextGuard = Math.max(getState().scrollPinGuardUntil || 0, Date.now() + effectiveGuardMs);
  setState({ autoScrollPinned: true, scrollPinGuardUntil: nextGuard });

  const snap = () => {
    const el = document.getElementById("event-stream");
    if (!el || !getState().autoScrollPinned) return;
    setState({
      scrollPinGuardUntil: Math.max(getState().scrollPinGuardUntil || 0, Date.now() + 100),
    });
    el.scrollTop = el.scrollHeight;
  };
  snap();
  if (pendingScrollBottomRaf) cancelAnimationFrame(pendingScrollBottomRaf);
  pendingScrollBottomRaf = requestAnimationFrame(() => {
    pendingScrollBottomRaf = 0;
    snap();
    if (opts?.settle) {
      requestAnimationFrame(snap);
    }
  });
  if (opts?.settle) {
    if (pendingScrollBottomTimer) clearTimeout(pendingScrollBottomTimer);
    pendingScrollBottomTimer = window.setTimeout(() => {
      pendingScrollBottomTimer = 0;
      snap();
    }, 320);
  }
}

/* ==================== BOT SCREEN OVERLAY & NOVNC ==================== */
export function syncBotScreenLandscapeState() {
  const s = getState();
  const isLandscape =
    typeof window !== "undefined" && window.innerWidth > window.innerHeight;
  const nextLandscape = Boolean(s.screenOverlayOpen && isMobileViewport() && isLandscape);
  if (s.landscapeDesktop !== nextLandscape) {
    setState({ landscapeDesktop: nextLandscape });
  }
}

export function setNovncMode(viewOnly: boolean) {
  if (viewOnly && typeof document !== "undefined") {
    const novncFrame = document.getElementById("novnc-frame") as HTMLIFrameElement | null;
    if (novncFrame && document.activeElement === novncFrame) {
      try {
        novncFrame.blur();
      } catch {}
    }
  }
  setState({ takeoverActive: !viewOnly });
}

export function openBotScreenOverlay(targetBotId?: string | null) {
  setState({
    desktopFullscreen: true,
    screenOverlayOpen: true,
    screenConnecting: true,
    ...(targetBotId ? { screenOverlayTargetBotId: targetBotId } : {}),
  });
  if (isMobileViewport()) {
    setScreenOrientation("sensor");
  }
  syncBotScreenLandscapeState();
  void refreshComputerDisplays();
  if (runtimeRefs.connectingTimer) clearTimeout(runtimeRefs.connectingTimer);
  runtimeRefs.connectingTimer = setTimeout(() => {
    setState({ screenConnecting: false });
    void refreshComputerDisplays();
  }, 420);
}

export function closeBotScreenOverlay() {
  setState({
    desktopFullscreen: false,
    screenOverlayOpen: false,
    landscapeDesktop: false,
  });
  if (isMobileViewport()) {
    setScreenOrientation("portrait");
  }
}

export async function handleBotComputerCardActivate() {
  const s = getState();
  const locale = getActiveLocale();
  const compState = s.computerStatus?.state || "ready";
  if (compState === "uncreated") {
    const adminBot = s.sessions.find((item) => item.isAdmin) || getPrimarySessionFromState(s);
    if (!adminBot) {
      showToast(tr("actions.adminBotMissing"));
      return;
    }
    if (s.activeSessionId !== adminBot.id) {
      await selectSession(adminBot.id);
    }
    await sendUserMessage(getBotComputerInitPrompt(locale));
    return;
  }
  if (compState === "creating") {
    showToast(tr("actions.computerCreating"));
    return;
  }
  if (compState === "unsupported") {
    showToast(s.computerStatus?.detail || tr("actions.computerUnsupported"));
    return;
  }
  if (compState === "error" || s.computerStatus?.online === false) {
    const adminBot = s.sessions.find((item) => item.isAdmin) || getPrimarySessionFromState(s);
    if (adminBot && s.computerStatus?.provider !== "cloud-linux") {
      if (s.activeSessionId !== adminBot.id) {
        await selectSession(adminBot.id);
      }
      await sendUserMessage(buildBotComputerSelfHealPrompt(s.computerStatus, locale));
      return;
    }
    openSettingsModal("computer");
    return;
  }
  if (s.config?.novncUrl) {
    openBotScreenOverlay();
  } else {
    openSettingsModal("computer");
  }
}

export async function requestAdminMcpSetup(serverId: "kimi-cu" | "anycu" | "mobile-mcp") {
  const admin = getPrimarySessionFromState(getState());
  if (!admin) {
    showToast(tr("actions.adminBotMissing"));
    return;
  }
  const promptKey =
    serverId === "kimi-cu"
      ? "skills.kimiSetupPrompt"
      : serverId === "anycu"
        ? "skills.anycuSetupPrompt"
        : "skills.mobileSetupPrompt";
  const text = tr(promptKey);
  await apiJson(`/api/sessions/${encodeURIComponent(admin.id)}/messages`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
  closeAppsModal();
  await selectSession(admin.id);
}

export async function requestAdminMemoryGovernance(opts: {
  scope: "bot" | "global";
  botTitle?: string;
}) {
  const s = getState();
  const adminBot = s.sessions.find((item) => item.isAdmin) || getPrimarySessionFromState(s);
  if (!adminBot) {
    showToast(tr("actions.adminBotMissing"));
    return;
  }
  if (s.settingsModal.open) {
    closeSettingsModal();
  }
  if (s.activeSessionId !== adminBot.id) {
    await selectSession(adminBot.id);
  }
  const prompt =
    opts.scope === "global"
      ? tr("memory.consolidatePromptGlobal")
      : tr("memory.consolidatePromptBot", {
          name: String(opts.botTitle || adminBot.title || "Bot").trim(),
        });
  await sendUserMessage(prompt);
}

/* ==================== SESSION MANAGEMENT & EVENT STREAM ==================== */
export function upsertLocalSession(session: any) {
  if (!session?.id) return;
  setState((prev) => {
    const idx = prev.sessions.findIndex((s) => s.id === session.id);
    const nextSessions =
      idx >= 0
        ? prev.sessions.map((s, i) => (i === idx ? { ...s, ...session } : s))
        : [session, ...prev.sessions];
    return { sessions: nextSessions };
  });
  syncDerivedAccent();
}

export function renderEmptyState() {
  teardownAllPreviewFrames({ includeModal: false });
  setState({
    streamItems: [],
    sessionLoading: false,
  });
}

export function resetActiveSessionViewState(
  sessionId: string | null,
  wasSameSession: boolean,
  loading = false
) {
  teardownAllPreviewFrames({ includeModal: true });
  setState({
    activeSessionId: sessionId,
    sessionLoading: loading,
    liveThinkingSummary: "",
    liveTaskList: null,
    taskProgressSeq: 0,
    queuedCount: 0,
    renderedSeqs: new Set<number>(),
    streamItems: [],
    traceItems: [],
    lastClusterTs: 0,
    autoScrollPinned: true,
    stepCount: 0,
    lastRouteLabel: tr("actions.autoRouting"),
    lastRouteReason: "",
    lastRoutePlan: null,
    lastTierPath: "",
    routerUsage: { calls: 0, tokens: 0 },
    botExchangeSheet: { open: false, participants: [], messages: [] },
    traceDrawerOpen: false,
    computerMiniThumbUrl: null,
    ...(!wasSameSession ? { libraryItems: [], libraryExpanded: false } : {}),
  });
  syncDerivedAccent();
}

export function renderEventForActiveSession(evt: any, { replay = false } = {}) {
  const prev = getState();
  const { next, effects } = reduceSessionEvent(prev, evt, {
    replay,
    resolveApiUrl: apiUrl,
  });
  if (next !== prev) {
    setState(next);
  }
  if (effects.shouldRefreshUsage) {
    refreshUsageAndHealth({ force: true }).catch(() => {});
  }
  if (effects.debouncedRefreshUsage) {
    if (runtimeRefs.usageLiveRefreshTimer) clearTimeout(runtimeRefs.usageLiveRefreshTimer);
    runtimeRefs.usageLiveRefreshTimer = setTimeout(() => {
      refreshUsageAndHealth({ force: true }).catch(() => {});
    }, 350);
  }
  if (!replay && evt?.type !== "error_dismissed" && typeof document !== "undefined") {
    const streamEl = document.getElementById("event-stream");
    if (getState().autoScrollPinned && streamEl) {
      streamEl.scrollTop = streamEl.scrollHeight;
      requestAnimationFrame(() => {
        const el = document.getElementById("event-stream");
        if (el && getState().autoScrollPinned) {
          el.scrollTop = el.scrollHeight;
        }
      });
    } else if (!getState().autoScrollPinned && isMobileViewport()) {
      syncMobileChatBottomMetrics();
    }
  }
}

export function dismissSessionErrorCard(
  itemId: string,
  dismissKey?: string,
  seq?: number,
  clientOnly = false
): void {
  const s = getState();
  const activeSessionId = s.activeSessionId;
  const matchedItem = s.streamItems.find(
    (item): item is Extract<StreamItem, { kind: "error" }> =>
      item.kind === "error" && item.id === itemId
  );
  const resolvedSeq =
    typeof seq === "number" && Number.isFinite(seq)
      ? seq
      : matchedItem && typeof matchedItem.seq === "number" && Number.isFinite(matchedItem.seq)
        ? matchedItem.seq
        : undefined;
  const resolvedKey = dismissKey || matchedItem?.dismissKey;
  const isClientOnly = Boolean(clientOnly || matchedItem?.clientOnly);

  // Optimistic local dismissal + localStorage fallback for older backends / offline mode
  dismissErrorCard(itemId, resolvedKey, resolvedSeq);

  if (!activeSessionId || isClientOnly) return;
  if (resolvedSeq === undefined && !resolvedKey) return;

  apiJson(`/api/sessions/${activeSessionId}/errors/dismiss`, {
    method: "POST",
    suppressLanOfflineModal: true,
    body: JSON.stringify({
      ...(resolvedSeq !== undefined ? { seq: resolvedSeq } : {}),
      ...(resolvedKey ? { dismissKey: resolvedKey } : {}),
    }),
  }).catch(() => {
    // Graceful fallback: local dismissal already succeeded (e.g. older backend node)
  });
}

function resolveFallbackObservedModel(session: any, fallbackObservedModel = ""): string {
  const explicitSessionModel = String(session?.model || "")
    .trim()
    .replace(/^models\//i, "");
  if (explicitSessionModel) return explicitSessionModel;
  const prevObserved = String(fallbackObservedModel || "")
    .trim()
    .replace(/^models\//i, "");
  if (prevObserved) return prevObserved;
  const boundMedium = String(getState().settings?.routing?.tiers?.medium?.model || "").trim();
  if (boundMedium) return boundMedium;
  return "gemini-4-argon";
}

function syncUsageStateFromSessionData(session: any, data: any, fallbackObservedModel = "") {
  const lastObservedModel = resolveFallbackObservedModel(session, fallbackObservedModel);
  const usage = session?.usage
    ? {
        input: Number(session.usage.input) || 0,
        output: Number(session.usage.output) || 0,
      }
    : { input: 0, output: 0 };

  let sessionUsageByProviderModel: Record<string, any> = {};
  if (
    Array.isArray(data?.usageSummary?.byProviderBuckets) &&
    data.usageSummary.byProviderBuckets.length > 0
  ) {
    for (const b of data.usageSummary.byProviderBuckets) {
      if (!b?.est || (b.est.totalTokens || 0) <= 0) continue;
      const pmKey = `${b.providerId || "default"}::${b.model || b.est.model}`;
      const prev = sessionUsageByProviderModel[pmKey];
      if (!prev) {
        sessionUsageByProviderModel[pmKey] = {
          input: Number(b.est.inputTokens) || 0,
          output: Number(b.est.outputTokens) || 0,
          cached: Number(b.est.cachedTokens) || 0,
          thoughts: Number(b.est.thoughtTokens) || 0,
          calls: Number(b.calls) || 0,
          costCny: Number(b.est.costCny) || 0,
          costUsd: Number(b.est.costUsd) || 0,
          hasExactCost: true,
        };
      } else {
        prev.input += Number(b.est.inputTokens) || 0;
        prev.output += Number(b.est.outputTokens) || 0;
        prev.cached += Number(b.est.cachedTokens) || 0;
        prev.thoughts += Number(b.est.thoughtTokens) || 0;
        prev.calls += Number(b.calls) || 0;
        prev.costCny += Number(b.est.costCny) || 0;
        prev.costUsd += Number(b.est.costUsd) || 0;
      }
    }
  } else if (session?.usageByProviderModel && typeof session.usageByProviderModel === "object") {
    for (const [k, v] of Object.entries(session.usageByProviderModel)) {
      if (!v || typeof v !== "object") continue;
      sessionUsageByProviderModel[k] = {
        input: Number((v as any).input) || 0,
        output: Number((v as any).output) || 0,
        cached: Number((v as any).cached) || 0,
        thoughts: Number((v as any).thoughts) || 0,
        calls: Number((v as any).calls) || 0,
        ...((v as any).costVersion === 2 && typeof (v as any).costNative === "number"
          ? {
              costNative: Number((v as any).costNative) || 0,
              costCurrency: (v as any).costCurrency,
              costVersion: 2,
            }
          : {}),
      };
    }
  }

  const sessionUsageByModel: Record<string, any> = {};
  if (Array.isArray(data?.usageSummary?.byModel) && data.usageSummary.byModel.length > 0) {
    for (const m of data.usageSummary.byModel) {
      if ((m.totalTokens || 0) <= 0) continue;
      sessionUsageByModel[m.model] = {
        input: Number(m.inputTokens) || 0,
        output: Number(m.outputTokens) || 0,
        cached: Number(m.cachedTokens) || 0,
        thoughts: Number(m.thoughtTokens) || 0,
        calls: Number(m.calls) || 0,
        costCny: Number(m.costCny) || 0,
        costUsd: Number(m.costUsd) || 0,
        hasExactCost: true,
      };
    }
  }

  return {
    lastObservedModel,
    usage,
    sessionUsageByModel,
    sessionUsageByProviderModel,
  };
}

function activeSessionStorageKey(accountId?: string | null): string {
  return `tb_active_session:${String(accountId || LOCAL_ACCOUNT_ID)}`;
}

function saveLastActiveSessionId(sessionId: string) {
  if (!sessionId || typeof sessionStorage === "undefined") return;
  try {
    const accountId = getState().accountsState?.activeAccountId || LOCAL_ACCOUNT_ID;
    sessionStorage.setItem(activeSessionStorageKey(accountId), sessionId);
  } catch {}
}

function readLastActiveSessionId(): string {
  if (typeof sessionStorage === "undefined") return "";
  try {
    const accountId = getState().accountsState?.activeAccountId || LOCAL_ACCOUNT_ID;
    return String(sessionStorage.getItem(activeSessionStorageKey(accountId)) || "").trim();
  } catch {
    return "";
  }
}

export async function selectSession(sessionId: string) {
  if (!sessionId) return;
  saveLastActiveSessionId(sessionId);
  const selectSeq = ++runtimeRefs.selectSessionSeq;
  const opts = runtimeRefs.nextSelectOpts || {};
  runtimeRefs.nextSelectOpts = null;
  const sBefore = getState();
  const beforeRenderedSeqs = new Set(sBefore.renderedSeqs);
  const wasSameSession = sBefore.activeSessionId === sessionId;
  const isSilentReconnectSync = Boolean(opts.preserveScrollIfUnpinned && wasSameSession);
  const beforeStreamItems = isSilentReconnectSync ? new Set(sBefore.streamItems) : null;
  const prevUnread =
    Number(sBefore.sessions.find((s) => s.id === sessionId)?.unreadCount) || 0;

  if (!isSilentReconnectSync) {
    resetActiveSessionViewState(sessionId, wasSameSession, true);
  }

  let data: any;
  try {
    data = await apiJson(`/api/sessions/${sessionId}`);
  } catch (err) {
    if (selectSeq === runtimeRefs.selectSessionSeq && getState().activeSessionId === sessionId) {
      setState({ sessionLoading: false });
      if (isSessionNotFoundError(err)) {
        await applySessionDeletedUI(sessionId);
        return;
      }
    }
    throw err;
  }
  if (selectSeq !== runtimeRefs.selectSessionSeq || getState().activeSessionId !== sessionId) {
    return;
  }

  const session = data.session || {};
  const events: any[] = Array.isArray(data.events) ? data.events : [];
  const liveProgress = getState();
  const newestHistorySeq = events.reduce((max, event) => Math.max(max, Number(event?.seq) || 0), 0);
  // Live events can arrive after the server snapshots chat history.
  const newerLiveItems = liveProgress.streamItems.filter((item) => {
    const itemSeq = "seq" in item && typeof item.seq === "number" ? item.seq : 0;
    if (!Number.isFinite(itemSeq) || itemSeq <= newestHistorySeq) return false;
    if (!isSilentReconnectSync) return true;
    return !beforeStreamItems!.has(item) && !beforeRenderedSeqs.has(itemSeq);
  });
  const preserveNewerProgress = liveProgress.taskProgressSeq > newestHistorySeq &&
    (liveProgress.liveTaskList !== null || events.some((event) => event?.type === "task_progress"));
  const nextQueuedCount = Math.max(0, Number(data.queueLength) || 0);

  const curActiveMap = { ...liveProgress.activeMap };
  if (!preserveNewerProgress && "activeState" in data) {
    if (data.activeState) {
      curActiveMap[sessionId] = data.activeState;
    } else {
      delete curActiveMap[sessionId];
    }
  }
  const effectiveSessionStatus = preserveNewerProgress ? liveProgress.sessionStatus
    : "activeState" in data
      ? data.activeState ||
        (isSessionCurrentlyBusy(session.status) ? "stopped" : session.status) ||
        "idle"
      : curActiveMap[sessionId] || session.status || "idle";

  session.status = effectiveSessionStatus;
  session.unreadCount = 0;

  setState({
    activeMap: curActiveMap,
    sessionStatus: effectiveSessionStatus,
    queuedCount: nextQueuedCount,
  });
  upsertLocalSession(session);

  if (prevUnread > 0) {
    apiJson(`/api/sessions/${sessionId}`, {
      method: "PATCH",
      body: JSON.stringify({ unreadCount: 0, touch: false }),
    }).catch(() => {});
  }

  const sMid = getState();
  const streamEl = typeof document !== "undefined" ? document.getElementById("event-stream") : null;
  const curScrollTop = streamEl ? streamEl.scrollTop : 0;
  const curAutoScrollPinned = sMid.autoScrollPinned;

  let canSkipRebuild = false;
  let appendableNewEvents: any[] | null = null;
  if (isSilentReconnectSync) {
    const isInFlightNewerSeq = (seq: number) =>
      seq > newestHistorySeq && !beforeRenderedSeqs.has(seq);
    const allHaveSeq = events.every((ev) => ev && ev.seq !== undefined);
    if (events.length === 0 && sMid.streamItems.length === 0 && sMid.renderedSeqs.size === 0) {
      canSkipRebuild = true;
    } else if (events.length > 0 && allHaveSeq) {
      const serverSeqSet = new Set(events.map((ev) => ev.seq));
      const allRenderedStillPresent = Array.from(sMid.renderedSeqs).every(
        (seq) => serverSeqSet.has(seq) || isInFlightNewerSeq(Number(seq))
      );
      if (allRenderedStillPresent) {
        const missing = events.filter((ev) => !sMid.renderedSeqs.has(ev.seq));
        if (missing.length === 0) {
          canSkipRebuild = true;
        } else if (sMid.streamItems.length > 0 && sMid.renderedSeqs.size > 0) {
          const maxRenderedSeq = Math.max(...Array.from(sMid.renderedSeqs, Number));
          if (missing.every((ev) => Number(ev.seq) > maxRenderedSeq)) {
            appendableNewEvents = missing;
          }
        }
      }
    } else if (events.length === 0 && sMid.renderedSeqs.size > 0) {
      if (Array.from(sMid.renderedSeqs).every((seq) => isInFlightNewerSeq(Number(seq)))) {
        canSkipRebuild = true;
      }
    }
  }

  if (canSkipRebuild) {
    const usagePatch = syncUsageStateFromSessionData(session, data, getState().lastObservedModel);
    setState((prev) => ({
      ...usagePatch,
      sessionLoading: false,
      ...(isSessionCurrentlyBusy(effectiveSessionStatus)
        ? {}
        : {
            liveThinkingSummary: "",
            liveTaskList: null,
            streamItems: finalizeOrphanedInteractiveItems(
              prev.streamItems,
              tr("actions.previousTurnInterrupted"),
              getActiveLocale()
            ),
          }),
    }));
    syncDerivedAccent();
    if (getState().inspectorTab === "library" || getState().mobileSheets.inspectorOpen || isMobileViewport()) {
      refreshLibrary();
    }
    return;
  }

  if (appendableNewEvents) {
    setState({ isReplaying: true });
    try {
      let working = getState();
      if (prevUnread > 0) {
        working = {
          ...working,
          streamItems: [
            ...working.streamItems,
            { kind: "unread_divider", id: nextStreamItemId("unread") },
          ],
        };
      }
      for (const ev of appendableNewEvents) {
        working = reduceSessionEvent(working, ev, { replay: true, resolveApiUrl: apiUrl }).next;
      }
      if (!isSessionCurrentlyBusy(effectiveSessionStatus)) {
        working = {
          ...working,
          liveThinkingSummary: "",
          liveTaskList: null,
          streamItems: finalizeOrphanedInteractiveItems(
            working.streamItems,
            tr("actions.previousTurnInterrupted"),
            getActiveLocale()
          ),
        };
      }
      setState({
        ...working,
        sessionLoading: false,
        ...syncUsageStateFromSessionData(session, data, working.lastObservedModel),
      });
    } finally {
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => setState({ isReplaying: false }));
      } else {
        setState({ isReplaying: false });
      }
    }
    syncDerivedAccent();
    if (curAutoScrollPinned) {
      scrollChatStreamToBottom({ guardMs: 450, settle: true });
    }
    if (getState().inspectorTab === "library" || getState().mobileSheets.inspectorOpen || isMobileViewport()) {
      refreshLibrary();
    }
    return;
  }

  if (isSilentReconnectSync) {
    resetActiveSessionViewState(sessionId, true);
    setState({ autoScrollPinned: curAutoScrollPinned });
  }

  renderEmptyState();
  setState({ isReplaying: true });
  try {
    let working: any = {
      ...getState(),
      ...(preserveNewerProgress ? {
        liveTaskList: liveProgress.liveTaskList,
        taskProgressSeq: liveProgress.taskProgressSeq,
      } : {}),
      usage: { input: 0, output: 0 },
      sessionUsageByModel: {},
      sessionUsageByProviderModel: {},
      lastObservedModel:
        String(session.model || "")
          .trim()
          .replace(/^models\//i, ""),
    };
    const unreadStartIdx = prevUnread > 0 ? Math.max(0, events.length - prevUnread * 3) : -1;
    events.forEach((ev, idx) => {
      if (idx === unreadStartIdx && prevUnread > 0) {
        working = {
          ...working,
          streamItems: [
            ...working.streamItems,
            { kind: "unread_divider", id: nextStreamItemId("unread") },
          ],
        };
      }
      working = reduceSessionEvent(working, ev, { replay: true, resolveApiUrl: apiUrl }).next;
    });
    for (const item of newerLiveItems) {
      if ("seq" in item && typeof item.seq === "number") working.renderedSeqs.add(item.seq);
    }
    working.streamItems = [...working.streamItems, ...newerLiveItems];
    if (!isSessionCurrentlyBusy(effectiveSessionStatus)) {
      working = {
        ...working,
        liveThinkingSummary: "",
        liveTaskList: null,
        streamItems: finalizeOrphanedInteractiveItems(
          working.streamItems,
          tr("actions.previousTurnInterrupted"),
          getActiveLocale()
        ),
      };
    }
    setState({
      ...working,
      sessionLoading: false,
      ...syncUsageStateFromSessionData(session, data, working.lastObservedModel),
    });
  } finally {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => setState({ isReplaying: false }));
    } else {
      setState({ isReplaying: false });
    }
  }

  syncDerivedAccent();
  if (streamEl) {
    if (opts.preserveScrollIfUnpinned && wasSameSession && !getState().autoScrollPinned) {
      streamEl.scrollTop = curScrollTop;
    } else {
      scrollChatStreamToBottom({ guardMs: 450, settle: true });
    }
  }

  if (getState().inspectorTab === "library" || getState().mobileSheets.inspectorOpen || isMobileViewport()) {
    refreshLibrary();
  }
}

export function applySessionClearedUI(sessionId: string, updatedSession: any = null) {
  if (!sessionId) return;
  if (updatedSession) {
    upsertLocalSession(updatedSession);
  } else {
    const existing = getState().sessions.find((s) => s.id === sessionId);
    if (existing) {
      upsertLocalSession({
        ...existing,
        status: "idle",
        lastMessagePreview: "",
        stepCount: 0,
        unreadCount: 0,
      });
    }
  }
  if (getState().activeSessionId === sessionId) {
    runtimeRefs.selectSessionSeq++;
    renderEmptyState();
    setState({
      sessionLoading: false,
      sessionStatus: "idle",
      renderedSeqs: new Set<number>(),
      taskProgressSeq: 0,
      traceItems: [],
      stepCount: 0,
      usage: { input: 0, output: 0 },
      sessionUsageByModel: {},
      sessionUsageByProviderModel: {},
      liveThinkingSummary: "",
      liveTaskList: null,
      queuedCount: 0,
    });
    syncDerivedAccent();
  }
}

export async function clearSessionHistory(sessionId: string, { skipConfirm = false } = {}) {
  if (!sessionId) return false;
  const target = getState().sessions.find((s) => s.id === sessionId);
  const label = target?.title || tr("actions.currentSession");
  if (!skipConfirm) {
    const ok = await showConfirmDialog({
      title: tr("sidebar.ctxClear"),
      message: tr("actions.clearConfirmMessage", { label }),
      detail: tr("actions.clearConfirmDetail"),
      confirmText: tr("actions.clearConfirmBtn"),
      cancelText: tr("common.cancel"),
      tone: "danger",
    });
    if (!ok) return false;
  }
  const res = await apiJson(`/api/sessions/${sessionId}/clear`, {
    method: "POST",
  });
  applySessionClearedUI(sessionId, res?.session || null);
  showToast(tr("actions.clearedToast", { label }));
  return true;
}

function isSessionNotFoundError(err: any): boolean {
  const status = Number(err?.status ?? err?.statusCode ?? 0);
  if (status === 404) return true;
  return /session not found/i.test(String(err?.message || err || ""));
}

export async function applySessionDeletedUI(sessionId: string) {
  if (!sessionId) return;
  const before = getState();
  const hadSession = before.sessions.some((s) => s.id === sessionId);
  const wasActive = before.activeSessionId === sessionId;
  const hasActiveMap = Object.prototype.hasOwnProperty.call(before.activeMap || {}, sessionId);
  const hasGroupSpeaker = Object.prototype.hasOwnProperty.call(
    before.groupActiveSpeakerBySession || {},
    sessionId
  );
  const hasContextMenu = before.sidebarContextMenu?.sessionId === sessionId;

  if (!hadSession && !wasActive && !hasActiveMap && !hasGroupSpeaker && !hasContextMenu) {
    return;
  }

  let nextSessionsSnapshot: any[] = [];
  setState((prev) => {
    const nextSessions = prev.sessions.filter((s) => s.id !== sessionId);
    nextSessionsSnapshot = nextSessions;
    const nextActiveMap = { ...prev.activeMap };
    delete nextActiveMap[sessionId];
    const nextSpeakers = { ...prev.groupActiveSpeakerBySession };
    delete nextSpeakers[sessionId];
    return {
      sessions: nextSessions,
      activeMap: nextActiveMap,
      groupActiveSpeakerBySession: nextSpeakers,
      ...(prev.sidebarContextMenu?.sessionId === sessionId
        ? { sidebarContextMenu: { ...prev.sidebarContextMenu, sessionId: null } }
        : {}),
    };
  });

  if (wasActive) {
    const fallback = getPrimarySessionFromState(getState()) || nextSessionsSnapshot[0];
    if (fallback && fallback.id !== sessionId) {
      await selectSession(fallback.id);
    } else {
      runtimeRefs.selectSessionSeq++;
      setState({ activeSessionId: null, sessionLoading: false });
      renderEmptyState();
    }
  }

  if (hadSession || wasActive) {
    syncDerivedAccent();
  }
}

export async function deleteSessionWithConfirm(sessionId: string) {
  if (!sessionId) return false;
  const target = getState().sessions.find((s) => s.id === sessionId);
  if (!target) return false;
  if (target.isAdmin) {
    showToast(tr("actions.adminCannotDelete"));
    return false;
  }
  const label = target.title && target.title !== "New Session" ? target.title : tr("actions.newBotFallback");
  const isGroup = target.type === "group";
  const ok = await showConfirmDialog({
    title: isGroup ? tr("sidebar.ctxDeleteGroup") : tr("sidebar.ctxDelete"),
    message: isGroup
      ? tr("actions.deleteGroupConfirmMsg", { label })
      : tr("actions.deleteBotConfirmMsg", { label }),
    detail: isGroup
      ? tr("actions.deleteGroupConfirmDetail")
      : tr("actions.deleteBotConfirmDetail"),
    confirmText: tr("actions.deleteConfirmBtn"),
    cancelText: tr("common.cancel"),
    tone: "danger",
  });
  if (!ok) return false;
  try {
    await apiJson(`/api/sessions/${sessionId}`, { method: "DELETE" });
    await applySessionDeletedUI(sessionId);
    showToast(tr("actions.deletedToast", { label }));
    return true;
  } catch (err: any) {
    if (isSessionNotFoundError(err)) {
      await applySessionDeletedUI(sessionId);
      showToast(tr("actions.deletedToast", { label }));
      return true;
    }
    showToast(tr("actions.deleteFailedToast", { error: err?.message || err }));
    return false;
  }
}

export function applySessionRewoundUI(
  sessionId: string,
  keptEvents: any[] = [],
  updatedSession: any = null
) {
  if (!sessionId) return;
  if (updatedSession) {
    upsertLocalSession(updatedSession);
  }
  if (getState().activeSessionId === sessionId) {
    runtimeRefs.selectSessionSeq++;
    renderEmptyState();
    let working: any = {
      ...getState(),
      sessionStatus: "idle",
      renderedSeqs: new Set<number>(),
      taskProgressSeq: 0,
      traceItems: [],
      stepCount: 0,
      usage: { input: 0, output: 0 },
      sessionUsageByModel: {},
      sessionUsageByProviderModel: {},
      liveThinkingSummary: "",
      liveTaskList: null,
      queuedCount: 0,
      lastClusterTs: 0,
    };
    const safeEvents = Array.isArray(keptEvents) ? keptEvents : [];
    for (const ev of safeEvents) {
      working = reduceSessionEvent(working, ev, { replay: true, resolveApiUrl: apiUrl }).next;
    }
    setState(working);
    syncDerivedAccent();
  }
}

export async function applySessionRedactedUI(
  sessionId: string,
  payload?: { events?: any[]; session?: any; vaultItemId?: string; token?: string }
) {
  if (!sessionId) return;
  if (payload?.session) {
    upsertLocalSession(payload.session);
  }
  if (payload?.vaultItemId) {
    void refreshVault({ force: true });
  }
  if (getState().activeSessionId !== sessionId) {
    return;
  }
  if (Array.isArray(payload?.events) && payload.events.length > 0) {
    setState((prev) => applySessionRedactedToState(prev, sessionId, payload));
    return;
  }
  const reqEpoch = getState().accountEpoch;
  try {
    const data = await apiJson(`/api/sessions/${encodeURIComponent(sessionId)}`);
    if (getState().accountEpoch !== reqEpoch || getState().activeSessionId !== sessionId) {
      return;
    }
    if (data?.session) {
      upsertLocalSession(data.session);
    }
    const events = Array.isArray(data?.events) ? data.events : [];
    setState((prev) => applySessionRedactedToState(prev, sessionId, { events }));
  } catch {}
}

/* ==================== COMPOSER & ATTACHMENTS ==================== */
export function spliceTextAtRange(
  current: string,
  token: string,
  range?: { start: number; end: number } | null
): { nextText: string; nextCursor: number } {
  const text = String(current ?? "");
  const len = text.length;
  const rawStart = range && Number.isFinite(range.start) ? range.start : len;
  const rawEnd = range && Number.isFinite(range.end) ? range.end : rawStart;
  const start = Math.max(0, Math.min(len, Math.trunc(rawStart)));
  const end = Math.max(start, Math.min(len, Math.trunc(rawEnd)));
  const nextText = `${text.slice(0, start)}${token}${text.slice(end)}`;
  return { nextText, nextCursor: start + token.length };
}

export function insertTextAtComposerCursor(
  token: string,
  range?: { start: number; end: number }
): { nextText: string; nextCursor: number } {
  const inputEl =
    typeof document !== "undefined"
      ? (document.getElementById("message-input") as HTMLTextAreaElement | null)
      : null;
  const current = getState().composerText || "";
  const effectiveRange =
    range && Number.isFinite(range.start)
      ? range
      : inputEl && typeof inputEl.selectionStart === "number"
        ? { start: inputEl.selectionStart, end: inputEl.selectionEnd ?? inputEl.selectionStart }
        : { start: current.length, end: current.length };
  const result = spliceTextAtRange(current, token, effectiveRange);
  setState({ composerText: result.nextText });
  if (inputEl && typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      const el = document.getElementById("message-input") as HTMLTextAreaElement | null;
      if (!el) return;
      el.focus?.({ preventScroll: true });
      if (typeof el.setSelectionRange === "function") {
        el.setSelectionRange(result.nextCursor, result.nextCursor);
      }
    });
  }
  return result;
}
const FILE_READ_TIMEOUT_MS = 30_000;

function readFileAsBase64(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    let settled = false;
    const makeReadError = (msg: string) => {
      const err: any = new Error(msg);
      err.code = "FILE_READ_ERROR";
      return err;
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        reader.abort();
      } catch {}
      reject(makeReadError("file read timed out"));
    }, FILE_READ_TIMEOUT_MS);

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    reader.onload = () => {
      finish(() => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const commaIdx = result.indexOf(",");
        resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : "");
      });
    };
    reader.onerror = () => {
      finish(() => reject(makeReadError(reader.error?.message || "file read failed")));
    };
    reader.onabort = () => {
      finish(() => reject(makeReadError("file read aborted")));
    };
    try {
      reader.readAsDataURL(file);
    } catch (err: any) {
      finish(() => reject(makeReadError(err?.message || "file read failed")));
    }
  });
}

export async function uploadAndStageFiles(files: File[]) {
  const startEpoch = getState().accountEpoch;
  for (const file of files) {
    if (!file) continue;
    const fileName = file.name || `paste_${Date.now()}.png`;
    if (file.size > 10 * 1024 * 1024) {
      showToast(tr("actions.fileTooLarge", { name: fileName }));
      continue;
    }
    if (file.size === 0) {
      showToast(tr("actions.fileEmpty", { name: fileName }));
      continue;
    }

    const uploadId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setState((prev) => ({
      uploadingAttachments: [...prev.uploadingAttachments, { id: uploadId, name: fileName }],
    }));

    try {
      const base64 = await readFileAsBase64(file);
      if (getState().accountEpoch !== startEpoch) return;
      if (!base64) {
        showToast(tr("actions.fileReadFailed", { name: fileName }));
        continue;
      }
      const activeSessionId = getState().activeSessionId || "";
      const uploadTimeoutMs = Math.min(
        180_000,
        Math.max(60_000, Math.ceil(file.size / (32 * 1024)) * 1000 + 30_000)
      );
      const uploaded = await apiJson("/api/attachments", {
        method: "POST",
        timeoutMs: uploadTimeoutMs,
        suppressSlowWarning: true,
        skipOfflineEscalation: true,
        body: JSON.stringify({
          name: fileName,
          dataBase64: base64,
          ...(activeSessionId ? { sessionId: activeSessionId } : {}),
        }),
      });
      if (getState().accountEpoch !== startEpoch) return;
      setState((prev) => ({
        pendingAttachments: [...prev.pendingAttachments, uploaded],
      }));
    } catch (err: any) {
      if (err?.code === "STALE_ACCOUNT_EPOCH" || getState().accountEpoch !== startEpoch) {
        return;
      }
      if (err?.code === "FILE_READ_ERROR") {
        showToast(tr("actions.fileReadFailed", { name: fileName }));
      } else if (
        err?.message === "REMOTE_TIMEOUT" ||
        err?.message === "LAN_TIMEOUT" ||
        err?.name === "AbortError"
      ) {
        showToast(tr("actions.uploadTimeout", { name: fileName }));
      } else {
        showToast(
          tr("actions.uploadFailed", {
            name: fileName,
            error: err?.message || tr("actions.requestError"),
          })
        );
      }
    } finally {
      setState((prev) => ({
        uploadingAttachments: prev.uploadingAttachments.filter((u) => u.id !== uploadId),
      }));
    }
  }
}

export function closeNewChatBar() {
  setState({
    newChatBarOpen: false,
    newChatRecipients: [],
    newChatGroupMode: false,
    newChatQuery: "",
  });
}

export function openNewChatBar(groupMode = false) {
  closeAllPopovers();
  setState({
    newChatBarOpen: true,
    newChatGroupMode: groupMode,
    newChatRecipients: [],
    newChatQuery: "",
  });
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      (document.getElementById("new-chat-input") as HTMLInputElement | null)?.focus();
    });
  }
}

export async function sendUserMessage(rawText?: string) {
  const s = getState();
  let text = String(rawText ?? s.composerText ?? "").trim();
  const stagedAttachments = [...s.pendingAttachments];
  const stagedQuotes = [...s.pendingQuotes];
  const stagedReplyTarget = s.replyTarget ? { ...s.replyTarget } : null;

  const msgInputEl =
    typeof document !== "undefined"
      ? (document.getElementById("message-input") as HTMLTextAreaElement | null)
      : null;
  const sendBtnEl =
    typeof document !== "undefined"
      ? (document.getElementById("send-btn") as HTMLButtonElement | null)
      : null;

  const shouldKeepFocus =
    !isMobileViewport() ||
    s.keepInputFocusedOnSend ||
    (typeof document !== "undefined" &&
      (document.activeElement === msgInputEl || document.activeElement === sendBtnEl));

  if (!text && stagedAttachments.length === 0 && stagedQuotes.length === 0) {
    showToast(tr("actions.enterMessage"));
    msgInputEl?.focus();
    setState({ keepInputFocusedOnSend: false });
    return;
  }

  if (stagedAttachments.length > 0) {
    const lines = stagedAttachments.map((att) =>
      att.isMedia
        ? `[图片附件: ${att.name}](${att.url})\n(工作区路径: ${att.path})`
        : `[文件附件: ${att.name} · 路径: ${att.path}]`
    );
    text = `${lines.join("\n")}\n${text}`.trim();
    setState({ pendingAttachments: [] });
  }

  if (s.newChatBarOpen && s.newChatRecipients.length >= 2) {
    const names = s.newChatRecipients.map((b) => b.title).join(getActiveLocale() === "en" ? ", " : "、");
    const group = await apiJson("/api/sessions", {
      method: "POST",
      body: JSON.stringify({
        title: tr("actions.groupDefaultTitle", { names: names.slice(0, 22) }),
        type: "group",
        memberBotIds: s.newChatRecipients.map((b) => b.id),
      }),
    });
    closeNewChatBar();
    upsertLocalSession(group);
    await selectSession(group.id);
  }

  if (s.replyQuote && !stagedReplyTarget) {
    text = `> ${s.replyQuote}\n\n${text}`;
  }
  // Invalidate any in-flight voice recognition session before clearing composerText
  // so late async rec.onresult callbacks cannot write stale transcripts back (PI-012).
  runtimeRefs.voiceSessionSeq = (runtimeRefs.voiceSessionSeq || 0) + 1;
  if (runtimeRefs.speechRec) {
    const activeRec = runtimeRefs.speechRec;
    runtimeRefs.speechRec = null;
    try {
      if (typeof activeRec.abort === "function") {
        activeRec.abort();
      } else if (typeof activeRec.stop === "function") {
        activeRec.stop();
      }
    } catch {}
  }
  setState({
    replyQuote: null,
    replyTarget: null,
    pendingQuotes: [],
    composerText: "",
    isRecordingVoice: false,
    openPopover:
      getState().openPopover === "mention" || getState().openPopover === "vault"
        ? null
        : getState().openPopover,
  });
  if (msgInputEl && msgInputEl.value) {
    msgInputEl.value = "";
  }

  if (!getState().activeSessionId) {
    const created = await apiJson("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ title: "Twinkle" }),
    });
    upsertLocalSession(created);
    await selectSession(created.id);
  }

  const activeSid = getState().activeSessionId!;
  const wasBusy = isSessionCurrentlyBusy(getState().sessionStatus);

  if (!wasBusy) {
    setState((prev) => ({
      streamItems: prev.streamItems.map((it): StreamItem =>
        it.kind === "choice" && it.status === "pending" ? { ...it, status: "superseded" } : it
      ),
    }));
  }

  const sendStartedAt = Date.now();
  const isDeliberateFocusTarget = (target: EventTarget | null): boolean => {
    if (!target || typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) {
      return false;
    }
    if (
      target === msgInputEl ||
      target === sendBtnEl ||
      target === document.body ||
      target === document.documentElement ||
      target.id === "send-btn"
    ) {
      return false;
    }
    if (
      target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      target.isContentEditable
    ) {
      return true;
    }
    return Boolean(
      target.closest(
        ".modal-backdrop, .mobile-sheet, dialog, .floating-menu, .choice-card, .credential-card, .approval-card, .draft-card"
      )
    );
  };

  if (shouldKeepFocus && typeof document !== "undefined" && document.activeElement !== msgInputEl) {
    msgInputEl?.focus?.({ preventScroll: true });
  }
  let userDismissedFocus = false;
  const hasPendingChoiceCard = () =>
    getState().streamItems.some((it) => it.kind === "choice" && it.status === "pending");
  const onBlurAfterSend = (ev: FocusEvent) => {
    const nextTarget =
      ev.relatedTarget || (typeof document !== "undefined" ? document.activeElement : null);
    if (
      !isMobileViewport() ||
      hasPendingChoiceCard() ||
      isDeliberateFocusTarget(nextTarget) ||
      getState().mobileView !== "chat" ||
      (runtimeRefs.lastStreamKeyboardDismissAt || 0) >= sendStartedAt
    ) {
      userDismissedFocus = true;
      return;
    }
    if (shouldKeepFocus && typeof queueMicrotask === "function") {
      queueMicrotask(() => {
        if (userDismissedFocus || typeof document === "undefined") return;
        const cur = getState();
        if (
          isMobileViewport() &&
          cur.activeSessionId === activeSid &&
          cur.mobileView === "chat" &&
          !hasPendingChoiceCard() &&
          document.activeElement !== msgInputEl &&
          !isDeliberateFocusTarget(document.activeElement)
        ) {
          msgInputEl?.focus?.({ preventScroll: true });
        }
      });
    }
  };
  if (msgInputEl) {
    msgInputEl.addEventListener("blur", onBlurAfterSend);
  }
  scrollChatStreamToBottom({ guardMs: 500, settle: true });

  try {
    if (!wasBusy) {
      setState((prev) => ({
        sessionStatus: "running",
        activeMap: { ...prev.activeMap, [activeSid]: "running" },
      }));
    }

    const mobApp = isMobileAppTarget();
    const isMobClient = isMobileViewport() || mobApp;
    const mobPlat = getMobilePlatform();
    const clientSource = isMobClient
      ? {
          deviceKind: "mobile" as const,
          platform: mobApp
            ? mobPlat || "mobile"
            : mobPlat === "ios" || mobPlat === "android"
              ? `${mobPlat}-web`
              : "mobile-web",
        }
      : {
          deviceKind: "desktop" as const,
          platform:
            (typeof window !== "undefined" ? (window as any)?.twinklebotDesktop?.platform : "") ||
            "web",
        };

    let clientTimeZone = "";
    try {
      clientTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch {
      clientTimeZone = "";
    }

    const msgRes = await apiJson(`/api/sessions/${activeSid}/messages`, {
      method: "POST",
      body: JSON.stringify({
        text,
        clientSource,
        ...(clientTimeZone ? { clientTimeZone } : {}),
        ...(stagedReplyTarget ? { replyTo: stagedReplyTarget } : {}),
        ...(stagedQuotes.length > 0 ? { quotes: stagedQuotes } : {}),
        ...(stagedAttachments.length > 0 ? { attachments: stagedAttachments } : {}),
      }),
    });

    if (msgRes?.stopped) {
      setState((prev) => {
        const nextMap = { ...prev.activeMap };
        delete nextMap[activeSid];
        return {
          sessionStatus: "stopped",
          liveThinkingSummary: "",
          liveTaskList: null,
          queuedCount: 0,
          activeMap: nextMap,
        };
      });
    } else if (msgRes?.queued) {
      setState({ queuedCount: Number(msgRes.queueLength) || 1 });
    }

    const refreshed = await apiJson("/api/sessions");
    if (Array.isArray(refreshed.sessions)) {
      setState((prev) => {
        const nextActiveMap =
          refreshed.activeSessions && typeof refreshed.activeSessions === "object"
            ? refreshed.activeSessions
            : prev.activeMap;
        const curSession = refreshed.sessions.find((x: any) => x.id === prev.activeSessionId);
        const shouldSettleStatus =
          prev.activeSessionId &&
          !nextActiveMap[prev.activeSessionId] &&
          curSession &&
          !isSessionCurrentlyBusy(curSession.status) &&
          isSessionCurrentlyBusy(prev.sessionStatus);
        return {
          sessions: refreshed.sessions,
          activeMap: nextActiveMap,
          ...(shouldSettleStatus
            ? {
                sessionStatus: curSession.status || "done",
                liveThinkingSummary: "",
                liveTaskList: null,
              }
            : {}),
        };
      });
      syncDerivedAccent();
    }
  } catch (err: any) {
    renderEventForActiveSession({
      type: "error",
      message: err?.message || tr("actions.sendFailed"),
      clientOnly: true,
    });
  } finally {
    if (msgInputEl) {
      msgInputEl.removeEventListener("blur", onBlurAfterSend);
    }
    setState({ keepInputFocusedOnSend: false });
    const latest = getState();
    const hasPendingChoice = latest.streamItems.some(
      (it) => it.kind === "choice" && it.status === "pending"
    );
    const hasOverlayOpen = Boolean(
      latest.mobileSheets.inspectorOpen ||
        latest.mobileSheets.settingsOpen ||
        latest.mobileSheets.nodeOpen ||
        latest.mobileSheets.botEditorOpen ||
        latest.settingsModal.open ||
        latest.appsModalOpen ||
        latest.searchModalOpen ||
        latest.confirmDialog.open ||
        latest.screenOverlayOpen ||
        shouldShowAccountDisconnectedGate(latest)
    );
    const dismissedByStreamScroll =
      (runtimeRefs.lastStreamKeyboardDismissAt || 0) >= sendStartedAt;
    const stillInSameChat =
      latest.activeSessionId === activeSid &&
      (!isMobileViewport() || latest.mobileView === "chat");
    const activeMovedToOtherControl =
      typeof document !== "undefined" && isDeliberateFocusTarget(document.activeElement);
    if (
      shouldKeepFocus &&
      !userDismissedFocus &&
      !dismissedByStreamScroll &&
      !hasPendingChoice &&
      !hasOverlayOpen &&
      !activeMovedToOtherControl &&
      stillInSameChat &&
      typeof document !== "undefined" &&
      document.activeElement !== msgInputEl
    ) {
      msgInputEl?.focus?.({ preventScroll: true });
    }
    if (getState().autoScrollPinned) {
      scrollChatStreamToBottom({ guardMs: 240 });
    }
  }
}

export async function continueFromMaxSteps() {
  const s = getState();
  const activeSid = s.activeSessionId;
  if (!activeSid || isSessionCurrentlyBusy(s.sessionStatus)) return;
  const prevStatus = s.sessionStatus || "max_steps";
  try {
    setState((prev) => ({
      sessionStatus: "running",
      activeMap: { ...prev.activeMap, [activeSid]: "running" },
    }));
    await apiJson(`/api/sessions/${activeSid}/messages`, {
      method: "POST",
      body: JSON.stringify({
        text: tr("actions.continueMaxStepsPrompt"),
      }),
    });
    scrollChatStreamToBottom({ guardMs: 400, settle: true });
  } catch (err: any) {
    setState((prev) => {
      const nextMap = { ...prev.activeMap };
      delete nextMap[activeSid];
      return {
        sessionStatus: prevStatus,
        activeMap: nextMap,
      };
    });
    showToast(tr("actions.continueFailed", { error: err?.message || tr("actions.requestFailed") }));
  }
}

export async function stopCurrentSessionTask() {
  const targetSessionId = getState().activeSessionId;
  if (!targetSessionId) return;
  setNovncMode(true);
  await apiJson("/api/control", {
    method: "POST",
    body: JSON.stringify({ action: "stop", sessionId: targetSessionId }),
  }).catch(() => {});
  setState((prev) => {
    const nextMap = { ...prev.activeMap };
    delete nextMap[targetSessionId];
    return {
      sessionStatus: "stopped",
      liveThinkingSummary: "",
      liveTaskList: null,
      queuedCount: 0,
      activeMap: nextMap,
    };
  });
}

/* ==================== AVATAR, MODALS, SETTINGS, BILLING & SKILLS ==================== */
let avatarPatchSeq = 0;

export async function saveActiveAvatarPatch(patch: any) {
  const s = getState();
  if (!s.activeSessionId) return;
  const activeSid = s.activeSessionId;
  const active = getActiveSessionFromState(s);
  const currentAv = resolveBotAvatar(active, s.primarySessionId);
  const nextAvatar = { ...currentAv, ...patch };
  if ("customColor" in patch) {
    nextAvatar.customColor = patch.customColor ? normalizeHexColor(patch.customColor) : null;
  }
  const seq = ++avatarPatchSeq;
  if (active) {
    upsertLocalSession({ ...active, avatar: nextAvatar });
  }
  const updated = await apiJson(`/api/sessions/${activeSid}`, {
    method: "PATCH",
    body: JSON.stringify({ avatar: nextAvatar, touch: false }),
  });
  if (seq === avatarPatchSeq) {
    upsertLocalSession(updated);
  }
}

let pendingMobileSettingsRefreshTimer: ReturnType<typeof setTimeout> | null = null;

function clearPendingMobileSettingsRefresh(): void {
  if (pendingMobileSettingsRefreshTimer !== null) {
    clearTimeout(pendingMobileSettingsRefreshTimer);
    pendingMobileSettingsRefreshTimer = null;
  }
}

export function openSettingsModal(
  tab: AppStateTab = "general",
  opts: {
    newMemory?: boolean;
    returnToMobileSettingsSheet?: boolean;
    standaloneSubpage?: boolean;
    vaultTab?: AppState["vaultTab"];
    selectedVaultItemId?: string | null;
  } = {}
) {
  closeAllPopovers();
  clearPendingMobileSettingsRefresh();
  setState((prev) => ({
    usageScope: "all",
    usageScopeSessionId: null,
    usageTraceActive: false,
    ...(tab === "vault"
      ? {
          ...(opts.vaultTab !== undefined ? { vaultTab: opts.vaultTab } : {}),
          selectedVaultItemId:
            opts.selectedVaultItemId !== undefined ? opts.selectedVaultItemId : null,
        }
      : {}),
    ...(opts.returnToMobileSettingsSheet
      ? {
          mobileReturnToSettingsSheet: true,
        }
      : {}),
    settingsModal: {
      open: true,
      tab,
      standaloneBotSessionId: null,
      openNewMemoryOnMount: Boolean(tab === "general" && opts.newMemory),
      mobileStandaloneSubpage: Boolean(opts.standaloneSubpage),
    },
  }));
  const runRefreshes = () => {
    if (tab === "usage") {
      void refreshUsageAndHealth();
    } else if (tab === "models") {
      void refreshSettingsFromServer({ retries: 1 });
      void loadProviderBillingSummary();
    } else if (tab === "computer") {
      void refreshComputerStatus();
      void refreshSettingsFromServer({ retries: 1 });
    } else if (tab === "relay") {
      void refreshSystemDiagnostics(false);
      void refreshRelayStatus().catch(() => {});
      void fetchRelayInvite().catch(() => {});
    } else if (tab === "vault") {
      void refreshVault();
    } else if (tab === "updates") {
      void refreshSystemDiagnostics(false);
      void refreshLocalUpdateMetadata();
    } else {
      void refreshSettingsFromServer({ retries: 1 });
    }
    if (!getState().diagnostics && tab !== "relay" && tab !== "updates") {
      void refreshSystemDiagnostics(false);
    }
  };
  if (isMobileViewport()) {
    // Let the slide-in spring finish at 120Hz before dispatching network updates that trigger React re-renders.
    pendingMobileSettingsRefreshTimer = setTimeout(() => {
      pendingMobileSettingsRefreshTimer = null;
      if (getState().settingsModal.open) {
        runRefreshes();
      }
    }, 360);
  } else {
    runRefreshes();
  }
}

type AppStateTab = "general" | "relay" | "models" | "computer" | "permissions" | "vault" | "usage" | "updates";

export function openBotUsageModal(sessionId?: string | null) {
  const prev = getState();
  const scopedSid = sessionId || prev.activeSessionId || "";
  closeAllPopovers();
  setState({
    usageScope: "session",
    usageScopeSessionId: scopedSid || null,
    usageTraceActive: false,
    settingsModal: {
      open: true,
      tab: "usage",
      standaloneBotSessionId: scopedSid || null,
      openNewMemoryOnMount: false,
      mobileStandaloneSubpage: false,
    },
  });
  refreshUsageAndHealth();
}

export function closeSettingsModal() {
  clearPendingMobileSettingsRefresh();
  const prev = getState();
  const returnToMobile = isMobileViewport() && prev.mobileReturnToSettingsSheet;
  setState({
    usageTraceActive: false,
    usageScope: "all",
    usageScopeSessionId: null,
    selectedVaultItemId: null,
    mobileReturnToSettingsSheet: false,
    settingsModal: {
      ...prev.settingsModal,
      open: false,
      standaloneBotSessionId: null,
      openNewMemoryOnMount: false,
      mobileStandaloneSubpage: false,
    },
    ...(returnToMobile
      ? { mobileSheets: { ...prev.mobileSheets, settingsOpen: true } }
      : {}),
  });
}

export function openAppsModal(
  view: "store" | "manage" | "detail" | "installed" | "directory" = "store",
  opts: { skillId?: string; from?: "store" | "manage" } = {}
) {
  const normalized: "store" | "manage" | "detail" =
    view === "installed" ? "manage" : view === "directory" ? "store" : view;
  closeAllPopovers();
  const prev = getState();
  const detailSkillId =
    normalized === "detail" ? opts.skillId || prev.detailSkillId || "qqmail" : prev.detailSkillId;
  const detailFrom = normalized === "detail" ? opts.from || "store" : prev.detailFrom;

  setState({
    appsModalOpen: true,
    skillsView: normalized,
    detailSkillId,
    detailFrom,
    ...(normalized === "detail"
      ? {
          mailEditorOpen: false,
          editingMailAccountId: null,
          pendingRemoveSkillId: null,
          mcpFeedback: { text: "", kind: "info" },
        }
      : {
          pendingRemoveSkillId: null,
          pendingDeleteCustomSkillId: null,
          ...(normalized !== "manage"
            ? {
                customSkillEditorOpen: false,
                editingCustomSkillId: null,
                customSkillPreviewMode: false,
                customSkillFeedback: "",
              }
            : {}),
        }),
    mailListFeedback: { text: "", kind: "info" },
    mailFormFeedback: {
      qqmail: { text: "", kind: "info" },
      "custom-mail": { text: "", kind: "info" },
    },
  });

  if (normalized === "detail" && detailSkillId) {
    const isChannelSkill =
      detailSkillId === "feishu-bot" || detailSkillId === "telegram-bot";
    const targetSkill = getConfigurableSkillFromSettings(getState().settings, detailSkillId);
    if (isChannelSkill) {
      // Channel skills use /api/integrations/channels, not MCP stdio servers
      void refreshSettingsFromServer({ retries: 0 });
    } else if (targetSkill?.mcpServerId || targetSkill?.category === "platform") {
      refreshMcpSkillStatus(targetSkill.mcpServerId || targetSkill.id, true);
    } else {
      setState({
        activeMailProvider: detailSkillId === "custom-mail" ? "custom-mail" : "qqmail",
      });
    }
  }
}

export function closeAppsModal() {
  const prev = getState();
  const returnToMobile = isMobileViewport() && prev.mobileReturnToSettingsSheet;
  setState({
    appsModalOpen: false,
    mobileReturnToSettingsSheet: false,
    ...(returnToMobile
      ? { mobileSheets: { ...prev.mobileSheets, settingsOpen: true } }
      : {}),
  });
}

export async function refreshSettingsFromServer(
  opts: { retries?: number; force?: boolean } = {}
) {
  const reqEpoch = getState().accountEpoch;
  const force = Boolean(opts.force);
  if (
    !force &&
    settingsCacheEpoch === reqEpoch &&
    Date.now() - lastSettingsFetchedAt < SETTINGS_REFRESH_TTL_MS
  ) {
    return;
  }
  if (!force && inflightSettingsRefresh && settingsCacheEpoch === reqEpoch) {
    return inflightSettingsRefresh;
  }
  const startMutSeq = runtimeRefs.settingsMutationSeq;
  const fetchSeq = ++runtimeRefs.settingsFetchSeq;
  const maxRetries = Math.max(0, Math.min(3, Number(opts.retries ?? 2)));
  const retryDelays = [250, 600, 1200];

  settingsCacheEpoch = reqEpoch;
  const promise = (async () => {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const s = await apiJson("/api/settings");
        if (
          reqEpoch !== getState().accountEpoch ||
          fetchSeq !== runtimeRefs.settingsFetchSeq ||
          runtimeRefs.settingsMutationSeq !== startMutSeq ||
          runtimeRefs.settingsMutationsInFlight > 0
        ) {
          return;
        }
        settingsCacheEpoch = reqEpoch;
        lastSettingsFetchedAt = Date.now();
        runWhenSettingsScrollIdle("settings", () => {
          if (
            reqEpoch !== getState().accountEpoch ||
            fetchSeq !== runtimeRefs.settingsFetchSeq ||
            runtimeRefs.settingsMutationSeq !== startMutSeq ||
            runtimeRefs.settingsMutationsInFlight > 0
          ) {
            return;
          }
          applyServerSettingsSnapshot(s, { isMutation: false });
        });
        return;
      } catch (err: any) {
        if (
          err?.code === "STALE_ACCOUNT_EPOCH" ||
          reqEpoch !== getState().accountEpoch ||
          fetchSeq !== runtimeRefs.settingsFetchSeq ||
          getState().lanNodeOffline ||
          isRemoteAccountOffline(getState())
        ) {
          return;
        }
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, retryDelays[attempt] || 500));
          if (
            reqEpoch !== getState().accountEpoch ||
            fetchSeq !== runtimeRefs.settingsFetchSeq
          ) {
            return;
          }
        }
      }
    }
  })().finally(() => {
    if (inflightSettingsRefresh === promise) {
      inflightSettingsRefresh = null;
    }
  });
  inflightSettingsRefresh = promise;
  return promise;
}

export async function refreshSystemDiagnostics(
  showFeedback = false,
  opts: { force?: boolean } = {}
) {
  const reqEpoch = getState().accountEpoch;
  const force = showFeedback || Boolean(opts.force);
  if (
    !force &&
    diagnosticsCacheEpoch === reqEpoch &&
    Date.now() - lastDiagnosticsFetchedAt < DIAGNOSTICS_REFRESH_TTL_MS &&
    getState().diagnostics
  ) {
    return;
  }
  if (!force && inflightDiagnosticsRefresh && diagnosticsCacheEpoch === reqEpoch) {
    return inflightDiagnosticsRefresh;
  }
  diagnosticsCacheEpoch = reqEpoch;
  const promise = (async () => {
    try {
      const d = await apiJson("/api/system/diagnostics").catch(async (error) => {
        if (showFeedback || reqEpoch !== getState().accountEpoch) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, 350));
        const state = getState();
        if (reqEpoch !== state.accountEpoch || state.lanNodeOffline || isRemoteAccountOffline(state)) throw error;
        return apiJson("/api/system/diagnostics");
      });
      if (reqEpoch !== getState().accountEpoch) return;
      diagnosticsCacheEpoch = reqEpoch;
      lastDiagnosticsFetchedAt = Date.now();
      const apply = () => {
        setState({ diagnostics: d });
        syncConnectedNodeStatusWithManifest(d);
      };
      if (showFeedback) {
        apply();
        showToast(tr("actions.diagnosticsRefreshed"));
      } else {
        runWhenSettingsScrollIdle("diagnostics", apply);
      }
    } catch {
      if (showFeedback && reqEpoch === getState().accountEpoch) {
        showToast(tr("actions.diagnosticsFailed"));
      }
    }
  })().finally(() => {
    if (inflightDiagnosticsRefresh === promise) {
      inflightDiagnosticsRefresh = null;
    }
  });
  inflightDiagnosticsRefresh = promise;
  return promise;
}

export async function loadProviderBillingSummary(opts: { force?: boolean } = {}) {
  const reqEpoch = getState().accountEpoch;
  const force = Boolean(opts.force);
  if (
    !force &&
    billingCacheEpoch === reqEpoch &&
    Date.now() - lastBillingFetchedAt < BILLING_REFRESH_TTL_MS &&
    getState().providerBilling
  ) {
    return getState().providerBilling;
  }
  if (!force && inflightBillingRefresh && billingCacheEpoch === reqEpoch) {
    return inflightBillingRefresh;
  }
  billingCacheEpoch = reqEpoch;
  const fetchSeq = ++runtimeRefs.providerBillingFetchSeq;
  const promise = (async () => {
    try {
      const data = await apiJson("/api/billing/summary");
      if (reqEpoch !== getState().accountEpoch || fetchSeq !== runtimeRefs.providerBillingFetchSeq) {
        return getState().providerBilling;
      }
      billingCacheEpoch = reqEpoch;
      lastBillingFetchedAt = Date.now();
      runWhenSettingsScrollIdle("provider-billing", () => {
        if (reqEpoch !== getState().accountEpoch || fetchSeq !== runtimeRefs.providerBillingFetchSeq) {
          return;
        }
        setState({ providerBilling: data });
      });
      return data;
    } catch {
      return null;
    }
  })().finally(() => {
    if (inflightBillingRefresh === promise) {
      inflightBillingRefresh = null;
    }
  });
  inflightBillingRefresh = promise;
  return promise;
}

export async function refreshComputerDisplays(opts: { force?: boolean } = {}) {
  const s = getState();
  if (!hasConnectedNodeCapability("multi-display-v1", s)) return;
  const reqEpoch = s.accountEpoch;
  const force = Boolean(opts.force);
  if (
    !force &&
    displaysCacheEpoch === reqEpoch &&
    Date.now() - lastDisplaysFetchedAt < DISPLAYS_REFRESH_TTL_MS
  ) {
    return;
  }
  if (!force && inflightDisplaysRefresh && displaysCacheEpoch === reqEpoch) {
    return inflightDisplaysRefresh;
  }
  displaysCacheEpoch = reqEpoch;
  const promise = (async () => {
    try {
      const res = await apiJson("/api/computer/displays", { suppressLanOfflineModal: true });
      if (reqEpoch !== getState().accountEpoch) return;
      displaysCacheEpoch = reqEpoch;
      lastDisplaysFetchedAt = Date.now();
      if (res && typeof res === "object") {
        setState({
          computerDisplays: {
            bindings: res.bindings && typeof res.bindings === "object" ? res.bindings : {},
            displays: Array.isArray(res.displays) ? res.displays : [],
            pool: res.pool && typeof res.pool === "object" ? res.pool : null,
          },
        });
      }
    } catch {}
  })().finally(() => {
    if (inflightDisplaysRefresh === promise) {
      inflightDisplaysRefresh = null;
    }
  });
  inflightDisplaysRefresh = promise;
  return promise;
}

let inflightComputerStatusPromise: Promise<void> | null = null;
let computerStatusSeq = 0;

function applyComputerStatusPayload(c: any) {
  if (!c || typeof c !== "object") return;
  const online = Boolean(c.online);
  setState((prev) => ({
    computerStatus: {
      state: c.state || (online ? "ready" : "uncreated"),
      provider: c.provider || prev.computerStatus?.provider || "orbstack",
      online,
      latencyMs: c.latencyMs,
      screen: c.screen,
      detail: typeof c.detail === "string" ? c.detail : c.error || "",
      error: online ? undefined : c.error,
      errorCode: online ? undefined : c.errorCode,
      vmInstalled: c.vmInstalled,
      vmRunning: c.vmRunning,
      hostComputer: c.hostComputer || prev.computerStatus?.hostComputer,
      localBrowser: c.localBrowser || prev.computerStatus?.localBrowser,
    },
  }));
}

export async function refreshComputerStatus(
  opts: { suppressLanOfflineModal?: boolean; force?: boolean } = {}
) {
  if (inflightComputerStatusPromise && !opts.force) {
    return inflightComputerStatusPromise;
  }
  const epoch = getState().accountEpoch;
  const reqSeq = ++computerStatusSeq;
  const promise = (async () => {
    try {
      const c = await apiJson("/api/computer/status", {
        suppressLanOfflineModal: opts.suppressLanOfflineModal,
      });
      if (epoch !== getState().accountEpoch || reqSeq !== computerStatusSeq) {
        return getState().computerStatus;
      }
      if (opts.force) {
        applyComputerStatusPayload(c);
      } else {
        runWhenSettingsScrollIdle("computer-status", () => {
          if (epoch !== getState().accountEpoch || reqSeq !== computerStatusSeq) return;
          applyComputerStatusPayload(c);
        });
      }
      if (c.online && hasConnectedNodeCapability("multi-display-v1")) {
        void refreshComputerDisplays();
      }
      return c;
    } catch {
      return null;
    }
  })().finally(() => {
    if (inflightComputerStatusPromise === promise) {
      inflightComputerStatusPromise = null;
    }
  });
  inflightComputerStatusPromise = promise;
  return promise;
}

export async function resetBotComputerConnection() {
  setNovncMode(true);
  setState((prev) => ({
    novncReconnectSeq: (Number(prev.novncReconnectSeq) || 0) + 1,
  }));
  const res = await apiJson("/api/computer/reset", { method: "POST", body: "{}" });
  if (res?.status && typeof res.status === "object") {
    computerStatusSeq += 1;
    applyComputerStatusPayload(res.status);
  }
  const latest = await refreshComputerStatus({ force: true, suppressLanOfflineModal: true });
  return { res, latest };
}

export async function updateBotComputerComponents() {
  const res = await apiJson("/api/computer/update", { method: "POST", body: "{}" });
  if (res?.status && typeof res.status === "object") {
    computerStatusSeq += 1;
    applyComputerStatusPayload(res.status);
  }
  const latest = await refreshComputerStatus({ force: true, suppressLanOfflineModal: true });
  void refreshSystemDiagnostics(false);
  return { res, latest };
}

export async function refreshUsageAndHealth(opts: { force?: boolean } = {}) {
  const s = getState();
  const reqEpoch = s.accountEpoch;
  const force = Boolean(opts.force);
  const isModalOpen = s.settingsModal.open;
  const requestedSid =
    isModalOpen && s.usageScope === "session"
      ? s.usageScopeSessionId || s.activeSessionId || ""
      : "";
  const isGlobalScope = !requestedSid;

  if (
    isGlobalScope &&
    !force &&
    usageCacheEpoch === reqEpoch &&
    Date.now() - lastGlobalUsageFetchedAt < USAGE_REFRESH_TTL_MS &&
    s.lastGlobalUsagePayload
  ) {
    if (isModalOpen && s.settingsModal.tab === "models" && !s.providerBilling) {
      void loadProviderBillingSummary();
    }
    return;
  }
  if (isGlobalScope && !force && inflightGlobalUsageRefresh && usageCacheEpoch === reqEpoch) {
    return inflightGlobalUsageRefresh;
  }

  const run = (async () => {
    const fetchSeq = ++runtimeRefs.usageFetchSeq;
    try {
      const u = await apiJson(
        requestedSid ? `/api/usage?sessionId=${encodeURIComponent(requestedSid)}` : "/api/usage"
      );
      if (reqEpoch !== getState().accountEpoch || fetchSeq !== runtimeRefs.usageFetchSeq) return;
      const isSessionScope = Boolean(u.scope === "session" && requestedSid);
      if (!isSessionScope) {
        usageCacheEpoch = reqEpoch;
        lastGlobalUsageFetchedAt = Date.now();
      }
      runWhenSettingsScrollIdle("usage-view", () => {
        if (reqEpoch !== getState().accountEpoch || fetchSeq !== runtimeRefs.usageFetchSeq) {
          return;
        }
        setState((prev) => ({
          ...(isSessionScope
            ? {
                lastSessionUsagePayloads: {
                  ...prev.lastSessionUsagePayloads,
                  [requestedSid]: u,
                },
              }
            : {
                lastGlobalUsagePayload: u,
              }),
        }));
      });
      if (getState().settingsModal.open && getState().settingsModal.tab === "models") {
        void loadProviderBillingSummary({ force });
      }
    } catch {}

    await refreshComputerStatus({ force });
  })();

  if (isGlobalScope && !force) {
    usageCacheEpoch = reqEpoch;
    inflightGlobalUsageRefresh = run.finally(() => {
      if (inflightGlobalUsageRefresh === trackedPromise) {
        inflightGlobalUsageRefresh = null;
      }
    });
    const trackedPromise = inflightGlobalUsageRefresh;
    return trackedPromise;
  }
  return run;
}

export async function refreshSchedules() {
  try {
    const data = await apiJson("/api/schedules");
    setState({ schedules: Array.isArray(data.schedules) ? data.schedules : [] });
  } catch {}
}

export async function refreshLibrary() {
  const sid = getState().activeSessionId;
  if (!sid) return;
  try {
    const data = await apiJson(`/api/sessions/${sid}/library`);
    if (getState().activeSessionId !== sid) return;
    setState({ libraryItems: Array.isArray(data.items) ? data.items : [] });
  } catch {}
}

export async function refreshVault(opts: { force?: boolean } = {}) {
  const reqEpoch = getState().accountEpoch;
  const force = Boolean(opts.force);
  if (
    !force &&
    vaultCacheEpoch === reqEpoch &&
    Date.now() - lastVaultFetchedAt < VAULT_REFRESH_TTL_MS
  ) {
    return;
  }
  if (!force && inflightVaultRefresh && vaultCacheEpoch === reqEpoch) {
    return inflightVaultRefresh;
  }
  vaultCacheEpoch = reqEpoch;
  const promise = (async () => {
    try {
      const data = await apiJson("/api/vault");
      if (reqEpoch !== getState().accountEpoch) return;
      vaultCacheEpoch = reqEpoch;
      lastVaultFetchedAt = Date.now();
      runWhenSettingsScrollIdle("vault", () => {
        setState({ vaultItems: Array.isArray(data.items) ? data.items : [] });
      });
    } catch {}
  })().finally(() => {
    if (inflightVaultRefresh === promise) {
      inflightVaultRefresh = null;
    }
  });
  inflightVaultRefresh = promise;
  return promise;
}

function mergeVaultItemOptimistic(item: any) {
  if (!item || typeof item !== "object" || !item.id) return;
  setState((prev) => {
    const exists = prev.vaultItems.some((v: any) => v?.id === item.id);
    return {
      vaultItems: exists
        ? prev.vaultItems.map((v: any) => (v?.id === item.id ? { ...v, ...item } : v))
        : [item, ...prev.vaultItems],
    };
  });
}

export interface ComposerVaultCreatePayload {
  kind?: VaultItemKind;
  category?: string;
  title?: string;
  subtitle?: string;
  envVarName?: string;
  notes?: string;
  secretValue?: string;
  password?: string;
  extraFields?: Record<string, string>;
  sourceSessionId?: string;
}

export async function stageVaultItem(payload: ComposerVaultCreatePayload) {
  const res = await apiJson("/api/vault/stage", {
    method: "POST",
    body: JSON.stringify({
      ...payload,
      origin: "composer_inline",
      status: "staging",
    }),
  });
  const item = res?.item || res;
  mergeVaultItemOptimistic(item);
  void refreshVault({ force: true });
  return {
    item,
    token: String(res?.token || (item?.id ? `{{vault:${item.id}}}` : "")),
    envVarName: res?.envVarName || item?.envVarName || "",
  };
}

export async function createActiveVaultItemFromComposer(payload: ComposerVaultCreatePayload) {
  const existingCount = getState().vaultItems.length;
  const resolvedTitle =
    String(payload.title || "").trim() ||
    tr("composer.vaultAutoTempTitle", { index: existingCount + 1 });
  const item = await apiJson("/api/vault", {
    method: "POST",
    body: JSON.stringify({
      ...payload,
      title: resolvedTitle,
      origin: "composer_inline",
      status: "active",
    }),
  });
  mergeVaultItemOptimistic(item);
  void refreshVault({ force: true });
  return {
    item,
    token: item?.id ? `{{vault:${item.id}}}` : "",
    envVarName: item?.envVarName || "",
  };
}

export async function promoteVaultItem(
  id: string,
  patch?: {
    kind?: VaultItemKind;
    category?: string;
    title?: string;
    subtitle?: string;
    notes?: string;
    envVarName?: string;
  }
) {
  const res = await apiJson(`/api/vault/${encodeURIComponent(id)}/promote`, {
    method: "POST",
    body: JSON.stringify(patch || {}),
  });
  const item = res?.item || res;
  mergeVaultItemOptimistic(item);
  void refreshVault({ force: true });
  return res;
}

export async function clearStagingVaultItems() {
  const res = await apiJson("/api/vault/staging", {
    method: "DELETE",
  });
  setState((prev) => ({
    vaultItems: prev.vaultItems.filter((v: any) => v?.status !== "staging"),
  }));
  void refreshVault({ force: true });
  return res;
}

export async function revealVaultItem(id: string) {
  return apiJson(`/api/vault/${encodeURIComponent(id)}/reveal`, {
    method: "POST",
  });
}

export function openVaultItemInSettings(vaultId: string) {
  if (!vaultId) return;
  const s = getState();
  const item = s.vaultItems.find((v: any) => v?.id === vaultId);
  const targetTab: AppState["vaultTab"] = item?.status === "staging" ? "staging" : "all";
  setState({
    vaultTab: targetTab,
    vaultKindFilter: "all",
    vaultSearch: "",
    selectedVaultItemId: vaultId,
  });
  openSettingsModal("vault", {
    vaultTab: targetTab,
    selectedVaultItemId: vaultId,
  });
}

export async function refreshMcpSkillStatus(serverId = "kimi-cu", connect = false) {
  try {
    const data = await apiJson(
      `/api/mcp/status?server=${encodeURIComponent(serverId)}&connect=${connect ? "true" : "false"}`
    );
    const srv = data?.server || data;
    if (srv && typeof srv === "object") {
      setState((prev) => ({
        mcpStatusByServer: { ...prev.mcpStatusByServer, [serverId]: srv },
      }));
    }
  } catch (err: any) {
    setState((prev) => ({
      mcpStatusByServer: {
        ...prev.mcpStatusByServer,
        [serverId]: {
          serverId,
          connected: false,
          error: err?.message || tr("actions.mcpStatusFailed"),
        },
      },
    }));
  }
}

/* ==================== ACCOUNTS, LAN PAIRING & CLOUD HOSTS ==================== */
let bootstrapRelayToken = "";

function resolveBrowserSubpathBase(): string {
  if (typeof window === "undefined") return "";
  if (isMobileAppTarget() || window.twinklebotDesktop?.isElectron) return "";
  const pathname = String(window.location.pathname || "/");
  const prefix = pathname.replace(/\/index\.html$/i, "").replace(/\/+$/, "");
  try {
    const normalized = normalizeBaseUrl(
      `${window.location.origin}${prefix || ""}${window.location.search || ""}`
    );
    const u = new URL(normalized);
    if (!prefix && !u.search) return "";
    return normalized;
  } catch {
    if (!prefix || prefix === "/") return "";
    return `${window.location.origin}${prefix}`;
  }
}

function getLocalControlHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  const s = getState();
  if (s.localControlToken) {
    headers["X-Local-Token"] = s.localControlToken;
  } else if (s.activeAuthToken && (!s.activeBaseUrl || s.activeBaseUrl === s.localBackendUrl)) {
    headers["Authorization"] = `Bearer ${s.activeAuthToken}`;
  }
  return headers;
}

async function isDesktopSelfTarget(
  targetUrl: string,
  candidateInstanceId = ""
): Promise<boolean> {
  if (isMobileAppTarget()) return false;
  const s = getState();
  const localBase = String(
    s.localBackendUrl || (typeof window !== "undefined" ? window.location.origin : "")
  ).replace(/\/+$/, "");

  const ownRelayUrl = String(s.relayStatus?.config?.publicUrl || "").trim();
  if (ownRelayUrl && targetUrl) {
    try {
      if (normalizeBaseUrl(ownRelayUrl) === normalizeBaseUrl(targetUrl)) return true;
    } catch {}
  }

  try {
    const tu = new URL(targetUrl);
    const host = tu.hostname.toLowerCase();
    const isLoop =
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]" ||
      host === "0.0.0.0";
    if (isLoop) {
      const targetPort = tu.port ? Number(tu.port) : tu.protocol === "https:" ? 443 : 80;
      const ownPorts: number[] = [];
      if (localBase && /^https?:\/\//i.test(localBase)) {
        try {
          const lu = new URL(localBase);
          ownPorts.push(lu.port ? Number(lu.port) : lu.protocol === "https:" ? 443 : 80);
        } catch {}
      }
      const relayPort = Number(
        s.relayStatus?.runtime?.relayListeningPort || s.relayStatus?.config?.relayLocalPort || 0
      );
      if (relayPort > 0) ownPorts.push(relayPort);
      if (ownPorts.includes(targetPort)) return true;
    }
  } catch {}

  if (localBase && /^https?:\/\//i.test(localBase)) {
    try {
      const res = await fetch(joinBaseUrlAndPath(localBase, "/api/system/health"), { cache: "no-store" });
      if (res.ok) {
        const health = await res.json().catch(() => null);
        const ownId = String(health?.instanceId || "").trim();
        if (ownId && candidateInstanceId && ownId === candidateInstanceId) {
          return true;
        }
      }
    } catch {}
    if (!ownRelayUrl) {
      try {
        const rRes = await fetch(joinBaseUrlAndPath(localBase, "/api/relay/status"), {
          headers: getLocalControlHeaders(),
          cache: "no-store",
        });
        if (rRes.ok) {
          const rJson = await rRes.json().catch(() => null);
          const pub = String(rJson?.config?.publicUrl || "").trim();
          if (pub && normalizeBaseUrl(pub) === normalizeBaseUrl(targetUrl)) return true;
        }
      } catch {}
    }
  }
  return false;
}

function getAccountsStoreOptions() {
  return { allowLocal: !isMobileAccountEnvironment(getState()) };
}

export async function loadAccountsDirectory() {
  const s = getState();
  const storeOpts = getAccountsStoreOptions();
  const fallbackLocal =
    storeOpts.allowLocal === false
      ? ""
      : s.localBackendUrl || (typeof window !== "undefined" ? window.location.origin : "");
  if (typeof window !== "undefined" && window.twinklebotDesktop?.loadAccounts) {
    try {
      const loaded = await window.twinklebotDesktop.loadAccounts();
      const next = normalizeAccountsState(loaded, fallbackLocal, storeOpts);
      setState({ accountsState: next });
      return next;
    } catch {}
  }
  let raw: any = null;
  try {
    const str = await storageGet(ACCOUNTS_STORAGE_KEY);
    if (str) raw = JSON.parse(str);
  } catch {
    raw = null;
  }
  const next = normalizeAccountsState(raw, fallbackLocal, storeOpts);
  setState({ accountsState: next });
  return next;
}

export async function saveAccountsDirectory(nextState: any) {
  const s = getState();
  const storeOpts = getAccountsStoreOptions();
  const fallbackLocal =
    storeOpts.allowLocal === false
      ? ""
      : s.localBackendUrl || (typeof window !== "undefined" ? window.location.origin : "");
  let normalized = normalizeAccountsState(nextState, fallbackLocal, storeOpts);
  setState({ accountsState: normalized });
  if (typeof window !== "undefined" && window.twinklebotDesktop?.saveAccounts) {
    try {
      const saved = await window.twinklebotDesktop.saveAccounts(normalized);
      normalized = normalizeAccountsState(saved, fallbackLocal, storeOpts);
      setState({ accountsState: normalized });
      return normalized;
    } catch {}
  }
  try {
    await storageSet(ACCOUNTS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {}
  return normalized;
}

/**
 * Sync remote/cloud accounts configured on the backend (e.g. by Admin Bot `account_manage`)
 * while strictly keeping `activeAccountId` untouched (account switching is user-manual-only).
 */
export async function syncBackendAccountsDirectory(
  opts: { toastForAccountName?: string; removedId?: string } = {}
) {
  if (isMobileAccountEnvironment(getState())) return null;
  const s = getState();
  const localBase = String(
    s.localBackendUrl || (typeof window !== "undefined" ? window.location.origin : "")
  ).replace(/\/+$/, "");
  if (!localBase || !/^https?:\/\//i.test(localBase)) return null;

  try {
    const res = await fetch(joinBaseUrlAndPath(localBase, "/api/accounts?sync=1"), {
      method: "GET",
      headers: getLocalControlHeaders(),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.accounts)) return null;

    const currentState = normalizeAccountsState(getState().accountsState);
    let nextAccounts = currentState.accounts.slice();

    if (opts.removedId && opts.removedId !== LOCAL_ACCOUNT_ID) {
      nextAccounts = nextAccounts.filter((a) => a.id !== opts.removedId);
    }

    for (const remote of data.accounts) {
      if (!remote || typeof remote !== "object" || remote.id === LOCAL_ACCOUNT_ID || remote.type === "local") {
        continue;
      }
      const matchIdx = nextAccounts.findIndex(
        (existing) =>
          existing.id === remote.id ||
          (remote.type === "lan" &&
            remote.instanceId &&
            existing.type === "lan" &&
            existing.instanceId === remote.instanceId) ||
          (remote.type === "cloud" &&
            remote.baseUrl &&
            existing.type === "cloud" &&
            existing.baseUrl === remote.baseUrl)
      );
      if (matchIdx >= 0) {
        const cur = nextAccounts[matchIdx];
        nextAccounts[matchIdx] = {
          ...cur,
          ...remote,
          authToken: remote.authToken || cur.authToken || "",
          relayToken: remote.relayToken || cur.relayToken || "",
        };
      } else {
        nextAccounts.push(remote);
      }
    }

    // Preserve activeAccountId strictly unless a user removes it explicitly.
    const nextState = normalizeAccountsState({
      activeAccountId: currentState.activeAccountId,
      accounts: nextAccounts,
    });
    const saved = await saveAccountsDirectory(nextState);
    if (opts.toastForAccountName) {
      showToast(tr("actions.accountConfiguredSyncToast", { name: opts.toastForAccountName }));
    }
    return saved;
  } catch {
    return null;
  }
}

export async function confirmAndRemoveCloudAccount(acc: any, { mobileFallback = false } = {}) {
  const label = acc.name || acc.baseUrl || acc.relayUrl || acc.id;
  const isLan = acc.type === "lan";
  const displayUrl = acc.baseUrl || acc.relayUrl || "";
  const ok = await showConfirmDialog({
    title: isLan ? tr("actions.removeAccountTitle") : tr("actions.removeCloudTitle"),
    message: isLan
      ? tr("actions.removeAccountMsg", { label })
      : tr("actions.removeCloudMsg", { label }),
    detail: isLan
      ? displayUrl
        ? tr("actions.removeLanDetailWithUrl", { url: displayUrl })
        : tr("actions.removeLanDetail")
      : displayUrl
        ? tr("actions.removeCloudDetailWithUrl", { url: displayUrl })
        : tr("actions.removeCloudDetail"),
    confirmText: tr("actions.removeCloudConfirm"),
    cancelText: tr("common.cancel"),
    tone: "danger",
  });
  if (!ok) return false;
  const curState = getState();
  const storeOpts = getAccountsStoreOptions();
  const wasActive = acc.id === curState.accountsState.activeAccountId;
  const next = removeCloudAccount(curState.accountsState, acc.id, storeOpts);
  await saveAccountsDirectory(next);
  if (storeOpts.allowLocal !== false) {
    const localBase = String(
      curState.localBackendUrl || (typeof window !== "undefined" ? window.location.origin : "")
    ).replace(/\/+$/, "");
    if (localBase && /^https?:\/\//i.test(localBase)) {
      fetch(joinBaseUrlAndPath(localBase, `/api/accounts/${encodeURIComponent(acc.id)}`), {
        method: "DELETE",
        headers: getLocalControlHeaders(),
      }).catch(() => {});
    }
  }
  if (wasActive) {
    if (storeOpts.allowLocal === false) {
      if (next.accounts.length > 0) {
        await switchAccount(next.accounts[0].id);
      } else {
        if (runtimeRefs.accountAbortController) {
          try {
            runtimeRefs.accountAbortController.abort();
          } catch {}
        }
        disconnectRealtimeTransport();
        resetNetworkHealthForAccountSwitch();
        setState((prev) => ({
          accountEpoch: prev.accountEpoch + 1,
          activeBaseUrl: "",
          activeWsUrl: "",
          activeAuthToken: "",
          sessions: [],
          activeMap: {},
          activeSessionId: null,
          diagnostics: null,
          onlineCloudHosts: [],
          selectedCloudHostId: null,
          lanNodeOffline: false,
          lanOfflineModalShown: false,
          lanOfflineDismissed: false,
          mobileSheets: {
            ...prev.mobileSheets,
            inspectorOpen: false,
            settingsOpen: false,
            nodeOpen: false,
            botEditorOpen: false,
          },
        }));
      }
    } else if (mobileFallback) {
      if (next.accounts.length > 1) {
        await switchAccount(next.accounts[1].id);
      }
    } else {
      await switchAccount(LOCAL_ACCOUNT_ID);
    }
  }
  showToast(isLan ? tr("actions.removedLanToast", { label }) : tr("actions.removedCloudToast", { label }));
  return true;
}

export async function importRemoteAccountFromInput(input: {
  rawUrlOrInvite: string;
  authToken?: string;
  name?: string;
  accountId?: string;
  switchAfter?: boolean;
  requireReachable?: boolean;
}) {
  const parsed = parseRelayInvite(input.rawUrlOrInvite);
  const targetUrl = normalizeBaseUrl(parsed?.relayUrl || input.rawUrlOrInvite);
  if (!targetUrl) {
    throw new Error(tr("gate.invalidCloudUrlError"));
  }
  const targetToken = String(input.authToken || parsed?.relayToken || "").trim();
  const targetName = String(input.name || parsed?.name || parsed?.hostname || "").trim();

  if (await isDesktopSelfTarget(targetUrl, parsed?.instanceId || "")) {
    throw new Error(tr("actions.selfConnectForbidden"));
  }

  if (input.requireReachable && typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new Error(tr("gate.stillOfflineError"));
  }

  const probe = await probeRemoteNodeIdentity(targetUrl, targetToken, { timeoutMs: 4500 });
  if (await isDesktopSelfTarget(targetUrl, probe.instanceId || parsed?.instanceId || "")) {
    throw new Error(tr("actions.selfConnectForbidden"));
  }

  if (input.requireReachable && !probe.ok) {
    if (probe.suspectedAuthFailure) {
      throw new Error(tr("gate.authOrUrlFailedError", { name: targetName || targetUrl }));
    }
    if (probe.status === 401 || probe.status === 403) {
      throw new Error(tr("gate.authFailedError", { name: targetName || targetUrl }));
    }
    throw new Error(probe.error || tr("actions.accountServerUnreachable"));
  }

  const isRemoteLocal = probe.ok
    ? probe.deployEnv === "local"
    : parsed?.deployEnv === "local";

  const curAccounts = getState().accountsState;
  const storeOpts = getAccountsStoreOptions();
  // All remote / scanned accounts are added cleanly as Cloud Accounts (server deployEnv is tracked internally via nodeDeployEnv).
  const nextState = upsertCloudAccount(
    curAccounts,
    {
      id: input.accountId || "",
      baseUrl: targetUrl,
      authToken: targetToken,
      name: targetName || probe.hostname || parsed?.hostname || "",
      instanceId: probe.instanceId || parsed?.instanceId || "",
      hostname: probe.hostname || parsed?.hostname || "",
      platform: probe.platform || parsed?.platform || "",
      nodeDeployEnv: isRemoteLocal ? "local" : "cloud",
    },
    storeOpts
  );

  const saved = await saveAccountsDirectory(nextState);
  const resolvedId =
    (input.accountId && saved.accounts.find((a: any) => a.id === input.accountId)?.id) ||
    saved.accounts.find(
      (a: any) =>
        a.type === "cloud" &&
        (((probe.instanceId || parsed?.instanceId) &&
          a.instanceId === (probe.instanceId || parsed?.instanceId)) ||
          a.baseUrl === targetUrl)
    )?.id ||
    saved.accounts[saved.accounts.length - 1]?.id;

  const account = saved.accounts.find((a: any) => a.id === resolvedId) || null;
  if (input.switchAfter && resolvedId) {
    await switchAccount(resolvedId);
  }
  return { ok: true, account, probe };
}

export async function refreshRelayStatus(opts: { reveal?: boolean } = {}) {
  const query = opts.reveal ? "?reveal=1" : "";
  const data = await apiJson(`/api/relay/status${query}`);
  setState({ relayStatus: data });
  return data;
}

export async function fetchRelayInvite() {
  const data = await apiJson("/api/relay/invite", { method: "POST", body: JSON.stringify({}) });
  if (data && data.inviteUri) {
    setState({
      relayInvite: {
        inviteUri: data.inviteUri,
        qrSvg: data.qrSvg || "",
        publicUrl: data.publicUrl || "",
        lanUrl: data.lanUrl || "",
      },
    });
  }
  return data;
}

export async function saveRelayConfig(patch: Record<string, any>) {
  const data = await apiJson("/api/relay/config", {
    method: "POST",
    body: JSON.stringify(patch),
  });
  await refreshRelayStatus({ reveal: Boolean(patch?.reveal) }).catch(() => {});
  if (data?.config?.publicUrl) {
    await fetchRelayInvite().catch(() => {
      setState({ relayInvite: null });
    });
  } else {
    setState({ relayInvite: null });
  }
  return data;
}

export async function runRelayControl(
  action: "start" | "stop" | "restart" | "test" | "rotate_token" | "import_legacy",
  extra: Record<string, any> = {}
) {
  const data = await apiJson("/api/relay/control", {
    method: "POST",
    body: JSON.stringify({ action, ...extra }),
  });
  if (action !== "test") {
    await refreshRelayStatus({ reveal: Boolean(extra.reveal) }).catch(() => {});
    if (action === "rotate_token" || action === "import_legacy" || action === "start" || action === "restart") {
      await fetchRelayInvite().catch(() => {
        setState({ relayInvite: null });
      });
    }
  }
  return data;
}

export async function generateRelayTemplates(params: Record<string, any>) {
  return apiJson("/api/relay/templates", {
    method: "POST",
    body: JSON.stringify(params),
  });
}

export async function reloadWorkspaceForActiveAccount(epoch = getState().accountEpoch) {
  const isMobEnv = isMobileAccountEnvironment(getState());
  const activeMeta = getActiveAccountMeta(getState());
  try {
    const config = await apiJson("/api/config", {
      ...(isMobEnv && isRemoteAccountType(activeMeta.type)
        ? { timeoutMs: activeMeta.type === "lan" ? 3000 : 5000, suppressLanOfflineModal: true }
        : {}),
    });
    if (epoch !== getState().accountEpoch) return;
    setState({ config });
    setNovncMode(true);
  } catch (err: any) {
    if (err?.code === "STALE_ACCOUNT_EPOCH") return;
    if (isMobEnv && isRemoteAccountType(activeMeta.type) && epoch === getState().accountEpoch) {
      markActiveAccountOffline("config_handshake_failed");
      return;
    }
    if (epoch !== getState().accountEpoch || getState().lanNodeOffline || isRemoteAccountOffline(getState())) return;
    showToast(tr("actions.configLoadFailed", { error: err.message }));
  }

  await refreshSettingsFromServer({ force: true });
  if (epoch !== getState().accountEpoch || getState().lanNodeOffline || isRemoteAccountOffline(getState())) return;

  connectRealtimeTransport();

  try {
    const data = await apiJson("/api/sessions");
    if (epoch !== getState().accountEpoch) return;
    let sessions = Array.isArray(data.sessions) ? data.sessions : [];
    const activeMap = data.activeSessions || {};

    if (sessions.length === 0) {
      const twinkle = await apiJson("/api/sessions", {
        method: "POST",
        body: JSON.stringify({
          title: "Twinkle",
          avatar: { shape: "blob", color: "black" },
          rolePrompt: tr("actions.primaryBotRolePrompt"),
        }),
      });
      sessions = [twinkle];
    }

    setState({ sessions, activeMap });
    const primary = getPrimarySessionFromState(getState());
    if (primary) {
      setState({ primarySessionId: primary.id });
    }
    const savedSessionId = readLastActiveSessionId();
    const restored = savedSessionId
      ? sessions.find((s: any) => s.id === savedSessionId)
      : null;
    const initialSession = restored || primary || sessions[0] || null;
    if (initialSession) {
      await selectSession(initialSession.id);
    } else {
      renderEmptyState();
    }
  } catch (err: any) {
    if (err?.code === "STALE_ACCOUNT_EPOCH") return;
    if (epoch !== getState().accountEpoch || getState().lanNodeOffline || isRemoteAccountOffline(getState())) return;
    showToast(tr("actions.sessionsLoadFailed", { error: err.message }));
  }

  if (epoch !== getState().accountEpoch || getState().lanNodeOffline || isRemoteAccountOffline(getState())) return;
  refreshSchedules();
  refreshUsageAndHealth({ force: true });
  refreshOnlineCloudHosts();
  void refreshVault();
  void refreshSystemDiagnostics(false, { force: true });
}

export async function probeActiveAccountHealth(
  opts: { timeoutMs?: number; suppressLanOfflineModal?: boolean } = {}
): Promise<Response> {
  const res = await apiFetch("/api/relay/ping", opts);
  if (res.status === 404) {
    return apiFetch("/api/system/health", opts);
  }
  return res;
}

export async function refreshActiveAccountConnection(
  epoch = getState().accountEpoch
): Promise<{ ok: boolean; error?: string }> {
  const s = getState();
  const accMeta = getActiveAccountMeta(s);
  try {
    const res = await probeActiveAccountHealth({
      timeoutMs: 4000,
      suppressLanOfflineModal: true,
    });
    if (epoch !== getState().accountEpoch) return { ok: false };
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    markLanReachable();
    runtimeRefs.wsReconnectAttempt = 0;
    connectRealtimeTransport();
    if (!getState().sessions.length) {
      await reloadWorkspaceForActiveAccount(epoch);
    } else {
      await syncSessionsAndActiveOnReconnect(epoch);
    }
    showToast(tr("actions.reconnectedToast", { label: accMeta.label }));
    return { ok: true };
  } catch (err: any) {
    if (epoch !== getState().accountEpoch) return { ok: false };
    if (accMeta.type === "lan") {
      setState({ lanNodeOffline: true });
    }
    return { ok: false, error: err?.message || tr("actions.accountServerUnreachable") };
  }
}

export async function retryActiveLanConnection(epoch = getState().accountEpoch): Promise<boolean> {
  try {
    const res = await probeActiveAccountHealth({ suppressLanOfflineModal: true });
    if (epoch !== getState().accountEpoch) return false;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    markLanReachable();
    showToast(tr("actions.lanReconnectedToast"));
    await reloadWorkspaceForActiveAccount(epoch);
    return true;
  } catch {
    if (epoch !== getState().accountEpoch) return false;
    dismissLanOfflineModal();
    setState({ lanNodeOffline: true });
    showToast(tr("actions.lanUnreachableStayToast"));
    return false;
  }
}

export async function switchAccountFromGate(
  accountId: string
): Promise<{ ok: boolean; error?: string }> {
  const s = getState();
  const accounts = s.accountsState?.accounts || [];
  const target = accounts.find((a) => a.id === accountId);
  if (!target) {
    return { ok: false, error: tr("actions.accountServerUnreachable") };
  }
  const targetLabel =
    target.name || target.hostname || target.baseUrl || tr("gate.targetAccountFallback");

  if (target.type === "local" && !isMobileAccountEnvironment(s)) {
    await switchAccount(target.id);
    return { ok: true };
  }

  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { ok: false, error: tr("gate.stillOfflineError") };
  }

  const probeUrl = target.baseUrl || target.relayUrl || "";
  if (!probeUrl) {
    return {
      ok: false,
      error: tr("gate.switchUnreachableError", {
        name: targetLabel,
        reason: tr("actions.accountServerUnreachable"),
      }),
    };
  }

  const probe = await probeRemoteNodeIdentity(probeUrl, target.authToken || "", {
    timeoutMs: target.type === "lan" ? 3500 : 5000,
  });

  if (!probe.ok) {
    if (probe.suspectedAuthFailure) {
      return {
        ok: false,
        error: tr("gate.authOrUrlFailedError", { name: targetLabel }),
      };
    }
    if (probe.status === 401 || probe.status === 403) {
      return {
        ok: false,
        error: tr("gate.authFailedError", { name: targetLabel }),
      };
    }
    return {
      ok: false,
      error: tr("gate.switchUnreachableError", {
        name: targetLabel,
        reason: probe.error || tr("actions.accountServerUnreachable"),
      }),
    };
  }

  await switchAccount(target.id);
  if (shouldShowAccountDisconnectedGate(getState())) {
    return {
      ok: false,
      error: tr("gate.stillUnreachableError", { label: targetLabel }),
    };
  }
  return { ok: true };
}

export async function switchAccount(accountId: string, opts: any = {}) {
  const s = getState();
  const storeOpts = getAccountsStoreOptions();
  const isMobEnv = storeOpts.allowLocal === false;
  const accounts = (s.accountsState?.accounts || []).filter(
    (a) => !(isMobEnv && a.type === "local")
  );
  const target = accounts.find((a) => a.id === accountId) || accounts[0] || null;
  if (!target) {
    if (isMobEnv) {
      if (runtimeRefs.accountAbortController) {
        try {
          runtimeRefs.accountAbortController.abort();
        } catch {}
      }
      disconnectRealtimeTransport();
      resetNetworkHealthForAccountSwitch();
      setState({
        activeBaseUrl: "",
        activeWsUrl: "",
        activeAuthToken: "",
        sessions: [],
        activeMap: {},
        activeSessionId: null,
        pendingAttachments: [],
        uploadingAttachments: [],
        diagnostics: null,
        onlineCloudHosts: [],
        selectedCloudHostId: null,
      });
    }
    return;
  }

  const epoch = s.accountEpoch + 1;
  resetSettingsDataCaches();
  if (runtimeRefs.accountAbortController) {
    try {
      runtimeRefs.accountAbortController.abort();
    } catch {}
  }
  runtimeRefs.accountAbortController = new AbortController();
  runtimeRefs.wsHasOpenedInEpoch = false;
  runtimeRefs.wsReconnectAttempt = 0;
  runtimeRefs.inflightReconnectSync = null;
  disconnectRealtimeTransport();
  resetNetworkHealthForAccountSwitch();

  setState({
    accountEpoch: epoch,
    lanOfflineModalShown: false,
    lanNodeOffline: false,
    lanOfflineDismissed: false,
    sessions: [],
    activeMap: {},
    activeSessionId: null,
    pendingAttachments: [],
    uploadingAttachments: [],
    sessionLoading: false,
    diagnostics: null,
    relayStatus: null,
    relayInvite: null,
    providerBilling: null,
    lastGlobalUsagePayload: null,
    lastSessionUsagePayloads: {},
    onlineCloudHosts: [],
    selectedCloudHostId: null,
  });

  await saveAccountsDirectory(setActiveAccount(getState().accountsState, target.id, storeOpts));
  if (epoch !== getState().accountEpoch) return;

  const isCloud = target.type === "cloud";
  const isLan = target.type === "lan";
  const isRemote = isCloud || isLan;

  let resolvedBase = "";
  let resolvedWs = "";
  let resolvedToken = "";

  if (isRemote) {
    resolvedBase = target.baseUrl || "";
    resolvedWs = target.wsUrl || "";
    resolvedToken = target.authToken || "";
  } else {
    const subBase = !target.baseUrl ? resolveBrowserSubpathBase() : "";
    resolvedBase = target.baseUrl || subBase || "";
    resolvedWs = target.wsUrl || (subBase ? buildWsUrlFromBase(subBase) : "");
    resolvedToken = target.authToken || bootstrapRelayToken || "";
  }

  setState({
    activeBaseUrl: resolvedBase,
    activeWsUrl: resolvedWs,
    activeAuthToken: resolvedToken,
  });

  const localBase = String(
    getState().localBackendUrl || (typeof window !== "undefined" ? window.location.origin : "")
  ).replace(/\/+$/, "");
  const shouldActAsHostExecutor = isCloud && target.nodeDeployEnv !== "local";
  if (!opts.skipRoleSwitch && !isMobEnv && localBase && /^https?:\/\//i.test(localBase)) {
    const roleHeaders: Record<string, string> = { "Content-Type": "application/json" };
    if (getState().localControlToken) {
      roleHeaders["X-Local-Token"] = getState().localControlToken;
    }
    try {
      await fetch(joinBaseUrlAndPath(localBase, "/api/system/role"), {
        method: "POST",
        headers: roleHeaders,
        body: JSON.stringify({
          role: shouldActAsHostExecutor ? "host_executor" : "master",
          ...(shouldActAsHostExecutor ? { cloudOrigin: resolvedBase || target.baseUrl } : {}),
        }),
      });
    } catch {
      // Ignore if running directly against cloud origin without local backend
    }
  }

  if (epoch !== getState().accountEpoch) return;
  syncConnectedNodeStatusWithManifest(null);
  closeBotScreenOverlay();

  if (isMobEnv && typeof navigator !== "undefined" && navigator.onLine === false) {
    return;
  }

  await reloadWorkspaceForActiveAccount(epoch);
  if (!opts.silent && epoch === getState().accountEpoch) {
    showToast(
      tr("actions.switchedWorkspaceToast", {
        label:
          target.name ||
          (isCloud
            ? tr("sidebar.cloudWorkspace")
            : isLan
              ? tr("sidebar.lanComputer")
              : tr("sidebar.localWorkspace")),
      })
    );
  }
}

export async function refreshOnlineCloudHosts() {
  const s = getState();
  const activeAcc = (s.accountsState?.accounts || []).find(
    (a) => a.id === s.accountsState?.activeAccountId
  );
  if (activeAcc?.type !== "cloud" && s.config?.deployEnv !== "cloud") {
    setState({ onlineCloudHosts: [], selectedCloudHostId: null });
    return;
  }
  try {
    const data = await apiJson("/api/computer/hosts");
    setState({
      onlineCloudHosts: Array.isArray(data.hosts) ? data.hosts : [],
      selectedCloudHostId: data.selectedHostId || null,
    });
  } catch {}
}

export async function selectCloudHost(clientId: string) {
  if (!clientId) return;
  const res = await apiJson("/api/computer/hosts/select", {
    method: "POST",
    body: JSON.stringify({ clientId }),
  });
  setState((prev) => ({
    onlineCloudHosts: Array.isArray(res.hosts) ? res.hosts : prev.onlineCloudHosts,
    selectedCloudHostId: res.selectedHostId || clientId,
  }));
  showToast(tr("actions.switchedHostToast"));
}

export async function scanAndRenderLanNodes() {
  if (getState().lanScanning) return;
  setState({ lanScanning: true });
  try {
    let found = await discoverLanDevices({ timeoutMs: 1200 });
    if (found.length === 0) {
      found = await scanSubnetForDevices({ port: 3230, timeoutMs: 800, batchSize: 25 });
    }
    setState({ lanDiscoveredDevices: found });
  } catch {
    setState({ lanDiscoveredDevices: [] });
  } finally {
    setState({ lanScanning: false });
  }
}

export async function initiateLanPairing(deviceInfo: any) {
  const host = String(deviceInfo?.host || "").trim();
  const port = Number(deviceInfo?.port) || 3230;
  const resolvedBaseUrl = String(
    deviceInfo?.baseUrl || (host ? `http://${host}:${port}` : "")
  )
    .trim()
    .replace(/\/+$/, "");
  if (!resolvedBaseUrl) {
    showToast(tr("actions.lanAddressMissing"));
    return;
  }
  const normalizedDev = {
    ...deviceInfo,
    port,
    baseUrl: resolvedBaseUrl,
  };
  setState({
    pendingPairingDevice: normalizedDev,
    pendingPairingId: null,
  });
  try {
    const res = await fetch(`${resolvedBaseUrl}/api/lan/pair/request`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceName: `TwinkleBot Mobile (${getMobilePlatform()})`,
        platform: getMobilePlatform(),
        deviceId: `mob-${getMobilePlatform()}`,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.pairingId) {
      throw new Error(data.error || tr("actions.pairRequestFailed"));
    }
    setState({
      pendingPairingId: data.pairingId,
      mobilePairModalOpen: true,
      mobilePairFeedback: { text: "", kind: "info" },
    });
    setTimeout(() => {
      const targetId = shouldShowAccountDisconnectedGate(getState())
        ? "account-gate-pair-code"
        : "mobile-pair-code-input";
      (document.getElementById(targetId) as HTMLInputElement | null)?.focus();
    }, 60);
  } catch (err: any) {
    showToast(tr("actions.pairRequestErrorToast", { error: err.message }));
  }
}

export async function submitLanPairingCode(code: string) {
  const s = getState();
  const dev = s.pendingPairingDevice;
  const pairingId = s.pendingPairingId;
  if (!dev?.baseUrl || !pairingId) return;
  const cleanCode = String(code || "").trim();
  if (!/^\d{6}$/.test(cleanCode)) {
    setState({
      mobilePairFeedback: { text: tr("actions.pairCodeInvalidFormat"), kind: "error" },
    });
    return;
  }
  try {
    const res = await fetch(`${dev.baseUrl}/api/lan/pair/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingId,
        code: cleanCode,
        deviceName: `TwinkleBot Mobile (${getMobilePlatform()})`,
        platform: getMobilePlatform(),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.deviceToken) {
      throw new Error(data.error || tr("actions.pairVerifyFailed"));
    }
    const nextState = upsertLanAccount(
      getState().accountsState,
      {
        instanceId: data.instanceId || dev.instanceId,
        name: data.hostname || dev.hostname || dev.host,
        hostname: data.hostname || dev.hostname || "",
        platform: data.platform || dev.platform || "",
        baseUrl: dev.baseUrl,
        deviceToken: data.deviceToken,
      },
      getAccountsStoreOptions()
    );
    const saved = await saveAccountsDirectory(nextState);
    const added = saved.accounts.find(
      (a: any) =>
        a.type === "lan" &&
        (a.instanceId === (data.instanceId || dev.instanceId) || a.baseUrl === dev.baseUrl)
    );
    setState({ mobilePairModalOpen: false });
    if (added) {
      await switchAccount(added.id);
    }
  } catch (err: any) {
    setState({
      mobilePairFeedback: { text: err?.message || tr("actions.pairVerifyError"), kind: "error" },
    });
  }
}

/* ==================== VOICE DICTATION, FILES & PREVIEWS ==================== */
export function toggleVoiceDictation() {
  if (typeof window === "undefined") return;
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    showToast(tr("actions.voiceUnsupported"));
    return;
  }
  const s = getState();
  if (s.isRecordingVoice && runtimeRefs.speechRec) {
    runtimeRefs.speechRec.stop();
    return;
  }
  const rec = new SpeechRec();
  rec.lang = getActiveLocale() === "en" ? "en-US" : "zh-CN";
  rec.interimResults = false;
  const sessionSeq = (runtimeRefs.voiceSessionSeq = (runtimeRefs.voiceSessionSeq || 0) + 1);
  runtimeRefs.speechRec = rec;
  setState({ isRecordingVoice: true });
  showToast(tr("actions.voiceListening"));

  rec.onresult = (ev: any) => {
    if (sessionSeq !== runtimeRefs.voiceSessionSeq) return;
    const transcript = ev.results?.[0]?.[0]?.transcript || "";
    if (transcript) {
      setState((prev) => ({
        composerText: `${prev.composerText ? `${prev.composerText} ` : ""}${transcript}`,
      }));
      (document.getElementById("message-input") as HTMLTextAreaElement | null)?.focus();
    }
  };
  rec.onend = () => {
    if (runtimeRefs.speechRec === rec) {
      runtimeRefs.speechRec = null;
    }
    if (sessionSeq === runtimeRefs.voiceSessionSeq) {
      setState({ isRecordingVoice: false });
    }
  };
  rec.onerror = () => {
    if (runtimeRefs.speechRec === rec) {
      runtimeRefs.speechRec = null;
    }
    if (sessionSeq === runtimeRefs.voiceSessionSeq) {
      setState({ isRecordingVoice: false });
    }
  };
  rec.start();
}

export async function openLocalFile(filePath: string, { reveal = false } = {}) {
  if (!filePath) return;
  try {
    await apiJson("/api/files/open", {
      method: "POST",
      body: JSON.stringify({ path: filePath, reveal }),
    });
  } catch (err: any) {
    const fmLabel = getFileManagerLabel(
      getState().computerStatus?.hostComputer?.platform ||
        getState().diagnostics?.hostComputer?.platform,
      getActiveLocale()
    );
    showToast(
      reveal
        ? tr("actions.revealFailedToast", { label: fmLabel, error: err.message })
        : tr("actions.openFileFailedToast", { error: err.message })
    );
  }
}

export function openImageLightbox(url: string, alt = tr("actions.imagePreviewAlt")) {
  if (!url) return;
  setState({ imageLightbox: { open: true, url, alt } });
}

export function openHtmlPreviewModal(params: {
  code: string;
  kind?: "html" | "svg";
  badgeLabel?: string;
  lang?: string;
  canvasBg?: "light" | "grid" | "dark";
}) {
  setState({
    htmlPreviewModal: {
      open: true,
      code: String(params.code || ""),
      kind: params.kind || "html",
      badgeLabel: params.badgeLabel || tr("actions.htmlPreviewBadge"),
      lang: params.lang || "html",
      canvasBg: params.canvasBg || "light",
      mode: "preview",
      vp: "full",
      reloadNonce: Date.now(),
    },
  });
}

export function buildOptimisticUsagePayload(requestedSid = "") {
  const s = getState();
  if (!requestedSid) {
    if (s.lastGlobalUsagePayload) return s.lastGlobalUsagePayload;
    return {
      scope: "all",
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      thoughtTokens: 0,
      estimatedCostUsd: 0,
      estimatedCostCny: 0,
      sessionCount: s.sessions.length,
      byModel: [],
      bySession: [],
    };
  }
  const cached = s.lastSessionUsagePayloads[requestedSid];
  if (cached) return cached;

  const targetSession = s.sessions.find((item) => item.id === requestedSid) || null;
  if (requestedSid === s.activeSessionId) {
    const summary = computeClientSessionSummary({
      providers: s.settings?.providers || [],
      sessionUsageByProviderModel: s.sessionUsageByProviderModel,
      sessionUsageByModel: s.sessionUsageByModel,
      usage: s.usage,
      lastObservedModel: s.lastObservedModel,
    });
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let thoughtTokens = 0;
    for (const m of summary.byModel) {
      inputTokens += Number(m.inputTokens) || 0;
      outputTokens += Number(m.outputTokens) || 0;
      cachedTokens += Number(m.cachedTokens) || 0;
      thoughtTokens += Number(m.thoughtTokens) || 0;
    }
    const totalTokens = inputTokens + outputTokens;
    const byModel = summary.byModel.map((m) => ({
      ...m,
      sharePct: totalTokens > 0 ? Math.round(((m.totalTokens || 0) / totalTokens) * 1000) / 10 : 0,
    }));
    return {
      scope: "session",
      session: targetSession,
      totalTokens,
      inputTokens,
      outputTokens,
      cachedTokens,
      thoughtTokens,
      estimatedCostUsd: summary.costUsd,
      estimatedCostCny: summary.costCny,
      byModel,
      bySession: [],
    };
  }
  return {
    scope: "session",
    session: targetSession,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    thoughtTokens: 0,
    estimatedCostUsd: 0,
    estimatedCostCny: 0,
    byModel: [],
    bySession: [],
  };
}

/* ==================== APP BOOTSTRAP ==================== */
let appBootstrapped = false;

export async function bootstrapApp() {
  if (appBootstrapped || typeof window === "undefined") return;
  appBootstrapped = true;

  try {
    const currentUrl = new URL(window.location.href);
    const queryToken = String(currentUrl.searchParams.get("token") || "").trim();
    if (queryToken) {
      bootstrapRelayToken = queryToken;
      try {
        sessionStorage.setItem("twinklebot_relay_session_token", queryToken);
      } catch {}
      currentUrl.searchParams.delete("token");
      window.history.replaceState(
        null,
        "",
        `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`
      );
    } else {
      try {
        bootstrapRelayToken = sessionStorage.getItem("twinklebot_relay_session_token") || "";
      } catch {}
    }
  } catch {}
  if (bootstrapRelayToken) {
    setState({ activeAuthToken: bootstrapRelayToken });
  }

  if (isMobileAppTarget()) {
    document.documentElement.dataset.appTarget = "mobile";
    setState({ isMobileClient: true });
    setScreenOrientation("portrait");
    void syncMobileStatusBarStyle();
  }

  // Confirm to native 5s OTA watchdog immediately after React mounts and bootstrap begins,
  // so slow or offline Cloud-Relay backend handshakes never trigger false auto-rollbacks.
  confirmBootedWebBundleReady().catch(() => {});
  void initializeMobileNotificationPermission();

  window.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener("change", () => {
    void syncMobileStatusBarStyle();
    syncDerivedAccent();
  });

  if (window.twinklebotDesktop?.getDesktopInfo) {
    try {
      const info = await window.twinklebotDesktop.getDesktopInfo();
      if (info?.backendUrl || info?.localControlToken) {
        setState((prev) => ({
          localBackendUrl: info.backendUrl || prev.localBackendUrl,
          localControlToken: info.localControlToken || prev.localControlToken,
        }));
      }
    } catch {}
  }

  if (
    !getState().localBackendUrl &&
    !isMobileAppTarget() &&
    !window.twinklebotDesktop?.isElectron
  ) {
    const subBase = resolveBrowserSubpathBase();
    if (subBase) {
      setState({ localBackendUrl: subBase });
    } else if (/^(127\.0\.0\.1|localhost)$/i.test(window.location.hostname)) {
      setState({ localBackendUrl: window.location.origin });
    }
  }

  await loadAccountsDirectory();
  await syncBackendAccountsDirectory();

  onAppForeground(async () => {
    const now = Date.now();
    if (runtimeRefs.lastForegroundProbeAt && now - runtimeRefs.lastForegroundProbeAt < 2000) {
      return;
    }
    runtimeRefs.lastForegroundProbeAt = now;
    const s = getState();
    const epoch = s.accountEpoch;
    const activeAcc = (s.accountsState?.accounts || []).find(
      (a) => a.id === s.accountsState?.activeAccountId
    );
    if (!activeAcc || activeAcc.type === "local" || !activeAcc.baseUrl) return;
    try {
      const res = await probeActiveAccountHealth({ suppressLanOfflineModal: true });
      if (!res.ok || epoch !== getState().accountEpoch) return;
      markLanReachable();
      if (!runtimeRefs.wsSocket || runtimeRefs.wsSocket.readyState !== WebSocket.OPEN) {
        connectRealtimeTransport();
      }
      await syncSessionsAndActiveOnReconnect(epoch);
      await refreshOnlineCloudHosts();
      void checkForAppUpdates({ silent: true });
    } catch {
      // apiFetch handles 3s LAN unreachable fallback automatically
    }
  });

  const storedLang = readStoredLanguagePreference();
  if (storedLang) {
    applyLanguagePreference(storedLang, false);
  } else {
    syncLanguageToDomAndStorage("system", false);
  }

  const storedScheme = (() => {
    try {
      return localStorage.getItem("color-scheme");
    } catch {
      return null;
    }
  })();
  if (storedScheme === "light" || storedScheme === "dark") {
    applyThemePreference(storedScheme, false);
  }

  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    handleBrowserOnlineChange(false);
  } else {
    inspectNavigatorConnectionHint();
  }

  const isMobEnv = isMobileAccountEnvironment(getState());
  const activeId =
    getState().accountsState?.activeAccountId || (isMobEnv ? "" : LOCAL_ACCOUNT_ID);
  if (activeId) {
    await switchAccount(activeId, {
      skipRoleSwitch: activeId === LOCAL_ACCOUNT_ID,
      silent: true,
    });
  } else {
    await switchAccount("", { skipRoleSwitch: true, silent: true });
  }

  if (!storedLang && getState().settings?.language) {
    applyLanguagePreference(getState().settings.language, false);
  }
  if (!storedScheme && getState().settings?.theme) {
    applyThemePreference(getState().settings.theme, false);
  }

  initializeNativeNotificationNavigation(
    (sessionId) => {
      const state = getState();
      if (state.mobileReturnToSettingsSheet) setState({ mobileReturnToSettingsSheet: false });
      if (state.settingsModal.open) closeSettingsModal();
      if (state.appsModalOpen) closeAppsModal();
      if (state.screenOverlayOpen) closeBotScreenOverlay();
      if (isMobileViewport()) {
        setState({
          mobileSheets: {
            ...getState().mobileSheets,
            settingsOpen: false,
            inspectorOpen: false,
            nodeOpen: false,
            botEditorOpen: false,
          },
        });
      }
      void selectSession(sessionId).catch(() => {});
    },
    async (accountId) => {
      const state = getState();
      const target = state.accountsState?.accounts.find((account) => account.id === accountId);
      if (!target || (target.type === "local" && isMobileAccountEnvironment(state))) return;
      await switchAccount(accountId, { silent: true });
    },
  );
  initializeMobileAutomationPermissionGuide(() => showConfirmDialog({
    title: tr("mobileAutomation.liveUpdateTitle"),
    message: tr("mobileAutomation.liveUpdateHint"),
    confirmText: tr("mobileAutomation.liveUpdateSettings"),
    cancelText: tr("mobileAutomation.liveUpdateLater"),
    tone: "primary",
  }));

  // Run throttled silent update check after initial account hydration
  setTimeout(() => {
    void checkForAppUpdates({ silent: true });
  }, 1800);

  let lastComputerPollAt = Date.now();
  const maybePollComputerStatus = (minIntervalMs: number) => {
    if (document.visibilityState === "hidden") return;
    if (isMobileAccountEnvironment(getState()) && !getState().activeBaseUrl) return;
    const now = Date.now();
    if (now - lastComputerPollAt < minIntervalMs) return;
    lastComputerPollAt = now;
    const st = getState();
    refreshComputerStatus({
      suppressLanOfflineModal: st.lanNodeOffline || st.lanOfflineDismissed,
    }).catch(() => {});
  };
  setInterval(() => maybePollComputerStatus(18_000), 20_000);
  window.addEventListener("focus", () => maybePollComputerStatus(5_000));

  const onForegroundResume = () => {
    void initializeMobileNotificationPermission();
    const hiddenMs = runtimeRefs.lastHiddenAt ? Date.now() - runtimeRefs.lastHiddenAt : 0;
    runtimeRefs.lastHiddenAt = 0;
    const { resumeBgThresholdMs } = getNetworkThresholds();
    if (hiddenMs >= resumeBgThresholdMs) {
      probeActiveTransportOnResume();
    }
    maybePollComputerStatus(5_000);
  };

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      runtimeRefs.lastHiddenAt = Date.now();
    } else if (document.visibilityState === "visible") {
      onForegroundResume();
    }
  });

  window.addEventListener("offline", () => {
    handleBrowserOnlineChange(false);
    disconnectRealtimeTransport();
  });

  window.addEventListener("online", () => {
    handleBrowserOnlineChange(true);
    const s = getState();
    if (isMobileAccountEnvironment(s) && !s.activeBaseUrl && !s.activeWsUrl) {
      return;
    }
    void reconnectRealtimeNow();
  });

  const navConn = (navigator as any)?.connection;
  if (navConn && typeof navConn.addEventListener === "function") {
    navConn.addEventListener("change", () => {
      inspectNavigatorConnectionHint();
      probeActiveTransportOnResume();
    });
  }

  const capApp = (window as any)?.Capacitor?.Plugins?.App;
  if (capApp && typeof capApp.addListener === "function") {
    try {
      capApp.addListener("appStateChange", (state: { isActive?: boolean }) => {
        if (state?.isActive) {
          onForegroundResume();
        } else {
          runtimeRefs.lastHiddenAt = Date.now();
        }
      });
    } catch {}
  }

  if (typeof navigator === "undefined" || navigator.onLine !== false) {
    inspectNavigatorConnectionHint();
  }
}
