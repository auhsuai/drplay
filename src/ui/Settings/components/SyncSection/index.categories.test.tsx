// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import en from "../../../../locales/en/translation.json";
import type { AccountSyncState } from "../../../../hooks/useAccountSyncState";

import { USER_EMAIL_KEY } from "../../../../utils/storageKeys";
import { SyncSection } from "./index";
import { SYNC_ENABLED_KEY, CATEGORY_HISTORY_KEY, CATEGORY_SETTINGS_KEY, CATEGORY_COLLECTIONS_KEY, categoryCheckboxes, UI_EMAIL, SAVED_PATH, clearUserTables } from "./testUtils";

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