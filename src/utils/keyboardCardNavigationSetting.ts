import { safeLocalStorageGet, safeLocalStorageSet } from "./storageKeys";
import { isTextEntryTarget } from "./selectionShortcuts";

/**
 * Whether keyboard navigation (Tab focus + Enter/Space activation) is enabled
 * across the app. Whole-machine preference (survives logout), synced through
 * the settings allowlist. Missing/blocked storage defaults to ON to preserve
 * existing keyboard behaviour; only the literal "true" means ON.
 */
export const KEYBOARD_CARD_NAVIGATION_KEY = "drplay_keyboard_card_navigation";

export const KEYBOARD_CARD_NAVIGATION_CHANGED_EVENT =
  "drplay-keyboard-card-navigation-changed";

/** Root attribute consumed by the global CSS focus-ring kill switch. */
export const KEYBOARD_NAVIGATION_DOCUMENT_ATTR = "data-keyboard-nav";

const LOG_SOURCE = "keyboardCardNavigationSetting";

export function isKeyboardCardNavigationEnabled(): boolean {
  const saved = safeLocalStorageGet(
    KEYBOARD_CARD_NAVIGATION_KEY,
    "keyboard-card-navigation-read",
    LOG_SOURCE,
  );
  return saved === null ? true : saved === "true";
}

/**
 * Text-entry controls keep typing (including Enter/Space) when keyboard
 * navigation is OFF; every other control loses Tab/Enter/Space activation.
 * Read-only/disabled inputs are not editable, so they do not get the exemption.
 */
export function isTextEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (!isTextEntryTarget(target)) return false;
  const tagName = target.tagName.toUpperCase();
  if (tagName === "INPUT" || tagName === "TEXTAREA") {
    const control = target as HTMLInputElement | HTMLTextAreaElement;
    if (control.disabled || control.readOnly) return false;
  }
  return true;
}

export function applyKeyboardNavigationModeToDocument(enabled: boolean): void {
  if (
    typeof document === "undefined" ||
    !(document as { documentElement?: unknown }).documentElement
  ) {
    return;
  }
  if (enabled) {
    document.documentElement.removeAttribute(KEYBOARD_NAVIGATION_DOCUMENT_ATTR);
  } else {
    document.documentElement.setAttribute(
      KEYBOARD_NAVIGATION_DOCUMENT_ATTR,
      "off",
    );
  }
}

export function applyStoredKeyboardNavigationMode(): void {
  applyKeyboardNavigationModeToDocument(isKeyboardCardNavigationEnabled());
}

function dispatchKeyboardCardNavigationChanged(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new Event(KEYBOARD_CARD_NAVIGATION_CHANGED_EVENT));
}

export function setKeyboardCardNavigationEnabled(enabled: boolean): void {
  safeLocalStorageSet(
    KEYBOARD_CARD_NAVIGATION_KEY,
    String(enabled),
    "keyboard-card-navigation-write",
    LOG_SOURCE,
  );
  applyKeyboardNavigationModeToDocument(enabled);
  dispatchKeyboardCardNavigationChanged();
}

/**
 * Global keydown guard installed once at the app root while keyboard
 * navigation is OFF:
 * - Tab is blocked outright (focus stays put, no native or custom traversal).
 * - Enter/Space are preventDefault'd on every non-editable target so native
 *   activation (buttons, checkboxes, radios, selects, links) cannot fire,
 *   while the event still propagates to window bubble listeners so the app's
 *   global shortcuts (Space play/pause, Enter skip, …) keep working.
 * Custom React activation handlers are gated separately by the setting.
 */
export function installKeyboardNavigationGlobalGuard(): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Nothing was bound: no disposer work to do.
    };
  }
  const handleKeyDown = (event: KeyboardEvent): void => {
    if (isKeyboardCardNavigationEnabled()) return;
    if (event.isComposing) return;

    if (event.key === "Tab") {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (isTextEditableTarget(event.target)) return;
    event.preventDefault();
  };
  window.addEventListener("keydown", handleKeyDown, true);
  return () => {
    window.removeEventListener("keydown", handleKeyDown, true);
  };
}

export function subscribeKeyboardCardNavigation(
  listener: () => void,
): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Nothing was bound: no disposer work to do.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== KEYBOARD_CARD_NAVIGATION_KEY) return;
    listener();
  };
  window.addEventListener(KEYBOARD_CARD_NAVIGATION_CHANGED_EVENT, listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(
      KEYBOARD_CARD_NAVIGATION_CHANGED_EVENT,
      listener,
    );
    window.removeEventListener("storage", handleStorage);
  };
}
