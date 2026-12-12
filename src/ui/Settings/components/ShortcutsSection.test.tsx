// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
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

import { SHORTCUT_GROUP_KEYS, ShortcutsSection } from "./ShortcutsSection";
import {
  MAX_BINDING_SLOTS,
  resetAll,
} from "../../../player/commands/shortcuts/override";
import {
  __resetOverridesForTest,
  commitOverrides,
  getOverrides,
} from "../../../player/commands/shortcuts/activeOverrides";
import { PLAYER_COMMAND_IDS } from "../../../player/commands/ids";

const {
  PLAYER_PLAY_PAUSE,
  PLAYER_NEXT,
  PLAYER_QUEUE_TOGGLE,
  PLAYER_PLAYMODE_CYCLE,
  PLAYER_PIP_TOGGLE,
  PLAYER_MUTE,
  LIBRARY_NEW_FOLDER,
  LIBRARY_PAGE_PREV,
  LIBRARY_PAGE_NEXT,
} = PLAYER_COMMAND_IDS;

/** The row for one command, so per-row assertions never hit a neighbour. */
function rowOf(id: string): HTMLElement {
  return screen.getByTestId(`shortcut-row-${id}`);
}

/**
 * Renders the section fully expanded: the section panel AND every group.
 *
 * Two levels ship collapsed (the section toggle keeps the closed page at one
 * row; the group toggles keep forty commands navigable once it is open), so a
 * bare render shows nothing. Every pre-existing assertion here is about row
 * behaviour, so they open everything first; the two disclosures have their own
 * dedicated tests.
 */
function renderSection(): ReturnType<typeof render> {
  const result = render(<ShortcutsSection />);
  const sectionToggle = screen.getByTestId("shortcuts-section-toggle");
  if (sectionToggle.getAttribute("aria-expanded") === "false") {
    fireEvent.click(sectionToggle);
  }
  for (const groupToggle of screen.getAllByTestId(/^shortcut-group-toggle-/)) {
    if (groupToggle.getAttribute("aria-expanded") === "false") {
      fireEvent.click(groupToggle);
    }
  }
  return result;
}

function removeButtonsOf(id: string): HTMLElement[] {
  return within(rowOf(id)).queryAllByRole("button", {
    name: en.shortcuts.remove_slot,
  });
}

function recordingStatus(): string {
  return screen.getByTestId("shortcut-recording-status").textContent ?? "";
}

describe("ShortcutsSection â€” groups", () => {
  beforeEach(() => {
    readMock.mockReturnValue({});
    __resetOverridesForTest();
  });

  afterEach(() => {
    cleanup();
  });

  it("lists every player command exactly once across the groups", () => {
    renderSection();

    const allIds = Object.values(PLAYER_COMMAND_IDS);
    const rows = screen.getAllByTestId(/^shortcut-row-/).map((row) => {
      const testId = row.getAttribute("data-testid") ?? "";
      return testId.replace("shortcut-row-", "");
    });

    // Same count AND same membership: a command missing from a group would
    // silently disappear from the screen, which is the failure this guards.
    expect(rows).toHaveLength(allIds.length);
    expect(new Set(rows)).toEqual(new Set(allIds));
    expect(new Set(rows).size).toBe(rows.length);
  });

  it("renders the group headings in the fixed order", () => {
    renderSection();

    for (const groupKey of Object.keys(en.shortcuts.group)) {
      expect(screen.getByTestId(`shortcut-group-${groupKey}`)).toBeTruthy();
    }
  });
});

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
    renderSection();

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
    renderSection();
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

