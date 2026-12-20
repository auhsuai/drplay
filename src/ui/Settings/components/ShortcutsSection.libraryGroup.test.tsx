// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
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
import { LIBRARY_NEW_FOLDER, LIBRARY_PAGE_PREV, LIBRARY_PAGE_NEXT, rowOf, renderShortcutsSection, recordingStatus } from "./testUtils";

describe("ShortcutsSection — library group", () => {
  beforeEach(() => {
    readMock.mockReturnValue({});
    __resetOverridesForTest();
    writeMock.mockClear();
    showErrorToast.mockClear();
  });

  afterEach(() => {
    // This block runs BEFORE the per-slot tests, which assert on `writeMock`
    // counts without clearing it themselves — leave the mock clean, exactly as
    // they found it.
    writeMock.mockClear();
    cleanup();
  });

  it("lists the three library commands under their own heading, with their chords", () => {
    renderShortcutsSection();

    expect(screen.getByTestId("shortcut-group-library")).toBeTruthy();
    expect(
      within(screen.getByTestId("shortcut-group-library")).getByText(
        en.shortcuts.group.library,
      ),
    ).toBeTruthy();

    // Same three rows as the registry ids — the union test above proves they
    // exist; this proves the group is the LIBRARY one, not a stray row.
    for (const id of [
      LIBRARY_NEW_FOLDER,
      LIBRARY_PAGE_PREV,
      LIBRARY_PAGE_NEXT,
    ]) {
      expect(
        within(screen.getByTestId("shortcut-group-panel-library")).getByTestId(
          `shortcut-row-${id}`,
        ),
      ).toBeTruthy();
    }
    expect(
      within(rowOf(LIBRARY_NEW_FOLDER)).getByText("Ctrl+Shift+N"),
    ).toBeTruthy();
    expect(
      within(rowOf(LIBRARY_PAGE_PREV)).getByText("Ctrl+\u2190"),
    ).toBeTruthy();
    expect(
      within(rowOf(LIBRARY_PAGE_NEXT)).getByText("Ctrl+\u2192"),
    ).toBeTruthy();
  });

  it("rebinds New Folder to another chord and persists it", () => {
    renderShortcutsSection();
    fireEvent.click(
      within(rowOf(LIBRARY_NEW_FOLDER)).getByRole("button", {
        name: "New folder, shortcut 1",
      }),
    );
    expect(recordingStatus()).toBe(en.shortcuts.press_keys);

    // Ctrl+Shift+K is free (S is shuffle, D is the DEV debug panel).
    fireEvent.keyDown(window, {
      key: "k",
      ctrlKey: true,
      shiftKey: true,
    });

    expect(
      within(rowOf(LIBRARY_NEW_FOLDER)).getByText("Ctrl+Shift+K"),
    ).toBeTruthy();
    expect(showErrorToast).not.toHaveBeenCalled();
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(getOverrides()[LIBRARY_NEW_FOLDER]).toEqual([
      { key: "k", ctrl: true, shift: true },
    ]);
  });
});