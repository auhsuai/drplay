// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  waitFor,
  fireEvent,
  cleanup,
  within,
  act,
} from "@testing-library/react";
import type { ThemeType } from "../../hooks/useTheme";
import { SettingsTab } from "./SettingsTab";
import en from "../../locales/en/translation.json";
import viLocale from "../../locales/vi/translation.json";
import { useAuthStore } from "../../store/authStore";
import { clearAppCache, getCacheSizes } from "../../utils/cache";
import { open } from "@tauri-apps/plugin-dialog";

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

const LONG_PATH = "C:\\Users\\thinkpad\\Desktop\\Antigravity\\drplay\\Music";
const SHORT_PATH = "C:\\Music";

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

describe("SettingsTab download path display", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    getEffectiveDownloadPath.mockReset();
    captureErrorMocks.captureError.mockReset();
  });

  it("exposes the full path via title while showing the middle-truncated path", async () => {
    getEffectiveDownloadPath.mockResolvedValue(LONG_PATH);
    render(<SettingsTab {...baseProps} />);
    const el = await screen.findByTitle(LONG_PATH);
    expect(el.textContent).toContain("…");
    expect(el.textContent).toContain("Music");
    expect(el.textContent).not.toContain("Antigravity");
  });

  it("renders short paths unchanged", async () => {
    getEffectiveDownloadPath.mockResolvedValue(SHORT_PATH);
    render(<SettingsTab {...baseProps} />);
    const el = await screen.findByTitle(SHORT_PATH);
    expect(el.textContent).toBe(SHORT_PATH);
    expect(el.textContent).not.toContain("…");
  });

  it("renders an empty path as empty text", async () => {
    getEffectiveDownloadPath.mockResolvedValue("");
    render(<SettingsTab {...baseProps} />);
    await waitFor(() => {
      const el = document.querySelector('p[title=""]');
      expect(el).not.toBeNull();
      expect(el?.textContent).toBe("");
    });
  });

  it("logs the failure and keeps the path empty when resolving the download path rejects", async () => {
    getEffectiveDownloadPath.mockRejectedValue(new Error("invoke failed"));
    render(<SettingsTab {...baseProps} />);
    await waitFor(() => {
      expect(captureErrorMocks.captureError).toHaveBeenCalledTimes(1);
    });
    expect(captureErrorMocks.captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "SettingsTab",
        message: expect.stringContaining(
          "download-path-load-failed",
        ) as unknown as string,
      }),
    );
    const el = document.querySelector('p[title=""]');
    expect(el).not.toBeNull();
    expect(el?.textContent).toBe("");
  });
});

describe("SettingsTab download path picker", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.mocked(open).mockReset();
    getEffectiveDownloadPath.mockReset();
    getEffectiveDownloadPath.mockResolvedValue("");
    setCustomDownloadPath.mockReset();
    showErrorToast.mockReset();
    captureErrorMocks.captureError.mockReset();
  });

  it("ignores a second click while the folder dialog is still open", async () => {
    let resolveOpen: (value: string | null) => void = () => {};
    vi.mocked(open).mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    render(<SettingsTab {...baseProps} />);
    const button = screen.getByRole<HTMLButtonElement>("button", {
      name: "Change location",
    });

    fireEvent.click(button);
    fireEvent.click(button);
    await act(async () => {});
    expect(vi.mocked(open)).toHaveBeenCalledTimes(1);
    // The button is disabled while the native dialog is open.
    expect(button.disabled).toBe(true);

    await act(async () => {
      resolveOpen(null);
      await Promise.resolve();
    });
    expect(vi.mocked(open)).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(false);
    expect(showErrorToast).not.toHaveBeenCalled();
    expect(setCustomDownloadPath).not.toHaveBeenCalled();
  });

  it("writes the picked path and shows it once the dialog resolves", async () => {
    vi.mocked(open).mockResolvedValue("C:\\NewMusic");
    render(<SettingsTab {...baseProps} />);
    fireEvent.click(screen.getByRole("button", { name: "Change location" }));
    await waitFor(() => {
      expect(setCustomDownloadPath).toHaveBeenCalledWith("C:\\NewMusic");
    });
    expect(await screen.findByTitle("C:\\NewMusic")).toBeTruthy();
  });

  it("logs and toasts when the folder dialog fails", async () => {
    vi.mocked(open).mockRejectedValue(new Error("dialog exploded"));
    render(<SettingsTab {...baseProps} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Change location" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(captureErrorMocks.captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "SettingsTab",
        message: expect.stringContaining(
          "open-download-folder-dialog-failed",
        ) as unknown as string,
      }),
    );
    expect(showErrorToast).toHaveBeenCalledWith(
      "Couldn't choose that folder. Please try again.",
    );
  });
});