describe("ShortcutsSection â€” per-slot state", () => {
  beforeEach(() => {
    readMock.mockReturnValue({});
    __resetOverridesForTest();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders a single-slot command without a remove button", () => {
    renderSection();

    expect(within(rowOf(PLAYER_PLAY_PAUSE)).getByText("Space")).toBeTruthy();
    expect(removeButtonsOf(PLAYER_PLAY_PAUSE)).toHaveLength(0);
  });

  it("offers a remove button on each slot of a two-slot command", () => {
    renderSection();

    const row = rowOf(PLAYER_QUEUE_TOGGLE);
    expect(within(row).getByText("F8")).toBeTruthy();
    expect(within(row).getByText("Ctrl+Q")).toBeTruthy();
    expect(removeButtonsOf(PLAYER_QUEUE_TOGGLE)).toHaveLength(2);
  });

  it("drops the remove button once a removal leaves a single slot", () => {
    renderSection();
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
    renderSection();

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
    renderSection();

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
    renderSection();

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
    renderSection();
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
    renderSection();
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
    renderSection();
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
    renderSection();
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
    const { unmount } = renderSection();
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
    renderSection();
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
      renderSection();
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
    renderSection();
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
    renderSection();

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
    renderSection();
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
    renderSection();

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
describe("ShortcutsSection - the section disclosure", () => {
  beforeEach(() => {
    readMock.mockReturnValue({});
    __resetOverridesForTest();
    writeMock.mockClear();
    showErrorToast.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("starts collapsed, so the closed section is a single row", () => {
    render(<ShortcutsSection />);

    expect(
      screen
        .getByTestId("shortcuts-section-toggle")
        .getAttribute("aria-expanded"),
    ).toBe("false");
    // No rows and no group toggles while closed - the whole page cost of this
    // feature is one 80px row.
    expect(screen.queryAllByTestId(/^shortcut-row-/)).toHaveLength(0);
    expect(screen.queryAllByTestId(/^shortcut-group-toggle-/)).toHaveLength(0);
    // Reset is only meaningful when the list is visible.
    expect(
      screen.queryByRole("button", { name: en.shortcuts.reset_all }),
    ).toBeNull();
  });

  it("reveals every group heading when opened, but no rows yet", () => {
    render(<ShortcutsSection />);
    const toggle = screen.getByTestId("shortcuts-section-toggle");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // Opening the section shows the nine group toggles - still no rows, because
    // each group is its own collapsed disclosure.
    for (const groupKey of SHORTCUT_GROUP_KEYS) {
      expect(
        screen
          .getByTestId(`shortcut-group-toggle-${groupKey}`)
          .getAttribute("aria-expanded"),
      ).toBe("false");
    }
    expect(screen.queryAllByTestId(/^shortcut-row-/)).toHaveLength(0);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("shortcut-group-toggle-transport")).toBeNull();
  });

  it("opens one group without touching the others", () => {
    render(<ShortcutsSection />);
    fireEvent.click(screen.getByTestId("shortcuts-section-toggle"));

    fireEvent.click(screen.getByTestId("shortcut-group-toggle-transport"));

    expect(
      screen
        .getByTestId("shortcut-group-toggle-transport")
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      screen
        .getByTestId("shortcut-group-toggle-queue")
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(rowOf(PLAYER_PLAY_PAUSE)).toBeTruthy();
    expect(
      screen.queryByTestId(`shortcut-row-${PLAYER_QUEUE_TOGGLE}`),
    ).toBeNull();
  });

  it("styles a group heading with the shipped Settings row tokens, not a new tier", () => {
    render(<ShortcutsSection />);
    fireEvent.click(screen.getByTestId("shortcuts-section-toggle"));

    const toggle = screen.getByTestId("shortcut-group-toggle-transport");
    // The row language every other Settings row uses: a 48px tinted tile, a
    // 24px brand icon, a text-base font-semibold label. A bespoke uppercase
    // micro-label would be a visual tier this app does not have.
    expect(toggle.querySelector(".w-12.h-12.rounded-xl")).not.toBeNull();
    expect(toggle.querySelector(".w-6.h-6")).not.toBeNull();
    expect(within(toggle).getByText("Transport").className).toContain(
      "text-base",
    );
    expect(within(toggle).getByText("Transport").className).toContain(
      "font-semibold",
    );
  });

  it("indents each level with identical type, so a group is not a sibling of the section", () => {
    render(<ShortcutsSection />);
    fireEvent.click(screen.getByTestId("shortcuts-section-toggle"));
    fireEvent.click(screen.getByTestId("shortcut-group-toggle-transport"));

    const sectionToggle = screen.getByTestId("shortcuts-section-toggle");
    const sectionLabel = within(sectionToggle).getByText("Keyboard shortcuts");
    const groupToggle = screen.getByTestId("shortcut-group-toggle-transport");
    const groupLabel = within(groupToggle).getByText("Transport");
    const commandLabel = within(rowOf(PLAYER_PLAY_PAUSE)).getByText(
      "Play / Pause",
    );

    // Position carries the hierarchy - NOT typography. Every level keeps the
    // same 48px tile, 24px icon and text-base label, so a group can never read
    // as a smaller, different kind of row than its parent.
    expect(sectionLabel.className).toContain("text-base");
    expect(groupLabel.className).toContain("text-base");
    expect(commandLabel.className).toContain("text-base");

    // ...and each level sits further in than its parent.
    expect(groupToggle.className).toContain("pl-8");
    expect(sectionToggle.className).not.toContain("pl-8");
    expect(
      screen.getByTestId("shortcut-group-panel-transport").className,
    ).toContain("pl-10");
  });

  it("draws a tree guide down the children's left edge", () => {
    render(<ShortcutsSection />);
    fireEvent.click(screen.getByTestId("shortcuts-section-toggle"));
    const panel = screen.getByTestId("shortcut-group-panel-transport");

    // Collapsed, no guide.
    expect(panel.className).not.toContain("border-l");

    fireEvent.click(screen.getByTestId("shortcut-group-toggle-transport"));

    // Open, one hairline brackets the sibling command rows to their group.
    expect(
      screen.getByTestId("shortcut-group-panel-transport").className,
    ).toContain("border-l");
  });

  it("brackets the group rows to the section with the same guide", () => {
    render(<ShortcutsSection />);
    const sectionPanel = screen.getByTestId("shortcuts-section-panel");

    // Closed: no guide, and no group rows to bracket.
    expect(sectionPanel.className).not.toContain("border-l");

    fireEvent.click(screen.getByTestId("shortcuts-section-toggle"));

    // Open: one hairline down the section panel too, so the nine groups read as
    // children of "Keyboard shortcuts" rather than as its siblings.
    expect(screen.getByTestId("shortcuts-section-panel").className).toContain(
      "border-l",
    );
    // The guide sits under the CENTRE of the section's 48px tile. The section
    // row is inset 12px (the page's one row inset), so the tile centre is
    // 12+24=36px: `ml-9`, not the old `ml-6` that assumed a row with no
    // horizontal padding.
    expect(screen.getByTestId("shortcuts-section-panel").className).toContain(
      "ml-9",
    );
  });

  it("aligns every level's trailing control to one right edge", () => {
    renderSection();
    const sectionChevron = screen.getByTestId("shortcuts-section-chevron");
    const groupChevron = screen.getByTestId("shortcut-group-chevron-transport");

    // ONE 24px box for the whole column, but the chevron keeps its 20px glyph
    // (`p-0.5`) while the 16px + fills its box with `p-1`. Equalising the box
    // aligns the optical centres; shrinking the glyph would have "fixed" the
    // column by making the control visibly smaller.
    for (const chevron of [sectionChevron, groupChevron]) {
      const cls = chevron.getAttribute("class") ?? "";
      expect(cls).toContain("w-5");
      expect(cls).toContain("h-5");
      expect(cls).toContain("p-0.5");
    }
    expect(
      screen.getByTestId("shortcuts-section-toggle").getAttribute("class"),
    ).not.toContain("pr-");

    const addButton = within(rowOf(PLAYER_NEXT)).getByRole("button", {
      name: en.shortcuts.add_slot,
    });
    expect(addButton.getAttribute("class")).toContain("p-1");
  });

  it("keeps a row's chords on one line beside the label", () => {
    renderSection();

    const row = rowOf(PLAYER_QUEUE_TOGGLE);
    // Two slots on this command: they must share the controls' line, never
    // stack. A wrapping control cluster collapsed the label and turned the row
    // into a vertical button stack.
    const controls = row.lastElementChild as HTMLElement;
    expect(controls.className).not.toContain("flex-wrap");
    // 2 chord cells + 2 remove buttons + the add button, all on one line.
    expect(within(row).getAllByRole("button")).toHaveLength(5);
    expect(within(row).getByText("Toggle queue")).toBeTruthy();
  });

  it("abandons an in-flight recording when a group is collapsed", () => {
    renderSection();
    fireEvent.click(
      within(rowOf(PLAYER_NEXT)).getByRole("button", {
        name: "Next track, shortcut 1",
      }),
    );
    expect(recordingStatus()).toBe(en.shortcuts.press_keys);

    fireEvent.click(screen.getByTestId("shortcut-group-toggle-transport"));

    fireEvent.keyDown(window, { key: "F9" });
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("shows the reset action only while the panel is open", () => {
    render(<ShortcutsSection />);
    fireEvent.click(screen.getByTestId("shortcuts-section-toggle"));

    expect(
      screen.getByRole("button", { name: en.shortcuts.reset_all }),
    ).toBeTruthy();
  });

  it("keeps the reset action out of the heading row, below the panel", () => {
    render(<ShortcutsSection />);
    const toggle = screen.getByTestId("shortcuts-section-toggle");
    fireEvent.click(toggle);

    const reset = screen.getByRole("button", { name: en.shortcuts.reset_all });
    const heading = screen.getByTestId("shortcuts-section-toggle");
    // The chevron is a state indicator, not a peer of an action button: an
    // action in the same row competes with it for the right edge. Material's
    // expansion panel keeps actions in a row at the bottom of the panel.
    expect(heading.contains(reset)).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("abandons an in-flight recording when the section is closed", () => {
    renderSection();
    fireEvent.click(
      within(rowOf(PLAYER_NEXT)).getByRole("button", {
        name: "Next track, shortcut 1",
      }),
    );
    expect(recordingStatus()).toBe(en.shortcuts.press_keys);

    fireEvent.click(screen.getByTestId("shortcuts-section-toggle"));

    // Collapsing must not leave a recorder listening to the window.
    fireEvent.keyDown(window, { key: "F9" });
    expect(writeMock).not.toHaveBeenCalled();
  });
});

describe("ShortcutsSection - the section description", () => {
  beforeEach(() => {
    writeMock.mockClear();
    readMock.mockReturnValue({});
  });

  afterEach(() => {
    cleanup();
  });

  it("shows the description under the header row even while the panel is closed", () => {
    render(<ShortcutsSection />);

    const toggle = screen.getByTestId("shortcuts-section-toggle");
    const description = screen.getByText(en.settings.shortcuts_desc);

    // The closed section is still ONE disclosure row plus its one-line
    // description: the copy must be visible before opening anything.
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(description).toBeTruthy();
    expect(
      toggle.compareDocumentPosition(description) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
