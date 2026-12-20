// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import en from "../../../../locales/en/translation.json";
import type { AccountSyncState } from "../../../../hooks/useAccountSyncState";

import { USER_EMAIL_KEY } from "../../../../utils/storageKeys";
import { SyncSection } from "./index";
import { SYNC_ENABLED_KEY, SYNC_MODE_KEY, UI_EMAIL, SAVED_PATH, clearUserTables } from "./testUtils";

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