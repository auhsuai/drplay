// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShortcutsSection } from "./ShortcutsSection";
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

import { SHORTCUT_GROUP_KEYS } from "./ShortcutsSection";
import { __resetOverridesForTest } from "../../../player/commands/shortcuts/activeOverrides";
import { PLAYER_PLAY_PAUSE, PLAYER_NEXT, PLAYER_QUEUE_TOGGLE, rowOf, renderShortcutsSection, recordingStatus } from "./testUtils";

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
    renderShortcutsSection();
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
    renderShortcutsSection();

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
    renderShortcutsSection();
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
    renderShortcutsSection();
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