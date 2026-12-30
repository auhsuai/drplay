import type { TFunction } from "i18next";

import type { DriveToTelegramFolderSummary } from "./driveToTelegramFolder";
import {
  showErrorToast,
  showInfoToast,
  showSuccessToast,
} from "./simpleToast";

/** One toast for a folder copy run: clear empty-folder notice, or a
 *  queued/skipped/failed summary (truncation appended so it is never lost). */
export function showDriveToTelegramFolderCopySummary(
  t: TFunction,
  summary: DriveToTelegramFolderSummary,
): void {
  if (summary.empty) {
    showErrorToast(t("drive_to_telegram.folder_empty"));
    return;
  }
  const truncated = summary.truncated
    ? ` ${t("drive_to_telegram.folder_truncated")}`
    : "";
  const message = `${t("drive_to_telegram.folder_summary", {
    queued: summary.queued,
    skipped: summary.skipped,
    failed: summary.failed,
  })}${truncated}`;
  if (summary.failed > 0) {
    showErrorToast(message);
    return;
  }
  if (summary.queued > 0 && summary.skipped === 0 && !summary.truncated) {
    showSuccessToast(message);
    return;
  }
  showInfoToast(message);
}
