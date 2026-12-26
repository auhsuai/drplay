import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import { useClickOutside } from "../../hooks/useClickOutside";
import { isKeyboardCardNavigationEnabled } from "../../utils/keyboardCardNavigationSetting";

const DEFAULT_TRIGGER_CLASS =
  "flex items-center gap-3 bg-gray-100 dark:bg-[#1f2024] text-gray-900 dark:text-white text-sm font-medium rounded-xl px-4 py-2.5 hover:bg-gray-200 dark:hover:bg-[#2a2b2f] transition-all duration-200 w-44 justify-between focus:outline-none focus:ring-2 focus:ring-brand-primary/40 group";

const DEFAULT_MENU_CLASS =
  "absolute right-0 top-full mt-2 w-44 bg-white dark:bg-[#2a2b2f] rounded-xl shadow-xl p-1 z-50 flex flex-col transform origin-top-right transition-all animate-in fade-in zoom-in-95 duration-200";

export interface OptionDropdownOption {
  value: string;
  label: string;
  /**
   * Optional decoration rendered left of the label in BOTH the trigger and the
   * menu row — used by the segment editor to show each category's colour dot.
   * Additive: every existing caller omits it and renders exactly as before.
   */
  leading?: ReactNode;
  /** Dimmed, non-selectable row (e.g. a field already used elsewhere). */
  disabled?: boolean | undefined;
  /** Tooltip explaining why the row is disabled. */
  disabledTitle?: string | undefined;
}

export interface OptionDropdownProps {
  ariaLabel: string;
  value: string;
  options: readonly OptionDropdownOption[];
  onChange: (value: string) => void;
  onOpenChange?: ((isOpen: boolean) => void) | undefined;
  rootClassName?: string;
  triggerClassName?: string;
  menuClassName?: string;
  /**
   * Disables the trigger and refuses to open the menu.
   *
   * Additive: every existing caller omits it and behaves exactly as before. Used
   * by the sync section, whose mode dropdown means nothing while the master
   * switch (or the whole feature) is unavailable — a control that opens a menu
   * that cannot take effect is worse than one that says it is unavailable. The
   * trigger keeps its normal styling; `disabled` only adds the dimming.
   */
  disabled?: boolean;
  /**
   * Whether the trigger shows the current option's label plus the chevron.
   *
   * Additive: default `true` reproduces the existing trigger exactly, so every
   * existing caller is untouched. `false` renders ONLY the current option's
   * `leading` decoration — the compact icon-only variant for a toolbar gutter
   * that cannot fit a label without pushing the neighbour input (the search
   * mode control). The `aria-label`/`aria-expanded` contract and the menu
   * itself stay identical either way, so screen readers still get the current
   * state from the caller's `ariaLabel`.
   */
  showTriggerLabel?: boolean;
}

