import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { VaultItemKind } from "/shared/entities.js";
import type { I18nKey } from "/shared/i18n-zh.js";
import {
  createActiveVaultItemFromComposer,
  openSettingsModal,
  refreshVault,
  showToast,
  stageVaultItem,
} from "../../services/actions.js";
import { useI18n } from "../../services/i18n.js";
import { isImeConfirmEnter } from "../../state/helpers.js";
import { getState, useStore } from "../../state/store.js";
import { UiIcon } from "../common/Icon.js";

const COMPOSER_VAULT_KINDS: Array<{
  id: "api_key" | "token" | "login" | "ssh_key" | "env_secret";
  labelKey: I18nKey;
}> = [
  { id: "api_key", labelKey: "vault.kindApiKey" },
  { id: "token", labelKey: "vault.kindToken" },
  { id: "login", labelKey: "vault.kindLogin" },
  { id: "ssh_key", labelKey: "vault.kindSshKey" },
  { id: "env_secret", labelKey: "vault.kindEnvSecret" },
];

const KIND_LABEL_MAP: Record<string, I18nKey> = {
  api_key: "vault.kindApiKey",
  token: "vault.kindToken",
  login: "vault.kindLogin",
  ssh_key: "vault.kindSshKey",
  env_secret: "vault.kindEnvSecret",
  contact: "vault.kindContact",
  note: "vault.kindNote",
};

const ENV_VAR_PATTERN = /^[A-Z_][A-Z0-9_]{0,63}$/;

export interface ComposerVaultPopoverProps {
  open: boolean;
  onInsertToken: (token: string) => void;
  onClose: () => void;
}

export function shouldSubmitComposerVaultOnEnter(
  e: {
    key: string;
    shiftKey?: boolean;
    keyCode?: number;
    timeStamp?: number;
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
  },
  kind: string,
  lastCompEndAt: number | null = null
): boolean {
  if (e.key !== "Enter" || e.shiftKey || kind === "ssh_key") {
    return false;
  }
  if ((e.nativeEvent as any)?.isComposing || e.keyCode === 229) {
    return false;
  }
  if (isImeConfirmEnter({ ...e, timeStamp: e.timeStamp ?? 0 }, lastCompEndAt)) {
    return false;
  }
  return true;
}

