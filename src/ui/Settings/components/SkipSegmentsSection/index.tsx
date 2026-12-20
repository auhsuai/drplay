import { ChevronDown, SkipForward } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SETTINGS_GROUP_CLASS } from "../SettingsGroupHeader";
import { useSkipSegmentsSection } from "./useSkipSegmentsSection";
import { CategoryGrid } from "./CategoryGrid";
import { ChapterScopeRows } from "./ChapterScopeRows";
import {
  SECTION_CHEVRON_CLASS,
  SECTION_CHEVRON_TESTID,
  SECTION_ID,
  SECTION_LABEL_CLASS,
  SECTION_PANEL_ID,
  SECTION_PANEL_TESTID,
  SECTION_ROW_CLASS,
  SECTION_TILE_CLASS,
  SECTION_TOGGLE_TESTID,
} from "./constants";
export {
  CATEGORY_CELL_CLASS,
  CATEGORY_DIVIDER_CLASS,
  CATEGORY_GRID_BASE_CLASS,
  CATEGORY_GRID_CLASS,
  GRID_COLUMNS,
} from "./constants";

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
 *
 * ## Why the two folder rows live in THIS panel
 *
 * A chapter is read from one FILE, so "which chapters drive the settings below"
 * needs a folder to be about, and the folder is a property of this feature, not
 * of the library screen. The rows therefore sit under the categories they
 * qualify, reuse the panel's own 48px-tile / pl-8 indent (a child row is a child
 * row), and deliberately add no second dialog: `SkipSegmentsDialog` already
 * reaches folder scope through the `skip-segments` player-UI bus event, and a
 * third folder surface would be a second way to say the same thing.
 *
 * Nothing in these rows scans on its own. The scan is user-triggered by design —
 * it costs Drive quota — so the only path to it is the button, and
 * `useChapterFolderScan` never starts a pass without a press.
 */
export function SkipSegmentsSection(): React.JSX.Element {
  const { t } = useTranslation();
  const {
    isSectionOpen,
    setIsSectionOpen,
    categoryActions,
    setCategoryAction,
    isHydrated,
    scopeFolders,
    selectedFolderId,
    chooseFolder,
    scan,
    actionOptions,
  } = useSkipSegmentsSection();

  return (
    <div data-testid={SECTION_ID} className={SETTINGS_GROUP_CLASS}>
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
        // Same 2px tree guide as `ShortcutsSection`/`WatchBarSection`: a 2px
        // hairline under the CENTRE of the section's 48px tile brackets the
        // panel rows to the section, so every collapsible section in Settings
        // reads as one family. The row is inset 12px, so the tile centre is
        // 12+24=36px — hence `ml-9` (not the old `ml-6`, which assumed a row
        // with no horizontal padding).
        className={`flex flex-col gap-2${
          isSectionOpen
            ? " ml-9 border-l-2 border-gray-200 pl-2 dark:border-[#2f3036]"
            : ""
        }`}
      >
        {isSectionOpen ? (
          <div className="flex flex-col gap-2 pt-4">
            <CategoryGrid
              t={t}
              categoryActions={categoryActions}
              actionOptions={actionOptions}
              setCategoryAction={setCategoryAction}
            />

            <ChapterScopeRows
              t={t}
              isHydrated={isHydrated}
              scopeFolders={scopeFolders}
              selectedFolderId={selectedFolderId}
              chooseFolder={chooseFolder}
              scan={scan}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
