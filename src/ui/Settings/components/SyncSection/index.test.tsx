// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

// The panel reports export/import through the app toast; asserting the toast is
// the user-visible contract, and a real DOM toast would outlive the test.
vi.mock("../../../../utils/simpleToast", () => ({
  showSuccessToast: vi.fn(),
  showErrorToast: vi.fn(),
}));

// The save dialog and the file write are native IPC calls a jsdom test cannot
// perform, so they are the two stubs. The transfer module itself is the REAL one:
// the bytes that leave and the plan that is applied are what these tests are
// about.
const { saveMock, writeFileMock } = vi.hoisted(() => ({
  saveMock: vi.fn<(options: unknown) => Promise<string | null>>(),
  writeFileMock: vi.fn<(path: string, data: Uint8Array) => Promise<void>>(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: saveMock }));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeFile: writeFileMock }));

import en from "../../../../locales/en/translation.json";
// Aliased: the bare name `vi` is vitest's own export in this file.
import viTranslation from "../../../../locales/vi/translation.json";
import { db } from "../../../../db/db";
import type { AccountSyncState } from "../../../../hooks/useAccountSyncState";
import type { SyncResultKind } from "../../../../utils/sync/syncState";
import { readDirtyFlags } from "../../../../utils/sync/syncState";
import { showErrorToast, showSuccessToast } from "../../../../utils/simpleToast";
import { ACCESS_TOKEN_KEY, USER_EMAIL_KEY } from "../../../../utils/storageKeys";
import { THEME_STORAGE_KEY } from "../../../../utils/themeKeys";
import { SyncSection } from "./index";

// react-i18next has no initialized instance in the node test env, so the hook is
// stubbed: every key resolves against the SHIPPED en resources, which is what
// makes the assertions read the real copy instead of a fallback.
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

// The panel reads shared state and calls the shared runner; the cadence/timers
// live in `App.tsx`'s scheduler and its own suite (`useAccountSync.test.ts`, plus
// the "two schedulers" regression in `useAccountSyncState.test.ts`). This file
// asserts what the ROW does with the state it is handed, so the reader hook is a
// controllable stub.
const hookState = vi.hoisted(() => ({
  current: null as AccountSyncState | null,
}));

vi.mock("../../../../hooks/useAccountSyncState", () => ({
  useAccountSyncState: () => hookState.current,
}));

const SYNC_ENABLED_KEY = "drplay_sync_enabled";
const SYNC_MODE_KEY = "drplay_sync_mode";
const CATEGORY_HISTORY_KEY = "drplay_sync_category_history";
const CATEGORY_SETTINGS_KEY = "drplay_sync_category_settings";
const CATEGORY_COLLECTIONS_KEY = "drplay_sync_category_collections";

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

/** Every switch in the section except the master one. */
function categoryCheckboxes(): HTMLInputElement[] {
  return [
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: en.settings.sync_cat_settings,
    }),
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: en.settings.sync_cat_history,
    }),
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: en.settings.sync_cat_collections,
    }),
  ];
}

function actionButtons(): HTMLButtonElement[] {
  return [
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.settings.sync_now,
    }),
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.settings.sync_upload,
    }),
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.settings.sync_download,
    }),
  ];
}

const STATUS_CASES: readonly [SyncResultKind, string][] = [
  ["ok", en.settings.sync_status_ok],
  ["offline", en.settings.sync_status_offline],
  ["not-configured", en.settings.sync_status_not_configured],
  ["unauthorized", en.settings.sync_status_unauthorized],
  ["error", en.settings.sync_status_error],
  ["conflict", en.settings.sync_status_conflict],
];

/** The account whose rows the export/import rows read and write. */
const UI_EMAIL = "ui@example.com";

/** Where the stubbed save dialog "put" the file (never a real write). */
const SAVED_PATH = "C:\\Users\\tester\\Documents\\drplay-sync.json";

