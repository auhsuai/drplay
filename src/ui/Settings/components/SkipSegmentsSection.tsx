import { useState } from "react";
import { ChevronDown, SkipForward, Tags } from "lucide-react";
import i18next from "i18next";
import { useTranslation } from "react-i18next";
import { OptionDropdown } from "../../components/OptionDropdown";
import { useSkipSegmentsStore } from "../../../store/skipSegmentsStore";
import {
  SKIP_ACTION_LABEL_KEYS,
  SKIP_ACTIONS,
  SKIP_CATEGORY_LABEL_KEYS,
  SKIP_CATEGORY_ORDER,
  SKIP_CATEGORY_STYLE,
} from "../../../utils/skipSegments/types";
import type {
  SkipAction,
  SkipCategory,
} from "../../../utils/skipSegments/types";

/**
 * The Settings section for the skip-segments behaviour: what the player does
 * when it enters a segment of each category — `Off`, `Ask me`, or `Auto skip`.
 *
 * ## Why one tri-state per category replaced the old pair
 *
 * The old panel had a single global "Mode" dropdown plus a switch per category.
 * That pair can only express FOUR of the six real combinations: "switch sponsors
 * off, but auto-skip intros" and "prompt me about intros, auto-skip sponsors"
 * are both unsayable, and users asked for exactly those. One three-valued control
 * per category expresses all of them, and it needs one row less to do it:
 *
 * - `off`  ≡ the old switch turned OFF (never acts, marker still paints)
 * - `ask`  ≡ the old `manual` mode with the switch ON
 * - `auto` ≡ the old `auto` mode with the switch ON
 *
 * That is why the global "Mode" row is GONE: it is not a separate decision any
 * more, it is the middle two values of every category's own control. Keeping it
 * would leave two controls that can disagree (a global `auto` next to a category
 * on `ask`), which is precisely the state the old design could not represent.
 *
 * ## Why the store is the only source of truth here
 *
 * `usePlayerSkipSegments` reads `categoryActions` at tick time, so a value cached
 * in local state would let this screen show one thing while the player does
 * another. Every control below writes straight through a store action and the
 * render reads the stored field — there is no optimistic copy to reconcile.
 *
 * ## Why one section disclosure and no inner group toggles
 *
 * The SIS design system allows ONE level of nesting. The shipped
 * `ShortcutsSection` needed a second level because forty command rows do not fit
 * one panel; six short dropdowns do, so a second disclosure here would create a
 * visual tier this feature does not need.
 */

const SECTION_ID = "skip-segments-section";
const SECTION_PANEL_ID = "skip-segments-section-panel";
const SECTION_TOGGLE_TESTID = "skip-segments-section-toggle";
const SECTION_CHEVRON_TESTID = "skip-segments-section-chevron";
const SECTION_PANEL_TESTID = "skip-segments-section-panel";
const CATEGORY_GRID_TESTID = "skip-segments-category-grid";

/** Per-category test id, so a cell is addressable without guessing its order. */
function categoryTestId(category: SkipCategory): string {
  return `skip-segments-category-${category}`;
}

/**
 * Per-category test id for the tri-state control. Distinct from the cell's own
 * id so a test can address "the control in this cell" rather than having to
 * infer it from the cell's children.
 */
function categoryActionTestId(category: SkipCategory): string {
  return `skip-segments-category-action-${category}`;
}

/**
 * The VISIBLE name span. The control's `aria-label` carries the same words as
 * its accessible name, so a plain text query matches twice; this id is how a
 * test addresses the rendered label rather than the accessible-name copy.
 */
function categoryNameTestId(category: SkipCategory): string {
  return `skip-segments-category-name-${category}`;
}

/**
 * The category dot: `SKIP_CATEGORY_STYLE.dot` carries colour only, so size and
 * shape live here (identical string to `SkipSegmentsDialog`'s `DOT_CLASS`).
 */
const DOT_CLASS = "w-3 h-3 rounded-full shrink-0";

/**
 * 2 rows x 3 columns, indented to the LABEL edge of the child row above it
 * (pl-8 + 48px tile + 16px gap = pl-24), so the category names sit under the
 * "Skip these categories" text rather than under its icon — the same
 * relationship the shortcuts panel has between a group label and its commands.
 *
 * The dropdowns are narrower than the shared `OptionDropdown` default (`w-44`)
 * — see `CATEGORY_DROPDOWN_TRIGGER_CLASS` — because three of them have to fit
 * where three switches used to. The grid's own max width is unchanged, so the
 * panel's right edge does not move; only the control inside each cell got
 * narrower.
 */
const CATEGORY_GRID_CLASS = "grid grid-cols-3 gap-x-0 pl-24 max-w-[620px]";

/** One cell: dot + name + control, with breathing room before the hairline. */
const CATEGORY_CELL_CLASS = "flex items-center gap-2 min-w-0 py-1.5 pr-[18px]";

