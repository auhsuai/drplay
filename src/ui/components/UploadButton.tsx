import { useCallback, useRef, useState } from "react";
import { ChevronDown, Upload } from "lucide-react";
import { useTranslation } from "react-i18next";
import { open } from "@tauri-apps/plugin-dialog";

import { useUploadCounts } from "../../hooks/useUploadCounts";
import { useDriveStore } from "../../store/driveStore";
import { captureError } from "../../utils/errorLog";
import { showErrorToast, showInfoToast } from "../../utils/simpleToast";
import {
  UPLOAD_DIALOG_FILTERS,
  toUploadFileInputs,
} from "../../utils/uploadPicker";
import { enqueueUploads } from "../../utils/uploadQueue";
import { requestUploadPanel } from "../../utils/uploadPanelRequest";
import { uploadErrorKey } from "../../utils/uploadErrors";
import { startFolderUpload } from "../../utils/uploadFolderBatch";
import {
  folderUploadErrorKey,
  folderUploadMessage,
} from "../../utils/uploadFolderFeedback";
import { UploadMenu } from "./upload/UploadMenu";

/**
 * Header action next to "New Folder" (P7/P9): a split button.
 *
 *   ┌──────────────┬────┐
 *   │  [⬆ upload]  │ ▾  │
 *   └──────────────┴────┘
 *      button A      B
 *
 * - A opens the picker (one click, exactly what the old single button did) and
 *   carries the always-on badge.
 * - B opens a menu with the two upload actions (files, folder) and the progress
 *   row. It is a SEPARATE `<button>` with its own 28x32 hit target, not a
 *   branch inside A that reads the click coordinates: a coordinate branch is
 *   neither keyboard reachable nor two targets for a screen reader.
 *
 * Geometry: A stays the 32x32 New Folder height (`w-8 h-8` + a 16px icon), B is
 * 28x32 — above the WCAG 2.2 SC 2.5.8 floor of 24x24 while keeping the pill
 * compact. A thin border-left is the divider; each half keeps its own rounded
 * corner so the pair reads as one pill.
 *
 * The dialog is `multiple: true, directory: false` and filtered to the
 * extensions the library can play. The folder is read from the store AT CLICK
 * TIME, not from a prop (the toolbar is memoised). Every picked path is probed
 * on disk first (see `uploadPicker`): a file that cannot be read is skipped with
 * a toast instead of becoming a failed row.
 *
 * The badge counts active + failed jobs. It is a NUMBER (never colour-only) with
 * `aria-hidden`, and the accessible name of A says the same thing in words. The
 * counts come from `useUploadCounts`, not `useUploads`: the latter re-renders on
 * every byte tick and this component is in the listing's render path.
 */
