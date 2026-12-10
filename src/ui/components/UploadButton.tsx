import { useCallback, useState } from "react";
import { Upload } from "lucide-react";
import { useTranslation } from "react-i18next";
import { open } from "@tauri-apps/plugin-dialog";

import { useDriveStore } from "../../store/driveStore";
import { captureError } from "../../utils/errorLog";
import { showErrorToast } from "../../utils/simpleToast";
import {
  UPLOAD_DIALOG_FILTERS,
  toUploadFileInputs,
} from "../../utils/uploadPicker";
import { enqueueUploads } from "../../utils/uploadQueue";
import { uploadErrorKey } from "../../utils/uploadErrors";

/**
 * Header action next to "New Folder" (P7): pick files, probe them, queue them
 * into the folder that is open.
 *
 * - The styling is the "New Folder" button's own geometry (same primary fill,
 *   same rounded-lg, same active:scale-95, and `p-2` + a 16px icon = the exact
 *   32px height New Folder gets from `py-1.5` + `text-sm`), but it carries NO
 *   visible label: two labelled primary buttons side by side in one toolbar
 *   read as two competing actions. The name is still announced through
 *   `aria-label` and shown on hover through `title`.
 * - The dialog is `multiple: true, directory: false` and filtered to the
 *   extensions the library itself can play, so the picker cannot offer a file
 *   the app would then refuse to show.
 * - The folder is read from the store AT CLICK TIME, not from a prop: the
 *   toolbar is memoised and a prop could describe the folder the user was in
 *   when the button was rendered. The drop zone reads the same field at drop
 *   time for the same reason.
 * - Every picked path is probed on disk first (see `uploadPicker`): a file that
 *   cannot be read is skipped with a toast instead of becoming a failed row.
 */
export function UploadButton() {
  const { t } = useTranslation();
  const [isPicking, setIsPicking] = useState(false);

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

  return (
    <button
      type="button"
      onClick={() => {
        void handleClick();
      }}
      disabled={isPicking}
      // Icon-only: the visible label is gone, so the accessible name and the
      // hover tooltip are the only two ways to learn what this button does.
      aria-label={t("upload.add_files")}
      title={t("upload.add_files")}
      className="flex items-center justify-center p-2 text-white bg-brand-primary hover:bg-brand-hover rounded-lg transition-colors shadow-sm active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
    >
      <Upload className="w-4 h-4" aria-hidden="true" />
    </button>
  );
}
