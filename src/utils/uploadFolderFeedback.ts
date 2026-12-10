import type { TFunction } from "i18next";

import { UPLOAD_ERROR_CODES } from "./uploadJobTypes";
import { uploadErrorKey, type UploadErrorKey } from "./uploadErrors";
import type { FolderUploadOutcome } from "./uploadFolderBatch";

// One sentence per folder upload, shared by the two entry points (P12c1).
//
// `simpleToast` shows exactly ONE toast: a second `showToast` replaces the first
// immediately. Showing "added 12 files" and then "skipped 3 unsupported items"
// would therefore be seen as only the second sentence, so the three facts of an
// outcome are joined into one line instead of queued as three toasts.
//
// The failure side is a mapping, not prose: an engine slug (`UPLOAD_ERROR_CODES`)
// keeps its existing sentence, while the folder-level failures - scan, folder
// create, a second upload refused because one is still running - share
// `upload.folder_scan_failed`, the only folder-level sentence the UI has. They
// are deliberately NOT added to `UPLOAD_ERROR_CODES`: that list mirrors the Rust
// `UploadError` enum, and these codes never come from the engine.

/** Key for "this folder could not be read/prepared". */
export const FOLDER_SCAN_FAILED_KEY = "upload.folder_scan_failed" as const;

/** Code string of the busy refusal (kept next to its only reader). */
const FOLDER_BUSY_CODE = "folder_upload_busy";

/**
 * The single toast line for a finished attempt.
 *
 * - nothing enqueued -> "no files in that folder" (plus the skip counts, which
 *   explain WHY: a folder of `.txt` files is empty for this app);
 * - otherwise -> "added N files", with the skip/truncation notes appended.
 */
export function folderUploadMessage(
  outcome: FolderUploadOutcome,
  t: TFunction,
): string {
  const parts: string[] = [
    outcome.enqueued > 0
      ? t("upload.folder_queued", { count: outcome.enqueued })
      : t("upload.folder_empty"),
  ];
  // Rust's skipped entries and the plan's skipped files are two different
  // reasons for the same user-facing fact ("not uploaded"), so one count.
  const skipped = outcome.skippedFiles + outcome.skippedEntries;
  if (skipped > 0) parts.push(t("upload.folder_skipped", { count: skipped }));
  if (outcome.truncated) parts.push(t("upload.folder_truncated"));
  return parts.join(" · ");
}

/**
 * The locale key for a failed folder upload.
 *
 * Never throws and never returns an empty string: an unknown shape (a Tauri
 * rejection, a DOM exception) reads as "that folder couldn't be read", which is
 * the truthful common case. A `folder_upload_busy` refusal is the ONE key that
 * is not an answer about the folder, but it has no sentence of its own: the run
 * holding the flag is already showing its outcome, and inventing copy for a
 * double-click is worse than reusing the nearest true line.
 */
export function folderUploadErrorKey(
  err: unknown,
): UploadErrorKey | typeof FOLDER_SCAN_FAILED_KEY {
  const code = errorCodeOf(err);
  if (code !== "" && code !== FOLDER_BUSY_CODE) {
    if ((UPLOAD_ERROR_CODES as readonly string[]).includes(code)) {
      return uploadErrorKey(code);
    }
  }
  return FOLDER_SCAN_FAILED_KEY;
}

/** The `code` of a thrown value, or `""`. Structural on purpose: the caller may
 *  receive a `FolderUploadError`, an engine error, or something else entirely. */
function errorCodeOf(err: unknown): string {
  if (typeof err !== "object" || err === null) return "";
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : "";
}
