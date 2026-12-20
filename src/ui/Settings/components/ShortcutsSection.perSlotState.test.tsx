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

import { MAX_BINDING_SLOTS } from "../../../player/commands/shortcuts/override";
import { __resetOverridesForTest, commitOverrides } from "../../../player/commands/shortcuts/activeOverrides";
import { PLAYER_PLAY_PAUSE, PLAYER_QUEUE_TOGGLE, PLAYER_PLAYMODE_CYCLE, PLAYER_PIP_TOGGLE, rowOf, renderShortcutsSection, removeButtonsOf, recordingStatus } from "./testUtils";

describe("ShortcutsSection â€” per-slot state", () => {
  beforeEach(() => {
    readMock.mockReturnValue({});
    __resetOverridesForTest();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders a single-slot command without a remove button", () => {
    renderShortcutsSection();

    expect(within(rowOf(PLAYER_PLAY_PAUSE)).getByText("Space")).toBeTruthy();
    expect(removeButtonsOf(PLAYER_PLAY_PAUSE)).toHaveLength(0);
  });

  it("offers a remove button on each slot of a two-slot command", () => {
    renderShortcutsSection();

    const row = rowOf(PLAYER_QUEUE_TOGGLE);
    expect(within(row).getByText("F8")).toBeTruthy();
    expect(within(row).getByText("Ctrl+Q")).toBeTruthy();
    expect(removeButtonsOf(PLAYER_QUEUE_TOGGLE)).toHaveLength(2);
  });

  it("drops the remove button once a removal leaves a single slot", () => {
    renderShortcutsSection();
    expect(removeButtonsOf(PLAYER_QUEUE_TOGGLE)).toHaveLength(2);

    const [firstRemove] = removeButtonsOf(PLAYER_QUEUE_TOGGLE);
    expect(firstRemove).toBeDefined();
    if (firstRemove === undefined) return;
    fireEvent.click(firstRemove);

    // The remaining slot is the one that survived, and it is now the only way
    // in â€” so the âœ• must be gone on re-render.
    expect(within(rowOf(PLAYER_QUEUE_TOGGLE)).getByText("Ctrl+Q")).toBeTruthy();
    expect(within(rowOf(PLAYER_QUEUE_TOGGLE)).queryByText("F8")).toBeNull();
    expect(removeButtonsOf(PLAYER_QUEUE_TOGGLE)).toHaveLength(0);
    expect(writeMock).toHaveBeenCalledTimes(1);
  });

  it("renders an unbound command as 'Not set' with only an add button", () => {
    renderShortcutsSection();

    const row = rowOf(PLAYER_PLAYMODE_CYCLE);
    expect(within(row).getByText(en.shortcuts.not_set)).toBeTruthy();
    expect(
      within(row).getByRole("button", { name: en.shortcuts.add_slot }),
    ).toBeTruthy();
    // No chord cell exists yet, so nothing in the row is pressable as a chord.
    expect(
      within(row).queryByRole("button", { name: /shortcut 1$/ }),
    ).toBeNull();
  });

  it("keeps a system-locked default read-only while still allowing an appended slot", () => {
    renderShortcutsSection();

    const row = rowOf(PLAYER_PIP_TOGGLE);
    expect(within(row).getByText("Ctrl+P")).toBeTruthy();
    expect(within(row).getByTitle(en.shortcuts.locked)).toBeTruthy();
    // A locked command never offers removal of its default.
    expect(removeButtonsOf(PLAYER_PIP_TOGGLE)).toHaveLength(0);

    fireEvent.click(within(row).getByText("Ctrl+P"));
    // It is not a control at all: clicking must not start a recording.
    expect(recordingStatus()).toBe("");

    const addButton = within(row).getByRole("button", {
      name: en.shortcuts.add_slot,
    });
    fireEvent.click(addButton);
    expect(recordingStatus()).toBe(en.shortcuts.press_keys);

    fireEvent.keyDown(window, { key: "F10" });

    // The appended chord is the user's own, so it is editable/removable while
    // the locked default stays locked.
    expect(within(rowOf(PLAYER_PIP_TOGGLE)).getByText("F10")).toBeTruthy();
    expect(within(rowOf(PLAYER_PIP_TOGGLE)).getByText("Ctrl+P")).toBeTruthy();
    expect(removeButtonsOf(PLAYER_PIP_TOGGLE)).toHaveLength(1);
  });

  it("hides the add button at the slot ceiling", () => {
    act(() => {
      commitOverrides({
        [PLAYER_PLAYMODE_CYCLE]: [{ key: "F7" }, { key: "F9" }, { key: "F10" }],
      });
    });
    renderShortcutsSection();

    const row = rowOf(PLAYER_PLAYMODE_CYCLE);
    expect(
      within(row).queryAllByRole("button", { name: en.shortcuts.add_slot }),
    ).toHaveLength(0);
    // All three slots are removable, so the row is full but not stuck.
    expect(removeButtonsOf(PLAYER_PLAYMODE_CYCLE)).toHaveLength(
      MAX_BINDING_SLOTS,
    );
  });
});