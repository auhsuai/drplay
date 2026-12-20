import type { DownloadErrorKind } from "../../utils/fileDownload";
import type { PlannedBulkFile } from "../../utils/folderDownload";

export type BulkFileStatus =
  | "queued"
  | "downloading"
  | "verifying"
  | "done"
  | "failed"
  | "cancelled";

export interface BulkFileState {
  planned: PlannedBulkFile;
  status: BulkFileStatus;
  downloaded: number;
  total?: number | undefined;
  percent?: number | undefined;
  speedBytesPerSec?: number | undefined;
  /** Localised reason, only for `failed`. */
  errorMessage?: string | undefined;
}

export interface BulkFailedItem {
  /** Display path, e.g. `Album/Sub/song (1).mp3` or `loose.pdf`. */
  name: string;
  reason: string;
}

export interface BulkDownloadSummary {
  completed: number;
  total: number;
  failed: BulkFailedItem[];
  skipped: number;
  cancelled: boolean;
  /** Set when a system failure stopped the whole job. */
  fatalKind?: DownloadErrorKind | undefined;
}

/** Which icon the DownloadToast shows for `bulkMessage`: progress and
 * cancelled lines are neutral ("info"), a finished job with failures or
 * a fatal kind (incl. no_space) is an error, a clean finish is success. */
export type BulkMessageKind = "success" | "error" | "info";
