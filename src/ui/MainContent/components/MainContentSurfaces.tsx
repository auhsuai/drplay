import type { TFunction } from "i18next";

import type { BulkFileState } from "../../../hooks/useBulkDownload";
import type {
  BulkDownloadPlan,
  FolderProgress,
} from "../../../utils/folderDownload";
import { DownloadFab } from "./DownloadFab";
import { DownloadPanel } from "./DownloadPanel";
import { UploadSurfaces } from "./upload/UploadSurfaces";

/**
 * The floating surfaces that live in `MainContent`'s non-scrolling column:
 * download bubble, upload bubble + panel, download panel.
 *
 * Presentation only — every piece of job state (`isDownloadPanelOpen`,
 * `panelSelected`, the `useBulkDownload` job, the selected-file set) still
 * lives in `MainContent` and arrives here as props/handlers.
 */
interface MainContentSurfacesProps {
  isDownloadPanelOpen: boolean;
  setIsDownloadPanelOpen: (open: boolean) => void;
  isBulkDownloading: boolean;
  bulkProgress: FolderProgress;
  panelSelected: ReadonlySet<number>;
  setPanelSelected: (next: ReadonlySet<number>) => void;
  previewPlan: BulkDownloadPlan | null;
  isPreviewing: boolean;
  previewError: string | null;
  bulkFileStates: BulkFileState[];
  closeDownloadPanel: () => void;
  handlePanelDownload: () => void;
  cancelBulkDownload: () => Promise<void>;
  cancelBulkFile: (index: number) => Promise<void>;
  /** Shared-root capability gate for the upload bubble/panel surfaces. */
  canUpload: boolean;
  t: TFunction;
}

export function MainContentSurfaces({
  isDownloadPanelOpen,
  setIsDownloadPanelOpen,
  isBulkDownloading,
  bulkProgress,
  panelSelected,
  setPanelSelected,
  previewPlan,
  isPreviewing,
  previewError,
  bulkFileStates,
  closeDownloadPanel,
  handlePanelDownload,
  cancelBulkDownload,
  cancelBulkFile,
  canUpload,
  t,
}: MainContentSurfacesProps) {
  return (
    // `contents` so this group owns no box: the `absolute` children anchor
    // to `content-column` above, not to the scroller. It exists to keep the
    // four surfaces in one place that can be asserted to be outside the
    // scroll container.
    <div data-testid="floating-surfaces" className="contents">
      {/* Floating download bubble: only while a bulk job runs (hidden
          otherwise). Dragging is clamped to the content column — the area
          inside the sidebar's inner edge - and the panel below is where the
          job is watched/cancelled per file. */}
      <DownloadFab
        visible={isBulkDownloading && !isDownloadPanelOpen}
        onClick={() => {
          setIsDownloadPanelOpen(true);
        }}
        badge={`${String(bulkProgress.completed)}/${String(bulkProgress.total)}`}
        label={t("menu.download_panel_title")}
      />

      {/* Upload bubble + panel. Mounted here (not in App) for the same reason
          the download pair is: the panel is positioned inside the content
          area, and it must outlive a folder change — the surfaces read the
          queue, not the listing. `t` is threaded through so the panel renders
          with the same instance the rest of this tree uses. */}
      <UploadSurfaces t={t} canUpload={canUpload} />

      <DownloadPanel
        open={isDownloadPanelOpen}
        onClose={closeDownloadPanel}
        isDownloading={isBulkDownloading}
        previewPlan={previewPlan}
        isPreviewing={isPreviewing}
        previewError={previewError}
        fileStates={bulkFileStates}
        selectedIndices={panelSelected}
        onToggleFile={(index) => {
          setPanelSelected(
            new Set(
              panelSelected.has(index)
                ? [...panelSelected].filter((i) => i !== index)
                : [...panelSelected, index],
            ),
          );
        }}
        onToggleFolder={(fileIndices) => {
          const allTicked = fileIndices.every((i) => panelSelected.has(i));
          setPanelSelected(
            new Set(
              allTicked
                ? [...panelSelected].filter((i) => !fileIndices.includes(i))
                : [...panelSelected, ...fileIndices],
            ),
          );
        }}
        onSelectAll={() => {
          const plan = previewPlan;
          if (plan) {
            setPanelSelected(new Set(plan.files.map((_, index) => index)));
          }
        }}
        onSelectNone={() => {
          setPanelSelected(new Set());
        }}
        onDownloadSelected={handlePanelDownload}
        onCancelJob={() => {
          void cancelBulkDownload();
        }}
        onCancelFile={(index) => {
          void cancelBulkFile(index);
        }}
        t={t}
      />
    </div>
  );
}
