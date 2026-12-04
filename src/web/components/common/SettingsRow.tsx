import type { CSSProperties, ReactNode } from "react";

interface SettingsRowProps {
  title: ReactNode;
  titleId?: string;
  description?: ReactNode;
  descriptionId?: string;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

export function SettingsRow({
  title,
  titleId,
  description,
  descriptionId,
  className,
  style,
  children,
}: SettingsRowProps) {
  return (
    <div className={className ? `settings-item-row ${className}` : "settings-item-row"} style={style}>
      {description === undefined ? (
        <span className="settings-row-title" id={titleId}>{title}</span>
      ) : (
        <div>
          <div className="settings-row-title" id={titleId}>{title}</div>
          <div className="settings-row-sub" id={descriptionId}>{description}</div>
        </div>
      )}
      {children}
    </div>
  );
}