export function OptionDropdown({
  ariaLabel,
  value,
  options,
  onChange,
  onOpenChange,
  rootClassName = "relative",
  triggerClassName = DEFAULT_TRIGGER_CLASS,
  menuClassName = DEFAULT_MENU_CLASS,
  disabled = false,
  showTriggerLabel = true,
}: OptionDropdownProps) {
  const [isOpen, setIsOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pendingFocusRef = useRef<number | null>(null);

  useClickOutside(
    menuRef,
    () => {
      setIsOpen(false);
    },
    isOpen,
  );

  // Keyboard-driven open (ArrowDown/ArrowUp) moves focus onto the first/last
  // menu row once it has rendered. Pointer/Enter opens keep focus on the
  // trigger exactly as before.
  useEffect(() => {
    if (!isOpen) {
      pendingFocusRef.current = null;
      return;
    }
    const pending = pendingFocusRef.current;
    if (pending === null) return;
    pendingFocusRef.current = null;
    const buttons = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        "[data-option-index]",
      ) ?? [],
    );
    if (buttons.length === 0) return;
    const target = buttons[Math.max(0, Math.min(pending, buttons.length - 1))];
    target?.focus();
  }, [isOpen, options.length]);

  // Let the surrounding flow stand down its Escape handler while the menu is
  // open, so one press closes only the menu (the menu owns the key).
  useEffect(() => {
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  // Escape closes the menu and returns focus to the trigger (disclosure
  // pattern). Capture + stopPropagation: the surrounding flow also listens
  // for Escape and must not cancel the whole setup while the menu owns the
  // key.
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setIsOpen(false);
      triggerRef.current?.focus();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [isOpen]);

  const currentOption = options.find((option) => option.value === value);

  const handleSelect = (nextValue: string) => {
    const option = options.find((candidate) => candidate.value === nextValue);
    if (option?.disabled === true) return;
    onChange(nextValue);
    setIsOpen(false);
  };

  return (
    <div className={rootClassName} ref={menuRef}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-expanded={isOpen}
        aria-label={ariaLabel}
        onClick={() => {
          // A disabled trigger must not queue an open state that would surface
          // the moment a parent re-enables it.
          if (disabled) return;
          setIsOpen(!isOpen);
        }}
        onKeyDown={(event) => {
          if (disabled) return;
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          if (!isOpen) {
            pendingFocusRef.current =
              event.key === "ArrowDown" ? 0 : options.length - 1;
            setIsOpen(true);
            return;
          }
          const buttons = Array.from(
            menuRef.current?.querySelectorAll<HTMLButtonElement>(
              "[data-option-index]",
            ) ?? [],
          );
          const target =
            event.key === "ArrowDown"
              ? buttons[0]
              : buttons[buttons.length - 1];
          target?.focus();
        }}
        className={`${triggerClassName}${disabled ? " opacity-50 cursor-not-allowed" : ""}`}
      >
        {showTriggerLabel ? (
          <>
            <span className="flex items-center gap-2 min-w-0">
              {currentOption?.leading}
              <span className="truncate group-hover:text-brand-text transition-colors">
                {currentOption?.label ?? value}
              </span>
            </span>
            <ChevronDown
              className={`w-4 h-4 text-gray-500 group-hover:text-brand-text transition-transform duration-300 ${isOpen ? "rotate-180" : ""}`}
            />
          </>
        ) : (
          currentOption?.leading
        )}
      </button>

      {isOpen && (
        <div className={menuClassName}>
          {options.map((option, index) => (
            <button
              key={option.value}
              type="button"
              data-option-index={index}
              disabled={option.disabled === true}
              aria-disabled={option.disabled === true ? "true" : undefined}
              title={
                option.disabled === true
                  ? (option.disabledTitle ?? option.label)
                  : option.label
              }
              onClick={() => {
                handleSelect(option.value);
              }}
              onKeyDown={(event) => {
                if (
                  (event.key === "Enter" || event.key === " ") &&
                  isKeyboardCardNavigationEnabled()
                ) {
                  event.preventDefault();
                  if (option.disabled !== true) handleSelect(option.value);
                  return;
                }
                if (
                  event.key !== "ArrowDown" &&
                  event.key !== "ArrowUp" &&
                  event.key !== "Home" &&
                  event.key !== "End"
                ) {
                  return;
                }
                event.preventDefault();
                const buttons = Array.from(
                  menuRef.current?.querySelectorAll<HTMLButtonElement>(
                    "[data-option-index]",
                  ) ?? [],
                );
                if (buttons.length === 0) return;
                let next = index;
                if (event.key === "ArrowDown") {
                  next = (index + 1) % buttons.length;
                } else if (event.key === "ArrowUp") {
                  next = (index - 1 + buttons.length) % buttons.length;
                } else if (event.key === "Home") {
                  next = 0;
                } else {
                  next = buttons.length - 1;
                }
                buttons[next]?.focus();
              }}
              className={`w-full text-left px-3 py-2 text-sm flex items-center justify-between rounded-lg transition-colors group ${option.disabled === true ? "opacity-50 cursor-not-allowed" : "hover:bg-gray-100 dark:hover:bg-gray-700/50"}`}
            >
              <span
                className={`flex items-center gap-2 min-w-0 truncate ${value === option.value ? "text-brand-text font-semibold" : "text-gray-700 dark:text-gray-200 group-hover:text-gray-900 dark:group-hover:text-white transition-colors"}`}
              >
                {option.leading}
                <span className="truncate">{option.label}</span>
              </span>
              {value === option.value && (
                <Check className="w-4 h-4 text-brand-text" />
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
