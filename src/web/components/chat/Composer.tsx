import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { isMobileViewport, syncMobileChatBottomMetrics } from "../../mobile-ui.js";
import { taskProgressLabel } from "../../../shared/task-progress.js";
import {
  closeAllPopovers,
  insertTextAtComposerCursor,
  sendUserMessage,
  stopCurrentSessionTask,
  uploadAndStageFiles,
} from "../../services/actions.js";
import { apiUrl } from "../../services/api-client.js";
import { useI18n } from "../../services/i18n.js";
import { hasConnectedNodeCapability } from "../../services/ota-updater.js";
import {
  getLiveWorkingLabel,
  isImeConfirmEnter,
  isSessionCurrentlyBusy,
} from "../../state/helpers.js";
import {
  getActiveSessionFromState,
  getState,
  setState,
  useStore,
} from "../../state/store.js";
import { SessionAvatar } from "../common/AvatarView.js";
import { UiIcon } from "../common/Icon.js";
import { ComposerVaultPopover } from "./ComposerVaultPopover.js";

const TASK_STATUS_LABELS = {
  pending: "chat.taskStatus.pending",
  in_progress: "chat.taskStatus.in_progress",
  completed: "chat.taskStatus.completed",
  blocked: "chat.taskStatus.blocked",
} as const;

function syncComposerInputHeight(input: HTMLTextAreaElement | null) {
  if (!input) return;
  input.style.height = "";
  input.style.overflowY = "";
  if (!input.value) return;

  const maxH = 136;
  const scrollH = input.scrollHeight;
  if (!scrollH) return;
  input.style.height = `${Math.min(scrollH, maxH)}px`;
  input.style.overflowY = scrollH > maxH ? "auto" : "hidden";
}

export function handleComposerEscapeKey(e?: {
  preventDefault?: () => void;
  stopPropagation?: () => void;
}): boolean {
  const s = getState();
  if (s.openPopover === "vault") {
    e?.preventDefault?.();
    e?.stopPropagation?.();
    closeAllPopovers();
    return true;
  }
  if (s.replyTarget || s.replyQuote || s.pendingQuotes.length > 0) {
    setState({
      replyTarget: null,
      replyQuote: null,
      pendingQuotes: [],
    });
    return true;
  }
  return false;
}

