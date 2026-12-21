// @vitest-environment jsdom
import { cleanup, fireEvent, within } from "@testing-library/react";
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

import { __resetOverridesForTest, getOverrides } from "../../../player/commands/shortcuts/activeOverrides";
import { PLAYER_NEXT, PLAYER_PLAYMODE_CYCLE, rowOf, renderShortcutsSection, removeButtonsOf } from "./testUtils";

describe("ShortcutsSection â€” no-op edit of an unowned chord", () => {
  beforeEach(() => {
    readMock.mockReturnValue({});
    __resetOverridesForTest();
    writeMock.mockClear();
    showErrorToast.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("adds the first chord to an unbound command through the add cell", () => {
    renderShortcutsSection();
    const row = rowOf(PLAYER_PLAYMODE_CYCLE);

    fireEvent.click(
      within(row).getByRole("button", { name: en.shortcuts.add_slot }),
    );
    fireEvent.keyDown(window, { key: "F9" });

    expect(within(rowOf(PLAYER_PLAYMODE_CYCLE)).getByText("F9")).toBeTruthy();
    expect(
      within(rowOf(PLAYER_PLAYMODE_CYCLE)).queryByText(en.shortcuts.not_set),
    ).toBeNull();
    expect(writeMock).toHaveBeenCalledTimes(1);
    // A single slot cannot be removed (it would leave the command unreachable).
    expect(removeButtonsOf(PLAYER_PLAYMODE_CYCLE)).toHaveLength(0);
  });

  it("keeps the new chord on screen when the write fails", () => {
    writeMock.mockReturnValue(false);
    renderShortcutsSection();

    fireEvent.click(
      within(rowOf(PLAYER_NEXT)).getByRole("button", {
        name: "Next track, shortcut 1",
      }),
    );
    fireEvent.keyDown(window, { key: "F9" });

    expect(showErrorToast).toHaveBeenCalledWith(
      en.shortcuts.saved_not_persisted,
    );
    // The session genuinely uses it, so hiding it would be a lie.
    expect(within(rowOf(PLAYER_NEXT)).getByText("F9")).toBeTruthy();
    expect(getOverrides()[PLAYER_NEXT]).toEqual([{ key: "F9" }]);
  });
});