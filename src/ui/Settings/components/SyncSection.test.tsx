// @vitest-environment jsdom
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
vi.mock("../../../utils/simpleToast", () => ({
  showSuccessToast: vi.fn(),
  showErrorToast: vi.fn(),
}));

// Everything except the browser download is the REAL transfer code: the bytes
// that leave and the plan that is applied are what these tests are about. Only
// `downloadTextFile` is stubbed — jsdom cannot save a file.
const downloadTextFileMock = vi.hoisted(() => vi.fn());
vi.mock("../../../utils/sync/syncTransfer", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/sync/syncTransfer")>();
  return { ...actual, downloadTextFile: downloadTextFileMock };
});

import en from "../../../locales/en/translation.json";
import type { AccountSyncState } from "../../../hooks/useAccountSyncState";
import type { SyncResultKind } from "../../../utils/sync/syncState";
import { showErrorToast, showSuccessToast } from "../../../utils/simpleToast";
import { ACCESS_TOKEN_KEY, SORT_OPTION_KEY } from "../../../utils/storageKeys";
import { THEME_STORAGE_KEY } from "../../../utils/themeKeys";
import { SyncSection } from "./SyncSection";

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

vi.mock("../../../hooks/useAccountSyncState", () => ({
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

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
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
  it("10. asks first: Cancel never calls deleteCloud", () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    const state = mount(makeState());

    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_wipe_cloud }),
    );
    expect(
      screen.getByRole("dialog", { name: en.settings.sync_wipe_title }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: en.common.cancel }));

    expect(state.deleteCloud).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("11. a successful delete closes the dialog and turns the master switch off", async () => {
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    localStorage.setItem(SYNC_MODE_KEY, "auto");
    const state = mount(makeState());

    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_wipe_cloud }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_wipe_confirm }),
    );

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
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

    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_wipe_cloud }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_wipe_confirm }),
    );

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(
        en.settings.sync_wipe_failed,
      );
    });
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(state.deleteCloud).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SYNC_ENABLED_KEY)).toBe("true");
  });
});

describe("SyncSection — export / import settings", () => {
  /** A file shaped exactly like `buildSettingsExport` writes it. */
  function exportFile(settings: Record<string, unknown>): File {
    const doc = {
      app: "drplay",
      kind: "settings-export",
      v: 1,
      exportedAt: "2026-12-13T10:00:00.000Z",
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

  it("13. export downloads only the allowlisted settings, even with sync OFF", () => {
    // The master switch stays off on purpose: a file on disk is not the server.
    localStorage.setItem(SYNC_ENABLED_KEY, "false");
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    localStorage.setItem(ACCESS_TOKEN_KEY, "token-must-not-travel");
    mount(makeState());

    const exportButton = screen.getByRole<HTMLButtonElement>("button", {
      name: en.settings.sync_export,
    });
    const importButton = screen.getByRole<HTMLButtonElement>("button", {
      name: en.settings.sync_import,
    });
    expect(exportButton.disabled).toBe(false);
    expect(importButton.disabled).toBe(false);

    fireEvent.click(exportButton);

    expect(downloadTextFileMock).toHaveBeenCalledTimes(1);
    const [filename, text] = downloadTextFileMock.mock.calls[0] as [
      string,
      string,
    ];
    expect(filename).toMatch(/^drplay-settings-\d{4}-\d{2}-\d{2}\.json$/);

    const parsed = JSON.parse(text) as {
      app: string;
      kind: string;
      v: number;
      settings: Record<string, string>;
    };
    expect(parsed.app).toBe("drplay");
    expect(parsed.kind).toBe("settings-export");
    expect(parsed.v).toBe(1);
    expect(Object.keys(parsed.settings)).toEqual([THEME_STORAGE_KEY]);
    expect(text).not.toContain("token-must-not-travel");

    expect(vi.mocked(showSuccessToast)).toHaveBeenCalledWith(
      en.settings.sync_export_done.replace("{{count}}", "1"),
    );
  });

  it("14. a valid file previews real counts and Confirm applies the plan", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    localStorage.setItem(SORT_OPTION_KEY, "title-asc");
    mount(makeState());

    pickFile(
      exportFile({
        [THEME_STORAGE_KEY]: "light",
        [SORT_OPTION_KEY]: "name-asc",
        [ACCESS_TOKEN_KEY]: "leaked-token",
      }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: en.settings.sync_import_title,
    });
    expect(
      within(dialog).getByText(
        en.settings.sync_import_preview_body
          .replace("{{changes}}", "2")
          .replace("{{skipped}}", "1"),
      ),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_import_confirm }),
    );

    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(localStorage.getItem(SORT_OPTION_KEY)).toBe("name-asc");
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(vi.mocked(showSuccessToast)).toHaveBeenCalledWith(
      en.settings.sync_import_done
        .replace("{{count}}", "2")
        .replace("{{skipped}}", "1"),
    );
  });

  it("15. Cancel closes the dialog and leaves storage exactly as it was", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    mount(makeState());

    pickFile(
      exportFile({
        [THEME_STORAGE_KEY]: "light",
        [ACCESS_TOKEN_KEY]: "leaked-token",
      }),
    );
    await screen.findByRole("dialog", {
      name: en.settings.sync_import_title,
    });

    fireEvent.click(screen.getByRole("button", { name: en.common.cancel }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull();
    expect(vi.mocked(showSuccessToast)).not.toHaveBeenCalled();
  });

  it("16. a file that is not an export shows an error, opens no dialog and writes nothing", async () => {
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

  it("17. a token key inside the file is counted as skipped and never written", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    mount(makeState());

    pickFile(
      exportFile({
        [ACCESS_TOKEN_KEY]: "leaked-token",
        [THEME_STORAGE_KEY]: "light",
      }),
    );
    await screen.findByRole("dialog", {
      name: en.settings.sync_import_title,
    });

    fireEvent.click(
      screen.getByRole("button", { name: en.settings.sync_import_confirm }),
    );

    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull();
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(vi.mocked(showSuccessToast)).toHaveBeenCalledWith(
      en.settings.sync_import_done
        .replace("{{count}}", "1")
        .replace("{{skipped}}", "1"),
    );
  });
});