export function Composer({
  composerWrapRef,
}: {
  composerWrapRef: RefObject<HTMLDivElement | null>;
}) {
  const composerText = useStore((s) => s.composerText);
  const replyQuote = useStore((s) => s.replyQuote);
  const replyTarget = useStore((s) => s.replyTarget);
  const pendingQuotes = useStore((s) => s.pendingQuotes);
  const pendingAttachments = useStore((s) => s.pendingAttachments);
  const uploadingAttachments = useStore((s) => s.uploadingAttachments);
  const spellcheckEnabled = useStore((s) => s.spellcheckEnabled);
  const sessionStatus = useStore((s) => s.sessionStatus);
  const liveThinkingSummary = useStore((s) => s.liveThinkingSummary);
  const taskList = useStore((s) => s.liveTaskList);
  const queuedCount = useStore((s) => s.queuedCount);
  const sessions = useStore((s) => s.sessions);
  const activeSession = useStore((s) => getActiveSessionFromState(s));
  const activeSessionId = useStore((s) => s.activeSessionId);
  const primarySessionId = useStore((s) => s.primarySessionId);
  const openPopover = useStore((s) => s.openPopover);
  const diagnostics = useStore((s) => s.diagnostics);

  const [stopping, setStopping] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { locale, t } = useI18n();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const selectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const vaultInlineSupported = hasConnectedNodeCapability("vault-inline-v1", { diagnostics });
  const vaultShortcutLabel =
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "")
      ? "⌘⇧K"
      : "Ctrl+Shift+K";

  const syncSelectionRange = (el?: HTMLTextAreaElement | null) => {
    const target = el || textareaRef.current;
    if (!target) return;
    const len = target.value.length;
    const start = typeof target.selectionStart === "number" ? target.selectionStart : len;
    const end = typeof target.selectionEnd === "number" ? target.selectionEnd : start;
    selectionRef.current = { start, end };
  };

  const busy = isSessionCurrentlyBusy(sessionStatus);
  const workingLabel = busy && taskList
    ? taskProgressLabel(taskList, locale, sessionStatus)
    : busy ? getLiveWorkingLabel(sessionStatus, liveThinkingSummary, locale) : "";
  const mobileMode = isMobileViewport();

  const placeholder =
    activeSession?.type === "group"
      ? t("chat.composerGroupPlaceholder")
      : t("chat.composerPlaceholder");

  const hasReply = Boolean(replyTarget || replyQuote);
  const hasQuotes = pendingQuotes.length > 0;
  const hasAtts = pendingAttachments.length > 0 || uploadingAttachments.length > 0;
  const showTray = hasReply || hasQuotes || hasAtts;

  const replyText = replyTarget
    ? t("chat.replyPrefixTarget", {
        author: replyTarget.author || t("chat.messageFallback"),
        snippet: replyTarget.snippet || "",
      })
    : replyQuote
      ? t("chat.replyPrefixQuote", { quote: replyQuote })
      : "";

  const atMatch = composerText.match(/@([^\s@]*)$/);
  const mentionQuery = atMatch ? atMatch[1].toLowerCase() : null;
  const mentionPool =
    mentionQuery === null
      ? []
      : activeSession?.type === "group"
        ? (activeSession.memberBotIds || [])
            .map((id: string) => sessions.find((s: any) => s.id === id))
            .filter(Boolean)
        : sessions.filter((s: any) => s.type !== "group" && s.id !== activeSessionId);
  const mentionMatches =
    mentionQuery === null
      ? []
      : mentionPool.filter((b: any) =>
          String(b.title || "").toLowerCase().includes(mentionQuery)
        );
  const showMentionPopover = openPopover === "mention" && mentionMatches.length > 0;

  useEffect(() => {
    syncComposerInputHeight(textareaRef.current);
  }, [composerText]);

  const handleStop = () => {
    setStopping(true);
    stopCurrentSessionTask().finally(() => {
      setStopping(false);
    });
  };

  const handleInputChange = (val: string) => {
    const nextMatch = val.match(/@([^\s@]*)$/);
    setState((prev) => ({
      composerText: val,
      openPopover: nextMatch ? "mention" : prev.openPopover === "mention" ? null : prev.openPopover,
    }));
  };

  const handlePaste = async (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = [...(e.clipboardData?.items || [])];
    const files = items
      .filter((it) => it.kind === "file")
      .map((it) => it.getAsFile())
      .filter(Boolean) as File[];
    if (files.length > 0) {
      e.preventDefault();
      await uploadAndStageFiles(files);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      if (isMobileViewport()) return;
      if (isImeConfirmEnter(e, getState().lastCompositionEndAt)) return;
      e.preventDefault();
      sendUserMessage(composerText);
    } else if (e.key === "Escape") {
      handleComposerEscapeKey(e);
    }
  };

  const preserveComposerFocusOnSend = (
    e: ReactMouseEvent<HTMLButtonElement> | ReactPointerEvent<HTMLButtonElement>
  ) => {
    if (typeof document !== "undefined" && document.activeElement === textareaRef.current) {
      setState({ keepInputFocusedOnSend: true });
    }
    if (e.type === "mousedown" || e.type === "pointerdown") {
      e.preventDefault();
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const inputEl = textareaRef.current;
    const shouldHoldFocus =
      Boolean(inputEl) &&
      (getState().keepInputFocusedOnSend ||
        (typeof document !== "undefined" &&
          (document.activeElement === inputEl ||
            document.activeElement?.id === "send-btn")));
    if (shouldHoldFocus) {
      setState({ keepInputFocusedOnSend: true });
      if (typeof document !== "undefined" && document.activeElement !== inputEl) {
        inputEl?.focus?.({ preventScroll: true });
      }
    }
    sendUserMessage(composerText);
  };

  useEffect(() => {
    syncMobileChatBottomMetrics();
    if (typeof requestAnimationFrame === "function") {
      const raf = requestAnimationFrame(() => syncMobileChatBottomMetrics());
      return () => cancelAnimationFrame(raf);
    }
    return undefined;
  }, [
    busy,
    liveThinkingSummary,
    pendingAttachments.length,
    uploadingAttachments.length,
    pendingQuotes.length,
    queuedCount,
  ]);

  const showQueueBanner = queuedCount > 0 && busy;
  const waitHint =
    sessionStatus === "awaiting_approval"
      ? t("chat.queueWaitApproval", { count: queuedCount })
      : sessionStatus === "awaiting_choice"
        ? t("chat.queueWaitChoice", { count: queuedCount })
        : sessionStatus === "paused"
          ? t("chat.queueWaitPaused", { count: queuedCount })
          : t("chat.queueWaitDefault", { count: queuedCount });

  const sendTitle = busy
    ? t("chat.sendMessage")
    : mobileMode
      ? t("chat.sendMessage")
      : `${t("chat.sendMessage")} (Enter)`;

  return (
    <div className="composer-wrap" id="composer-wrap" ref={composerWrapRef}>
      {busy && (
        <div id="live-working-bubble" className="live-activity-row">
          <span className="live-pulse-dot" aria-hidden="true" />
          <span className="live-working-text" title={workingLabel}>{workingLabel}</span>
          <button
            type="button"
            id="live-working-stop-btn"
            className="live-working-stop-btn"
            title={t("chat.stopTask")}
            aria-label={t("chat.stopTask")}
            disabled={stopping}
            onClick={handleStop}
          >
            {t("common.stop")}
          </button>
        </div>
      )}

      {busy && taskList && (
        <details id="live-task-list" className="live-task-list" key={activeSessionId}>
          <summary>{t("chat.taskList", { completed: taskList.filter(({ status }) => status === "completed").length, total: taskList.length })}</summary>
          <ol>
            {taskList.map((item) => (
              <li key={item.id} aria-current={item.status === "in_progress" ? "step" : undefined}>
                <span>{item.title}</span>
                <span>{t(TASK_STATUS_LABELS[item.status])}</span>
              </li>
            ))}
          </ol>
        </details>
      )}

      {showQueueBanner && (
        <div id="composer-queue-banner" className="composer-queue-banner" role="status">
          <span>{waitHint}</span>
          <button
            type="button"
            className="composer-queue-stop-btn"
            disabled={stopping}
            onClick={handleStop}
          >
            {t("chat.stopTask")}
          </button>
        </div>
      )}

      {/* @Bot Mention Autocomplete Popover */}
      <div
        id="mention-popover"
        className="floating-menu mention-popover"
        hidden={!showMentionPopover}
        onClick={(e) => e.stopPropagation()}
      >
        {mentionMatches.map((b: any) => (
          <button
            key={b.id}
            type="button"
            className="menu-item-row"
            onClick={() => {
              const nextVal = composerText.replace(/@([^\s@]*)$/, `@${b.title} `);
              setState({ composerText: nextVal, openPopover: null });
              textareaRef.current?.focus();
            }}
          >
            <span className="menu-item-leading">
              <span style={{ width: "18px", height: "18px", display: "inline-flex" }}>
                <SessionAvatar
                  session={b}
                  allSessions={sessions}
                  primaryId={primarySessionId}
                />
              </span>
              <span>{b.title}</span>
            </span>
          </button>
        ))}
      </div>

      {/* Manual Inline Vault Secret Entry & Handle Picker */}
      {vaultInlineSupported && (
        <ComposerVaultPopover
          open={openPopover === "vault"}
          onInsertToken={(token) => {
            const res = insertTextAtComposerCursor(token, selectionRef.current);
            selectionRef.current = { start: res.nextCursor, end: res.nextCursor };
            setState({ openPopover: null });
          }}
          onClose={() => {
            setState({ openPopover: null });
            requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
          }}
        />
      )}

      {/* Hidden File Input for Real Attachment Upload */}
      <input
        ref={fileInputRef}
        id="attachment-file-input"
        type="file"
        multiple
        hidden
        onChange={async (e) => {
          const inputEl = e.currentTarget;
          const files = [...(inputEl.files || [])];
          try {
            await uploadAndStageFiles(files);
          } finally {
            inputEl.value = "";
          }
        }}
      />

      <form id="message-form" className="composer-pill" noValidate onSubmit={handleSubmit}>
        <div id="composer-staging-tray" className="composer-staging-tray" hidden={!showTray}>
          <div id="reply-quote-bar" className="reply-quote-bar" hidden={!hasReply}>
            <span className="reply-connector-glyph" aria-hidden="true">
              <svg className="icon-svg" viewBox="0 0 20 20" fill="none">
                <path
                  d="M7.6 5.2L4.1 8.7L7.6 12.2"
                  stroke="currentColor"
                  strokeWidth="1.65"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d="M4.5 8.7H12.2A3.6 3.6 0 0 1 15.8 12.3V14.4"
                  stroke="currentColor"
                  strokeWidth="1.65"
                  strokeLinecap="round"
                />
              </svg>
            </span>
            <span className="reply-quote-text" id="reply-quote-text">
              {replyText}
            </span>
            <button
              id="reply-quote-clear"
              type="button"
              className="reply-quote-close"
              aria-label={t("chat.cancelReply")}
              onClick={() => setState({ replyQuote: null, replyTarget: null })}
            >
              <svg className="icon-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path
                  d="M5.5 5.5L14.5 14.5M14.5 5.5L5.5 14.5"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>

          <div id="composer-quotes-bar" className="composer-quotes-bar" hidden={!hasQuotes}>
            {pendingQuotes.map((qt, idx) => (
              <div key={`${idx}-${qt}`} className="quote-staging-chip">
                <span>
                  <UiIcon name="quote" className="inline-ui-icon" size={12} />
                  {qt}
                </span>
                <button
                  type="button"
                  aria-label={t("chat.removeQuoteAria")}
                  onClick={() =>
                    setState((prev) => ({
                      pendingQuotes: prev.pendingQuotes.filter((_, i) => i !== idx),
                    }))
                  }
                >
                  <UiIcon name="x" size={12} />
                </button>
              </div>
            ))}
          </div>

          <div
            id="composer-attachments-bar"
            className="composer-attachments-bar"
            hidden={!hasAtts}
          >
            {uploadingAttachments.map((item) => (
              <div
                key={item.id}
                data-uploading-id={item.id}
                className="attachment-chip is-file is-uploading"
                title={item.name}
                aria-label={`${item.name} ${t("chat.uploadingAttachment")}`}
              >
                <span className="attachment-chip-spinner" aria-hidden="true" />
                <span className="attachment-chip-name">{item.name}</span>
              </div>
            ))}
            {pendingAttachments.map((att: any, idx: number) => {
              const extMatch = String(att.name || "").match(/\.([a-zA-Z0-9]{1,5})$/);
              const fileExt = extMatch ? extMatch[1].toUpperCase() : "FILE";
              return (
                <div
                  key={`${att.url || att.name}-${idx}`}
                  className={`attachment-chip${att.isMedia ? " is-media" : " is-file"}`}
                  title={att.name}
                >
                  {att.isMedia ? (
                    <img src={apiUrl(att.url)} alt={att.name} />
                  ) : (
                    <span className="attachment-chip-ext" aria-hidden="true">
                      {fileExt}
                    </span>
                  )}
                  <span className="attachment-chip-name">{att.name}</span>
                  <button
                    type="button"
                    className="attachment-chip-remove"
                    aria-label={t("chat.removeAttachmentAria", { name: att.name })}
                    onClick={() =>
                      setState((prev) => ({
                        pendingAttachments: prev.pendingAttachments.filter((_, i) => i !== idx),
                      }))
                    }
                  >
                    <UiIcon name="x" size={11} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        <div className="composer-main-row">
          <button
            id="composer-ops-btn"
            type="button"
            className="composer-plus-btn"
            title={t("chat.attachFile")}
            aria-label={t("chat.attachFile")}
            onClick={(e) => {
              e.stopPropagation();
              closeAllPopovers();
              fileInputRef.current?.click();
            }}
          >
            <svg className="icon-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <path
                d="M10 4.5V15.5M4.5 10H15.5"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            </svg>
          </button>
          {vaultInlineSupported && (
            <button
              id="composer-vault-btn"
              type="button"
              className={`composer-plus-btn composer-vault-btn${openPopover === "vault" ? " is-active" : ""}`}
              title={t("composer.vaultButtonTitle", { shortcut: vaultShortcutLabel })}
              aria-label={t("composer.vaultButtonAria")}
              aria-haspopup="dialog"
              aria-expanded={openPopover === "vault"}
              onClick={(e) => {
                e.stopPropagation();
                syncSelectionRange();
                if (openPopover === "vault") {
                  setState({ openPopover: null });
                } else {
                  closeAllPopovers();
                  setState({ openPopover: "vault" });
                }
              }}
            >
              <UiIcon name="lock" size={15} />
            </button>
          )}
          <label htmlFor="message-input" className="sr-only">
            {t("chat.composerSrLabel")}
          </label>
          <textarea
            ref={textareaRef}
            id="message-input"
            className="composer-input"
            rows={1}
            aria-label={t("chat.composerPromptAria")}
            placeholder={placeholder}
            enterKeyHint={mobileMode ? "enter" : "send"}
            spellCheck={spellcheckEnabled}
            value={composerText}
            onChange={(e) => handleInputChange(e.target.value)}
            onSelect={(e) => syncSelectionRange(e.currentTarget)}
            onKeyUp={(e) => syncSelectionRange(e.currentTarget)}
            onClick={(e) => syncSelectionRange(e.currentTarget)}
            onBlur={(e) => syncSelectionRange(e.currentTarget)}
            onCompositionEnd={(e) => setState({ lastCompositionEndAt: e.timeStamp })}
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
          />
          <button
            id="composer-stop-btn"
            type="button"
            className="composer-stop-pill"
            hidden={true}
            title={t("chat.stopTask")}
            onClick={handleStop}
          >
            {t("common.stop")}
          </button>
          <button
            id="send-btn"
            type="submit"
            className="composer-voice-send-btn"
            data-mode="send"
            title={sendTitle}
            aria-label={t("chat.sendMessage")}
            onPointerDown={preserveComposerFocusOnSend}
            onMouseDown={preserveComposerFocusOnSend}
          >
            <svg
              className="send-arrow-svg mode-icon-send"
              viewBox="0 0 20 20"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M4.5 10H15.5M15.5 10L10.75 5.25M15.5 10L10.75 14.75"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <svg
              className="stop-square-svg mode-icon-stop"
              viewBox="0 0 20 20"
              fill="none"
              aria-hidden="true"
            >
              <rect x="6" y="6" width="8" height="8" rx="2" fill="currentColor" />
            </svg>
          </button>
        </div>
      </form>
    </div>
  );
}