/** Export/import run against the REAL tables: start from an empty machine. */
async function clearUserTables(): Promise<void> {
  await db.recentTracks.clear();
  await db.playCounts.clear();
  await db.folderVisits.clear();
  await db.favorites.clear();
  await db.playlists.clear();
  await db.pins.clear();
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

describe("SyncSection — master switch", () => {
  it("1. starts OFF: note shown, sub-switches, mode and buttons disabled", () => {
    mount(makeState());

    expect(
      screen.getByRole<HTMLInputElement>("checkbox", {
        name: en.settings.sync_enable,
      }).checked,
    ).toBe(false);
    expect(screen.getByText(en.settings.sync_off_note)).toBeTruthy();

    for (const checkbox of categoryCheckboxes()) {
      expect(checkbox.disabled).toBe(true);
    }
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.settings.sync_mode,
      }).disabled,
    ).toBe(true);
    for (const button of actionButtons()) expect(button.disabled).toBe(true);
  });

  it("2. turning it on writes the master key, drops the note and re-enables the controls", () => {
    mount(makeState());
    const master = screen.getByRole<HTMLInputElement>("checkbox", {
      name: en.settings.sync_enable,
    });

    fireEvent.click(master);

    expect(localStorage.getItem(SYNC_ENABLED_KEY)).toBe("true");
    expect(screen.queryByText(en.settings.sync_off_note)).toBeNull();
    for (const checkbox of categoryCheckboxes()) {
      expect(checkbox.disabled).toBe(false);
    }
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.settings.sync_mode,
      }).disabled,
    ).toBe(false);
    for (const button of actionButtons()) expect(button.disabled).toBe(false);
  });

  it("2b. follows the switch when another window turns it off", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    mount(makeState());
    const master = screen.getByRole<HTMLInputElement>("checkbox", {
      name: en.settings.sync_enable,
    });
    expect(master.checked).toBe(true);

    act(() => {
      localStorage.setItem(SYNC_ENABLED_KEY, "false");
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: SYNC_ENABLED_KEY,
          newValue: "false",
        }),
      );
    });

    expect(master.checked).toBe(false);
    expect(screen.getByText(en.settings.sync_off_note)).toBeTruthy();
  });
});

describe("SyncSection — mode", () => {
  it("3. picking Manual writes the mode and explains what manual means", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    mount(makeState());

    // Automatic is the shipping default.
    expect(screen.getByText(en.settings.sync_mode_auto_note)).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_mode }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_mode_manual }),
    );

    expect(localStorage.getItem(SYNC_MODE_KEY)).toBe("manual");
    expect(screen.getByText(en.settings.sync_mode_manual_note)).toBeTruthy();
    expect(screen.queryByText(en.settings.sync_mode_auto_note)).toBeNull();
  });
});

describe("SyncSection — categories", () => {
  it("4. the three sub-switches start ON and each writes its own key", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    mount(makeState());

    for (const checkbox of categoryCheckboxes()) {
      expect(checkbox.checked).toBe(true);
    }

    fireEvent.click(
      screen.getByRole("checkbox", { name: en.settings.sync_cat_history }),
    );

    expect(localStorage.getItem(CATEGORY_HISTORY_KEY)).toBe("false");
    // Nothing else moved: one switch is one key.
    expect(localStorage.getItem(CATEGORY_SETTINGS_KEY)).toBeNull();
    expect(localStorage.getItem(CATEGORY_COLLECTIONS_KEY)).toBeNull();
  });
});

describe("SyncSection — actions", () => {
  it("5. the three buttons call the three hook actions exactly once each", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    const state = mount(makeState());

    fireEvent.click(screen.getByRole("button", { name: en.settings.sync_now }));
    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_upload }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_download }),
    );

    expect(state.runNow).toHaveBeenCalledTimes(1);
    expect(state.uploadNow).toHaveBeenCalledTimes(1);
    expect(state.downloadNow).toHaveBeenCalledTimes(1);
  });

  it("6. every action button disables while a cycle is in flight", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    mount(makeState({ isSyncing: true }));

    for (const button of actionButtons()) expect(button.disabled).toBe(true);
  });
});