export function ComposerVaultPopover({
  open,
  onInsertToken,
  onClose,
}: ComposerVaultPopoverProps) {
  const { t } = useI18n();
  const vaultItems = useStore((s) => s.vaultItems);
  const activeSessionId = useStore((s) => s.activeSessionId);

  const [moreOpen, setMoreOpen] = useState(false);
  const [tab, setTab] = useState<"new" | "existing">("new");
  const [kind, setKind] = useState<
    "api_key" | "token" | "login" | "ssh_key" | "env_secret"
  >("api_key");
  const [secretValue, setSecretValue] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [title, setTitle] = useState("");
  const [envVarName, setEnvVarName] = useState("");
  const [saveToStaging, setSaveToStaging] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<{ field?: "secret" | "environment"; message: string } | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [legacyModal, setLegacyModal] = useState(false);

  const hasSecret = Boolean(secretValue.trim());
  const secretError = error?.field === "secret" ? error.message : undefined;
  const envError = error?.field === "environment" ? error.message : undefined;

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const submissionRef = useRef(0);
  const secretInputRef = useRef<HTMLInputElement | null>(null);
  const secretTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const compEndRef = useRef<number | null>(null);

  useEffect(() => {
    setLegacyModal(typeof dialogRef.current?.showModal !== "function");
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!open) {
      setTab("new");
      setSearchQuery("");
      setSecretValue("");
      setMoreOpen(false);
      setKind("api_key");
      setShowSecret(false);
      setTitle("");
      setEnvVarName("");
      setSaveToStaging(true);
      setSubmitting(false);
      setError(null);
      compEndRef.current = null;
      return;
    }
    const hasNativeModal = !legacyModal && typeof dialog.showModal === "function";
    if (hasNativeModal) dialog.showModal();
    const keepFocusInside = (event: FocusEvent) => {
      if (event.target instanceof Node && !dialog.contains(event.target)) {
        dialog.querySelector<HTMLButtonElement>("#composer-vault-close-btn")?.focus();
      }
    };
    if (legacyModal) document.addEventListener("focusin", keepFocusInside);
    return () => {
      submissionRef.current++;
      if (hasNativeModal) dialog.close();
      if (legacyModal) document.removeEventListener("focusin", keepFocusInside);
    };
  }, [open, legacyModal]);

  useEffect(() => {
    if (!open) return;
    if (tab === "existing") {
      void refreshVault();
      searchInputRef.current?.focus();
    } else {
      (kind === "ssh_key" ? secretTextareaRef.current : secretInputRef.current)?.focus();
    }
  }, [open, tab, kind, legacyModal]);

  const handleSubmitNew = async () => {
    if (submitting) return;
    const rawSecret = secretValue.trim();
    if (!rawSecret) {
      setError({ field: "secret", message: t("composer.vaultSecretRequired") });
      if (kind === "ssh_key") {
        secretTextareaRef.current?.focus();
      } else {
        secretInputRef.current?.focus();
      }
      return;
    }
    const normalizedEnv = envVarName.trim().toUpperCase();
    if (normalizedEnv && !ENV_VAR_PATTERN.test(normalizedEnv)) {
      setError({ field: "environment", message: t("composer.vaultEnvVarInvalid") });
      setMoreOpen(true);
      return;
    }

    const submission = ++submissionRef.current;
    const isCurrentSubmission = () => {
      const state = getState();
      return submissionRef.current === submission &&
        state.openPopover === "vault" && state.activeSessionId === activeSessionId;
    };
    setSubmitting(true);
    setError(null);
    try {
      const stagingCount = vaultItems.filter((it: any) => it?.status === "staging").length;
      const autoTitle = t("composer.vaultAutoTempTitle", {
        index: (saveToStaging ? stagingCount : vaultItems.length) + 1,
      });
      const payload = {
        kind: kind as VaultItemKind,
        title: title.trim() || autoTitle,
        ...(normalizedEnv ? { envVarName: normalizedEnv } : {}),
        secretValue: rawSecret,
        ...(activeSessionId ? { sourceSessionId: activeSessionId } : {}),
      };
      const res = saveToStaging
        ? await stageVaultItem(payload)
        : await createActiveVaultItemFromComposer(payload);
      if (!isCurrentSubmission()) return;
      // Clear plaintext immediately from local component state
      setSecretValue("");
      setShowSecret(false);
      setTitle("");
      setEnvVarName("");
      if (res?.token) {
        onInsertToken(res.token);
      }
    } catch (err: any) {
      if (!isCurrentSubmission()) return;
      const msg = err?.message || t("chat.retryFallback");
      setError({ message: msg });
      showToast(t("composer.vaultStageFailedToast", { error: msg }));
    } finally {
      if (submissionRef.current === submission) setSubmitting(false);
    }
  };

  const handleSecretChange = (value: string) => {
    setSecretValue(value);
    if (!value.trim()) {
      setError({ field: "secret", message: t("composer.vaultSecretRequired") });
    } else if (error?.field !== "environment") {
      setError(null);
    }
  };

  const handleInputKeyDown = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (
      !(e.nativeEvent as any)?.isComposing &&
      e.keyCode !== 229 &&
      shouldSubmitComposerVaultOnEnter(e, kind, compEndRef.current)
    ) {
      e.preventDefault();
      void handleSubmitNew();
    }
  };

  const query = searchQuery.trim().toLowerCase();
  const filteredExisting = vaultItems.filter((it: any) => {
    if (!it || !it.id) return false;
    if (!query) return true;
    return (
      String(it.title || "").toLowerCase().includes(query) ||
      String(it.subtitle || "").toLowerCase().includes(query) ||
      String(it.envVarName || "").toLowerCase().includes(query) ||
      String(it.kind || "").toLowerCase().includes(query)
    );
  });

  const dialog = (
    <dialog
      ref={dialogRef}
      id="composer-vault-popover"
      className="composer-vault-popover"
      role="dialog"
      aria-modal="true"
      aria-labelledby="composer-vault-title"
      open={legacyModal && open ? true : undefined}
      hidden={!open}
      onClick={(e) => e.stopPropagation()}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
        if (legacyModal && e.key === "Tab") {
          const focusable = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(
            "button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)"
          )).filter((element) => element.getClientRects().length > 0);
          const current = focusable.indexOf(document.activeElement as HTMLElement);
          const next = e.shiftKey
            ? (current <= 0 ? focusable.length - 1 : current - 1)
            : (current + 1) % focusable.length;
          if (focusable[next]) {
            e.preventDefault();
            focusable[next].focus();
          }
        }
      }}
    >
      <div className="compact-dialog-header">
        <h2 id="composer-vault-title" className="compact-dialog-title">
          {t("composer.vaultDialogTitle")}
        </h2>
        <button
          type="button"
          id="composer-vault-close-btn"
          className="modal-close-btn"
          aria-label={t("common.close")}
          onClick={onClose}
        >
          <UiIcon name="x" size={14} />
        </button>
      </div>
      <div className="vault-popover-body" hidden={tab !== "new"}>
        <label className="vault-popover-field">
          <span className="sr-only">{t("composer.vaultSecretPh")}</span>
          {kind === "ssh_key" ? (
            <textarea
              ref={secretTextareaRef}
              id="composer-vault-secret-input"
              className="vault-popover-textarea"
              rows={4}
              autoComplete="off"
              spellCheck={false}
              placeholder={t("composer.vaultSshSecretPh")}
              aria-invalid={secretError ? true : undefined}
              aria-describedby={secretError ? "composer-vault-secret-error" : undefined}
              value={secretValue}
              onChange={(e) => handleSecretChange(e.target.value)}
              onKeyDown={handleInputKeyDown}
            />
          ) : (
            <div className="vault-popover-secret-row">
              <input
                ref={secretInputRef}
                id="composer-vault-secret-input"
                className="vault-popover-input"
                type={showSecret ? "text" : "password"}
                autoComplete="off"
                spellCheck={false}
                placeholder={t("composer.vaultSecretPh")}
                aria-invalid={secretError ? true : undefined}
                aria-describedby={secretError ? "composer-vault-secret-error" : undefined}
                value={secretValue}
                onChange={(e) => handleSecretChange(e.target.value)}
                onCompositionEnd={(e) => {
                  compEndRef.current = e.timeStamp;
                }}
                onKeyDown={handleInputKeyDown}
              />
              <button
                type="button"
                id="composer-vault-toggle-secret-btn"
                hidden={!moreOpen}
                className="vault-popover-eye-btn"
                aria-label={
                  showSecret
                    ? t("composer.vaultHideSecretAria")
                    : t("composer.vaultShowSecretAria")
                }
                onClick={() => setShowSecret((prev) => !prev)}
              >
                {showSecret ? t("common.hide") : t("common.show")}
              </button>
            </div>
          )}
        </label>
        {secretError && (
          <div id="composer-vault-secret-error" className="vault-popover-error" role="alert">
            {secretError}
          </div>
        )}
      </div>
      <div id="composer-vault-advanced-options" className="vault-popover-body" hidden={!moreOpen}>
        <div className="vault-popover-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            id="composer-vault-tab-new"
            aria-selected={tab === "new"}
            className={`vault-popover-tab${tab === "new" ? " is-active" : ""}`}
            onClick={() => setTab("new")}
          >
            {t("composer.vaultTabNew")}
          </button>
          <button
            type="button"
            role="tab"
            id="composer-vault-tab-existing"
            aria-selected={tab === "existing"}
            className={`vault-popover-tab${tab === "existing" ? " is-active" : ""}`}
            onClick={() => setTab("existing")}
          >
            {t("composer.vaultTabExisting")}
          </button>
        </div>
        <div className="vault-popover-body" hidden={tab !== "new"}>
          <div className="vault-popover-field">
            <span className="vault-popover-label">{t("composer.vaultKindLabel")}</span>
            <div className="vault-popover-kind-pills">
              {COMPOSER_VAULT_KINDS.map((k) => (
                <button
                  key={k.id}
                  type="button"
                  data-vault-kind={k.id}
                  aria-pressed={kind === k.id}
                  className={`vault-popover-kind-pill${kind === k.id ? " is-active" : ""}`}
                  onClick={() => setKind(k.id)}
                >
                  {t(k.labelKey)}
                </button>
              ))}
            </div>
          </div>

          <div className="vault-popover-two-col">
            <label className="vault-popover-field">
              <span className="vault-popover-label">{t("composer.vaultTitleLabel")}</span>
              <input
                id="composer-vault-title-input"
                className="vault-popover-input"
                type="text"
                autoComplete="off"
                placeholder={t("composer.vaultTitlePh")}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onCompositionEnd={(e) => {
                  compEndRef.current = e.timeStamp;
                }}
                onKeyDown={handleInputKeyDown}
              />
            </label>

            <div className="vault-popover-field">
              <label htmlFor="composer-vault-env-input" className="vault-popover-label">
                {t("composer.vaultEnvVarLabel")}
              </label>
              <input
                id="composer-vault-env-input"
                className="vault-popover-input is-mono"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder={t("composer.vaultEnvVarPh")}
                aria-invalid={envError ? true : undefined}
                aria-describedby={envError ? "composer-vault-env-error" : undefined}
                value={envVarName}
                onChange={(e) => {
                  setEnvVarName(e.target.value.toUpperCase());
                  if (error?.field !== "secret") setError(null);
                }}
                onCompositionEnd={(e) => {
                  compEndRef.current = e.timeStamp;
                }}
                onKeyDown={handleInputKeyDown}
              />
              {envError && (
                <div id="composer-vault-env-error" className="vault-popover-error" role="alert">
                  {envError}
                </div>
              )}
            </div>
          </div>

          <label className="vault-popover-checkbox-row">
            <input
              id="composer-vault-stage-checkbox"
              type="checkbox"
              checked={saveToStaging}
              onChange={(e) => setSaveToStaging(e.target.checked)}
            />
            <span>{t("composer.vaultStageCheckbox")}</span>
          </label>
        </div>
        <div className="vault-popover-body" hidden={tab !== "existing"}>
          <input
            ref={searchInputRef}
            id="composer-vault-search-input"
            type="search"
            className="vault-popover-input"
            placeholder={t("composer.vaultSearchPh")}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }
            }}
          />

          <div className="vault-popover-existing-list">
            {filteredExisting.length === 0 ? (
              <div className="vault-popover-empty">{t("composer.vaultEmptyExisting")}</div>
            ) : (
              filteredExisting.map((it: any) => {
                const kindKey = KIND_LABEL_MAP[String(it.kind || "")] || "vault.kindEnvSecret";
                const isStaging = it.status === "staging";
                const extraKeys: string[] = Array.isArray(it.extraFieldKeys)
                  ? it.extraFieldKeys
                  : [];
                return (
                  <div key={it.id} className="vault-popover-existing-row">
                    <div className="vault-popover-existing-main">
                      <div className="vault-popover-existing-title-row">
                        <span className="vault-popover-existing-title">{it.title}</span>
                        <span
                          className={`vault-popover-status-pill${isStaging ? " is-staging" : " is-active"}`}
                        >
                          {isStaging ? t("vault.statusStaging") : t("vault.statusActive")}
                        </span>
                        <span className="vault-popover-kind-tag">{t(kindKey)}</span>
                      </div>
                      <div className="vault-popover-existing-meta">
                        {it.envVarName ? (
                          <code className="vault-popover-env-chip">{it.envVarName}</code>
                        ) : null}
                        {it.secretMask ? (
                          <span className="vault-popover-mask">{it.secretMask}</span>
                        ) : null}
                        {it.subtitle ? <span>{it.subtitle}</span> : null}
                      </div>
                      {extraKeys.length > 0 && (
                        <div className="vault-popover-field-chips">
                          {extraKeys.map((fk) => (
                            <button
                              key={fk}
                              type="button"
                              className="vault-popover-field-chip"
                              onClick={() => onInsertToken(`{{vault:${it.id}.${fk}}}`)}
                            >
                              .{fk}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="vault-popover-insert-btn"
                      data-insert-vault-id={it.id}
                      onClick={() => onInsertToken(`{{vault:${it.id}}}`)}
                    >
                      {t("composer.vaultInsertHandleBtn")}
                    </button>
                  </div>
                );
              })
            )}
          </div>

          <div className="vault-popover-footer">
            <span className="vault-popover-hint">{t("composer.vaultSecurityHint")}</span>
            <button
              type="button"
              className="vault-popover-manage-btn"
              onClick={() => {
                onClose();
                openSettingsModal("vault");
              }}
            >
              {t("composer.vaultOpenSettingsBtn")}
            </button>
          </div>
        </div>
      </div>
      {tab === "new" && error && !error.field && (
        <div className="vault-popover-error" role="alert">
          {error.message}
        </div>
      )}
      <div className="vault-popover-actions">
        <button
          type="button"
          id="composer-vault-more-btn"
          className="vault-popover-more-btn"
          aria-controls="composer-vault-advanced-options"
          aria-expanded={moreOpen}
          onClick={() => {
            if (moreOpen) {
              setTab("new");
              setShowSecret(false);
            }
            setMoreOpen(!moreOpen);
          }}
        >
          {t(moreOpen ? "composer.vaultLess" : "composer.vaultMore")}
        </button>
        <button
          type="button"
          id="composer-vault-cancel-btn"
          className="vault-popover-insert-btn"
          onClick={onClose}
        >
          {t("common.cancel")}
        </button>
        {tab === "new" && (
          <button
            type="button"
            id="composer-vault-submit-btn"
            className="vault-popover-submit-btn"
            disabled={submitting || !hasSecret}
            onClick={() => void handleSubmitNew()}
          >
            {t(submitting ? "composer.vaultSubmittingBtn" : "composer.vaultSubmitStageBtn")}
          </button>
        )}
      </div>
    </dialog>
  );
  return legacyModal && open
    ? createPortal(
        <div className="modal-backdrop composer-vault-legacy-backdrop" onClick={(e) => e.stopPropagation()}>
          {dialog}
        </div>,
        document.body
      )
    : dialog;
}
