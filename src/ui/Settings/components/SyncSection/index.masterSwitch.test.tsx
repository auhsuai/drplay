// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import en from "../../../../locales/en/translation.json";
import type { AccountSyncState } from "../../../../hooks/useAccountSyncState";

import { USER_EMAIL_KEY } from "../../../../utils/storageKeys";
import { SyncSection } from "./index";
import { SYNC_ENABLED_KEY, categoryCheckboxes, actionButtons, UI_EMAIL, SAVED_PATH, clearUserTables } from "./testUtils";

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