describe("SyncSection — status line", () => {
  it("7. shows 'never' before the first cycle and the mapped result afterwards", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    mount(makeState());

    const status = screen.getByTestId("sync-status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(
      within(status).getByText(en.settings.sync_status_never),
    ).toBeTruthy();

    cleanup();
    for (const [result, copy] of STATUS_CASES) {
      mount(makeState({ status: { at: 1, result } }));
      expect(
        within(screen.getByTestId("sync-status")).getByText(copy),
      ).toBeTruthy();
      cleanup();
    }
  });

  it("8. reports the running state and the last run time", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    const at = new Date("2026-12-13T09:30:00.000Z").getTime();
    mount(makeState({ isSyncing: true, status: { at, result: "ok" } }));

    const status = screen.getByTestId("sync-status");
    expect(
      within(status).getByText(en.settings.sync_status_running),
    ).toBeTruthy();
    expect(
      within(status).getByText(
        en.settings.sync_status_last.replace(
          "{{time}}",
          new Date(at).toLocaleString(),
        ),
      ),
    ).toBeTruthy();
  });

  it("8b. places the delete-cloud action on the right of the status row", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    mount(makeState({ status: { at: 1, result: "ok" } }));

    const status = screen.getByTestId("sync-status");
    const wipe = screen.getByRole("button", {
      name: en.settings.sync_wipe_cloud,
    });
    expect(status.contains(wipe)).toBe(true);
    expect(
      screen.getAllByRole("button", { name: en.settings.sync_wipe_cloud }),
    ).toHaveLength(1);
    expect(status.className).toContain("justify-between");
    expect(status.className).toContain("items-center");
  });

  it("8c. the delete-cloud action uses the app's destructive red, not amber", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    mount(makeState({ status: { at: 1, result: "ok" } }));

    const wipeClasses = screen
      .getByRole("button", { name: en.settings.sync_wipe_cloud })
      .className.split(" ");
    expect(wipeClasses).toContain("text-red-500");
    expect(wipeClasses).toContain("dark:text-red-400");
    expect(wipeClasses.join(" ")).not.toContain("amber");
  });
});

describe("SyncSection — unconfigured server", () => {
  it("9. disables the actions and says the server is not configured", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    mount(
      makeState({
        isConfigured: false,
        status: { at: 1, result: "not-configured" },
      }),
    );

    for (const button of actionButtons()) expect(button.disabled).toBe(true);
    expect(
      within(screen.getByTestId("sync-status")).getByText(
        en.settings.sync_status_not_configured,
      ),
    ).toBeTruthy();
  });
});

