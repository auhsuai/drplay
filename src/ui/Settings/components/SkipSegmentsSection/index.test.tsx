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
import en from "../../../../locales/en/translation.json";
import viTranslation from "../../../../locales/vi/translation.json";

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
vi.mock("../../../../utils/errorLog", () => ({ captureError: vi.fn() }));

import { SkipSegmentsSection } from "./index";
import {
  SKIP_ACTIONS_STORAGE_KEY,
  __resetSkipSegmentsStoreForTest,
  useSkipSegmentsStore,
} from "../../../../store/skipSegmentsStore";
import {
  SKIP_ACTIONS,
  SKIP_CATEGORY_ORDER,
  SKIP_CATEGORY_STYLE,
} from "../../../../utils/skipSegments/types";
import type {
  SkipAction,
  SkipCategory,
} from "../../../../utils/skipSegments/types";

const SECTION = "skip-segments-section";
const TOGGLE = "skip-segments-section-toggle";
const PANEL = "skip-segments-section-panel";
const GRID = "skip-segments-category-grid";
const CATEGORY_GUIDE = "skip-segments-category-guide";

const copy = en.skip_segments.settings;
const actionCopy = en.skip_segments.action;

function section(): HTMLElement {
  return screen.getByTestId(SECTION);
}

function store() {
  return useSkipSegmentsStore.getState();
}

function cellOf(category: SkipCategory): HTMLElement {
  return screen.getByTestId(`skip-segments-category-${category}`);
}

/** The visible name span (the control's aria-label repeats the same words). */
function nameOf(category: SkipCategory): HTMLElement {
  return screen.getByTestId(`skip-segments-category-name-${category}`);
}

/** The tri-state control's wrapper inside one cell. */
function actionControlOf(category: SkipCategory): HTMLElement {
  return screen.getByTestId(`skip-segments-category-action-${category}`);
}

/** Render with the section open: every row assertion needs the panel visible. */
function renderOpen(): void {
  render(<SkipSegmentsSection />);
  const toggle = screen.getByTestId(TOGGLE);
  if (toggle.getAttribute("aria-expanded") === "false") {
    fireEvent.click(toggle);
  }
}

/**
 * Open one cell's dropdown and pick an action.
 *
 * The trigger's accessible name is "Category: current action", so opening it
 * needs the CURRENT value — which is exactly what the user sees, and keeps the
 * query honest about which control is being driven.
 */
function chooseAction(category: SkipCategory, next: SkipAction): void {
  const cell = cellOf(category);
  const current = store().categoryActions[category];
  const trigger = within(cell).getByRole("button", {
    name: `${en.skip_segments.category[category]}: ${actionCopy[current]}`,
  });
  fireEvent.click(trigger);
  fireEvent.click(within(cell).getByRole("button", { name: actionCopy[next] }));
}

