import { FolderSearch, ScanLine } from "lucide-react";
import type { TFunction } from "i18next";
import { OptionDropdown } from "../../../components/OptionDropdown";
import { Skeleton } from "../../../components/Skeleton";
import { SkeletonTransition } from "../../../components/SkeletonTransition";
import {
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "../../../components/folderDialogButtonStyles";
import type { ChapterFolderScan } from "../../useChapterFolderScan";
import type { ChapterScopeFolder } from "../../../../utils/chapters/folderScanScope";
import {
  CHILD_ICON_CLASS,
  CHILD_ROW_CLASS,
  CHILD_TILE_CLASS,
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
  SECTION_CHILD_LABEL_CLASS,
} from "./constants";
import { failureText, progressPercent, summaryText } from "./model";

interface ChapterScopeRowsProps {
  t: TFunction;
  isHydrated: boolean;
  scopeFolders: ChapterScopeFolder[];
  selectedFolderId: string | null;
  chooseFolder: (folderId: string) => void;
  scan: ChapterFolderScan;
}

export function ChapterScopeRows({
  t,
  isHydrated,
  scopeFolders,
  selectedFolderId,
  chooseFolder,
  scan,
}: ChapterScopeRowsProps): React.JSX.Element {
  return (
    <>
            {/* ---- Folder scope --------------------------------------------
                Chapters are read per FILE, so a folder setting needs a folder
                to act on. This row pair is the minimum: pick the folder, then
                press the button. Nothing here scans on its own ΓÇö the whole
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
    </>
  );
}
