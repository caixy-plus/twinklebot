import type { FormEventHandler, MouseEventHandler, ReactNode } from "react";
import { useI18n } from "../../services/i18n.js";

type InlineEditorProps = {
  id?: string;
  inline?: boolean;
  hidden?: boolean;
  className?: string;
  children: ReactNode;
} & (
  | { as?: "div" }
  | { as: "form"; onSubmit: FormEventHandler<HTMLFormElement>; noValidate?: boolean }
);

export function InlineEditor(props: InlineEditorProps) {
  const { id, inline, hidden, className, children } = props;
  const classes = ["custom-skill-editor", className, inline && "is-inline-row-editor"]
    .filter(Boolean)
    .join(" ");

  if (props.as === "form") {
    return (
      <form id={id} className={classes} noValidate={props.noValidate} hidden={hidden} onSubmit={props.onSubmit}>
        {children}
      </form>
    );
  }

  return <div id={id} className={classes} hidden={hidden}>{children}</div>;
}

export function InlineEditorHeader({ title, titleId, children }: {
  title: ReactNode;
  titleId?: string;
  children?: ReactNode;
}) {
  return (
    <div className="custom-skill-editor-top">
      <strong id={titleId}>{title}</strong>
      {children}
    </div>
  );
}

export function InlineEditorActions({ cancelId, onCancel, aside, children }: {
  cancelId?: string;
  onCancel: () => void;
  aside?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const buttons = (
    <>
      <button id={cancelId} type="button" className="skill-pill-btn" onClick={onCancel}>
        {t("common.cancel")}
      </button>
      {children}
    </>
  );

  if (aside) {
    return (
      <div className="custom-skill-editor-actions">
        {aside}
        <div className="custom-skill-editor-btns">{buttons}</div>
      </div>
    );
  }

  return <div className="inline-form-actions">{buttons}</div>;
}

export function InlineEditorSaveButton({ id, type = "button", disabled, onClick, children }: {
  id?: string;
  type?: "button" | "submit";
  disabled?: boolean;
  onClick?: MouseEventHandler<HTMLButtonElement>;
  children: ReactNode;
}) {
  return (
    <button id={id} type={type} className="skill-pill-btn is-primary" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}
