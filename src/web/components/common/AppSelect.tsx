import {
  Children,
  Fragment,
  isValidElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
  type SelectHTMLAttributes,
} from "react";
import { createPortal } from "react-dom";
import { isMobileAppTarget, isNativeMobileContainer } from "../../mobile-bridge.js";
import { useI18n } from "../../services/i18n.js";

export interface AppSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  group?: string;
}

export interface AppSelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  pickerTitle?: string;
}

let activeSelectCloser: (() => void) | null = null;

/**
 * Dismisses the currently open AppSelect sheet/popover (used by Android hardware Back button).
 */
export function dismissOpenAppSelect(): boolean {
  if (!activeSelectCloser) return false;
  const closer = activeSelectCloser;
  activeSelectCloser = null;
  closer();
  return true;
}

function extractNodeText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join("");
  if (isValidElement(node)) {
    const props = (node as ReactElement<any>).props;
    return extractNodeText(props?.children);
  }
  return "";
}

export function extractSelectOptions(
  children: ReactNode,
  currentGroup?: string
): AppSelectOption[] {
  const out: AppSelectOption[] = [];
  Children.forEach(children, (child) => {
    if (child === null || child === undefined || typeof child === "boolean") return;
    if (Array.isArray(child)) {
      out.push(...extractSelectOptions(child, currentGroup));
      return;
    }
    if (!isValidElement(child)) return;
    const el = child as ReactElement<any>;
    const elProps = el.props || {};
    if (el.type === Fragment) {
      out.push(...extractSelectOptions(elProps.children, currentGroup));
      return;
    }
    if (el.type === "optgroup") {
      const groupLabel = String(elProps.label || "").trim() || currentGroup;
      out.push(...extractSelectOptions(elProps.children, groupLabel));
      return;
    }
    if (el.type === "option") {
      const label = extractNodeText(elProps.children).replace(/\s+/g, " ").trim();
      const value =
        elProps.value !== undefined && elProps.value !== null
          ? String(elProps.value)
          : label;
      out.push({
        value,
        label: label || value,
        disabled: Boolean(elProps.disabled),
        ...(currentGroup ? { group: currentGroup } : {}),
      });
      return;
    }
    if (elProps.children !== undefined) {
      out.push(...extractSelectOptions(elProps.children, currentGroup));
    }
  });
  return out;
}

const HOST_STYLE_KEYS = new Set<string>([
  "width",
  "minWidth",
  "maxWidth",
  "flex",
  "flexBasis",
  "flexGrow",
  "flexShrink",
  "alignSelf",
  "gridColumn",
  "margin",
  "marginTop",
  "marginRight",
  "marginBottom",
  "marginLeft",
]);

function splitSelectStyles(style?: CSSProperties): {
  hostStyle?: CSSProperties;
  triggerStyle?: CSSProperties;
} {
  if (!style) return {};
  const hostStyle: Record<string, any> = {};
  const triggerStyle: Record<string, any> = {};
  for (const [k, v] of Object.entries(style)) {
    if (v === undefined) continue;
    if (HOST_STYLE_KEYS.has(k)) {
      hostStyle[k] = v;
    } else {
      triggerStyle[k] = v;
    }
  }
  return {
    hostStyle: Object.keys(hostStyle).length > 0 ? (hostStyle as CSSProperties) : undefined,
    triggerStyle:
      Object.keys(triggerStyle).length > 0 ? (triggerStyle as CSSProperties) : undefined,
  };
}

function shouldUseMobileSheet(): boolean {
  if (typeof window === "undefined") return false;
  return window.innerWidth <= 768 || isMobileAppTarget() || isNativeMobileContainer();
}

/**
 * Unified custom select control rendering a branded bottom sheet on mobile and a
 * floating popover on desktop, while retaining an accessible `sr-only` `<select>` bridge.
 */