/**
 * Column hairline, drawn on the cell and dropped on the LAST column so the grid
 * cannot have a trailing rule. Same `#2f3036` dark token as the shortcut slot
 * divider (`ShortcutsSection.tsx`), which is the only hairline colour this
 * feature may use. The decision is index-based (`index % 3`) instead of a
 * `:nth-child(3n)` variant so every class stays a literal Tailwind can see.
 */
const CATEGORY_DIVIDER_CLASS =
  "border-r border-gray-200 dark:border-[#2f3036] mr-[18px]";

/** Columns per row in the fixed 2x3 grid; the divider rule keys off this. */
const GRID_COLUMNS = 3;

/**
 * The shared dropdown, narrowed to fit a 3-column grid cell.
 *
 * `OptionDropdown`'s default trigger is `w-44` (176px) with `px-4 py-2.5`: three
 * of those plus dots and names cannot fit a 620px grid. The replacements keep
 * the component's identity (same background, radius, hover and focus ring) and
 * change geometry only:
 * - `w-full` + a `min-w` floor instead of a fixed width, so the cell decides;
 * - `px-3 py-1.5 text-xs` against the cell's `py-1.5`, so a row's height is
 *   driven by the NAME, exactly as the switch version was;
 * - `gap-1` and a 12px chevron, because at this width the default gap+chevron
 *   would eat a third of the trigger.
 * The menu keeps the default width: it is absolutely positioned and only one is
 * open at a time, so it may be wider than the cell without breaking the grid.
 */
const CATEGORY_DROPDOWN_TRIGGER_CLASS =
  "flex items-center gap-1 bg-gray-100 dark:bg-[#1f2024] text-gray-900 dark:text-white text-xs font-medium rounded-lg pl-2.5 pr-1.5 py-1.5 hover:bg-gray-200 dark:hover:bg-[#2a2b2f] transition-all duration-200 w-full min-w-[86px] justify-between focus:outline-none focus:ring-2 focus:ring-brand-primary/40 group";

const CATEGORY_DROPDOWN_MENU_CLASS =
  "absolute right-0 top-full mt-1 w-32 bg-white dark:bg-[#2a2b2f] rounded-lg shadow-xl p-1 z-50 flex flex-col transform origin-top-right transition-all animate-in fade-in zoom-in-95 duration-200";

/** The section row, copied from `ShortcutsSection`'s section toggle. */
const SECTION_ROW_CLASS = "flex items-center gap-4 pt-4 pb-6";
const SECTION_TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
const SECTION_LABEL_CLASS =
  "text-base font-semibold text-gray-900 dark:text-gray-100 truncate";
/**
 * Same trailing geometry as the shortcuts panel: a 20px glyph in a 24px box
 * (`p-0.5`), so the arrow keeps its size and still shares one optical column
 * with the controls of the rows below it.
 */
const SECTION_CHEVRON_CLASS =
  "w-5 h-5 shrink-0 p-0.5 text-gray-400 group-hover:text-brand-text transition-transform duration-200";

/**
 * Panel child rows. EXACTLY the shape `ShortcutsSection` gives its group rows:
 * pl-8, a 48px tinted tile, a 24px brand icon, then the label. A child of this
 * panel is the same KIND of row as a group of the shortcuts panel, so it must
 * not differ in indent, tile size or icon size.
 */
const CHILD_TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
const CHILD_ICON_CLASS = "w-6 h-6 text-brand-text";
const CHILD_ROW_CLASS = "flex items-center gap-4 pl-8";
const SECTION_CHILD_LABEL_CLASS =
  "text-base font-medium text-gray-900 dark:text-gray-100 min-w-0 truncate";

/**
 * Category labels come from `SKIP_CATEGORY_LABEL_KEYS`, typed as plain strings
 * by the domain module, so the key cannot narrow to i18next's literal union.
 * The singleton's `defaultValue: key` overload is the same treatment
 * `SkipSegmentsDialog.tsx` and `usePlayerSkipSegments.ts` already give it.
 */
function categoryLabel(category: SkipCategory): string {
  const key = SKIP_CATEGORY_LABEL_KEYS[category];
  return i18next.t(key, { defaultValue: key });
}

/** Action labels, same string-key treatment as the categories. */
function actionLabel(action: SkipAction): string {
  const key = SKIP_ACTION_LABEL_KEYS[action];
  return i18next.t(key, { defaultValue: key });
}

/** Narrow the dropdown's plain string back to the union it was built from. */
function isSkipAction(value: string): value is SkipAction {
  return (SKIP_ACTIONS as readonly string[]).includes(value);
}

/**
 * Accessible name for one cell's control: the category plus the action that is
 * currently selected.
 *
 * Without it every dropdown in the grid is announced identically ("what to do",
 * six times), which is unusable with a screen reader. Built from two translated
 * parts: the locale carries them separately, and the punctuation between them is
 * not locale content.
 */
