import type { ReactNode, RefObject } from "react";
import {
  BOT_COLORS,
  BOT_SHAPES,
  getBotColorLabel,
  getBotShapeLabel,
  getResolvedColorMeta,
  normalizeHexColor,
} from "../../avatars.js";
import { useI18n } from "../../services/i18n.js";
import { MascotSvg } from "./AvatarView.js";

type Avatar = {
  shape: string;
  color: string;
  customColor: string | null;
  imageDataUrl: string | null;
};

export type BotAvatarTab = "bot" | "generate" | "upload";

export function BotAvatarSourceControls({
  mobile = false, tab, onTabChange, onReset, children,
}: {
  mobile?: boolean;
  tab: BotAvatarTab;
  onTabChange: (next: BotAvatarTab) => void;
  onReset: () => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const prefix = mobile ? "mobile-" : "";
  const tabLabels = [
    ["bot", "Bot"],
    ["generate", t("inspector.avatarTabGenerate")],
    ["upload", t("inspector.avatarTabUpload")],
  ] as const;
  return (
    <div className={prefix + "avatar-editor-header"}>
      {children}
      <div className={prefix + "avatar-source-tabs"} role="tablist" aria-label={t("inspector.avatarSourceAria")}>
        {tabLabels.map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            className={prefix + "avatar-source-tab" + (tab === key ? " is-active" : "")}
            data-avatar-tab={mobile ? undefined : key}
            data-mobile-avatar-tab={mobile ? key : undefined}
            aria-selected={tab === key}
            onClick={() => onTabChange(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <button
        id={mobile ? "mobile-bot-reset-avatar-btn" : "reset-avatar-btn"}
        type="button"
        className="avatar-reset-btn"
        aria-label={t("inspector.avatarResetAria")}
        onClick={onReset}
      >
        {t("inspector.avatarResetBtn")}
      </button>
    </div>
  );
}

export function BotAvatarShapeGrid({
  mobile = false, avatar, onSelect,
}: {
  mobile?: boolean;
  avatar: Avatar;
  onSelect: (shape: string) => void;
}) {
  const { locale, t } = useI18n();
  const selectionClass = mobile ? " is-active" : " is-selected";
  const buttonClass = mobile ? "mobile-shape-btn" : "avatar-shape-btn";
  return (
    <div
      id={mobile ? "mobile-bot-shapes-grid" : "avatar-shapes-grid"}
      className={mobile ? "mobile-shapes-grid" : "avatar-shapes-grid"}
      role="group"
      aria-label={t(mobile ? "mobile.botShapeAria" : "inspector.avatarShapeGroupAria")}
    >
      {BOT_SHAPES.map(({ key }) => {
        const label = getBotShapeLabel(key, locale);
        const selected = key === avatar.shape && !avatar.imageDataUrl;
        return (
          <button
            key={key}
            type="button"
            className={buttonClass + (selected ? selectionClass : "")}
            data-shape-key={mobile ? undefined : key}
            title={mobile ? undefined : label}
            aria-label={mobile ? label : undefined}
            onClick={() => onSelect(key)}
          >
            <MascotSvg shapeKey={key} colorKey={avatar.color} customColor={avatar.customColor} />
          </button>
        );
      })}
    </div>
  );
}

const colorGridLayout = {
  bot: {
    id: "avatar-colors-grid",
    customId: "avatar-bot-custom-color-input",
    buttonClass: "avatar-color-btn",
    label: "inspector.avatarColorGroupAria",
  },
  image: {
    id: "avatar-upload-colors-grid",
    customId: "avatar-custom-color-input",
    buttonClass: "avatar-theme-color-btn",
    label: "inspector.avatarThemeColorLabel",
  },
  mobile: {
    id: "mobile-bot-colors-grid",
    customId: "mobile-bot-custom-color-input",
    buttonClass: "mobile-color-dot",
    label: "mobile.botColorAria",
  },
} as const;

export function BotAvatarColorGrid({
  variant, avatar, onSelect, onCustomColor, onCustomColorBlur,
}: {
  variant: keyof typeof colorGridLayout;
  avatar: Avatar;
  onSelect: (color: string) => void;
  onCustomColor: (hex: string) => void;
  onCustomColorBlur?: () => void;
}) {
  const { locale, t } = useI18n();
  const layout = colorGridLayout[variant];
  const mobile = variant === "mobile";
  const selectionClass = mobile ? " is-active" : " is-selected";
  const selectionVisible = variant !== "bot" || !avatar.imageDataUrl;
  const pickerClass = mobile ? "mobile-color-custom-wrap" : "avatar-custom-color-picker";
  const customSwatchClass = mobile ? "mobile-color-custom-swatch" : "avatar-custom-color-swatch";
  const pickerValue = avatar.customColor ||
    normalizeHexColor(getResolvedColorMeta(avatar.color).swatch) || "#1e86fc";
  return (
    <div
      id={layout.id}
      className={mobile ? "mobile-colors-grid" : "avatar-colors-grid"}
      role="group"
      aria-label={t(layout.label)}
    >
      {BOT_COLORS.map(({ key, swatch }) => {
        const label = getBotColorLabel(key, locale);
        const selected = selectionVisible && !avatar.customColor && key === avatar.color;
        return (
          <button
            key={key}
            type="button"
            className={layout.buttonClass + (selected ? selectionClass : "")}
            data-color-key={variant === "bot" ? key : undefined}
            data-theme-color-key={variant === "image" ? key : undefined}
            title={mobile ? undefined : label}
            aria-label={mobile ? label : undefined}
            onClick={() => onSelect(key)}
          >
            <span
              className={mobile ? "mobile-color-swatch" : "avatar-color-swatch"}
              style={{ background: swatch }}
            />
          </button>
        );
      })}
      <label
        className={pickerClass + (selectionVisible && avatar.customColor ? selectionClass : "")}
        title={t("inspector.avatarCustomColorTitle")}
        aria-label={t("inspector.avatarCustomColorAria")}
      >
        <span
          className={customSwatchClass + (!mobile && avatar.customColor ? " has-custom" : "")}
          style={avatar.customColor ? { background: avatar.customColor } : undefined}
        />
        <input
          id={layout.customId}
          type="color"
          className="avatar-custom-color-native"
          aria-label={t("inspector.avatarCustomColorAria")}
          value={pickerValue}
          onChange={(event) => onCustomColor(event.currentTarget.value)}
          onBlur={onCustomColorBlur}
        />
      </label>
    </div>
  );
}

export function BotAvatarGenerateControls({
  mobile = false, prompt, generating, onPromptChange, onGenerate,
}: {
  mobile?: boolean;
  prompt: string;
  generating: boolean;
  onPromptChange: (prompt: string) => void;
  onGenerate: () => void;
}) {
  const { t } = useI18n();
  const prefix = mobile ? "mobile-" : "";
  return (
    <>
      <textarea
        id={prefix + "avatar-prompt-input"}
        className={prefix + "avatar-prompt-textarea"}
        rows={mobile ? 3 : undefined}
        placeholder={t("inspector.avatarPromptPlaceholder")}
        aria-label={t("inspector.avatarPromptAria")}
        value={prompt}
        onChange={(event) => onPromptChange(event.currentTarget.value)}
      />
      <button
        id={prefix + "avatar-generate-submit"}
        type="button"
        className="avatar-generate-btn"
        disabled={generating || !prompt.trim()}
        onClick={onGenerate}
      >
        {t(generating ? "inspector.avatarGeneratingBtn" : "inspector.avatarGenerateBtn")}
      </button>
    </>
  );
}

export function BotAvatarFileInput({
  id, inputRef, onUpload,
}: {
  id: string;
  inputRef: RefObject<HTMLInputElement | null>;
  onUpload: (file: File) => Promise<void>;
}) {
  return (
    <input
      ref={inputRef}
      id={id}
      type="file"
      accept="image/*"
      hidden
      onChange={async (event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) await onUpload(file);
      }}
    />
  );
}
