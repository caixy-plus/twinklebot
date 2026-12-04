import type { MouseEvent, ReactNode } from "react";
import { useI18n } from "../../services/i18n.js";
import { UiIcon } from "./Icon.js";

export function DialogCloseButton({
  id,
  onDismiss,
  className = "modal-close-btn",
  label,
  disabled,
}: {
  id?: string;
  onDismiss: () => void;
  className?: string;
  label?: string;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const closeLabel = label ?? t("common.close");
  return (
    <button
      id={id}
      type="button"
      className={className}
      data-dialog-close="true"
      aria-label={closeLabel}
      title={closeLabel}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onDismiss();
      }}
    >
      <UiIcon name="x" size={16} />
    </button>
  );
}

export function DialogHeader({
  closeId,
  onDismiss,
  children,
  disabled,
}: {
  closeId: string;
  onDismiss: () => void;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <div className="compact-dialog-header">
      <DialogCloseButton id={closeId} onDismiss={onDismiss} disabled={disabled} />
      {children}
    </div>
  );
}

export function dismissOnBackdrop(onDismiss: () => void) {
  return (event: MouseEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    event.stopPropagation();
    onDismiss();
  };
}

export function dismissOnNativeBackdrop(onDismiss: () => void) {
  return (event: MouseEvent<HTMLDialogElement>) => {
    const dialog = event.currentTarget;
    if (event.target !== dialog) return;
    if ("closedBy" in dialog && dialog.getAttribute("closedby") === "any") return;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    const inside = event.clientX >= left && event.clientX <= right &&
      event.clientY >= top && event.clientY <= bottom;
    if (inside) return;
    event.stopPropagation();
    onDismiss();
  };
}
