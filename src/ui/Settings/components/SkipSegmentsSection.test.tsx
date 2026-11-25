// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import i18next from "i18next";
import en from "../../../locales/en/translation.json";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the shipped
  // copy instead of hard-coded fallbacks (same mock as ShortcutsSection.test).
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
    return String(resolved);
  };
  return {
    useTranslation: () => ({ t: resolve }),
  };
});

// captureError writes to IndexedDB, which this environment has no database for.
// The store calls it while hydrating preferences; this screen never does.
vi.mock("../../../utils/errorLog", () => ({ captureError: vi.fn() }));

import { SkipSegmentsSection } from "./SkipSegmentsSection";
import {
  SKIP_MODE_STORAGE_KEY,
  __resetSkipSegmentsStoreForTest,
  useSkipSegmentsStore,
} from "../../../store/skipSegmentsStore";
import {
  SKIP_CATEGORY_ORDER,
  SKIP_CATEGORY_STYLE,
} from "../../../utils/skipSegments/types";
import type { SkipCategory } from "../../../utils/skipSegments/types";

const SECTION = "skip-segments-section";
const TOGGLE = "skip-segments-section-toggle";
const PANEL = "skip-segments-section-panel";
const MODE_ROW = "skip-segments-mode";
const MODE_HINT = "skip-segments-mode-hint";
const GRID = "skip-segments-category-grid";

const copy = en.skip_segments.settings;

function section(): HTMLElement {
  return screen.getByTestId(SECTION);
}

function store() {
  return useSkipSegmentsStore.getState();
}

function cellOf(category: SkipCategory): HTMLElement {
  return screen.getByTestId(`skip-segments-category-${category}`);
}

/** The visible name span (the toggle's sr-only label repeats the same words). */
function nameOf(category: SkipCategory): HTMLElement {
  return screen.getByTestId(`skip-segments-category-name-${category}`);
}

/** The switch inside one cell, typed for its `checked` state. */
function checkboxOf(cell: HTMLElement): HTMLInputElement {
  const input = within(cell).getByRole("checkbox");
  // `getByRole` is not generic over the element it matches; the markup is the
  // contract here (one `<input type="checkbox">` per cell).
  if (!(input instanceof HTMLInputElement)) {
    throw new Error("category cell did not contain an input element");
  }
  return input;
}

/** Render with the section open: every row assertion needs the panel visible. */
function renderOpen(): void {
  render(<SkipSegmentsSection />);
  const toggle = screen.getByTestId(TOGGLE);
  if (toggle.getAttribute("aria-expanded") === "false") {
    fireEvent.click(toggle);
  }
}

/** Open the mode dropdown (its trigger is labelled with the row's own title). */
function openModeMenu(): void {
  fireEvent.click(screen.getByRole("button", { name: copy.mode }));
}

// Category labels go through the i18next SINGLETON (the label map is typed as
// plain strings, so it cannot use the typed hook), so the real instance must
// know the shipped resources â€” exactly like SkipSegmentsDialog.test.tsx.
beforeAll(async () => {
  await i18next.init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
});

beforeEach(() => {
  localStorage.clear();
  __resetSkipSegmentsStoreForTest();
});

afterEach(() => {
  cleanup();
});