// Category labels go through the i18next SINGLETON (the label map is typed as
// plain strings, so it cannot use the typed hook), so the real instance must
// know the shipped resources — exactly like SkipSegmentsDialog.test.tsx.
beforeAll(async () => {
  await i18next.init({
    lng: "en",
    resources: { en: { translation: en }, vi: { translation: viTranslation } },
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

describe("SkipSegmentsSection — disclosure", () => {
  it("starts collapsed: no category grid, aria-expanded=false", () => {
    render(<SkipSegmentsSection />);

    expect(screen.getByTestId(TOGGLE).getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(screen.getByTestId(TOGGLE).getAttribute("aria-controls")).toBe(
      PANEL,
    );
    expect(screen.queryByTestId(GRID)).toBeNull();
    // The panel node survives so `aria-controls` never points at nothing; only
    // its CONTENT is conditional.
    expect(screen.getByTestId(PANEL).textContent).toBe("");
    expect(
      within(section()).queryByRole("button", { expanded: true }),
    ).toBeNull();
  });

  it("opening reveals all six categories, each with a tri-state control", () => {
    renderOpen();

    expect(screen.getByTestId(TOGGLE).getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(screen.getByTestId(GRID)).toBeTruthy();
    for (const category of SKIP_CATEGORY_ORDER) {
      expect(cellOf(category)).toBeTruthy();
      expect(actionControlOf(category)).toBeTruthy();
    }
  });

  it("closing the section hides the panel again", () => {
    renderOpen();
    expect(screen.getByTestId(GRID)).toBeTruthy();

    fireEvent.click(screen.getByTestId(TOGGLE));

    expect(screen.getByTestId(TOGGLE).getAttribute("aria-expanded")).toBe(
      "false",
    );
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

    // Each category dropdown IS an expandable control (aria-expanded), but it is
    // a menu, not a nesting level: it must not control a panel of its own.
    const expandable = within(section())
      .queryAllByRole("button")
      .filter((button) => button.hasAttribute("aria-expanded"));
    const menus = expandable.filter(
      (button) => !button.hasAttribute("aria-controls"),
    );
    expect(
      expandable.filter((button) => button.hasAttribute("aria-controls")),
    ).toHaveLength(1);
    expect(menus).toHaveLength(SKIP_CATEGORY_ORDER.length);
    for (const menu of menus) {
      expect(menu.getAttribute("aria-expanded")).toBe("false");
    }
  });

  it("drops the old global Mode row (subsumed by the per-category tri-state)", () => {
    renderOpen();

    // The row is GONE, not merely relabelled: a global mode next to per-category
    // actions is exactly the pair of controls that could disagree.
    expect(screen.queryByTestId("skip-segments-mode")).toBeNull();
    expect(screen.queryByText(copy.mode)).toBeNull();
    expect(screen.queryByText(copy.mode_auto)).toBeNull();
    expect(screen.queryByText(copy.mode_manual)).toBeNull();
  });

  it("gives the category row the same tile-and-icon treatment as a shortcut group", () => {
    renderOpen();

    // A child of this section and a group of the shortcuts section are the same
    // KIND of row, so they must not differ in structure: 48px tinted tile, 24px
    // brand icon, text-base label, pl-8 indent.
    const row = screen.getByText(copy.categories).parentElement as HTMLElement;
    expect(row.className).toContain("pl-8");
    expect(row.querySelector(".w-12.h-12.rounded-xl")).not.toBeNull();
    expect(row.querySelector(".w-6.h-6")).not.toBeNull();
    expect(screen.getByText(copy.categories).className).toContain("text-base");
  });

  it("indents the category grid to the label edge above it", () => {
    renderOpen();

    // pl-8 + 48px tile + 16px gap = pl-24: the category names line up under
    // "Skip these categories", not under its icon.
    expect(screen.getByTestId(GRID).className).toContain("pl-24");
  });

  it("carries no description line under the controls", () => {
    renderOpen();

    expect(screen.queryByTestId("skip-segments-mode-hint")).toBeNull();
    expect(screen.queryByText(copy.mode_hint_auto)).toBeNull();
    expect(screen.queryByText(copy.mode_hint_manual)).toBeNull();
  });
});

describe("SkipSegmentsSection — tree guide", () => {
  it("draws no panel rail and no category guide while collapsed", () => {
    render(<SkipSegmentsSection />);

    const panelClasses = screen.getByTestId(PANEL).className.split(/\s+/);
    expect(panelClasses).not.toContain("border-l-2");
    expect(panelClasses).not.toContain("border-l");
    expect(panelClasses).not.toContain("ml-9");
    expect(screen.queryByTestId(CATEGORY_GUIDE)).toBeNull();
  });

  it("gives the open panel a 2px rail with the shared Settings hairline tokens", () => {
    renderOpen();

    const panelClasses = screen.getByTestId(PANEL).className.split(/\s+/);
    for (const token of [
      "ml-9",
      "pl-2",
      "border-l-2",
      "border-gray-200",
      "dark:border-[#2f3036]",
    ]) {
      expect(panelClasses).toContain(token);
    }
    // 2px only: the old 1px `border-l` token must not survive next to it.
    expect(panelClasses).not.toContain("border-l");
  });

  it("continues the guide through the category grid at the parent tile centre", () => {
    renderOpen();

    const grid = screen.getByTestId(GRID);
    const wrapper = grid.parentElement as HTMLElement;
    expect(wrapper.className.split(/\s+/)).toContain("relative");

    const guide = screen.getByTestId(CATEGORY_GUIDE);
    expect(guide.parentElement).toBe(wrapper);
    expect(guide.getAttribute("aria-hidden")).toBe("true");

    const guideClasses = guide.className.split(/\s+/);
    for (const token of [
      "absolute",
      "top-0",
      "bottom-0",
      "left-14",
      "border-l-2",
      "border-gray-200",
      "dark:border-[#2f3036]",
    ]) {
      expect(guideClasses).toContain(token);
    }
    // Geometry: pl-8 (32px) + half of the parent's 48px tile (24px) = 56px,
    // i.e. `left-14` from the wrapper's left edge = the child tile's centre.
    expect(guideClasses.filter((token) => token.startsWith("left-"))).toEqual([
      "left-14",
    ]);
  });

  it("wraps the grid without changing its pl-24 layout or indent", () => {
    renderOpen();

    const grid = screen.getByTestId(GRID);
    const wrapper = grid.parentElement as HTMLElement;
    const gridClasses = grid.className.split(/\s+/);
    for (const token of [
      "grid",
      "grid-cols-2",
      "gap-x-0",
      "max-w-[620px]",
      "pl-24",
    ]) {
      expect(gridClasses).toContain(token);
    }
    const wrapperClasses = wrapper.className.split(/\s+/);
    expect(wrapperClasses).toEqual(["relative"]);
  });
});

describe("SkipSegmentsSection — per-category tri-state", () => {
  it("offers exactly Off, Ask me and Auto skip, in that order", () => {
    renderOpen();
    const cell = cellOf("intro");
    fireEvent.click(
      within(cell).getByRole("button", {
        name: `${en.skip_segments.category.intro}: ${actionCopy.auto}`,
      }),
    );

    const options = within(cell)
      .getAllByRole("button")
      .filter((button) =>
        SKIP_ACTIONS.some(
          (value) =>
            actionCopy[value] === button.textContent?.trim() ||
            button.textContent?.includes(actionCopy[value]),
        ),
      )
      // The trigger also shows the current label, so drop it.
      .filter((button) => button.getAttribute("aria-expanded") === null);

    // The dropdown's own option order is the contract: most passive first.
    const labels = options
      .map((button) => button.textContent?.trim() ?? "")
      .filter((label) => Object.values(actionCopy).includes(label));
    expect(labels).toEqual([actionCopy.off, actionCopy.ask, actionCopy.auto]);
  });

  it("shows the stored action for each category, not a shared value", () => {
    store().setCategoryAction("sponsor", "off");
    store().setCategoryAction("intro", "ask");
    renderOpen();

    expect(actionControlOf("sponsor").textContent).toContain(actionCopy.off);
    expect(actionControlOf("intro").textContent).toContain(actionCopy.ask);
    expect(actionControlOf("outro").textContent).toContain(actionCopy.auto);
  });

  it("writes the chosen action to the store and persists it", () => {
    renderOpen();

    chooseAction("sponsor", "ask");

    // The store action is what the player reads at tick time, so this is the
    // assertion that proves the control is wired and not just relabelled.
    expect(store().categoryActions.sponsor).toBe("ask");
    expect(
      JSON.parse(localStorage.getItem(SKIP_ACTIONS_STORAGE_KEY) ?? "{}"),
    ).toMatchObject({ sponsor: "ask" });
    expect(actionControlOf("sponsor").textContent).toContain(actionCopy.ask);
  });

  it.each(SKIP_ACTIONS)(
    "each value %s round-trips through a later mount",
    (action) => {
      store().setCategoryAction("preview", action);
      renderOpen();

      expect(actionControlOf("preview").textContent).toContain(
        actionCopy[action],
      );
    },
  );

  it("keeps one category's change away from the other five", () => {
    renderOpen();

    chooseAction("recap", "off");

    for (const category of SKIP_CATEGORY_ORDER) {
      if (category === "recap") continue;
      expect(store().categoryActions[category]).toBe("auto");
    }
  });

  it("still renders a dropdown for a category whose action is off", () => {
    store().setCategoryAction("preview", "off");
    renderOpen();

    const cell = cellOf("preview");
    // Off means "do not act on this category"; it never hides the row, because
    // its markers stay on the seek rail.
    expect(cell.querySelector("[aria-hidden='true']")).not.toBeNull();
    expect(actionControlOf("preview")).toBeTruthy();
  });
});

describe("SkipSegmentsSection — categories", () => {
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
      // A raw key rendering would mean the label map did not resolve.
      expect(cell.textContent).not.toContain("skip_segments.category.");
      // A raw action key would mean the same for the tri-state.
      expect(cell.textContent).not.toContain("skip_segments.action.");
    }
  });

  it("names each control with its category, so six dropdowns are distinguishable", () => {
    renderOpen();

    for (const category of SKIP_CATEGORY_ORDER) {
      const control = within(actionControlOf(category)).getByRole("button");
      expect(control.getAttribute("aria-label")).toBe(
        `${en.skip_segments.category[category]}: ${actionCopy.auto}`,
      );
    }
  });

  it("keeps the dot and the label of a category that is OFF", () => {
    store().setCategoryAction("preview", "off");
    renderOpen();

    const cell = cellOf("preview");
    const dot = cell.querySelector("[aria-hidden='true']");
    expect(dot).not.toBeNull();
    expect(dot?.className).toContain("bg-sky-400");
    expect(nameOf("preview").textContent).toBe(
      en.skip_segments.category.preview,
    );
  });

  it("lays out the category grid in two columns across three rows", () => {
    renderOpen();

    const classes = screen.getByTestId(GRID).className.split(/\s+/);
    expect(classes).toContain("grid");
    expect(classes).toContain("grid-cols-2");
    expect(classes).toContain("gap-x-0");
    expect(classes).toContain("max-w-[620px]");
    expect(classes).toContain("pl-24");
    expect(classes.filter((token) => token.startsWith("grid-cols-"))).toEqual([
      "grid-cols-2",
    ]);
    expect(classes).not.toContain("grid-cols-3");
  });

  it("keeps the 2-column, 3-row grid and its column hairlines", () => {
    renderOpen();

    const cells = SKIP_CATEGORY_ORDER.map((category) => cellOf(category));
    expect(cells).toHaveLength(6);
    // The divider is drawn on every cell except the last (second) of each row.
    SKIP_CATEGORY_ORDER.forEach((_category, index) => {
      const isLastColumn = index % 2 === 1;
      const hasDivider = cells[index]?.className.includes("border-r") ?? false;
      expect(hasDivider).toBe(!isLastColumn);
    });
  });
});