export function UploadButton() {
  const { t } = useTranslation();
  const [isPicking, setIsPicking] = useState(false);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const { activeCount, failedCount } = useUploadCounts();

  const busyCount = activeCount + failedCount;
  // "Upload files" while idle, "Upload files — 2 uploading, 1 failed" while
  // busy: the badge is decorative, the name is the announcement.
  const pickerLabel =
    busyCount > 0
      ? t("upload.button_busy", { active: activeCount, failed: failedCount })
      : t("upload.add_files");
  // Red only when nothing is moving any more and the remains are failures.
  const failedOnly = activeCount === 0 && failedCount > 0;

  const handleClick = useCallback(async (): Promise<void> => {
    // One native dialog at a time: a second click while it is open would open a
    // second one on Windows and enqueue the batch twice.
    if (isPicking) return;
    setIsPicking(true);
    try {
      const picked = await open({
        multiple: true,
        directory: false,
        filters: [...UPLOAD_DIALOG_FILTERS],
      });
      const paths = typeof picked === "string" ? [picked] : (picked ?? []);
      if (paths.length === 0) return;

      const { files, rejection } = await toUploadFileInputs(paths);
      if (rejection) {
        showErrorToast(t(uploadErrorKey(rejection.code)));
      }
      if (files.length === 0) return;
      enqueueUploads(files, useDriveStore.getState().currentFolderId);
    } catch (err: unknown) {
      void captureError({
        level: "error",
        source: "UploadButton",
        message: `upload-picker-failed:${err instanceof Error || err instanceof DOMException ? err.name : "unknown"}`,
      });
      showErrorToast(t(uploadErrorKey("unknown")));
    } finally {
      setIsPicking(false);
    }
  }, [isPicking, t]);

  /**
   * Folder upload (P12c1): one native directory dialog, then the batch is
   * prepared and queued by `startFolderUpload` (scan -> plan -> Drive folders ->
   * enqueue). The same `isPicking` flag guards it: two native dialogs at once on
   * Windows is a second dialog, and two folder batches would race the busy guard
   * inside `startFolderUpload` for no reason.
   */
  const handlePickFolder = useCallback(async (): Promise<void> => {
    if (isPicking) return;
    setIsPicking(true);
    try {
      const picked = await open({ directory: true, multiple: false });
      // `open` answers with a string for a single pick, or null on cancel.
      const path = typeof picked === "string" ? picked : picked?.[0];
      if (!path) return;
      const outcome = await startFolderUpload(
        path,
        useDriveStore.getState().currentFolderId,
      );
      // Info, not success: an empty/partial folder is a truthful answer, not an
      // achievement, and a folder of 200 files is not "done" - it is queued.
      showInfoToast(folderUploadMessage(outcome, t));
    } catch (err: unknown) {
      void captureError({
        level: "error",
        source: "UploadButton",
        message: `upload-folder-failed:${err instanceof Error || err instanceof DOMException ? err.name : "unknown"}`,
      });
      showErrorToast(t(folderUploadErrorKey(err)));
    } finally {
      setIsPicking(false);
    }
  }, [isPicking, t]);

  return (
    <div className="relative flex items-stretch">
      <button
        type="button"
        data-testid="upload-button"
        onClick={() => {
          void handleClick();
        }}
        disabled={isPicking}
        // A stays icon-only: the accessible name and the hover tooltip are the
        // two ways to learn what it does, and a second visible label next to
        // New Folder would read as a competing primary action.
        aria-label={pickerLabel}
        title={pickerLabel}
        className="relative flex items-center justify-center w-8 h-8 text-white bg-brand-primary hover:bg-brand-hover rounded-l-lg transition-colors shadow-sm active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <Upload className="w-4 h-4" aria-hidden="true" />
        {busyCount > 0 && (
          <span
            data-testid="upload-badge"
            aria-hidden="true"
            // ring-* separates the badge from the pill it sits on (same brand
            // fill): without it the number floats on its own colour.
            className={`absolute -top-1 -right-1 rounded-full text-white text-[10px] leading-none font-semibold px-1.5 py-1 pointer-events-none ring-2 ring-white dark:ring-[#121212] ${
              failedOnly ? "bg-red-600" : "bg-brand-primary"
            }`}
          >
            {busyCount}
          </span>
        )}
      </button>
      <button
        type="button"
        ref={menuTriggerRef}
        data-testid="upload-menu-trigger"
        onClick={() => {
          setIsMenuOpen((wasOpen) => !wasOpen);
        }}
        aria-label={t("upload.menu_open")}
        title={t("upload.menu_open")}
        aria-haspopup="menu"
        aria-expanded={isMenuOpen}
        className="flex items-center justify-center w-7 h-8 border-l border-white/25 text-white bg-brand-primary hover:bg-brand-hover rounded-r-lg transition-colors shadow-sm active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
      >
        <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
      {isMenuOpen && (
        <UploadMenu
          triggerRef={menuTriggerRef}
          hasJobs={busyCount > 0}
          activeCount={activeCount}
          failedCount={failedCount}
          onPickFiles={() => {
            void handleClick();
          }}
          onPickFolder={() => {
            void handlePickFolder();
          }}
          onOpenProgress={requestUploadPanel}
          onClose={() => {
            setIsMenuOpen(false);
          }}
        />
      )}
    </div>
  );
}