function categoryActionAriaLabel(
  categoryName: string,
  actionName: string,
): string {
  return `${categoryName}: ${actionName}`;
}

export function SkipSegmentsSection(): React.JSX.Element {
  const { t } = useTranslation();
  /**
   * The section is ONE disclosure, collapsed by default: the Preferences block
   * already carries five rows, and a permanently open section would push "Data
   * Management" off the first screen.
   */
  const [isSectionOpen, setIsSectionOpen] = useState(false);

  // Per-field selectors: a tick that only changes `activePrompt` (several times
  // a second during a segment) must not re-render this screen.
  const categoryActions = useSkipSegmentsStore(
    (state) => state.categoryActions,
  );
  const setCategoryAction = useSkipSegmentsStore(
    (state) => state.setCategoryAction,
  );

  /**
   * The six options are the same for every category, so they are built once per
   * render instead of six times: `OptionDropdown` compares `options` by value
   * only through `find`, but a new array per cell would still allocate six times
   * on every keystroke in another Settings field.
   */
  const actionOptions = SKIP_ACTIONS.map((action) => ({
    value: action,
    label: actionLabel(action),
  }));

  return (
    <div data-testid={SECTION_ID} className="flex flex-col gap-2">
      <div className={SECTION_ROW_CLASS}>
        <button
          type="button"
          data-testid={SECTION_TOGGLE_TESTID}
          aria-expanded={isSectionOpen}
          aria-controls={SECTION_PANEL_ID}
          onClick={() => {
            setIsSectionOpen((previous) => !previous);
          }}
          className="flex flex-1 items-center justify-between gap-4 text-left rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40 group min-w-0"
        >
          <span className="flex items-center gap-4 min-w-0">
            <span className={SECTION_TILE_CLASS}>
              <SkipForward
                aria-hidden="true"
                className="w-6 h-6 text-brand-text"
              />
            </span>
            <h3 className={SECTION_LABEL_CLASS}>
              {t("settings.skip_segments")}
            </h3>
          </span>
          <ChevronDown
            aria-hidden="true"
            data-testid={SECTION_CHEVRON_TESTID}
            className={`${SECTION_CHEVRON_CLASS} ${
              isSectionOpen ? "rotate-180" : ""
            }`}
          />
        </button>
      </div>

      <div
        id={SECTION_PANEL_ID}
        data-testid={SECTION_PANEL_TESTID}
        // Same tree guide as `ShortcutsSection`: a hairline under the CENTRE of
        // the section's 48px tile brackets the panel rows to the section, so
        // both collapsible sections in Settings read as one family.
        className={`flex flex-col gap-2${
          isSectionOpen
            ? " ml-6 border-l border-gray-200 pl-2 dark:border-[#2f3036]"
            : ""
        }`}
      >
        {isSectionOpen ? (
          <div className="flex flex-col gap-2 pt-4">
            <div className={CHILD_ROW_CLASS}>
              <span className={CHILD_TILE_CLASS}>
                <Tags aria-hidden="true" className={CHILD_ICON_CLASS} />
              </span>
              <p className={SECTION_CHILD_LABEL_CLASS}>
                {t("skip_segments.settings.categories")}
              </p>
            </div>

            <div
              data-testid={CATEGORY_GRID_TESTID}
              className={CATEGORY_GRID_CLASS}
            >
              {SKIP_CATEGORY_ORDER.map((category, index) => {
                const label = categoryLabel(category);
                const action = categoryActions[category];
                const isLastColumn = index % GRID_COLUMNS === GRID_COLUMNS - 1;
                return (
                  <div
                    key={category}
                    data-testid={categoryTestId(category)}
                    className={`${CATEGORY_CELL_CLASS} ${
                      isLastColumn ? "" : CATEGORY_DIVIDER_CLASS
                    }`}
                  >
                    {/* The dot stays whatever the action: the setting decides
                        what the player DOES, not whether the category exists. */}
                    <span
                      aria-hidden="true"
                      className={`${SKIP_CATEGORY_STYLE[category].dot} ${DOT_CLASS}`}
                    />
                    <span
                      data-testid={categoryNameTestId(category)}
                      className={`${SECTION_CHILD_LABEL_CLASS} flex-1 min-w-0 truncate`}
                    >
                      {label}
                    </span>
                    <div
                      data-testid={categoryActionTestId(category)}
                      className="shrink-0"
                    >
                      <OptionDropdown
                        ariaLabel={categoryActionAriaLabel(
                          label,
                          actionLabel(action),
                        )}
                        value={action}
                        options={actionOptions}
                        triggerClassName={CATEGORY_DROPDOWN_TRIGGER_CLASS}
                        menuClassName={CATEGORY_DROPDOWN_MENU_CLASS}
                        onChange={(value) => {
                          if (isSkipAction(value)) {
                            setCategoryAction(category, value);
                          }
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
