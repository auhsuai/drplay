// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SettingsTab } from "./SettingsTab";
import en from "../../locales/en/translation.json";

import { baseProps } from "./testUtils";

// react-i18next has no initialized instance in the node test env (i18n.ts
// touches localStorage at import time), so we stub useTranslation to return
// the defaultValue passed to t().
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
      // i18next's t(key, options) shape: the second argument carries the
      // interpolation vars ({metadata: 5}). A string second arg is the
      // defaultValue fallback (kept for compatibility with old call sites).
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
    // `utils/sync/syncSettings` (reached through SyncSection) imports the real
    // i18n instance, which calls `i18n.use(initReactI18next)` at module load.
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const showErrorToast = vi.fn();
const showSuccessToast = vi.fn();
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: (msg: string) => {
    showErrorToast(msg);
  },
  showSuccessToast: (msg: string) => {
    showSuccessToast(msg);
  },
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

const getEffectiveDownloadPath = vi.fn<() => Promise<string>>();
const setCustomDownloadPath = vi.fn();
vi.mock("../../utils/downloadPath", () => ({
  getEffectiveDownloadPath: () => getEffectiveDownloadPath(),
  setCustomDownloadPath: (path: string) => {
    setCustomDownloadPath(path);
  },
}));

// SettingsTab routes download-path load failures into captureError — mock it
// so the reject path is asserted without touching IndexedDB.
const captureErrorMocks = vi.hoisted(() => ({ captureError: vi.fn() }));
vi.mock("../../utils/errorLog", () => ({
  captureError: captureErrorMocks.captureError,
}));

// Child sections pull in heavy dependencies (IndexedDB, i18n) — stub them out
// so this test stays focused on the download-path display.
vi.mock("./components/LanguageDropdown", () => ({
  LanguageDropdown: () => null,
}));
vi.mock("./components/ThemeDropdown", () => ({ ThemeDropdown: () => null }));
// Markers, not `null`: the group tests assert WHICH group owns each section, so
// the stubs have to stay locatable without pulling in IndexedDB/opener.
vi.mock("./components/CreditsSection", () => ({
  CreditsSection: () => <div data-testid="credits-section" />,
}));
vi.mock("./components/ErrorLogSection", () => ({
  ErrorLogSection: () => <div data-testid="error-log-section" />,
}));
// The optional fallback-engine row queries its status on mount, which would
// otherwise show up in the global captureError counts this file asserts on for
// the download-path flows. It has its own integration coverage
// (FallbackEngineSection.test.tsx mounts the real SettingsTab), so stub it
// here exactly like the other child sections.
vi.mock("./components/FallbackEngineSection", () => ({
  FallbackEngineSection: () => null,
}));

// The sync panel's state reader taps the shared runner (and Network/Worker
// configuration) and has its own suite (`hooks/useAccountSyncState.test.ts`).
// Here the group only has to EXIST in the right place with its master switch, so
// the reader is a fixed, idle snapshot.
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

// Upload transfer settings: wrap the REAL module (so a click still writes
// localStorage) and expose the two writers, because the acceptance criterion is
// "the row commits through setUploadStreams/setUploadChunkMib".
const uploadSettingsMocks = vi.hoisted(() => ({
  setUploadStreams: vi.fn(),
  setUploadChunkMib: vi.fn(),
  setUploadConflictMode: vi.fn(),
}));
vi.mock("../../utils/uploadSettings", async () => {
  const actual = await vi.importActual<
    typeof import("../../utils/uploadSettings")
  >("../../utils/uploadSettings");
  return {
    ...actual,
    setUploadStreams: (n: number) => {
      uploadSettingsMocks.setUploadStreams(n);
      actual.setUploadStreams(n);
    },
    setUploadChunkMib: (n: number) => {
      uploadSettingsMocks.setUploadChunkMib(n);
      actual.setUploadChunkMib(n);
    },
    setUploadConflictMode: (
      mode: Parameters<typeof actual.setUploadConflictMode>[0],
    ) => {
      uploadSettingsMocks.setUploadConflictMode(mode);
      actual.setUploadConflictMode(mode);
    },
  };
});

describe("SettingsTab config sync retry row", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    getEffectiveDownloadPath.mockReset();
    getEffectiveDownloadPath.mockResolvedValue("");
  });

  it("renders the unsaved warning and the retry button when configSync is unsaved", () => {
    render(<SettingsTab {...baseProps} configSync="unsaved" />);

    expect(screen.getByTestId("config-sync-unsaved")).toBeTruthy();
    expect(screen.getByTestId("config-sync-retry")).toBeTruthy();
    expect(
      screen.getByText("Saved on this device, but not synced to Google Drive."),
    ).toBeTruthy();
  });

  it("calls onRetryConfigSync exactly once and keeps the button disabled until it settles", async () => {
    let resolveRetry: () => void = () => {};
    const onRetryConfigSync = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRetry = resolve;
        }),
    );
    render(
      <SettingsTab
        {...baseProps}
        configSync="unsaved"
        onRetryConfigSync={onRetryConfigSync}
      />,
    );

    const button = screen.getByTestId<HTMLButtonElement>("config-sync-retry");
    expect(button.disabled).toBe(false);

    fireEvent.click(button);

    await waitFor(() => {
      expect(onRetryConfigSync).toHaveBeenCalledTimes(1);
    });
    // Still pending: the button must stay disabled (no double submit).
    expect(
      screen.getByTestId<HTMLButtonElement>("config-sync-retry").disabled,
    ).toBe(true);

    await act(async () => {
      resolveRetry();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        screen.getByTestId<HTMLButtonElement>("config-sync-retry").disabled,
      ).toBe(false);
    });
    expect(onRetryConfigSync).toHaveBeenCalledTimes(1);
  });

  it("hides the row when configSync is saved", () => {
    render(<SettingsTab {...baseProps} configSync="saved" />);

    expect(screen.queryByTestId("config-sync-unsaved")).toBeNull();
    expect(screen.queryByTestId("config-sync-retry")).toBeNull();
  });

  it("hides the row when configSync is null (no commit attempted)", () => {
    render(<SettingsTab {...baseProps} configSync={null} />);

    expect(screen.queryByTestId("config-sync-unsaved")).toBeNull();
    expect(screen.queryByTestId("config-sync-retry")).toBeNull();
  });
});