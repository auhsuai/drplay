import { useState } from "react";
import { ChevronDown, SkipForward } from "lucide-react";
import i18next from "i18next";
import { useTranslation } from "react-i18next";
import { OptionDropdown } from "../../components/OptionDropdown";
import { useSkipSegmentsStore } from "../../../store/skipSegmentsStore";
import {
  SKIP_CATEGORY_LABEL_KEYS,
  SKIP_CATEGORY_ORDER,
  SKIP_CATEGORY_STYLE,
  SKIP_MODES,
} from "../../../utils/skipSegments/types";
import type { SkipCategory, SkipMode } from "../../../utils/skipSegments/types";

/**
 * The Settings section for the skip-segments behaviour: auto vs manual, and
 * which categories are allowed to skip.
 *
 * WHY the store is the only source of truth here: `usePlayerSkipSegments` reads
 * `mode` and `enabledCategories` at tick time, so a value cached in local state
 * would let this screen show one thing while the player does another. Every
 * control below writes straight through a store action and the render reads the
 * stored field — there is no optimistic copy to reconcile.
 *
 * WHY one section disclosure and no inner group toggles: the SIS design system
 * allows ONE level of nesting. The shipped `ShortcutsSection` needed a second
 * level because forty command rows do not fit one panel; six short switches and
 * one dropdown do, so a second disclosure here would create a visual tier this
 * feature does not need.
 */

const SECTION_ID = "skip-segments-section";
const SECTION_PANEL_ID = "skip-segments-section-panel";
const SECTION_TOGGLE_TESTID = "skip-segments-section-toggle";
const SECTION_CHEVRON_TESTID = "skip-segments-section-chevron";
const SECTION_PANEL_TESTID = "skip-segments-section-panel";
const MODE_TESTID = "skip-segments-mode";
const MODE_HINT_TESTID = "skip-segments-mode-hint";
const CATEGORY_GRID_TESTID = "skip-segments-category-grid";

/** Per-category test id, so a cell is addressable without guessing its order. */
function categoryTestId(category: SkipCategory): string {
  return `skip-segments-category-${category}`;
}

/**
 * The VISIBLE name span. The toggle's `sr-only` label carries the same words as
 * its accessible name, so a plain text query matches twice; this id is how a
 * test addresses the rendered label rather than the screen-reader copy.
 */
function categoryNameTestId(category: SkipCategory): string {
  return `skip-segments-category-name-${category}`;
}

/**
 * Toggle markup copied BYTE-IDENTICAL from `SettingsTab.tsx`'s per-setting
 * switch (`settings.minimize_to_tray`). The three shipped copies must never
 * drift, so this is only ever an exact copy of that string.
 */
const TOGGLE_TRACK_CLASS =
  "w-11 h-6 bg-gray-200 dark:bg-[#2A2A2A] peer-focus-visible:ring-2 peer-focus-visible:ring-brand-primary/40 rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-brand-primary";

/**
 * The category dot: `SKIP_CATEGORY_STYLE.dot` carries colour only, so size and
 * shape live here (identical string to `SkipSegmentsDialog`'s `DOT_CLASS`).
 */
const DOT_CLASS = "w-3 h-3 rounded-full shrink-0";

/**
 * 2 rows x 3 columns, indented by the section tile + gap so the cells line up
 * under the label above them (48px tile + 16px gap is 64px; 58px is the
 * mockup's optical alignment, which keeps the dots under the label's cap
 * height rather than its tile).
 */
const CATEGORY_GRID_CLASS = "grid grid-cols-3 pl-[58px] max-w-[660px]";

/** One cell: dot + name + switch, with breathing room before the hairline. */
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

/** The section row, copied from `ShortcutsSection`'s section toggle. */
const SECTION_ROW_CLASS = "flex items-center gap-4 pt-4 pb-6";
const SECTION_TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
const SECTION_LABEL_CLASS =
  "text-base font-semibold text-gray-900 dark:text-gray-100 truncate";
const SECTION_CHEVRON_CLASS =
  "w-5 h-5 shrink-0 text-gray-400 group-hover:text-brand-text transition-transform duration-200";