describe("SettingsTab clear cache button", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    showErrorToast.mockReset();
    showSuccessToast.mockReset();
    vi.mocked(clearAppCache).mockReset();
    vi.mocked(getCacheSizes).mockReset();
    vi.mocked(getCacheSizes).mockResolvedValue([
      { id: "metadata", label: "Song information cache", bytes: 1024 },
      { id: "files", label: "File list cache", bytes: 2048 },
      { id: "covers", label: "Covers and thumbnails", bytes: 0 },
      { id: "prefetch", label: "Preloaded data", bytes: 1536 },
    ]);
  });

  it("opens the cache manager modal instead of clearing directly", async () => {
    render(<SettingsTab {...baseProps} />);
    fireEvent.click(screen.getByRole("button", { name: "Clear app data" }));
    const modal = await screen.findByTestId("cache-manager-modal");
    expect(
      within(modal).getByRole("heading", { name: "Clear app data" }),
    ).toBeTruthy();
    // The old direct-clear path is gone: nothing is cleared until the modal's
    // own Clear button is pressed.
    expect(clearAppCache).not.toHaveBeenCalled();
    expect(showSuccessToast).not.toHaveBeenCalled();
  });
});

describe("SettingsTab metadata fetch toggle", () => {
  const KEY = "drplay_metadata_fetch_enabled";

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

  it("renders the toggle checked by default when storage is empty", () => {
    render(<SettingsTab {...baseProps} />);
    const checkbox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Fetch media information",
    });
    expect(checkbox.checked).toBe(true);
  });

  it("persists OFF to localStorage when toggled off", () => {
    render(<SettingsTab {...baseProps} />);
    const checkbox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Fetch media information",
    });

    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(false);
    expect(localStorage.getItem(KEY)).toBe("false");
  });

  it("renders unchecked when storage already says 'false'", () => {
    localStorage.setItem(KEY, "false");
    render(<SettingsTab {...baseProps} />);
    const checkbox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Fetch media information",
    });
    expect(checkbox.checked).toBe(false);
  });
});

