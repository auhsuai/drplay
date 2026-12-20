// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import en from "../../../../locales/en/translation.json";
import type { AccountSyncState } from "../../../../hooks/useAccountSyncState";

import { USER_EMAIL_KEY } from "../../../../utils/storageKeys";
import { SyncSection } from "./index";
import { SYNC_ENABLED_KEY, STATUS_CASES, UI_EMAIL, SAVED_PATH, clearUserTables } from "./testUtils";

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