/** Row label / hint tiers already shipped in this panel family. */
const PANEL_LABEL_CLASS =
  "text-sm font-medium text-gray-900 dark:text-gray-100";
const PANEL_HINT_CLASS = "text-sm text-gray-500 dark:text-gray-400";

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

/** Narrow the dropdown's plain string back to the union it was built from. */
function isSkipMode(value: string): value is SkipMode {
  return (SKIP_MODES as readonly string[]).includes(value);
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
  const mode = useSkipSegmentsStore((state) => state.mode);
  const enabledCategories = useSkipSegmentsStore(
    (state) => state.enabledCategories,
  );
  const setMode = useSkipSegmentsStore((state) => state.setMode);
  const setCategoryEnabled = useSkipSegmentsStore(
    (state) => state.setCategoryEnabled,
  );

  const autoLabel = t("skip_segments.settings.mode_auto");
  const manualLabel = t("skip_segments.settings.mode_manual");
  const modeHint =
    mode === "auto"
      ? t("skip_segments.settings.mode_hint_auto")
      : t("skip_segments.settings.mode_hint_manual");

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
        className="flex flex-col gap-2"
      >
        {isSectionOpen ? (
          <>
            {/* Mode row: the dropdown sits at the right edge like every other
                Settings row control, and the hint explains what the CURRENT
                mode actually does — a static description would leave the user
                to infer the difference. */}
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className={PANEL_LABEL_CLASS}>
                  {t("skip_segments.settings.mode")}
                </p>
                <p data-testid={MODE_HINT_TESTID} className={PANEL_HINT_CLASS}>
                  {modeHint}
                </p>
              </div>
              <div data-testid={MODE_TESTID} className="shrink-0">
                <OptionDropdown
                  ariaLabel={t("skip_segments.settings.mode")}
                  value={mode}
                  options={[
                    { value: "auto", label: autoLabel },
                    { value: "manual", label: manualLabel },
                  ]}
                  onChange={(value) => {
                    if (isSkipMode(value)) setMode(value);
                  }}
                />
              </div>
            </div>

            <div className="flex flex-col gap-2 pt-4">
              <div>
                <p className={PANEL_LABEL_CLASS}>
                  {t("skip_segments.settings.categories")}
                </p>
                <p className={PANEL_HINT_CLASS}>
                  {t("skip_segments.settings.categories_hint")}
                </p>
              </div>

              <div
                data-testid={CATEGORY_GRID_TESTID}
                className={CATEGORY_GRID_CLASS}
              >
                {SKIP_CATEGORY_ORDER.map((category, index) => {
                  const label = categoryLabel(category);
                  const isLastColumn =
                    index % GRID_COLUMNS === GRID_COLUMNS - 1;
                  return (
                    <div
                      key={category}
                      data-testid={categoryTestId(category)}
                      className={`${CATEGORY_CELL_CLASS} ${
                        isLastColumn ? "" : CATEGORY_DIVIDER_CLASS
                      }`}
                    >
                      {/* The dot stays when the category is off: the switch
                          decides skipping, not whether the category exists. */}
                      <span
                        aria-hidden="true"
                        className={`${SKIP_CATEGORY_STYLE[category].dot} ${DOT_CLASS}`}
                      />
                      <span
                        data-testid={categoryNameTestId(category)}
                        className={`${PANEL_LABEL_CLASS} flex-1 min-w-0 truncate`}
                      >
                        {label}
                      </span>
                      {/* `shrink-0` on the wrapper is the ONE addition to the
                          copied toggle: the track is an empty `w-11` div, so
                          without it a long category name would squeeze the
                          switch instead of truncating (the `min-w-0` name span
                          must yield first). The track string itself is
                          byte-identical to SettingsTab's. */}
                      <label className="relative inline-flex items-center cursor-pointer shrink-0">
                        <span className="sr-only">{label}</span>
                        <input
                          type="checkbox"
                          checked={enabledCategories.includes(category)}
                          onChange={(event) => {
                            setCategoryEnabled(category, event.target.checked);
                          }}
                          className="sr-only peer"
                        />
                        <div className={TOGGLE_TRACK_CLASS} />
                      </label>
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
