import { useRef, useState } from "react";
import { showToast, upsertLocalSession } from "../../services/actions.js";
import { apiJson } from "../../services/api-client.js";
import { useI18n } from "../../services/i18n.js";
import { getState } from "../../state/store.js";
import { UiIcon } from "./Icon.js";
import { DialogHeader, dismissOnNativeBackdrop } from "./DialogControls.js";

export function PersonaEditor({
  sessionId,
  rolePrompt = "",
  mobile = false,
}: {
  sessionId: string;
  rolePrompt?: string;
  mobile?: boolean;
}) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const prefix = mobile ? "mobile-inspector-persona" : "bot-persona";
  const placeholder = t(mobile ? "mobile.personaPlaceholder" : "inspector.personaPlaceholder");
  const nextPrompt = mobile ? draft : draft.trim();
  const dismiss = () => {
    if (!saving) dialogRef.current?.close();
  };

  const openEditor = () => {
    setDraft(rolePrompt);
    setError("");
    dialogRef.current?.showModal();
  };

  const savePersona = async () => {
    if (saving || nextPrompt === rolePrompt) return;
    const accountEpoch = getState().accountEpoch;
    setSaving(true);
    setError("");
    try {
      const updated = await apiJson(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: "PATCH",
        body: JSON.stringify({ rolePrompt: nextPrompt, ...(!mobile && { touch: false }) }),
      });
      if (getState().accountEpoch !== accountEpoch) return;
      upsertLocalSession(updated);
      dialogRef.current?.close();
      showToast(t("inspector.personaSaved"));
    } catch (err) {
      setError(t("mobile.saveFailedToast", {
        error: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <button
        id={`${prefix}-edit-btn`}
        className="persona-preview"
        type="button"
        aria-haspopup="dialog"
        aria-label={t("inspector.personaEdit")}
        title={t("inspector.personaEdit")}
        onClick={openEditor}
      >
        <span className={rolePrompt ? undefined : "persona-placeholder"}>
          {rolePrompt || placeholder}
        </span>
        <UiIcon name="pencil" size={14} />
      </button>
      <dialog
        ref={dialogRef}
        id={`${prefix}-dialog`}
        className="compact-dialog persona-dialog"
        aria-labelledby={`${prefix}-dialog-title`}
        onClick={dismissOnNativeBackdrop(dismiss)}
        onKeyDown={(event) => {
          if (event.key === "Escape") event.stopPropagation();
        }}
        onCancel={(event) => {
          if (saving) event.preventDefault();
        }}
      >
        <DialogHeader closeId={`${prefix}-close-btn`} disabled={saving} onDismiss={dismiss}>
          <h2 id={`${prefix}-dialog-title`} className="compact-dialog-title">
            {t("inspector.personaEdit")}
          </h2>
        </DialogHeader>
        <textarea
          id={`${prefix}-input`}
          className="persona-textarea"
          aria-label={t("inspector.personaLabel")}
          placeholder={placeholder}
          value={draft}
          readOnly={saving}
          onChange={(event) => setDraft(event.target.value)}
        />
        {error && <p className="persona-error danger-text" role="alert">{error}</p>}
        <div className="inline-form-actions" aria-busy={saving}>
          <button
            id={`${prefix}-cancel-btn`}
            className="settings-pill-btn"
            type="button"
            disabled={saving}
            onClick={dismiss}
          >
            {t("common.cancel")}
          </button>
          <button
            id={mobile ? "mobile-inspector-persona-save-btn" : "save-persona-btn"}
            className="settings-blue-pill"
            type="button"
            disabled={saving || nextPrompt === rolePrompt}
            onClick={() => void savePersona()}
          >
            {t(mobile ? "mobile.savePersonaBtn" : "common.save")}
          </button>
        </div>
      </dialog>
    </>
  );
}
