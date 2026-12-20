// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import en from "../../../../locales/en/translation.json";
import { db } from "../../../../db/db";
import type { AccountSyncState } from "../../../../hooks/useAccountSyncState";
import { showErrorToast, showSuccessToast } from "../../../../utils/simpleToast";
import { ACCESS_TOKEN_KEY, USER_EMAIL_KEY } from "../../../../utils/storageKeys";
import { THEME_STORAGE_KEY } from "../../../../utils/themeKeys";
import { SyncSection } from "./index";
import { SYNC_ENABLED_KEY, UI_EMAIL, SAVED_PATH, clearUserTables, exportDone } from "./testUtils";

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

describe("SyncSection ? export / import to a file (export)", () => {
  it("13. both file rows stay usable while sync is OFF", () => {
    // A file on disk is not the server: the master switch must not reach these.
    localStorage.setItem(SYNC_ENABLED_KEY, "false");
    mount(makeState());

    expect(screen.getByText(en.settings.sync_export)).toBeTruthy();
    expect(screen.getByText(en.settings.sync_export_note)).toBeTruthy();
    expect(screen.getByText(en.settings.sync_import)).toBeTruthy();
    expect(screen.getByText(en.settings.sync_import_note)).toBeTruthy();

    const exportButton = screen.getByRole<HTMLButtonElement>("button", {
      name: en.settings.sync_export_action,
    });
    const importButton = screen.getByRole<HTMLButtonElement>("button", {
      name: en.settings.sync_import_action,
    });
    expect(exportButton.disabled).toBe(false);
    expect(importButton.disabled).toBe(false);
    // The row button opens the picker; it is not the dialog's confirm label.
    expect(en.settings.sync_import_action).not.toBe(
      en.settings.sync_import_confirm,
    );
  });

  it("14. export offers a dated name, writes all three documents and no token/cover, even with sync OFF", async () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "false");
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    localStorage.setItem(ACCESS_TOKEN_KEY, "token-must-not-travel");
    // A cover is a data URL (40 KB each): it must never reach the file.
    await db.playlists.put({
      id: "p1",
      userEmail: UI_EMAIL,
      name: "Mix",
      createdAt: 100,
      updatedAt: 200,
      coverImage: "data:image/jpeg;base64,AAAA",
      tracks: [],
    });
    await db.pins.put({
      id: "pin1",
      userEmail: UI_EMAIL,
      createdAt: 100,
      updatedAt: 200,
    });
    mount(makeState());

    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_export_action }),
    );

    await waitFor(() => {
      expect(writeFileMock).toHaveBeenCalledTimes(1);
    });

    // The dialog is what names the file, and the user can rename it there.
    const options = saveMock.mock.calls[0]?.[0] as {
      title: string;
      defaultPath: string;
    };
    expect(options.title).toBe(en.settings.sync_export_title);
    expect(options.defaultPath).toMatch(
      /^drplay-sync-\d{4}-\d{2}-\d{2}\.json$/,
    );

    const [path, bytes] = writeFileMock.mock.calls[0] as [string, Uint8Array];
    expect(path).toBe(SAVED_PATH);
    const text = new TextDecoder().decode(bytes);

    const parsed = JSON.parse(text) as {
      app: string;
      kind: string;
      v: number;
      documents: {
        settings: { settings: Record<string, { value: string }> };
        "history-watch": unknown;
        "history-collections": {
          playlists: { name: string }[];
          pins: { id: string }[];
        };
      };
    };
    expect(parsed.app).toBe("drplay");
    expect(parsed.kind).toBe("sync-export");
    expect(parsed.v).toBe(1);
    expect(Object.keys(parsed.documents)).toEqual([
      "settings",
      "history-watch",
      "history-collections",
    ]);
    expect(Object.keys(parsed.documents.settings.settings)).toEqual([
      THEME_STORAGE_KEY,
    ]);
    expect(parsed.documents["history-collections"].playlists[0]?.name).toBe(
      "Mix",
    );
    expect(parsed.documents["history-collections"].pins).toEqual([
      { id: "pin1", updatedAt: 200, createdAt: 100 },
    ]);
    expect(text).not.toContain("token-must-not-travel");
    expect(text).not.toContain("coverImage");
    expect(text).not.toContain("base64");

    await waitFor(() => {
      expect(vi.mocked(showSuccessToast)).toHaveBeenCalledWith(
        exportDone({ settings: 1, watch: 0, collections: 2 }),
      );
    });
    expect(vi.mocked(showErrorToast)).not.toHaveBeenCalled();
  });

  it("14b. closing the save dialog writes nothing and says nothing", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    saveMock.mockResolvedValue(null);
    mount(makeState());

    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_export_action }),
    );

    await waitFor(() => {
      expect(saveMock).toHaveBeenCalledTimes(1);
    });
    // Cancelling is the user's decision: no file, no success, and no red toast.
    expect(writeFileMock).not.toHaveBeenCalled();
    expect(vi.mocked(showSuccessToast)).not.toHaveBeenCalled();
    expect(vi.mocked(showErrorToast)).not.toHaveBeenCalled();
  });

  it("14c. a failed write turns the row red and reports nothing else", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    writeFileMock.mockRejectedValue(new Error("permission denied"));
    mount(makeState());

    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_export_action }),
    );

    await waitFor(() => {
      expect(vi.mocked(showErrorToast)).toHaveBeenCalledWith(
        en.settings.sync_export_failed,
      );
    });
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(vi.mocked(showSuccessToast)).not.toHaveBeenCalled();
  });

  it("14d. two clicks in the same tick open ONE save dialog", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    mount(makeState());

    const exportButton = screen.getByRole<HTMLButtonElement>("button", {
      name: en.settings.sync_export_action,
    });
    // Both clicks happen before React re-renders, like a fast double click:
    // `isExporting` is still false for the second one, so only the synchronous
    // ref can keep a second native dialog from opening.
    act(() => {
      exportButton.click();
      exportButton.click();
    });

    await waitFor(() => {
      expect(saveMock).toHaveBeenCalledTimes(1);
    });
    // Let every pending promise of the run settle: a click that had got through
    // would have opened its own dialog by now.
    await act(() => Promise.resolve());
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(writeFileMock).toHaveBeenCalledTimes(1);
  });

});