// Acceptance criterion 6: an unconfirmed cloud write must stay recoverable from
// the UI. Before this row existed the only feedback was a 4-second toast, and
// the user had to re-pick every root to retry.
describe("SettingsTab config sync retry row", () => {
  afterEach(() => {
    cleanup();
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

describe("SettingsTab upload transfer settings", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  beforeEach(() => {
    localStorage.clear();
    getEffectiveDownloadPath.mockReset();
    getEffectiveDownloadPath.mockResolvedValue("");
    captureErrorMocks.captureError.mockReset();
    uploadSettingsMocks.setUploadStreams.mockClear();
    uploadSettingsMocks.setUploadChunkMib.mockClear();
    uploadSettingsMocks.setUploadConflictMode.mockClear();
  });

  function streamsInput(): HTMLInputElement {
    return screen.getByTestId<HTMLInputElement>("upload-streams-input");
  }

  it("renders the section title and NO hint copy under the rows", () => {
    render(<SettingsTab {...baseProps} />);

    expect(screen.getByText(en.settings.uploads_section)).toBeTruthy();
    // The user asked for the hints to go away; the keys stay in the locale
    // files, they are simply not rendered anywhere.
    expect(screen.queryByText(en.settings.upload_streams_hint)).toBeNull();
    expect(screen.queryByText(en.settings.upload_chunk_size_hint)).toBeNull();
    expect(screen.queryByText(en.settings.upload_ram_hint)).toBeNull();
  });

  it("starts at the default stream count and commits 6 after two steps up", () => {
    render(<SettingsTab {...baseProps} />);

    expect(streamsInput().value).toBe("4");

    fireEvent.click(screen.getByTestId("upload-streams-increase"));
    fireEvent.click(screen.getByTestId("upload-streams-increase"));

    expect(uploadSettingsMocks.setUploadStreams).toHaveBeenLastCalledWith(6);
    expect(streamsInput().value).toBe("6");
  });

  it("clamps the stream stepper at its bounds", () => {
    render(<SettingsTab {...baseProps} />);
    const decrease = screen.getByTestId<HTMLButtonElement>(
      "upload-streams-decrease",
    );

    for (let i = 0; i < 8; i += 1) {
      fireEvent.click(decrease);
    }

    // MIN_UPLOAD_STREAMS is 1: the stepper cannot reach 0 or below.
    expect(streamsInput().value).toBe("1");
  });

  it("accepts typed digits only, then clamps 12 down to 8 on blur", () => {
    render(<SettingsTab {...baseProps} />);
    const input = streamsInput();

    fireEvent.change(input, { target: { value: "1a0x" } });
    // Letters are stripped as they are typed, so only digits survive.
    expect(input.value).toBe("10");

    fireEvent.change(input, { target: { value: "12" } });
    fireEvent.blur(input);

    expect(uploadSettingsMocks.setUploadStreams).toHaveBeenLastCalledWith(8);
    expect(streamsInput().value).toBe("8");
  });

  it("clamps 9 down to 8", () => {
    render(<SettingsTab {...baseProps} />);

    fireEvent.change(streamsInput(), { target: { value: "9" } });
    fireEvent.blur(streamsInput());

    expect(uploadSettingsMocks.setUploadStreams).toHaveBeenLastCalledWith(8);
    expect(streamsInput().value).toBe("8");
  });

  it("commits 0 as 1 (the floor)", () => {
    render(<SettingsTab {...baseProps} />);

    fireEvent.change(streamsInput(), { target: { value: "0" } });
    fireEvent.blur(streamsInput());

    expect(uploadSettingsMocks.setUploadStreams).toHaveBeenLastCalledWith(1);
    expect(streamsInput().value).toBe("1");
  });

  it("strips letters while typing and commits an emptied field as 1", () => {
    render(<SettingsTab {...baseProps} />);
    const input = streamsInput();

    fireEvent.change(input, { target: { value: "abc" } });
    // Every non-digit is gone as it arrives: the draft is empty, and nothing is
    // written while the user is still in the field.
    expect(input.value).toBe("");
    expect(uploadSettingsMocks.setUploadStreams).not.toHaveBeenCalled();

    fireEvent.blur(input);

    // The chosen contract for an empty commit is the floor (1), not "keep the
    // previous value": the user deliberately emptied the field.
    expect(uploadSettingsMocks.setUploadStreams).toHaveBeenLastCalledWith(1);
    expect(streamsInput().value).toBe("1");
  });

  it("lets the user select-all, clear and retype a new value", () => {
    render(<SettingsTab {...baseProps} />);
    const input = streamsInput();

    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "6" } });
    fireEvent.blur(input);

    expect(uploadSettingsMocks.setUploadStreams).toHaveBeenLastCalledWith(6);
    expect(streamsInput().value).toBe("6");
  });

  it("commits a typed value on Enter too", () => {
    render(<SettingsTab {...baseProps} />);

    fireEvent.change(streamsInput(), { target: { value: "2" } });
    fireEvent.keyDown(streamsInput(), { key: "Enter" });

    expect(uploadSettingsMocks.setUploadStreams).toHaveBeenLastCalledWith(2);
    expect(streamsInput().value).toBe("2");
  });

  it("keeps the download-location row inside the Uploads section, above the stream row", async () => {
    getEffectiveDownloadPath.mockResolvedValue(SHORT_PATH);
    render(<SettingsTab {...baseProps} />);

    const section = screen.getByTestId("upload-settings-section");
    const path = await screen.findByTitle(SHORT_PATH);
    expect(section.contains(path)).toBe(true);

    const streamInput = screen.getByTestId("upload-streams-input");
    // DOM order: the download location is the section's FIRST row.
    expect(
      path.compareDocumentPosition(streamInput) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Exactly one row/instance: two would fight over the same hook state and
    // open the picker twice.
    expect(screen.getAllByText(en.settings.download_location)).toHaveLength(1);
  });

  it("renders the chunk size as the shared OptionDropdown, not a native select", () => {
    render(<SettingsTab {...baseProps} />);

    // The native select is gone: the trigger is the shared dropdown button.
    const section = screen.getByTestId("upload-settings-section");
    expect(section.querySelector("select")).toBeNull();
    expect(screen.queryByTestId("upload-chunk-select")).toBeNull();

    const trigger = screen.getByRole("button", {
      name: en.settings.upload_chunk_size,
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.textContent).toContain("8 MiB");
  });

  it("saves the chunk size picked from the dropdown", () => {
    render(<SettingsTab {...baseProps} />);

    fireEvent.click(
      screen.getByRole("button", { name: en.settings.upload_chunk_size }),
    );
    fireEvent.click(screen.getByRole("button", { name: "16 MiB" }));

    expect(uploadSettingsMocks.setUploadChunkMib).toHaveBeenCalledWith(16);
    expect(
      screen.getByRole("button", { name: en.settings.upload_chunk_size })
        .textContent,
    ).toContain("16 MiB");
  });

  it("renders the conflict dropdown with short copy and saves a fixed mode", () => {
    render(<SettingsTab {...baseProps} />);

    expect(screen.queryByTestId("upload-conflict-description")).toBeNull();
    const trigger = screen.getByRole("button", {
      name: en.settings.upload_conflict_label,
    });
    expect(trigger.textContent).toContain(en.settings.upload_conflict_ask);

    fireEvent.click(trigger);
    fireEvent.click(
      screen.getByRole("button", { name: en.settings.upload_conflict_skip }),
    );

    expect(uploadSettingsMocks.setUploadConflictMode).toHaveBeenCalledWith(
      "skip",
    );
    expect(localStorage.getItem("drplay_upload_conflict_mode")).toBe("skip");
    expect(
      screen.getByRole("button", { name: en.settings.upload_conflict_label })
        .textContent,
    ).toContain(en.settings.upload_conflict_skip);
  });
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

describe("SettingsTab root folder label and change-folder action", () => {
  beforeEach(() => {
    localStorage.clear();
    getEffectiveDownloadPath.mockReset();
    getEffectiveDownloadPath.mockResolvedValue("");
    captureErrorMocks.captureError.mockReset();
    useAuthStore.setState({
      activeAccountId: null,
      googleConnected: false,
      telegramConnected: false,
    });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    useAuthStore.setState({
      activeAccountId: null,
      googleConnected: false,
      telegramConnected: false,
    });
  });

  it("shows the neutral Root folder label and Change folder button for both active libraries", () => {
    const setShowFolderSelection = vi.fn();
    for (const active of ["g@example.com", "telegram:42"]) {
      useAuthStore.setState({ activeAccountId: active });
      render(
        <SettingsTab
          {...baseProps}
          setShowFolderSelection={setShowFolderSelection}
        />,
      );

      const library = document.querySelector<HTMLElement>(
        '[data-settings-group="library"]',
      );
      expect(library).toBeTruthy();
      const libraryGroup = library as HTMLElement;
      expect(within(libraryGroup).getByText("Root folder")).toBeTruthy();
      expect(
        within(libraryGroup).queryByText("Google Drive folder"),
      ).toBeNull();
      expect(within(libraryGroup).queryByText("Telegram channels")).toBeNull();
      expect(within(libraryGroup).queryByText("Thư mục gốc")).toBeNull();

      const changeButton = within(libraryGroup).getByRole("button", {
        name: "Change folder",
      });
      expect(changeButton.className).toBe(
        "px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent flex items-center gap-2",
      );
      fireEvent.click(changeButton);
      expect(setShowFolderSelection).toHaveBeenLastCalledWith(true);
      cleanup();
    }
    expect(setShowFolderSelection).toHaveBeenCalledTimes(2);
  });

  it("keeps en/vi parity for the neutral root-folder label and Change folder", () => {
    expect(en.settings.root_folder).toBe("Root folder");
    expect(viLocale.settings.root_folder).toBe("Thư mục gốc");
    expect(en.settings.change_folder).toBe("Change folder");
    expect(viLocale.settings.change_folder).toBe("Đổi thư mục");
    expect("google_drive_folder" in en.settings).toBe(false);
    expect("google_drive_folder" in viLocale.settings).toBe(false);
  });
});
