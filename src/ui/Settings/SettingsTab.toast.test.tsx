// @vitest-environment jsdom
// Integration test: real simpleToast (mounted on document.body since the
// toast stacking-context fix — see simpleToast.tsx). Verifies the full chain
// SettingsTab click → showSuccessToast → toast element appended to document
// body. This catches regressions where the success branch calls the wrong
// toast function.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  waitFor,
  fireEvent,
  cleanup,
  within,
} from "@testing-library/react";
import type { ThemeType } from "../../hooks/useTheme";
import { SettingsTab } from "./SettingsTab";
import en from "../../locales/en/translation.json";
import { clearAppCache, getCacheSizes } from "../../utils/cache";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the
  // shipped copy instead of hard-coded fallbacks.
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
      t: (key: string, defaultValue?: string) =>
        resolveKey(key) ?? defaultValue ?? key,
    }),
    // SyncSection reaches `utils/sync/syncSettings`, which imports the real i18n
    // instance; that module calls `i18n.use(initReactI18next)` at load time.
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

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

vi.mock("./components/LanguageDropdown", () => ({
  LanguageDropdown: () => null,
}));
vi.mock("./components/ThemeDropdown", () => ({ ThemeDropdown: () => null }));
vi.mock("./components/CreditsSection", () => ({ CreditsSection: () => null }));
vi.mock("./components/ErrorLogSection", () => ({
  ErrorLogSection: () => null,
}));

const baseProps = {
  theme: "dark" as ThemeType,
  setTheme: vi.fn(),
  minimizeToTray: false,
  setMinimizeToTray: vi.fn(),
  setShowFolderSelection: vi.fn(),
  setShowTrashScreen: vi.fn(),
  configSync: null,
  onRetryConfigSync: vi.fn<() => Promise<void>>(),
};

describe("Clear Cache flow renders a real success toast", () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="content-area"></div>';
    vi.mocked(clearAppCache).mockReset();
    vi.mocked(clearAppCache).mockResolvedValue(undefined);
    vi.mocked(getCacheSizes).mockReset();
    vi.mocked(getCacheSizes).mockResolvedValue([
      { id: "metadata", label: "Song information cache", bytes: 1024 },
      { id: "files", label: "File list cache", bytes: 2048 },
      { id: "covers", label: "Covers and thumbnails", bytes: 0 },
      { id: "prefetch", label: "Preloaded data", bytes: 1536 },
    ]);
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
  });

  it("appends an .app-toast--success element to document.body after confirming in the modal", async () => {
    render(<SettingsTab {...baseProps} />);
    // Settings trigger → modal opens (all categories default-checked).
    fireEvent.click(screen.getByRole("button", { name: "Clear app data" }));
    const modal = await screen.findByTestId("cache-manager-modal");
    await screen.findByText("Media information cache");
    fireEvent.click(
      within(modal).getByRole("button", { name: "Clear app data" }),
    );

    await waitFor(() => {
      const successToast = document.querySelector(".app-toast--success");
      expect(successToast).not.toBeNull();
      expect(successToast?.textContent).toBe("App data cleared.");
    });
    expect(document.querySelector(".app-toast--error")).toBeNull();
  });
});