describe("SyncSection — deleting the cloud copy", () => {
  const TICK_MS = 1000;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** One act per second: each tick reschedules the next timeout from an effect. */
  function tickSeconds(count: number): void {
    for (let index = 0; index < count; index++) {
      act(() => {
        vi.advanceTimersByTime(TICK_MS);
      });
    }
  }

  function openWipeDialog(): HTMLElement {
    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_wipe_cloud }),
    );
    return screen.getByRole("dialog", { name: en.settings.sync_wipe_title });
  }

  function wipeConfirmLabel(remaining?: number): string {
    return remaining === undefined
      ? en.settings.sync_wipe_confirm
      : `${en.settings.sync_wipe_confirm} (${String(remaining)})`;
  }

  async function flushAsync(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("10. asks first: Cancel still closes immediately during the countdown and never calls deleteCloud", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    const state = mount(makeState());

    openWipeDialog();
    const cancel = screen.getByRole("button", { name: en.common.cancel });
    expect(cancel).toBeEnabled();
    expect(cancel.className).not.toContain("cursor-not-allowed");

    fireEvent.click(cancel);

    expect(state.deleteCloud).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("10b. counts down on the Delete button from 5 to 1 and blocks the delete until 0", async () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    const state = mount(makeState());

    openWipeDialog();
    for (const remaining of [5, 4, 3, 2, 1]) {
      const confirm = screen.getByRole("button", {
        name: wipeConfirmLabel(remaining),
      });
      expect(confirm).toBeDisabled();
      expect(confirm.className).toContain("disabled:opacity-50");
      expect(confirm.className).toContain("disabled:cursor-not-allowed");
      fireEvent.click(confirm);
      expect(state.deleteCloud).not.toHaveBeenCalled();
      if (remaining > 1) tickSeconds(1);
    }

    tickSeconds(1);
    const ready = screen.getByRole("button", { name: wipeConfirmLabel() });
    expect(ready).toBeEnabled();
    expect(ready.textContent).toBe(en.settings.sync_wipe_confirm);

    fireEvent.click(ready);
    await flushAsync();

    expect(state.deleteCloud).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("10c. X, Cancel, backdrop and Escape all close the dialog during the countdown", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    const state = mount(makeState());

    const dismissals: readonly (() => void)[] = [
      () => {
        fireEvent.click(screen.getByRole("button", { name: en.common.close }));
      },
      () => {
        fireEvent.click(screen.getByRole("button", { name: en.common.cancel }));
      },
      () => {
        const dialog = screen.getByRole("dialog", {
          name: en.settings.sync_wipe_title,
        });
        const backdrop = dialog.parentElement;
        if (backdrop === null) throw new Error("dialog has no backdrop");
        fireEvent.click(backdrop);
      },
      () => {
        fireEvent.keyDown(window, { key: "Escape" });
      },
    ];

    for (const dismiss of dismissals) {
      openWipeDialog();
      const close = screen.getByRole("button", { name: en.common.close });
      const cancel = screen.getByRole("button", { name: en.common.cancel });
      expect(close).toBeEnabled();
      expect(cancel).toBeEnabled();
      expect(close.className).not.toContain("cursor-not-allowed");
      expect(cancel.className).not.toContain("cursor-not-allowed");
      expect(
        screen.getByRole("button", { name: wipeConfirmLabel(5) }),
      ).toBeDisabled();

      dismiss();

      expect(screen.queryByRole("dialog")).toBeNull();
      expect(state.deleteCloud).not.toHaveBeenCalled();
    }
  });

  it("10d. closing mid-countdown and reopening restarts at 5 with no timer leak", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    mount(makeState());

    openWipeDialog();
    tickSeconds(2);
    expect(
      screen.getByRole("button", { name: wipeConfirmLabel(3) }),
    ).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: en.common.cancel }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    openWipeDialog();
    expect(
      screen.getByRole("button", { name: wipeConfirmLabel(5) }),
    ).toBeDisabled();
  });

  it("10e. colours the confirm button destructive red and leaves Cancel/Close untouched", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    mount(makeState());

    openWipeDialog();
    const confirm = screen.getByRole("button", {
      name: wipeConfirmLabel(5),
    });
    const classes = confirm.className.split(" ");
    expect(classes).toContain("bg-red-500");
    expect(classes).toContain("hover:bg-red-600");
    expect(classes).toContain("text-white");
    expect(classes).toContain("disabled:opacity-50");
    expect(classes).toContain("disabled:cursor-not-allowed");
    expect(confirm.className).not.toContain("bg-brand-primary");
    expect(confirm.className).not.toContain("bg-brand-hover");

    const cancel = screen.getByRole("button", { name: en.common.cancel });
    const close = screen.getByRole("button", { name: en.common.close });
    expect(cancel.className).not.toContain("bg-red-500");
    expect(close.className).not.toContain("bg-red-500");
  });

  it("10f. clears the countdown timer when the section unmounts", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    hookState.current = makeState();
    const view = render(<SyncSection />);

    openWipeDialog();
    tickSeconds(2);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("11. a successful delete closes the dialog and turns the master switch off", async () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    localStorage.setItem(SYNC_MODE_KEY, "auto");
    const state = mount(makeState());

    openWipeDialog();
    tickSeconds(5);
    fireEvent.click(screen.getByRole("button", { name: wipeConfirmLabel() }));
    await flushAsync();

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(state.deleteCloud).toHaveBeenCalledTimes(1);
    // Chrome's "Reset sync" behaves the same way: with the cloud copy gone, a
    // still-enabled switch would simply upload everything again.
    expect(localStorage.getItem(SYNC_ENABLED_KEY)).toBe("false");
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", {
        name: en.settings.sync_enable,
      }).checked,
    ).toBe(false);
    expect(screen.getByText(en.settings.sync_off_note)).toBeTruthy();
  });

  it("12. a failed delete keeps the dialog open and reports it", async () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    const state = mount(
      makeState({ deleteCloud: vi.fn(() => Promise.resolve(false)) }),
    );

    openWipeDialog();
    tickSeconds(5);
    fireEvent.click(screen.getByRole("button", { name: wipeConfirmLabel() }));
    await flushAsync();

    expect(screen.getByRole("alert").textContent).toBe(
      en.settings.sync_wipe_failed,
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(state.deleteCloud).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SYNC_ENABLED_KEY)).toBe("true");
  });
});

