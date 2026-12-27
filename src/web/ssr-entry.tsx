import { renderToStaticMarkup } from "react-dom/server";
import { resolveEffectiveLocale, t as translateI18n } from "/shared/i18n.js";
import { App } from "./components/App.js";
import {
  ApprovalCard,
  BotExchangePill,
  ChoiceCard,
  CredentialCard,
  DraftCard,
} from "./components/chat/InteractiveCards.js";
import { MarkdownRenderer } from "./components/chat/MarkdownRenderer.js";
import { MarkupPreviewCard } from "./components/chat/MarkupPreviewCard.js";
import { MessageGroup } from "./components/chat/MessageGroup.js";
import { UiIcon } from "./components/common/Icon.js";
import { AvatarNode, MascotSvg } from "./components/common/AvatarView.js";
import {
  extractDominantHexFromRgba,
  getResolvedColorMeta,
  normalizeHexColor,
  resolveBotAvatar,
} from "./avatars.js";
import { computeClientSessionSummary, formatErrorNotice } from "./state/helpers.js";
import {
  applySessionDeletedUI,
  applySessionRedactedUI,
  clearStagingVaultItems,
  createActiveVaultItemFromComposer,
  deleteSessionWithConfirm,
  dismissSessionErrorCard,
  insertTextAtComposerCursor,
  openVaultItemInSettings,
  promoteVaultItem,
  refreshActiveAccountConnection,
  reloadWorkspaceForActiveAccount,
  selectSession,
  renderEmptyState,
  retryActiveLanConnection,
  spliceTextAtRange,
  stageVaultItem,
  switchAccount,
  switchAccountFromGate,
  uploadAndStageFiles,
} from "./services/actions.js";
import { handleComposerEscapeKey } from "./components/chat/Composer.js";
import { shouldSubmitComposerVaultOnEnter } from "./components/chat/ComposerVaultPopover.js";
import {
  resolveVaultDeepLinkTransition,
  revealVaultSecretForEditor,
} from "./components/modals/SettingsModal.js";
import {
  computeDesktopResponsivePanePatch,
  handleGlobalShortcutKeyDown,
} from "./hooks/useGlobalShortcuts.js";
import { tokenizeInlineMarkdown } from "./markdown-utils.js";
import {
  apiFetch,
  apiJson,
  apiUrl,
  dismissLanOfflineModal,
  markLanReachable,
  triggerLanUnreachableFallback,
} from "./services/api-client.js";
import {
  clearNetworkMonitorTimers,
  computeReconnectDelayMs,
  dismissWeakNetworkBanner,
  getActiveAccountMeta,
  getNetworkThresholds,
  handleBrowserOnlineChange,
  isMobileAccountEnvironment,
  isRemoteAccountOffline,
  markActiveAccountOffline,
  reportHeartbeatRtt,
  reportHeartbeatTimeout,
  reportHttpOutcome,
  reportHttpSlowInFlight,
  reportTransportConnected,
  reportTransportDisconnected,
  resetNetworkHealthForAccountSwitch,
  shouldShowAccountDisconnectedGate,
} from "./services/network-monitor.js";
import {
  connectGlobalSse,
  connectRealtimeTransport,
  disconnectRealtimeTransport,
  handleRealtimePayload,
  probeActiveTransportOnResume,
  reconnectRealtimeNow,
} from "./services/realtime.js";
import {
  applySessionRedactedToState,
  createInitialState,
  getState,
  reduceSessionEvent,
  resetStoreForTest,
  runtimeRefs,
  setState,
  type AppState,
  type StreamItem,
} from "./state/store.js";

export {
  apiFetch,
  apiJson,
  apiUrl,
  applySessionDeletedUI,
  applySessionRedactedToState,
  applySessionRedactedUI,
  clearNetworkMonitorTimers,
  clearStagingVaultItems,
  computeDesktopResponsivePanePatch,
  computeReconnectDelayMs,
  connectGlobalSse,
  connectRealtimeTransport,
  createActiveVaultItemFromComposer,
  createInitialState,
  deleteSessionWithConfirm,
  disconnectRealtimeTransport,
  dismissLanOfflineModal,
  dismissSessionErrorCard,
  dismissWeakNetworkBanner,
  extractDominantHexFromRgba,
  getActiveAccountMeta,
  getNetworkThresholds,
  getResolvedColorMeta,
  getState,
  handleBrowserOnlineChange,
  handleComposerEscapeKey,
  handleGlobalShortcutKeyDown,
  handleRealtimePayload,
  insertTextAtComposerCursor,
  isMobileAccountEnvironment,
  isRemoteAccountOffline,
  markActiveAccountOffline,
  markLanReachable,
  normalizeHexColor,
  openVaultItemInSettings,
  probeActiveTransportOnResume,
  promoteVaultItem,
  reconnectRealtimeNow,
  reduceSessionEvent,
  refreshActiveAccountConnection,
  reloadWorkspaceForActiveAccount,
  selectSession,
  renderEmptyState,
  reportHeartbeatRtt,
  reportHeartbeatTimeout,
  reportHttpOutcome,
  reportHttpSlowInFlight,
  reportTransportConnected,
  reportTransportDisconnected,
  resetNetworkHealthForAccountSwitch,
  resetStoreForTest,
  resolveBotAvatar,
  resolveVaultDeepLinkTransition,
  retryActiveLanConnection,
  revealVaultSecretForEditor,
  runtimeRefs,
  setState,
  shouldShowAccountDisconnectedGate,
  shouldSubmitComposerVaultOnEnter,
  spliceTextAtRange,
  stageVaultItem,
  switchAccount,
  switchAccountFromGate,
  tokenizeInlineMarkdown,
  triggerLanUnreachableFallback,
  uploadAndStageFiles,
};

