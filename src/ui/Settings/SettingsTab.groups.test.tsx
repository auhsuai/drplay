// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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

// The page is organised as twelve topical groups in a fixed order, each one
// addressable by data-settings-group so its rows can be asserted in place
// instead of by global query. Accounts & connections sits first, above the
// library it selects; About and the error log are two topics (contact links vs.
// the journal), so they own one group each; sync is its own group because
// "what leaves this device" is neither storage nor playback.
const SETTINGS_GROUP_ORDER = [
  "account",
  "library",
  "playback",
  "song-card",
  "appearance",
  "shortcuts",
  "uploads",
  "data",
  "sync",
  "engine",
  "about",
  "error-log",
] as const;

describe("SettingsTab groups", () => {
  const RESUME_KEY = "drplay_resume_from_last_position";

  beforeEach(() => {
    localStorage.clear();
    getEffectiveDownloadPath.mockReset();
    getEffectiveDownloadPath.mockResolvedValue("");
    captureErrorMocks.captureError.mockReset();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  function group(id: (typeof SETTINGS_GROUP_ORDER)[number]): HTMLElement {
    const element = document.querySelector<HTMLElement>(
      `[data-settings-group="${id}"]`,
    );
    if (element === null) throw new Error(`missing settings group: ${id}`);
    return element;
  }

  it("renders the twelve groups in the approved order", () => {
    render(<SettingsTab {...baseProps} />);

    const rendered = [
      ...document.querySelectorAll("[data-settings-group]"),
    ].map((element) => element.getAttribute("data-settings-group"));

    expect(rendered).toEqual([...SETTINGS_GROUP_ORDER]);
  });

  it("puts sync after data and before the playback engine", () => {
    render(<SettingsTab {...baseProps} />);

    const ids = [...document.querySelectorAll("[data-settings-group]")].map(
      (element) => element.getAttribute("data-settings-group"),
    );
    const syncAt = ids.indexOf("sync");
    expect(syncAt).toBeGreaterThan(ids.indexOf("data"));
    expect(syncAt).toBeLessThan(ids.indexOf("engine"));

    // The group carries the master switch: "off" has to be reachable from the
    // page, not only from storage.
    expect(
      within(group("sync")).getByRole("checkbox", {
        name: en.settings.sync_enable,
      }),
    ).toBeTruthy();
    expect(within(group("sync")).getByText(en.settings.sync_desc)).toBeTruthy();
  });

  it("keeps the metadata toggle inside the library group", () => {
    render(<SettingsTab {...baseProps} />);

    expect(
      within(group("library")).getByRole("checkbox", {
        name: en.settings.metadata_fetch,
      }),
    ).toBeTruthy();
  });

  it("carries the resume toggle inside the playback group and persists it", () => {
    render(<SettingsTab {...baseProps} />);

    const checkbox = within(group("playback")).getByRole<HTMLInputElement>(
      "checkbox",
      { name: en.settings.resume_on_play },
    );
    expect(checkbox.checked).toBe(true);

    fireEvent.click(checkbox);
    expect(localStorage.getItem(RESUME_KEY)).toBe("false");
    expect(checkbox.checked).toBe(false);

    fireEvent.click(checkbox);
    expect(localStorage.getItem(RESUME_KEY)).toBe("true");
    expect(checkbox.checked).toBe(true);
  });

  it("renders the six watch-bar switches inside the song-card group", () => {
    render(<SettingsTab {...baseProps} />);
    fireEvent.click(screen.getByTestId("watch-bar-section-toggle"));

    expect(within(group("song-card")).getAllByRole("checkbox")).toHaveLength(6);
  });

  it("drops the old LIBRARY DISPLAY block and its per-location labels", () => {
    render(<SettingsTab {...baseProps} />);

    expect(
      document.querySelector('[data-testid="library-display-section"]'),
    ).toBeNull();
    expect(screen.queryByText(/Date column in/)).toBeNull();
  });

  it("shows one description line per inline group", () => {
    render(<SettingsTab {...baseProps} />);

    expect(
      within(group("account")).getByText(en.settings.account.description),
    ).toBeTruthy();
    expect(
      within(group("library")).getByText(en.settings.music_library_desc),
    ).toBeTruthy();
    expect(
      within(group("playback")).getByText(en.settings.playback_desc),
    ).toBeTruthy();
    expect(
      within(group("song-card")).getByText(en.settings.song_card_desc),
    ).toBeTruthy();
    expect(
      within(group("appearance")).getByText(en.settings.appearance_desc),
    ).toBeTruthy();
    expect(
      within(group("uploads")).getByText(en.settings.uploads_desc),
    ).toBeTruthy();
    expect(
      within(group("shortcuts")).getByText(en.settings.shortcuts_desc),
    ).toBeTruthy();
    expect(
      within(group("data")).getByText(en.settings.data_storage_desc),
    ).toBeTruthy();
    expect(
      within(group("about")).getByText(en.settings.about_desc),
    ).toBeTruthy();
  });

  it("splits About from the error log into two groups", () => {
    render(<SettingsTab {...baseProps} />);

    // The merged block is gone: one heading cannot describe a contact list and
    // a crash journal at the same time.
    expect(screen.queryByText("About & error log")).toBeNull();
    expect(screen.queryByText("Credits and the app's error log.")).toBeNull();

    const about = group("about");
    expect(
      within(about).getByRole("heading", { name: en.settings.about }),
    ).toBeTruthy();
    expect(within(about).getByText(en.settings.about_desc)).toBeTruthy();
    expect(within(about).getByTestId("credits-section")).toBeTruthy();
    expect(within(about).queryByTestId("error-log-section")).toBeNull();

    const errorLog = group("error-log");
    expect(within(errorLog).getByTestId("error-log-section")).toBeTruthy();
    expect(within(errorLog).queryByTestId("credits-section")).toBeNull();

    // Contact-only copy: the UI has no build version source, so the line must
    // not promise one.
    expect(en.settings.about_desc.toLowerCase()).not.toContain("version");
  });

  it("paints every group heading with the same brand colour (bc27abc4)", () => {
    render(<SettingsTab {...baseProps} />);

    const headings = [
      ...document.querySelectorAll<HTMLElement>("[data-settings-group] h2"),
    ];
    // account, library, playback, song-card, appearance, uploads, data, sync,
    // about. Shortcuts is a disclosure (its label is an h3), engine and
    // error-log are stubbed here; all three are covered by their own test files.
    expect(headings).toHaveLength(9);

    const first = headings[0];
    if (first === undefined) throw new Error("expected group headings");
    for (const heading of headings) {
      // One literal class string for every group: a heading that drifts is a
      // second visual tier, which is what this page must not have.
      expect(heading.className).toBe(first.className);
      // Group headings were `text-brand-text` before the restructure; restored.
      // Size, weight and tracking stay as 2b set them.
      expect(heading.className).toContain("text-brand-text");
      expect(heading.className).not.toContain("text-gray-500");
      // 4px step between the label and its description.
      expect(heading.parentElement?.className).toContain("gap-1");
    }
  });

  it("retires the Preferences heading", () => {
    render(<SettingsTab {...baseProps} />);

    expect(screen.queryByText("Preferences")).toBeNull();
  });
});