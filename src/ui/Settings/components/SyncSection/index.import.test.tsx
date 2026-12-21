// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import en from "../../../../locales/en/translation.json";
import viTranslation from "../../../../locales/vi/translation.json";
import { db } from "../../../../db/db";
import type { AccountSyncState } from "../../../../hooks/useAccountSyncState";
import { readDirtyFlags } from "../../../../utils/sync/syncState";
import { showErrorToast, showSuccessToast } from "../../../../utils/simpleToast";
import { ACCESS_TOKEN_KEY, USER_EMAIL_KEY } from "../../../../utils/storageKeys";
import { THEME_STORAGE_KEY } from "../../../../utils/themeKeys";
import { SyncSection } from "./index";
import { UI_EMAIL, SAVED_PATH, clearUserTables, NOW_ISO, syncedTrack, syncExportFile, legacyFile, pickFile, previewBody, importDone } from "./testUtils";

vi.mock("../../../../utils/simpleToast", () => ({
  showSuccessToast: vi.fn(),
  showErrorToast: vi.fn(),
}));

const { saveMock, writeFileMock } = vi.hoisted(() => ({
  saveMock: vi.fn<(options: unknown) => Promise<string | null>>(),
  writeFileMock: vi.fn<(path: string, data: Uint8Array) => Promise<void>>(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: saveMock }));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeFile: writeFileMock }));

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
      t: (key: string, options?: Record<string, string | number>) => {
        const resolved = resolveKey(key) ?? key;
        if (typeof options === "object") {
          return resolved.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
            String(options[name] ?? `{{${name}}}`),
          );
        }
        return resolved;
      },
    }),
    // `utils/sync/syncSettings` imports the real i18n instance (it applies a
    // synced language). That module calls `i18n.use(initReactI18next)`, so the
    // stub has to offer a plugin-shaped object instead of `undefined`.
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

const hookState = vi.hoisted(() => ({
  current: null as AccountSyncState | null,
}));

vi.mock("../../../../hooks/useAccountSyncState", () => ({
  useAccountSyncState: () => hookState.current,
}));

function makeState(
  overrides: Partial<AccountSyncState> = {},
): AccountSyncState {
  return {
    status: { at: null, result: null },
    isSyncing: false,
    isConfigured: true,
    configuredCategories: {
      settings: false,
      history: false,
      collections: false,
    },
    runNow: vi.fn(() => Promise.resolve()),
    uploadNow: vi.fn(() => Promise.resolve()),
    downloadNow: vi.fn(() => Promise.resolve()),
    deleteCloud: vi.fn(() => Promise.resolve(true)),
    ...overrides,
  };
}

function mount(state: AccountSyncState): AccountSyncState {
  hookState.current = state;
  render(<SyncSection />);
  return state;
}

beforeEach(async () => {
  localStorage.clear();
  // A signed-in account, so the history/collections readers see this machine's
  // rows instead of the "default" sentinel's.
  localStorage.setItem(USER_EMAIL_KEY, UI_EMAIL);
  await clearUserTables();
  vi.clearAllMocks();
  // Default: the user picked a path and the write went through. Tests that need
  // cancel/failure override with a `*Once`.
  saveMock.mockResolvedValue(SAVED_PATH);
  writeFileMock.mockResolvedValue();
  hookState.current = makeState();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  hookState.current = null;
});