describe("SkipSegmentsSection â€” disclosure", () => {
  it("starts collapsed: no mode row, no category grid, aria-expanded=false", () => {
    render(<SkipSegmentsSection />);

    expect(screen.getByTestId(TOGGLE).getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(screen.getByTestId(TOGGLE).getAttribute("aria-controls")).toBe(
      PANEL,
    );
    expect(screen.queryByTestId(MODE_ROW)).toBeNull();
    expect(screen.queryByTestId(GRID)).toBeNull();
    // The panel node survives so `aria-controls` never points at nothing; only
    // its CONTENT is conditional.
    expect(screen.getByTestId(PANEL).textContent).toBe("");
    expect(within(section()).queryByRole("checkbox")).toBeNull();
  });

  it("opening reveals the mode row and all six categories", () => {
    renderOpen();

    expect(screen.getByTestId(TOGGLE).getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(screen.getByTestId(MODE_ROW)).toBeTruthy();
    expect(screen.getByTestId(GRID)).toBeTruthy();
    expect(within(section()).getAllByRole("checkbox")).toHaveLength(
      SKIP_CATEGORY_ORDER.length,
    );
    for (const category of SKIP_CATEGORY_ORDER) {
      expect(cellOf(category)).toBeTruthy();
    }
  });

  it("closing the section hides the panel again", () => {
    renderOpen();
    expect(screen.getByTestId(MODE_ROW)).toBeTruthy();

    fireEvent.click(screen.getByTestId(TOGGLE));

    expect(screen.getByTestId(TOGGLE).getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(screen.queryByTestId(MODE_ROW)).toBeNull();
    expect(screen.queryByTestId(GRID)).toBeNull();
  });

  it("adds no third disclosure level: one aria-controls owner in the section", () => {
    renderOpen();

    // `aria-controls` is what a disclosure uses to name its panel. The section
    // toggle is the only such owner: the grid is reached through the panel, not
    // through a nested group toggle (SIS: one level of nesting).
    const owners = section().querySelectorAll("[aria-controls]");
    expect(owners).toHaveLength(1);
    expect(owners[0]?.getAttribute("aria-controls")).toBe(PANEL);

    // The mode dropdown IS an expandable control (aria-expanded), but it is a
    // menu, not a nesting level: it must not control a panel of its own.
    const expandable = within(section())
      .getAllByRole("button")
      .filter((button) => button.hasAttribute("aria-expanded"));
    const withoutControls = expandable.filter(
      (button) => !button.hasAttribute("aria-controls"),
    );
    expect(withoutControls).toHaveLength(1);
    expect(withoutControls[0]?.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("SkipSegmentsSection â€” mode", () => {
  it("shows the stored mode", () => {
    renderOpen();

    expect(
      within(screen.getByTestId(MODE_ROW)).getByText(copy.mode_auto),
    ).toBeTruthy();
  });

  it("switching to manual writes the store and persists it", () => {
    renderOpen();

    openModeMenu();
    fireEvent.click(screen.getByRole("button", { name: copy.mode_manual }));

    // The store action is what the player reads at tick time, so this is the
    // assertion that proves the control is wired and not just relabelled.
    expect(store().mode).toBe("manual");
    expect(localStorage.getItem(SKIP_MODE_STORAGE_KEY)).toBe("manual");
    expect(
      within(screen.getByTestId(MODE_ROW)).getByText(copy.mode_manual),
    ).toBeTruthy();
  });

  it("falls back to the stored manual mode on a later mount", () => {
    store().setMode("manual");
    renderOpen();

    expect(
      within(screen.getByTestId(MODE_ROW)).getByText(copy.mode_manual),
    ).toBeTruthy();
  });

  it("gives each child row the same tile-and-icon treatment as a shortcut group", () => {
    renderOpen();

    // A child of this section and a group of the shortcuts section are the same
    // KIND of row, so they must not differ in structure: 48px tinted tile,
    // 24px brand icon, text-base label, pl-8 indent.
    for (const label of [copy.mode, copy.categories]) {
      const row = screen.getByText(label).parentElement as HTMLElement;
      expect(row.className).toContain("pl-8");
      expect(row.querySelector(".w-12.h-12.rounded-xl")).not.toBeNull();
      expect(row.querySelector(".w-6.h-6")).not.toBeNull();
      expect(screen.getByText(label).className).toContain("text-base");
    }
  });

  it("indents the category grid to the label edge above it", () => {
    renderOpen();

    // pl-8 + 48px tile + 16px gap = pl-24: the category names line up under
    // "Skip these categories", not under its icon.
    expect(screen.getByTestId(GRID).className).toContain("pl-24");
  });

  it("carries no description line under the control", () => {
    renderOpen();

    // The dropdown's own option labels name the behaviour; a second sentence
    // was the only paragraph in Settings attached to a control.
    expect(screen.queryByTestId(MODE_HINT)).toBeNull();
    expect(screen.queryByText(copy.mode_hint_auto)).toBeNull();
    expect(screen.queryByText(copy.mode_hint_manual)).toBeNull();
  });
});

describe("SkipSegmentsSection â€” categories", () => {
  it("renders each category with its colour dot and its resolved label", () => {
    renderOpen();

    for (const category of SKIP_CATEGORY_ORDER) {
      const cell = cellOf(category);
      const dot = cell.querySelector("[aria-hidden='true']");
      expect(dot).not.toBeNull();
      // Purge-safe literal classes from SKIP_CATEGORY_STYLE, not a hue built at
      // runtime: the assertion is the shipped token itself.
      for (const token of SKIP_CATEGORY_STYLE[category].dot.split(" ")) {
        expect(dot?.className).toContain(token);
      }
      expect(nameOf(category).textContent).toBe(
        en.skip_segments.category[category],
      );
      // The accessible name of the switch is the same category, so a screen
      // reader announces "Sponsor, switch" rather than a bare "switch".
      expect(within(cell).getByRole("checkbox")).toHaveAccessibleName(
        en.skip_segments.category[category],
      );
      // A raw key rendering would mean the label map did not resolve.
      expect(cell.textContent).not.toContain("skip_segments.category.");
    }
  });

  it("toggling a category writes the allowlist and the switch follows the store", () => {
    renderOpen();
    const cell = cellOf("sponsor");

    expect(checkboxOf(cell).checked).toBe(true);
    fireEvent.click(checkboxOf(cell));

    expect(store().enabledCategories).not.toContain("sponsor");
    expect(checkboxOf(cell).checked).toBe(false);
  });

  it("keeps the dot and the label of a category that is OFF", () => {
    store().setCategoryEnabled("preview", false);
    renderOpen();

    const cell = cellOf("preview");
    const dot = cell.querySelector("[aria-hidden='true']");
    // Off means "do not act on this category"; it never hides the row, because
    // its markers stay on the seek rail.
    expect(dot).not.toBeNull();
    expect(dot?.className).toContain("bg-sky-400");
    expect(nameOf("preview").textContent).toBe(
      en.skip_segments.category.preview,
    );
    expect(checkboxOf(cell).checked).toBe(false);
  });
});
