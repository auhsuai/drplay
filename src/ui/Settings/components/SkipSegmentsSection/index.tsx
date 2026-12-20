import { useState } from "react";
import {
  ChevronDown,
  FolderSearch,
  ScanLine,
  SkipForward,
  Tags,
} from "lucide-react";
import i18next from "i18next";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { OptionDropdown } from "../../../components/OptionDropdown";
import { Skeleton } from "../../../components/Skeleton";
import { SkeletonTransition } from "../../../components/SkeletonTransition";
import {
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "../../../components/folderDialogButtonStyles";
import { useSkipSegmentsStore } from "../../../../store/skipSegmentsStore";
import { useDriveStore } from "../../../../store/driveStore";
import { useActiveAccountId } from "../../../../utils/activeAccount";
import { ROOT_FOLDER_ID } from "../../../../utils/driveConstants";
import type { FolderScanSummary } from "../../../../utils/chapters/folderScan";
import {
  buildChapterScopeFolders,
  readStoredChapterFolderId,
  writeChapterScopeFolder,
} from "../../../../utils/chapters/folderScanScope";
import { useChapterFolderScan } from "../../useChapterFolderScan";
import { SETTINGS_GROUP_CLASS } from "../SettingsGroupHeader";
import {
  SKIP_ACTION_LABEL_KEYS,
  SKIP_ACTIONS,
  SKIP_CATEGORY_LABEL_KEYS,
  SKIP_CATEGORY_ORDER,
  SKIP_CATEGORY_STYLE,
} from "../../../../utils/skipSegments/types";
import type {
  SkipAction,
  SkipCategory,
} from "../../../../utils/skipSegments/types";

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

const SECTION_ID = "skip-segments-section";
const SECTION_PANEL_ID = "skip-segments-section-panel";
const SECTION_TOGGLE_TESTID = "skip-segments-section-toggle";
const SECTION_CHEVRON_TESTID = "skip-segments-section-chevron";
const SECTION_PANEL_TESTID = "skip-segments-section-panel";
const CATEGORY_GRID_TESTID = "skip-segments-category-grid";
const CATEGORY_GUIDE_TESTID = "skip-segments-category-guide";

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
 * 3 rows x 2 columns, indented to the LABEL edge of the child row above it
 * (pl-8 + 48px tile + 16px gap = pl-24), so the category names sit under the
 * "Skip these categories" text rather than under its icon — the same
 * relationship the shortcuts panel has between a group label and its commands.
 *
 * Two columns keep every category name readable instead of truncating in a
 * narrow third column. The dropdowns stay narrower than the shared
 * `OptionDropdown` default (`w-44`) — see `CATEGORY_DROPDOWN_TRIGGER_CLASS` —
 * and the grid's own max width is unchanged, so the panel's right edge does not
 * move.
 *
 * The watched-bar grid in another Settings section (the song card) still wears
 * `CATEGORY_GRID_BASE_CLASS`, which keeps its original 3-column template. Skip's
 * grid is therefore defined separately: only its column count differs, while max
 * width, gap, cell box and divider are shared. The indent stays Skip's own:
 * it is derived from THIS panel's 48px child tile, while a section whose rows
 * start at the page's `px-3` inset needs its own left padding (`pl-3`).
 */
export const CATEGORY_GRID_BASE_CLASS =
  "grid grid-cols-3 gap-x-0 max-w-[620px]";

export const CATEGORY_GRID_CLASS =
  "grid grid-cols-2 gap-x-0 max-w-[620px] pl-24";

/**
 * Vertical rail continuing the panel's tree guide through the category grid.
 * The grid's wrapper starts at the panel content's left edge; the parent child
 * tile above is indented `pl-8` (32px) and is 48px wide, so its centre sits
 * 32 + 24 = 56px in (`left-14`), independent of the panel's own border width.
 * 2px thick with the same hairline tokens as the panel rail.
 */
const CATEGORY_GUIDE_CLASS =
  "absolute top-0 bottom-0 left-14 border-l-2 border-gray-200 dark:border-[#2f3036]";

/** One cell: dot + name + control, with breathing room before the hairline. */
export const CATEGORY_CELL_CLASS =
  "flex items-center gap-2 min-w-0 py-1.5 pr-[18px]";

/**
 * Column hairline, drawn on the cell and dropped on the LAST column so the grid
 * cannot have a trailing rule. Same `#2f3036` dark token as the shortcut slot
 * divider (`ShortcutsSection.tsx`), which is the only hairline colour this
 * feature may use. The decision is index-based (`index % SKIP_GRID_COLUMNS`)
 * instead of a `:nth-child` variant so every class stays a literal Tailwind can
 * see.
 */
export const CATEGORY_DIVIDER_CLASS =
  "border-r border-gray-200 dark:border-[#2f3036] mr-[18px]";

/** Columns per row in the watched-bar grid; its divider rule keys off this. */
export const GRID_COLUMNS = 3;

/** Columns per row in the Skip category grid; its divider rule keys off this. */
const SKIP_GRID_COLUMNS = 2;

/** Folder scope rows and their test ids. */
const SCOPE_ROW_TESTID = "chapter-scope-row";
const SCOPE_SELECT_TESTID = "chapter-scope-select";
const SCOPE_SCAN_TESTID = "chapter-scope-scan";
const SCOPE_CANCEL_TESTID = "chapter-scope-cancel";
const SCOPE_PROGRESS_TESTID = "chapter-scope-progress";
const SCOPE_SUMMARY_TESTID = "chapter-scope-summary";

/**
 * The narrow dropdown used inside a child row's control slot.
 *
 * Same geometry reasoning as `CATEGORY_DROPDOWN_TRIGGER_CLASS`: the row already
 * spends 48px on a tile plus the label, so a `w-44` trigger would push the label
 * off. It keeps `OptionDropdown`'s identity (background, radius, hover, focus
 * ring) and changes width/padding only.
 */
const SCOPE_DROPDOWN_TRIGGER_CLASS =
  "flex items-center gap-2 bg-gray-100 dark:bg-[#1f2024] text-gray-900 dark:text-white text-xs font-medium rounded-lg pl-3 pr-2 py-1.5 hover:bg-gray-200 dark:hover:bg-[#2a2b2f] transition-all duration-200 w-[180px] justify-between focus:outline-none focus:ring-2 focus:ring-brand-primary/40 group";

const SCOPE_DROPDOWN_MENU_CLASS =
  "absolute right-0 top-full mt-1 w-[220px] bg-white dark:bg-[#2a2b2f] rounded-lg shadow-xl p-1 z-50 flex flex-col transform origin-top-right transition-all animate-in fade-in zoom-in-95 duration-200";

/**
 * The progress bar: a Track-sized rail with a brand fill, drawn with literal
 * Tailwind classes so the width can be a style percentage (a dynamic class would
 * be purged). `role="progressbar"` carries the ARIA value, so a screen reader
 * gets the numbers even though the visual is a bar.
 */
const PROGRESS_TRACK_CLASS =
  "h-1.5 w-full rounded-full bg-gray-200 dark:bg-[#2a2b2f] overflow-hidden";
const PROGRESS_FILL_CLASS =
  "h-full bg-brand-primary transition-all duration-200";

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

/**
 * The section row, copied from `ShortcutsSection`'s section toggle. `px-3` is
 * the page's one row inset; the vertical rhythm comes from the group's `gap-3`,
 * so the row carries no `pt`/`pb` of its own.
 */
const SECTION_ROW_CLASS = "flex items-center gap-4 px-3";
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

/**
 * Progress as a whole percent, clamped.
 *
 * `total` is 0 before the listing lands, and a 0/0 division would paint `NaN%`
 * — an invalid style value that leaves the bar at its previous width. A bar at 0
 * is the honest answer for "nothing listed yet".
 */
function progressPercent(progress: { done: number; total: number }): number {
  if (progress.total <= 0) return 0;
  const ratio = (progress.done / progress.total) * 100;
  return Math.max(0, Math.min(100, Math.round(ratio)));
}

/**
 * The one-line result of a finished scan.
 *
 * The four cache counts are only mentioned when non-zero: a folder that was
 * scanned before legitimately reports "12 already scanned", and padding that
 * with "0 new, 0 changed, 0 removed" would be noise on the common path. A failed
 * or cancelled pass always says so, because silence there would read as success.
 */
function summaryText(t: TFunction, summary: FolderScanSummary): string {
  if (summary.listFailed) return t("skip_segments.chapter_scan.list_failed");
  const parts: string[] = [];
  if (summary.reused > 0) {
    parts.push(
      t("skip_segments.chapter_scan.result_reused", { count: summary.reused }),
    );
  }
  if (summary.fetched > 0) {
    parts.push(
      t("skip_segments.chapter_scan.result_fetched", {
        count: summary.fetched,
      }),
    );
  }
  if (summary.changed > 0) {
    parts.push(
      t("skip_segments.chapter_scan.result_changed", {
        count: summary.changed,
      }),
    );
  }
  if (summary.removed > 0) {
    parts.push(
      t("skip_segments.chapter_scan.result_removed", {
        count: summary.removed,
      }),
    );
  }
  if (summary.failed > 0) {
    parts.push(
      t("skip_segments.chapter_scan.result_failed", { count: summary.failed }),
    );
  }
  if (summary.cancelled) parts.push(t("skip_segments.chapter_scan.cancelled"));
  // An empty folder reaches here with nothing to report: "0 files" is a real
  // answer and must not render as an empty line.
  if (parts.length === 0) return t("skip_segments.chapter_scan.result_empty");
  return parts.join(" · ");
}

/** Why a scan never produced a summary. */
function failureText(
  t: TFunction,
  reason: "no-account" | "no-token" | "unknown",
): string {
  if (reason === "no-account") {
    return t("skip_segments.chapter_scan.error_no_account");
  }
  if (reason === "no-token") {
    return t("skip_segments.chapter_scan.error_no_token");
  }
  return t("skip_segments.chapter_scan.error_unknown");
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
   * The folder candidates come from the SHIPPED stores rather than a new query:
   * `rootFolders` is what the user configured as their library, and
   * `currentFolderId/Name` is the folder they were last browsing. Both are
   * already hydrated, so opening Settings costs no Drive request.
   */
  const rootFolders = useDriveStore((state) => state.rootFolders);
  const isHydrated = useDriveStore((state) => state.isHydrated);
  const currentFolderId = useDriveStore((state) => state.currentFolderId);
  const currentFolderName = useDriveStore((state) => state.currentFolderName);

  const scopeFolders = buildChapterScopeFolders(
    rootFolders,
    currentFolderId === ROOT_FOLDER_ID
      ? null
      : { id: currentFolderId, name: currentFolderName },
  );

  /**
   * The selected folder, validated against the candidates of THIS render.
   *
   * The stored id is kept raw in state (not pre-validated against a list that is
   * empty on a cold start) and resolved here, so a stored choice survives the
   * first render after boot and disappears only when the folder genuinely is not
   * offered any more.
   */
  const activeAccountId = useActiveAccountId();
  const [scopeAccountId, setScopeAccountId] = useState(activeAccountId);
  const [storedScopeId, setStoredScopeId] = useState<string | null>(() =>
    readStoredChapterFolderId(activeAccountId),
  );
  if (scopeAccountId !== activeAccountId) {
    setScopeAccountId(activeAccountId);
    setStoredScopeId(readStoredChapterFolderId(activeAccountId));
  }
  const selectedFolderId =
    storedScopeId !== null &&
    scopeFolders.some((folder) => folder.id === storedScopeId)
      ? storedScopeId
      : null;

  const scan = useChapterFolderScan();

  const chooseFolder = (folderId: string): void => {
    setStoredScopeId(folderId);
    writeChapterScopeFolder(activeAccountId, folderId);
    // A new scope invalidates the previous folder's summary: it described a
    // DIFFERENT folder, and leaving it up would attribute its counts to the new
    // selection.
    scan.cancel();
  };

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
            <div className={CHILD_ROW_CLASS}>
              <span className={CHILD_TILE_CLASS}>
                <Tags aria-hidden="true" className={CHILD_ICON_CLASS} />
              </span>
              <p className={SECTION_CHILD_LABEL_CLASS}>
                {t("skip_segments.settings.categories")}
              </p>
            </div>

            <div className="relative">
              <div
                aria-hidden="true"
                data-testid={CATEGORY_GUIDE_TESTID}
                className={CATEGORY_GUIDE_CLASS}
              />
              <div
                data-testid={CATEGORY_GRID_TESTID}
                className={CATEGORY_GRID_CLASS}
              >
                {SKIP_CATEGORY_ORDER.map((category, index) => {
                  const label = categoryLabel(category);
                  const action = categoryActions[category];
                  const isLastColumn =
                    index % SKIP_GRID_COLUMNS === SKIP_GRID_COLUMNS - 1;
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

            {/* ---- Folder scope --------------------------------------------
                Chapters are read per FILE, so a folder setting needs a folder
                to act on. This row pair is the minimum: pick the folder, then
                press the button. Nothing here scans on its own — the whole
                feature is on-demand by design (see folderScan's header). */}
            <div
              data-testid={SCOPE_ROW_TESTID}
              className={`${CHILD_ROW_CLASS} justify-between gap-4`}
            >
              <span className="flex items-center gap-4 min-w-0">
                <span className={CHILD_TILE_CLASS}>
                  <FolderSearch
                    aria-hidden="true"
                    className={CHILD_ICON_CLASS}
                  />
                </span>
                <p className={SECTION_CHILD_LABEL_CLASS}>
                  {t("skip_segments.chapter_scan.folder")}
                </p>
              </span>

              <div className="shrink-0">
                <SkeletonTransition
                  loading={!isHydrated && scopeFolders.length === 0}
                  skeletonClassName="flex items-center justify-end"
                  data-testid="skip-scope-transition"
                  skeleton={
                    // The roots hydrate after boot, so an empty list at this
                    // moment is not proof that there is nothing to scan: showing
                    // "no folders" would be a claim the data has not earned yet.
                    // Bar matches the real dropdown trigger (w-[180px] h-7).
                    <div
                      aria-hidden="true"
                      className="flex items-center justify-end"
                    >
                      <Skeleton className="h-7 w-[180px] rounded-lg" />
                    </div>
                  }
                >
                  {scopeFolders.length === 0 ? (
                    <p className="text-sm text-gray-500 dark:text-gray-400 max-w-[220px] text-right">
                      {t("skip_segments.chapter_scan.no_folders")}
                    </p>
                  ) : (
                    <div data-testid={SCOPE_SELECT_TESTID}>
                      <OptionDropdown
                        ariaLabel={t("skip_segments.chapter_scan.folder")}
                        value={selectedFolderId ?? ""}
                        options={[
                          {
                            value: "",
                            label: t("skip_segments.chapter_scan.none"),
                          },
                          ...scopeFolders.map((folder) => ({
                            value: folder.id,
                            label: folder.name,
                          })),
                        ]}
                        triggerClassName={SCOPE_DROPDOWN_TRIGGER_CLASS}
                        menuClassName={SCOPE_DROPDOWN_MENU_CLASS}
                        onChange={chooseFolder}
                      />
                    </div>
                  )}
                </SkeletonTransition>
              </div>
            </div>

            {/* The scan row: button + progress + summary. All three live in ONE
                row so the panel gains a single line, matching the indent-only
                hierarchy this section already uses. */}
            <div
              className={`${CHILD_ROW_CLASS} justify-between gap-4 items-start`}
            >
              <span className="flex items-center gap-4 min-w-0">
                <span className={CHILD_TILE_CLASS}>
                  <ScanLine aria-hidden="true" className={CHILD_ICON_CLASS} />
                </span>
                <p className={SECTION_CHILD_LABEL_CLASS}>
                  {t("skip_segments.chapter_scan.scan_row")}
                </p>
              </span>

              <div className="flex flex-col items-end gap-2 shrink-0 max-w-[260px]">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-testid={SCOPE_SCAN_TESTID}
                    disabled={
                      selectedFolderId === null ||
                      scan.state.status === "scanning"
                    }
                    onClick={() => {
                      if (selectedFolderId === null) return;
                      scan.start(selectedFolderId);
                    }}
                    className={`${PRIMARY_BUTTON_CLASS} px-4 py-2 text-xs`}
                  >
                    {scan.state.status === "scanning"
                      ? t("skip_segments.chapter_scan.scanning")
                      : t("skip_segments.chapter_scan.scan")}
                  </button>
                  {scan.state.status === "scanning" ? (
                    <button
                      type="button"
                      data-testid={SCOPE_CANCEL_TESTID}
                      onClick={scan.cancel}
                      className={`${SECONDARY_BUTTON_CLASS} px-3 py-2 text-xs`}
                    >
                      {t("skip_segments.chapter_scan.cancel")}
                    </button>
                  ) : null}
                </div>

                {scan.state.status === "scanning" ? (
                  <div
                    data-testid={SCOPE_PROGRESS_TESTID}
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={scan.state.progress.total}
                    aria-valuenow={scan.state.progress.done}
                    aria-label={t("skip_segments.chapter_scan.progress")}
                    className="w-full flex flex-col gap-1"
                  >
                    <div className={PROGRESS_TRACK_CLASS}>
                      <div
                        className={PROGRESS_FILL_CLASS}
                        style={{
                          width: `${String(progressPercent(scan.state.progress))}%`,
                        }}
                      />
                    </div>
                    <p className="text-xs text-gray-500 dark:text-gray-400 tabular-nums">
                      {t("skip_segments.chapter_scan.progress_count", {
                        count: scan.state.progress.done,
                        total: scan.state.progress.total,
                      })}
                    </p>
                  </div>
                ) : null}

                {scan.state.status === "done" ? (
                  <p
                    data-testid={SCOPE_SUMMARY_TESTID}
                    className="text-xs text-gray-500 dark:text-gray-400"
                  >
                    {summaryText(t, scan.state.summary)}
                  </p>
                ) : null}

                {scan.state.status === "failed" ? (
                  <p
                    data-testid={SCOPE_SUMMARY_TESTID}
                    className="text-xs text-amber-600 dark:text-amber-400"
                  >
                    {failureText(t, scan.state.reason)}
                  </p>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
