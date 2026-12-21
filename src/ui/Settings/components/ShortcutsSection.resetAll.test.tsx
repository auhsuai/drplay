// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../locales/en/translation.json";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the shipped
  // copy instead of hard-coded fallbacks (same mock as SettingsTab.test.tsx).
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
  const resolve = (
    key: string,
    options?: Record<string, string | number> | string,
  ): string => {
    const resolved =
      resolveKey(key) ??
      (typeof options === "string" ? options : undefined) ??
      (typeof options === "object" ? options["defaultValue"] : undefined) ??
      key;
    if (typeof options === "object") {
      return String(resolved).replace(
        /\{\{(\w+)\}\}/g,
        (_match, name: string) => String(options[name] ?? `{{${name}}}`),
      );
    }
    return String(resolved);
  };
  return {
    useTranslation: () => ({ t: resolve }),
  };
});

// storage is the persistence boundary: mocking it keeps hydrate/commit
// deterministic (no real Storage) and lets the tests assert "was this edit
// written at all?" â€” the exact question a rejected chord must answer "no" to.
const { readMock, writeMock } = vi.hoisted(() => ({
  readMock: vi.fn<() => Record<string, readonly { key: string }[]>>(() => ({})),
  writeMock: vi.fn<(next: unknown) => boolean>(() => true),
}));

vi.mock("../../../player/commands/shortcuts/storage", () => ({
  readShortcutOverrides: readMock,
  writeShortcutOverrides: writeMock,
}));

const { showErrorToast, showSuccessToast } = vi.hoisted(() => ({
  showErrorToast: vi.fn<(message: string) => void>(),
  showSuccessToast: vi.fn<(message: string) => void>(),
}));

vi.mock("../../../utils/simpleToast", () => ({
  showErrorToast,
  showSuccessToast,
  showInfoToast: vi.fn(),
}));

// captureError writes to IndexedDB, which this environment has no database for.
vi.mock("../../../utils/errorLog", () => ({ captureError: vi.fn() }));

import { resetAll } from "../../../player/commands/shortcuts/override";
import { __resetOverridesForTest, commitOverrides } from "../../../player/commands/shortcuts/activeOverrides";
import { PLAYER_PLAY_PAUSE, rowOf, renderShortcutsSection } from "./testUtils";

describe("ShortcutsSection â€” reset all", () => {
  beforeEach(() => {
    readMock.mockReturnValue({});
    __resetOverridesForTest();
    writeMock.mockClear();
    showErrorToast.mockClear();
    showSuccessToast.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("asks first, then returns every row to its defaults", () => {
    act(() => {
      commitOverrides({ [PLAYER_PLAY_PAUSE]: [{ key: "k", ctrl: true }] });
    });
    // The seed write is setup, not the behaviour under test.
    writeMock.mockClear();
    renderShortcutsSection();
    expect(within(rowOf(PLAYER_PLAY_PAUSE)).getByText("Ctrl+K")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: en.shortcuts.reset_all }),
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(en.shortcuts.reset_all_title)).toBeTruthy();
    // Nothing has been written until the confirmation is accepted.
    expect(writeMock).not.toHaveBeenCalled();

    fireEvent.click(
      within(dialog).getByRole("button", { name: en.shortcuts.reset_all }),
    );

    expect(writeMock).toHaveBeenLastCalledWith(resetAll());
    expect(within(rowOf(PLAYER_PLAY_PAUSE)).getByText("Space")).toBeTruthy();
    expect(showSuccessToast).toHaveBeenCalledWith(en.shortcuts.reset_all_done);
  });

  it("leaves the stored chords alone when the dialog is dismissed", () => {
    act(() => {
      commitOverrides({ [PLAYER_PLAY_PAUSE]: [{ key: "k", ctrl: true }] });
    });
    // The seed write is setup, not the behaviour under test.
    writeMock.mockClear();
    renderShortcutsSection();

    fireEvent.click(
      screen.getByRole("button", { name: en.shortcuts.reset_all }),
    );
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: en.common.cancel,
      }),
    );

    expect(writeMock).not.toHaveBeenCalled();
    expect(within(rowOf(PLAYER_PLAY_PAUSE)).getByText("Ctrl+K")).toBeTruthy();
  });
});