export function AppSelect({
  id,
  name,
  className = "",
  style,
  disabled = false,
  value,
  defaultValue,
  onChange,
  children,
  pickerTitle,
  title,
  "aria-label": ariaLabel,
  ...restProps
}: AppSelectProps) {
  const { t } = useI18n();
  const nativeSelectRef = useRef<HTMLSelectElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const [open, setOpen] = useState(false);
  const [useSheet, setUseSheet] = useState(false);
  const [popoverCoords, setPopoverCoords] = useState<{
    top: number;
    left: number;
    minWidth: number;
    maxWidth: number;
    maxHeight: number;
    openUpward: boolean;
  } | null>(null);

  const options = useMemo(() => extractSelectOptions(children), [children]);

  const [uncontrolledVal, setUncontrolledVal] = useState<string>(() =>
    defaultValue !== undefined
      ? String(defaultValue)
      : options[0]?.value ?? ""
  );

  const currentValue =
    value !== undefined
      ? String(value)
      : nativeSelectRef.current
        ? String(nativeSelectRef.current.value)
        : uncontrolledVal;

  const selectedOption =
    options.find((opt) => opt.value === currentValue) || options[0] || null;
  const selectedLabel = selectedOption?.label || t("common.selectOption");

  const closePicker = useCallback(() => {
    setOpen(false);
  }, []);

  const updatePopoverPosition = useCallback(() => {
    if (typeof window === "undefined" || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 10;
    const gap = 6;
    const spaceBelow = vh - rect.bottom - pad;
    const spaceAbove = rect.top - pad;
    const openUpward = spaceBelow < 210 && spaceAbove > spaceBelow;
    const availH = Math.max(140, Math.min(340, (openUpward ? spaceAbove : spaceBelow) - gap));
    const minW = Math.max(168, Math.min(rect.width, vw - pad * 2));
    const maxW = Math.min(380, vw - pad * 2);
    const estWidth = Math.max(minW, Math.min(280, maxW));
    const left = Math.max(pad, Math.min(rect.left, vw - estWidth - pad));
    const top = openUpward
      ? Math.max(pad, rect.top - gap)
      : Math.min(vh - pad, rect.bottom + gap);
    setPopoverCoords({
      top,
      left,
      minWidth: minW,
      maxWidth: maxW,
      maxHeight: availH,
      openUpward,
    });
  }, []);

  const openPicker = useCallback(() => {
    if (disabled || options.length === 0) return;
    if (activeSelectCloser && activeSelectCloser !== closePicker) {
      activeSelectCloser();
    }
    const mobileSheet = shouldUseMobileSheet();
    setUseSheet(mobileSheet);
    if (!mobileSheet) {
      updatePopoverPosition();
    } else {
      setPopoverCoords(null);
    }
    activeSelectCloser = closePicker;
    setOpen(true);
  }, [closePicker, disabled, options.length, updatePopoverPosition]);

  const handleToggle = () => {
    if (open) {
      closePicker();
    } else {
      openPicker();
    }
  };

  useEffect(() => {
    if (!open) {
      if (activeSelectCloser === closePicker) {
        activeSelectCloser = null;
      }
      return;
    }
    activeSelectCloser = closePicker;
    return () => {
      if (activeSelectCloser === closePicker) {
        activeSelectCloser = null;
      }
    };
  }, [open, closePicker]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closePicker();
        triggerRef.current?.focus();
      }
    };
    const handleViewportChange = () => {
      if (useSheet) return;
      closePicker();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleViewportChange);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleViewportChange);
    };
  }, [open, useSheet, closePicker]);

  useEffect(() => {
    if (!open) return;
    const rafId = requestAnimationFrame(() => {
      const list = listRef.current;
      if (!list) return;
      const selectedEl = list.querySelector(".app-select-option.is-selected") as HTMLElement | null;
      if (selectedEl && typeof selectedEl.scrollIntoView === "function") {
        selectedEl.scrollIntoView({ block: "nearest" });
      }
      if (!useSheet) {
        (selectedEl || (list.querySelector(".app-select-option:not(:disabled)") as HTMLElement | null))?.focus();
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [open, useSheet]);

  const commitValue = useCallback(
    (nextValue: string) => {
      if (value === undefined) {
        setUncontrolledVal(nextValue);
      }
      const el = nativeSelectRef.current;
      if (el) {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLSelectElement.prototype,
          "value"
        )?.set;
        if (setter) setter.call(el, nextValue);
        else el.value = nextValue;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      closePicker();
      if (!useSheet) {
        requestAnimationFrame(() => {
          triggerRef.current?.focus();
        });
      }
    },
    [closePicker, useSheet, value]
  );

  const handleTriggerKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === " ") {
      e.preventDefault();
      if (!open) openPicker();
    }
  };

  const handleListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      listRef.current?.querySelectorAll(".app-select-option:not(:disabled)") || []
    ) as HTMLButtonElement[];
    if (items.length === 0) return;
    const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = items[(curIdx + 1) % items.length];
      next?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = items[(curIdx <= 0 ? items.length - 1 : curIdx - 1)];
      prev?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  const { hostStyle, triggerStyle } = splitSelectStyles(style);
  const classTokens = String(className || "").split(/\s+/).filter(Boolean);
  const isBlock =
    classTokens.includes("inline-text-input") ||
    style?.width === "100%" ||
    style?.flex !== undefined;
  const hostClass = [
    "app-select-host",
    isBlock ? "is-block" : "",
    classTokens.includes("tier-select") ? "tier-select" : "",
    classTokens.includes("settings-select") ? "settings-select-host" : "",
    disabled ? "is-disabled" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const resolvedTitle = pickerTitle || ariaLabel || title || t("common.selectOption");
  const portalTarget =
    typeof document !== "undefined"
      ? (triggerRef.current?.closest("dialog[open]") as HTMLElement | null) || document.body
      : null;

  const renderOptionsList = () => {
    let lastGroup: string | undefined;
    return options.map((opt, idx) => {
      const showGroup = Boolean(opt.group && opt.group !== lastGroup);
      if (opt.group) lastGroup = opt.group;
      const isSelected = opt.value === currentValue;
      return (
        <Fragment key={`${opt.value}-${idx}`}>
          {showGroup && (
            <div className="app-select-group-label" role="presentation">
              {opt.group}
            </div>
          )}
          <button
            type="button"
            role="option"
            aria-selected={isSelected}
            disabled={opt.disabled}
            data-option-value={opt.value}
            className={`app-select-option${isSelected ? " is-selected" : ""}`}
            onClick={() => {
              if (!opt.disabled) commitValue(opt.value);
            }}
          >
            <span className="app-select-option-label">{opt.label}</span>
            {isSelected && (
              <svg
                className="app-select-option-check"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M3.5 8.5L6.5 11.5L12.5 5"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </button>
        </Fragment>
      );
    });
  };

  return (
    <span className={hostClass} style={hostStyle}>
      <select
        ref={nativeSelectRef}
        id={id}
        name={name}
        className={`sr-only app-select-native${className ? ` ${className}` : ""}`}
        tabIndex={-1}
        aria-hidden="true"
        disabled={disabled}
        value={value}
        defaultValue={defaultValue}
        onChange={(e) => {
          if (value === undefined) {
            setUncontrolledVal(e.target.value);
          }
          onChange?.(e);
        }}
        {...restProps}
      >
        {children}
      </select>

      <button
        ref={triggerRef}
        type="button"
        className={`app-select-trigger${className ? ` ${className}` : ""}${open ? " is-open" : ""}`}
        style={triggerStyle}
        disabled={disabled}
        aria-label={ariaLabel || title || pickerTitle || selectedLabel}
        title={title}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-app-select-for={id || undefined}
        onClick={handleToggle}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="app-select-trigger-label">{selectedLabel}</span>
        <svg className="app-select-chevron" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M4.25 6.25L8 10L11.75 6.25"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {open &&
        portalTarget &&
        createPortal(
          <div
            id="app-select-overlay"
            className={`app-select-backdrop${useSheet ? " is-sheet" : " is-popover"}`}
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                closePicker();
              }
            }}
          >
            {useSheet ? (
              <div
                className="app-select-sheet"
                role="dialog"
                aria-modal="true"
                aria-label={resolvedTitle}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="app-select-sheet-grab" aria-hidden="true" />
                <div className="app-select-sheet-header">
                  <div className="app-select-sheet-title">{resolvedTitle}</div>
                  <button
                    type="button"
                    className="app-select-sheet-close"
                    aria-label={t("common.closePicker")}
                    onClick={closePicker}
                  >
                    ✕
                  </button>
                </div>
                <div
                  ref={listRef}
                  className="app-select-list"
                  role="listbox"
                  aria-label={resolvedTitle}
                  onKeyDown={handleListKeyDown}
                >
                  {renderOptionsList()}
                </div>
              </div>
            ) : (
              <div
                ref={listRef}
                className={`app-select-popover${popoverCoords?.openUpward ? " is-upward" : ""}`}
                role="listbox"
                aria-label={resolvedTitle}
                style={
                  popoverCoords
                    ? {
                        top: popoverCoords.openUpward ? undefined : `${popoverCoords.top}px`,
                        bottom: popoverCoords.openUpward
                          ? `${Math.max(10, (typeof window !== "undefined" ? window.innerHeight : 800) - popoverCoords.top)}px`
                          : undefined,
                        left: `${popoverCoords.left}px`,
                        minWidth: `${popoverCoords.minWidth}px`,
                        maxWidth: `${popoverCoords.maxWidth}px`,
                        maxHeight: `${popoverCoords.maxHeight}px`,
                      }
                    : undefined
                }
                onClick={(e) => e.stopPropagation()}
                onKeyDown={handleListKeyDown}
              >
                {renderOptionsList()}
              </div>
            )}
          </div>,
          portalTarget
        )}
    </span>
  );
}
