// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SettingsTab } from "./SettingsTab";
import en from "../../locales/en/translation.json";
import viLocale from "../../locales/vi/translation.json";
import {
  KEYBOARD_CARD_NAVIGATION_KEY,
  installKeyboardNavigationGlobalGuard,
  setKeyboardCardNavigationEnabled,
} from "../../utils/keyboardCardNavigationSetting";
import { baseProps } from "./testUtils";

vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string, options?: Record<string, string | number> | string) => {
        const resolved =
          resolveKey(key) ?? (typeof options === "string" ? options : key);
        if (typeof options === "object") {
          return resolved.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
            String(options[name] ?? `{{${name}}}`),
          );
        }
        return resolved;
      },
    }),
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
vi.mock("../../utils/cache", () => ({
  clearAppCache: vi.fn(),
  getCacheSizes: vi.fn(),
  getFallbackEngineSize: vi.fn().mockResolvedValue(null),
  removeFallbackEngine: vi.fn(),
  FALLBACK_ENGINE_ID: "fallback_engine",
  CACHE_CATEGORY_LABELS: {
    metadata: "Song information cache",
    files: "File list cache",
    covers: "Covers and thumbnails",
    prefetch: "Preloaded data",
  },
}));
vi.mock("../../utils/downloadPath", () => ({
  getEffectiveDownloadPath: vi.fn().mockResolvedValue(""),
  setCustomDownloadPath: vi.fn(),
}));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("./components/LanguageDropdown", () => ({
  LanguageDropdown: () => null,
}));
vi.mock("./components/ThemeDropdown", () => ({ ThemeDropdown: () => null }));
vi.mock("./components/CreditsSection", () => ({
  CreditsSection: () => <div data-testid="credits-section" />,
}));
vi.mock("./components/ErrorLogSection", () => ({
  ErrorLogSection: () => <div data-testid="error-log-section" />,
}));
vi.mock("./components/FallbackEngineSection", () => ({
  FallbackEngineSection: () => null,
}));
vi.mock("../../hooks/useAccountSyncState", () => ({
  useAccountSyncState: () => ({
    status: { at: null, result: null },
    isSyncing: false,
    isConfigured: true,
    configuredCategories: { settings: true, history: true, collections: true },
    runNow: vi.fn(() => Promise.resolve()),
    uploadNow: vi.fn(() => Promise.resolve()),
    downloadNow: vi.fn(() => Promise.resolve()),
    deleteCloud: vi.fn(() => Promise.resolve(true)),
  }),
}));

const LABEL = "Keyboard navigation (Tab/Enter)";
const DESCRIPTION =
  "When off, all focus rings and Tab/Enter activation are disabled across the app. Mouse clicks, text typing and other keyboard shortcuts still work.";

describe("SettingsTab keyboard card navigation toggle", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("renders checked by default when storage is empty", () => {
    render(<SettingsTab {...baseProps} />);
    const checkbox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: LABEL,
    });
    expect(checkbox.checked).toBe(true);
    expect(screen.getByText(DESCRIPTION)).toBeTruthy();
  });

  it("persists OFF to localStorage when toggled off and back on", () => {
    render(<SettingsTab {...baseProps} />);
    const checkbox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: LABEL,
    });

    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(false);
    expect(localStorage.getItem(KEYBOARD_CARD_NAVIGATION_KEY)).toBe("false");

    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(localStorage.getItem(KEYBOARD_CARD_NAVIGATION_KEY)).toBe("true");
  });

  it("renders unchecked when storage already says 'false'", () => {
    localStorage.setItem(KEYBOARD_CARD_NAVIGATION_KEY, "false");
    render(<SettingsTab {...baseProps} />);
    const checkbox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: LABEL,
    });
    expect(checkbox.checked).toBe(false);
  });

  it("OFF: Tab is blocked, Enter/Space do not open the Keyboard shortcuts row, click still opens it", () => {
    setKeyboardCardNavigationEnabled(false);
    const dispose = installKeyboardNavigationGlobalGuard();
    try {
      render(<SettingsTab {...baseProps} />);
      const toggle = screen.getByTestId("shortcuts-section-toggle");
      expect(document.documentElement.getAttribute("data-keyboard-nav")).toBe(
        "off",
      );

      const tab = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      toggle.dispatchEvent(tab);
      expect(tab.defaultPrevented).toBe(true);

      expect(fireEvent.keyDown(toggle, { key: "Enter" })).toBe(false);
      expect(fireEvent.keyDown(toggle, { key: " " })).toBe(false);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");

      // The native click path is untouched.
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
    } finally {
      dispose();
      setKeyboardCardNavigationEnabled(true);
    }
  });

  it("has both Vietnamese and English copy", () => {
    const enSettings = en.settings as Record<string, unknown>;
    const viSettings = viLocale.settings as Record<string, unknown>;
    expect(typeof enSettings.keyboard_card_navigation).toBe("string");
    expect(typeof enSettings.keyboard_card_navigation_desc).toBe("string");
    expect(typeof viSettings.keyboard_card_navigation).toBe("string");
    expect(typeof viSettings.keyboard_card_navigation_desc).toBe("string");
    expect(String(viSettings.keyboard_card_navigation).length).toBeGreaterThan(
      0,
    );
  });
});
