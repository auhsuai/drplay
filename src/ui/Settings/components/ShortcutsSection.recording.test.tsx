// @vitest-environment jsdom
import { act, cleanup, fireEvent, within } from "@testing-library/react";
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
import { PLAYER_PLAY_PAUSE, PLAYER_MUTE, rowOf, renderShortcutsSection, recordingStatus } from "./testUtils";

describe("ShortcutsSection â€” recording", () => {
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

  it("binds the recorded chord and persists it", () => {
    renderShortcutsSection();
    const cell = within(rowOf(PLAYER_PLAY_PAUSE)).getByRole("button", {
      name: "Play / Pause, shortcut 1",
    });

    fireEvent.click(cell);
    expect(recordingStatus()).toBe(en.shortcuts.press_keys);
    expect(cell.textContent).toBe(en.shortcuts.press_keys);

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });

    expect(within(rowOf(PLAYER_PLAY_PAUSE)).getByText("Ctrl+K")).toBeTruthy();
    expect(recordingStatus()).toBe("");
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(showErrorToast).not.toHaveBeenCalled();
  });

  it("cancels on Escape without committing anything", () => {
    renderShortcutsSection();
    fireEvent.click(
      within(rowOf(PLAYER_PLAY_PAUSE)).getByRole("button", {
        name: "Play / Pause, shortcut 1",
      }),
    );
    expect(recordingStatus()).toBe(en.shortcuts.press_keys);

    // Escape is a RESERVED chord (it closes overlays), so it can never become a
    // binding. It cancels the recording instead â€” and must not commit.
    fireEvent.keyDown(window, { key: "Escape" });

    expect(recordingStatus()).toBe("");
    expect(within(rowOf(PLAYER_PLAY_PAUSE)).getByText("Space")).toBeTruthy();
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("refuses another reserved chord and names the built-in it collides with", () => {
    renderShortcutsSection();
    fireEvent.click(
      within(rowOf(PLAYER_MUTE)).getByRole("button", {
        name: "Mute, shortcut 1",
      }),
    );

    // F5 is the app's own reload flow, so it is reserved in every build.
    fireEvent.keyDown(window, { key: "F5" });

    expect(showErrorToast).toHaveBeenCalledWith(
      en.shortcuts.reserved.app_reload,
    );
    expect(within(rowOf(PLAYER_MUTE)).getByText("M")).toBeTruthy();
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("rejects a chord another command owns and keeps the previous chord", () => {
    renderShortcutsSection();
    fireEvent.click(
      within(rowOf(PLAYER_MUTE)).getByRole("button", {
        name: "Mute, shortcut 1",
      }),
    );

    // Ctrl+S belongs to the screenshot command.
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });

    expect(showErrorToast).toHaveBeenCalledWith(
      "Already used by Take screenshot.",
    );
    // Nothing was persisted, so the cell keeps describing what the app uses.
    expect(within(rowOf(PLAYER_MUTE)).getByText("M")).toBeTruthy();
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("abandons the recording when the section unmounts", () => {
    const { unmount } = renderShortcutsSection();
    fireEvent.click(
      within(rowOf(PLAYER_PLAY_PAUSE)).getByRole("button", {
        name: "Play / Pause, shortcut 1",
      }),
    );
    unmount();

    // No listener survives the section: a stray chord must not reach a
    // recorder that no longer exists.
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(writeMock).not.toHaveBeenCalled();
    expect(getOverrides()).toEqual({});
  });

  it("cancels when the user clicks away from the recorder", () => {
    renderShortcutsSection();
    fireEvent.click(
      within(rowOf(PLAYER_PLAY_PAUSE)).getByRole("button", {
        name: "Play / Pause, shortcut 1",
      }),
    );
    expect(recordingStatus()).toBe(en.shortcuts.press_keys);

    fireEvent.mouseDown(document.body);

    expect(recordingStatus()).toBe("");
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("cancels a recorder the user walked away from", () => {
    vi.useFakeTimers();
    try {
      renderShortcutsSection();
      fireEvent.click(
        within(rowOf(PLAYER_PLAY_PAUSE)).getByRole("button", {
          name: "Play / Pause, shortcut 1",
        }),
      );
      expect(recordingStatus()).toBe(en.shortcuts.press_keys);

      // Pressing a bare modifier is the user reaching for a chord: it keeps
      // the recorder open, and it restarts the inactivity window.
      act(() => {
        vi.advanceTimersByTime(4000);
      });
      fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
      expect(getOverrides()).toEqual({});
      act(() => {
        vi.advanceTimersByTime(4000);
      });
      expect(recordingStatus()).toBe(en.shortcuts.press_keys);

      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(recordingStatus()).toBe("");
      expect(writeMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});