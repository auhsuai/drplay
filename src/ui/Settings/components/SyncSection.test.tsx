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

import en from "../../../locales/en/translation.json";
import type { AccountSyncState } from "../../../hooks/useAccountSyncState";
import type { SyncResultKind } from "../../../utils/sync/syncState";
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
