import { useState } from "react";
import {
  ChevronDown,
  FolderSearch,
  ScanLine,
  SkipForward,
  Tags,
} from "lucide-react";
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
import {
  buildChapterScopeFolders,
  readStoredChapterFolderId,
  writeChapterScopeFolder,
} from "../../../../utils/chapters/folderScanScope";
import { useChapterFolderScan } from "../../useChapterFolderScan";
import { SETTINGS_GROUP_CLASS } from "../SettingsGroupHeader";
import {
  SKIP_ACTIONS,
  SKIP_CATEGORY_ORDER,
  SKIP_CATEGORY_STYLE,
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


import {
  CATEGORY_CELL_CLASS,
  CATEGORY_DIVIDER_CLASS,
  CATEGORY_DROPDOWN_MENU_CLASS,
  CATEGORY_DROPDOWN_TRIGGER_CLASS,
  CATEGORY_GUIDE_CLASS,
  CATEGORY_GUIDE_TESTID,
  CATEGORY_GRID_CLASS,
  CATEGORY_GRID_TESTID,
  CHILD_ICON_CLASS,
  CHILD_ROW_CLASS,
  CHILD_TILE_CLASS,
  DOT_CLASS,
  PROGRESS_FILL_CLASS,
  PROGRESS_TRACK_CLASS,
  SCOPE_CANCEL_TESTID,
  SCOPE_DROPDOWN_MENU_CLASS,
  SCOPE_DROPDOWN_TRIGGER_CLASS,
  SCOPE_PROGRESS_TESTID,
  SCOPE_ROW_TESTID,
  SCOPE_SCAN_TESTID,
  SCOPE_SELECT_TESTID,
  SCOPE_SUMMARY_TESTID,
  SECTION_CHEVRON_CLASS,
  SECTION_CHEVRON_TESTID,
  SECTION_CHILD_LABEL_CLASS,
  SECTION_ID,
  SECTION_LABEL_CLASS,
  SECTION_PANEL_ID,
  SECTION_PANEL_TESTID,
  SECTION_ROW_CLASS,
  SECTION_TILE_CLASS,
  SECTION_TOGGLE_TESTID,
  SKIP_GRID_COLUMNS,
} from "./constants";
export {
  CATEGORY_CELL_CLASS,
  CATEGORY_DIVIDER_CLASS,
  CATEGORY_GRID_BASE_CLASS,
  CATEGORY_GRID_CLASS,
  GRID_COLUMNS,
} from "./constants";

import {
  actionLabel,
  categoryActionAriaLabel,
  categoryActionTestId,
  categoryLabel,
  categoryNameTestId,
  categoryTestId,
  failureText,
  isSkipAction,
  progressPercent,
  summaryText,
} from "./model";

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