describe("SyncSection — export / import to a file", () => {
  const NOW_ISO = "2026-12-13T10:00:00.000Z";

  /** A track in the wire shape (`SyncedTrack`), built field by field. */
  function syncedTrack(id: string): Record<string, unknown> {
    return {
      id,
      title: `Song ${id}`,
      artist: "Artist",
      streamUrl: `/drive-stream/${id}`,
    };
  }

  /** A full `sync-export` file, shaped exactly like `buildSyncExport` writes it. */
  function syncExportFile(documents: {
    settings: Record<string, { value: string; updatedAt: string }>;
    recentTracks?: readonly Record<string, unknown>[];
    favorites?: readonly Record<string, unknown>[];
    pins?: readonly Record<string, unknown>[];
  }): File {
    const doc = {
      app: "drplay",
      kind: "sync-export",
      v: 1,
      exportedAt: NOW_ISO,
      documents: {
        settings: {
          v: 1,
          updatedAt: NOW_ISO,
          settings: documents.settings,
        },
        "history-watch": {
          v: 1,
          updatedAt: NOW_ISO,
          recentTracks: documents.recentTracks ?? [],
          playCounts: [],
          folderVisits: [],
        },
        "history-collections": {
          v: 1,
          updatedAt: NOW_ISO,
          favorites: documents.favorites ?? [],
          playlists: [],
          ...(documents.pins === undefined ? {} : { pins: documents.pins }),
        },
      },
    };
    return new File([JSON.stringify(doc, null, 2)], "drplay-sync.json", {
      type: "application/json",
    });
  }

  /** A file an older build wrote: raw strings, settings only. */
  function legacyFile(settings: Record<string, string>): File {
    const doc = {
      app: "drplay",
      kind: "settings-export",
      v: 1,
      exportedAt: NOW_ISO,
      settings,
    };
    return new File([JSON.stringify(doc, null, 2)], "drplay-settings.json", {
      type: "application/json",
    });
  }

  /** jsdom cannot open the native picker, so the change event is driven directly. */
  function pickFile(file: File): void {
    const input = screen.getByTestId<HTMLInputElement>("sync-import-input");
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [file],
    });
    fireEvent.change(input);
  }

  /** The five numbers the confirm dialog promises, in `plan.totals` order. */
  function previewBody(counts: {
    settings: number;
    watch: number;
    collections: number;
    unchanged: number;
    skipped: number;
  }): string {
    return en.settings.sync_import_preview_body
      .replace("{{settings}}", String(counts.settings))
      .replace("{{watch}}", String(counts.watch))
      .replace("{{collections}}", String(counts.collections))
      .replace("{{unchanged}}", String(counts.unchanged))
      .replace("{{skipped}}", String(counts.skipped));
  }

  function exportDone(counts: {
    settings: number;
    watch: number;
    collections: number;
  }): string {
    return en.settings.sync_export_done
      .replace("{{settings}}", String(counts.settings))
      .replace("{{watch}}", String(counts.watch))
      .replace("{{collections}}", String(counts.collections));
  }

  function importDone(counts: {
    settings: number;
    watch: number;
    collections: number;
    skipped: number;
  }): string {
    return en.settings.sync_import_done
      .replace("{{settings}}", String(counts.settings))
      .replace("{{watch}}", String(counts.watch))
      .replace("{{collections}}", String(counts.collections))
      .replace("{{skipped}}", String(counts.skipped));
  }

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