export function renderAvatarToStaticMarkup(props: {
  shape?: string;
  color?: string;
  customColor?: string | null;
  imageDataUrl?: string | null;
}): string {
  return renderToStaticMarkup(<AvatarNode avatar={props} />);
}

export function renderMascotToStaticMarkup(props: {
  shapeKey?: string;
  colorKey?: string;
  customColor?: string | null;
}): string {
  return renderToStaticMarkup(<MascotSvg {...props} />);
}

export function renderAppToStaticMarkup(overrides?: Partial<AppState>): string {
  resetStoreForTest(overrides);
  return renderToStaticMarkup(<App />);
}

export function renderStreamItemToStaticMarkup(
  item: StreamItem,
  overrides?: Partial<AppState>
): string {
  resetStoreForTest(overrides);
  const locale = resolveEffectiveLocale(getState().settings?.language);
  switch (item.kind) {
    case "message":
      return renderToStaticMarkup(<MessageGroup item={item} />);
    case "choice":
      return renderToStaticMarkup(<ChoiceCard item={item} />);
    case "approval":
      return renderToStaticMarkup(<ApprovalCard item={item} />);
    case "draft":
      return renderToStaticMarkup(<DraftCard item={item} />);
    case "credential":
      return renderToStaticMarkup(<CredentialCard item={item} />);
    case "bot_exchange":
      return renderToStaticMarkup(<BotExchangePill item={item} />);
    case "route_notice":
      if (item.level === "max_steps") {
        return renderToStaticMarkup(
          <div className="confirm-card max-steps-card" role="status">
            <div className="confirm-header max-steps-header">
              <span>{translateI18n("chat.maxStepsTitle", locale)}</span>
            </div>
            <div className="max-steps-body">{item.text}</div>
          </div>
        );
      }
      return renderToStaticMarkup(
        <div className="route-notice-pill" role="status">
          {item.text || translateI18n("ssr.budgetNearCap", locale)}
        </div>
      );
    case "error": {
      const formatted = formatErrorNotice(item.message || "", undefined, locale);
      const closeLabel = translateI18n("card.errorClose", locale);
      return renderToStaticMarkup(
        <div className="error-card" role="alert">
          <div className="error-card-main">
            <span className="error-card-icon" aria-hidden="true">
              <UiIcon name="alert-triangle" size={14} />
            </span>
            <div className="error-card-body">{formatted.summary}</div>
            <button
              type="button"
              className="error-card-close-btn"
              aria-label={closeLabel}
              title={closeLabel}
            >
              <UiIcon name="x" size={12} />
            </button>
          </div>
          {formatted.detail && (
            <details className="error-card-details">
              <summary className="error-card-details-summary">
                {translateI18n("card.errorDetails", locale)}
              </summary>
              <pre className="error-card-raw">{formatted.detail}</pre>
            </details>
          )}
        </div>
      );
    }
    case "unread_divider":
      return renderToStaticMarkup(
        <div className="unread-divider">
          <span>{translateI18n("chat.unreadDivider", locale)}</span>
        </div>
      );
    case "date_divider":
      return renderToStaticMarkup(
        <div className="date-divider">
          <span>{item.label}</span>
        </div>
      );
    default:
      return "";
  }
}

export { computeClientSessionSummary };

export function renderMarkdownToStaticMarkup(text: string): string {
  return renderToStaticMarkup(<MarkdownRenderer text={text} />);
}

export function renderMarkupPreviewToStaticMarkup(props: {
  code: string;
  kind?: "html" | "svg";
  badgeLabel?: string;
  lang?: string;
  sourceLabel?: string;
  downloadUrl?: string;
}): string {
  return renderToStaticMarkup(<MarkupPreviewCard {...props} />);
}