describe("SyncSection ? export / import to a file (import)", () => {
  it("15. a full export previews real counts and Confirm applies all three documents", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    mount(makeState());

    pickFile(
      syncExportFile({
        settings: {
          [THEME_STORAGE_KEY]: { value: "light", updatedAt: NOW_ISO },
        },
        recentTracks: [
          {
            id: "r1",
            watchUpdatedAt: 1000,
            createdAt: 900,
            track: syncedTrack("r1"),
          },
        ],
        favorites: [
          {
            id: "f1",
            updatedAt: 200,
            createdAt: 100,
            track: syncedTrack("f1"),
          },
        ],
      }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: en.settings.sync_import_title,
    });
    expect(
      within(dialog).getByText(
        previewBody({
          settings: 1,
          watch: 1,
          collections: 1,
          unchanged: 0,
          skipped: 0,
        }),
      ),
    ).toBeTruthy();

    // Planning is read-only: the dialog promises counts BEFORE anything lands.
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(await db.recentTracks.get([UI_EMAIL, "r1"])).toBeUndefined();
    expect(await db.favorites.get([UI_EMAIL, "f1"])).toBeUndefined();

    // Other ConfirmDialog call sites keep their normal blue button with no
    // countdown: Confirm is clickable immediately.
    const importConfirm = screen.getByRole("button", {
      name: en.settings.sync_import_confirm,
    });
    expect(importConfirm).toBeEnabled();
    expect(importConfirm.textContent).toBe(en.settings.sync_import_confirm);
    expect(importConfirm.className.split(" ")).toContain("bg-brand-primary");
    expect(importConfirm.className).not.toContain("bg-red-500");

    fireEvent.click(importConfirm);

    await waitFor(() => {
      expect(vi.mocked(showSuccessToast)).toHaveBeenCalledWith(
        importDone({ settings: 1, watch: 1, collections: 1, skipped: 0 }),
      );
    });
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect((await db.recentTracks.get([UI_EMAIL, "r1"]))?.track.title).toBe(
      "Song r1",
    );
    expect((await db.favorites.get([UI_EMAIL, "f1"]))?.title).toBe("Song f1");
    // Dirty = "the next cycle publishes this"; the import itself pushes nothing.
    expect(readDirtyFlags()).toEqual({
      settings: true,
      history: true,
      collections: true,
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("15b. pins in the file are previewed and applied in the collections count", async () => {
    mount(makeState());

    pickFile(
      syncExportFile({
        settings: {},
        favorites: [
          {
            id: "f1",
            updatedAt: 200,
            createdAt: 100,
            track: syncedTrack("f1"),
          },
        ],
        pins: [{ id: "pin1", updatedAt: 300, createdAt: 100 }],
      }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: en.settings.sync_import_title,
    });
    expect(
      within(dialog).getByText(
        previewBody({
          settings: 0,
          watch: 0,
          collections: 2,
          unchanged: 0,
          skipped: 0,
        }),
      ),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_import_confirm }),
    );

    await waitFor(() => {
      expect(vi.mocked(showSuccessToast)).toHaveBeenCalledWith(
        importDone({ settings: 0, watch: 0, collections: 2, skipped: 0 }),
      );
    });
    expect((await db.pins.get([UI_EMAIL, "pin1"]))?.updatedAt).toBe(300);
    expect(readDirtyFlags().collections).toBe(true);
  });

  it("16. a legacy settings-only file still imports", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    mount(makeState());

    pickFile(legacyFile({ [THEME_STORAGE_KEY]: "light" }));

    const dialog = await screen.findByRole("dialog", {
      name: en.settings.sync_import_title,
    });
    expect(
      within(dialog).getByText(
        previewBody({
          settings: 1,
          watch: 0,
          collections: 0,
          unchanged: 0,
          skipped: 0,
        }),
      ),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_import_confirm }),
    );

    await waitFor(() => {
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    });
  });

  it("17. a file that is not an export shows an error, opens no dialog and writes nothing", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    mount(makeState());

    pickFile(
      new File(["{not json"], "notes.json", { type: "application/json" }),
    );

    await waitFor(() => {
      expect(vi.mocked(showErrorToast)).toHaveBeenCalledWith(
        en.settings.sync_import_failed,
      );
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(vi.mocked(showSuccessToast)).not.toHaveBeenCalled();
  });

  it("18. a token key inside the file is counted as skipped and never written", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    mount(makeState());

    pickFile(
      syncExportFile({
        settings: {
          [ACCESS_TOKEN_KEY]: { value: "leaked-token", updatedAt: NOW_ISO },
          [THEME_STORAGE_KEY]: { value: "light", updatedAt: NOW_ISO },
        },
      }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: en.settings.sync_import_title,
    });
    expect(
      within(dialog).getByText(
        previewBody({
          settings: 1,
          watch: 0,
          collections: 0,
          unchanged: 0,
          skipped: 1,
        }),
      ),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_import_confirm }),
    );

    await waitFor(() => {
      expect(vi.mocked(showSuccessToast)).toHaveBeenCalledWith(
        importDone({ settings: 1, watch: 0, collections: 0, skipped: 1 }),
      );
    });
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull();
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });

  it("19. Cancel closes the dialog and leaves storage and the DB as they were", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    mount(makeState());

    pickFile(
      syncExportFile({
        settings: {
          [THEME_STORAGE_KEY]: { value: "light", updatedAt: NOW_ISO },
        },
        recentTracks: [
          {
            id: "r1",
            watchUpdatedAt: 1000,
            createdAt: 900,
            track: syncedTrack("r1"),
          },
        ],
      }),
    );
    await screen.findByRole("dialog", { name: en.settings.sync_import_title });

    fireEvent.click(screen.getByRole("button", { name: en.common.cancel }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(await db.recentTracks.get([UI_EMAIL, "r1"])).toBeUndefined();
    expect(readDirtyFlags()).toEqual({
      settings: false,
      history: false,
      collections: false,
    });
    expect(vi.mocked(showSuccessToast)).not.toHaveBeenCalled();
  });

  it("20. every export/import copy key exists in BOTH locales", () => {
    const keys = [
      "sync_export",
      "sync_export_note",
      "sync_export_action",
      "sync_export_title",
      "sync_export_failed",
      "sync_export_done",
      "sync_import",
      "sync_import_note",
      "sync_import_action",
      "sync_import_title",
      "sync_import_preview_body",
      "sync_import_confirm",
      "sync_import_done",
      "sync_import_failed",
      "sync_import_read_failed",
    ] as const;

    for (const key of keys) {
      const english = en.settings[key];
      const vietnamese = viTranslation.settings[key];
      expect(typeof english).toBe("string");
      expect(english.length).toBeGreaterThan(0);
      expect(typeof vietnamese).toBe("string");
      expect(vietnamese.length).toBeGreaterThan(0);
    }
  });
});