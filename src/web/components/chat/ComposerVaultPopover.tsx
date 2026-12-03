import { useEffect, useRef, useState, type KeyboardEvent } from "react";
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
import { useStore } from "../../state/store.js";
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
  const [errorMsg, setErrorMsg] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  const secretInputRef = useRef<HTMLInputElement | null>(null);
  const secretTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const compEndRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open) {
      setTab("new");
      setSearchQuery("");
      setSecretValue("");
      setShowSecret(false);
      setErrorMsg("");
      return;
    }
    if (tab === "existing") {
      void refreshVault();
      return;
    }
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (kind === "ssh_key") {
          secretTextareaRef.current?.focus();
        } else {
          secretInputRef.current?.focus();
        }
      });
    }
  }, [open, tab, kind]);

  const handleSubmitNew = async () => {
    if (submitting) return;
    const rawSecret = secretValue.trim();
    if (!rawSecret) {
      setErrorMsg(t("composer.vaultSecretRequired"));
      if (kind === "ssh_key") {
        secretTextareaRef.current?.focus();
      } else {
        secretInputRef.current?.focus();
      }
      return;
    }
    const normalizedEnv = envVarName.trim().toUpperCase();
    if (normalizedEnv && !ENV_VAR_PATTERN.test(normalizedEnv)) {
      setErrorMsg(t("composer.vaultEnvVarInvalid"));
      return;
    }

    setSubmitting(true);
    setErrorMsg("");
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
      // Clear plaintext immediately from local component state
      setSecretValue("");
      setShowSecret(false);
      setTitle("");
      setEnvVarName("");
      setErrorMsg("");
      if (res?.token) {
        onInsertToken(res.token);
      }
    } catch (err: any) {
      const msg = err?.message || t("chat.retryFallback");
      setErrorMsg(msg);
      showToast(t("composer.vaultStageFailedToast", { error: msg }));
    } finally {
      setSubmitting(false);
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

  return (
    <div
      id="composer-vault-popover"
      className="floating-menu composer-vault-popover"
      role="dialog"
      aria-label={t("composer.vaultButtonAria")}
      hidden={!open}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="vault-popover-header">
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
            onClick={() => {
              setTab("existing");
              void refreshVault();
            }}
          >
            {t("composer.vaultTabExisting")}
          </button>
        </div>
        <button
          type="button"
          className="vault-popover-close-btn"
          aria-label={t("common.close")}
          onClick={onClose}
        >
          <UiIcon name="x" size={14} />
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
                  onClick={() => {
                    setKind(k.id);
                    setErrorMsg("");
                  }}
                >
                  {t(k.labelKey)}
                </button>
              ))}
            </div>
          </div>

          <label className="vault-popover-field">
            <span className="vault-popover-label">{t("composer.vaultSecretLabel")}</span>
            {kind === "ssh_key" ? (
              <textarea
                ref={secretTextareaRef}
                id="composer-vault-secret-input"
                className="vault-popover-textarea"
                rows={4}
                autoComplete="off"
                spellCheck={false}
                placeholder={t("composer.vaultSshSecretPh")}
                value={secretValue}
                onChange={(e) => {
                  setSecretValue(e.target.value);
                  if (errorMsg) setErrorMsg("");
                }}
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
                  value={secretValue}
                  onChange={(e) => {
                    setSecretValue(e.target.value);
                    if (errorMsg) setErrorMsg("");
                  }}
                  onCompositionEnd={(e) => {
                    compEndRef.current = e.timeStamp;
                  }}
                  onKeyDown={handleInputKeyDown}
                />
                <button
                  type="button"
                  id="composer-vault-toggle-secret-btn"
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

            <label className="vault-popover-field">
              <span className="vault-popover-label">{t("composer.vaultEnvVarLabel")}</span>
              <input
                id="composer-vault-env-input"
                className="vault-popover-input is-mono"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder={t("composer.vaultEnvVarPh")}
                value={envVarName}
                onChange={(e) => {
                  setEnvVarName(e.target.value.toUpperCase());
                  if (errorMsg) setErrorMsg("");
                }}
                onCompositionEnd={(e) => {
                  compEndRef.current = e.timeStamp;
                }}
                onKeyDown={handleInputKeyDown}
              />
            </label>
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

          {errorMsg && (
            <div className="vault-popover-error" role="alert">
              {errorMsg}
            </div>
          )}

          <div className="vault-popover-footer">
            <span className="vault-popover-hint">{t("composer.vaultSecurityHint")}</span>
            <button
              type="button"
              id="composer-vault-submit-btn"
              className="vault-popover-submit-btn"
              disabled={submitting}
              onClick={() => void handleSubmitNew()}
            >
              {submitting
                ? t("composer.vaultSubmittingBtn")
                : t("composer.vaultSubmitStageBtn")}
            </button>
          </div>
      </div>

      <div className="vault-popover-body" hidden={tab !== "existing"}>
          <input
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
  );
}
