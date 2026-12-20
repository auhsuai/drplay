import type { DriveFileItem } from "../driveTypes";
import type { DownloadErrorKind, DriveFileMetadata } from "../fileDownload";

// Folder download (Step 2): walk a Drive folder tree and download every
// file in it with the Step 1 Rust streamer, preserving the tree structure
// on disk. Drive has NO folder-download endpoint and no server-side ZIP,
// so the scan below is the whole "folder" half: it turns a folder id into a
// flat list of files that each remember their relative directory.
//
// Safety caps mirror collectFolderTracks (1000 files / 1000 folders): one
// Drive listing costs quota per folder, and one download job must stay
// bounded. Hitting a cap stops the walk and reports `truncated` so the
// confirm dialog can tell the user the folder was NOT fully scanned.

export const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";

/** Google Docs/Sheets/Slides (+ Drawing/Form): no binary to fetch with
 * `alt=media`, and Step 2 deliberately does NOT export them — they are
 * skipped and listed in the final report instead of producing junk files. */
export const NATIVE_DOC_MIMES = new Set([
  "application/vnd.google-apps.document",
  "application/vnd.google-apps.spreadsheet",
  "application/vnd.google-apps.presentation",
  "application/vnd.google-apps.drawing",
  "application/vnd.google-apps.form",
]);

export const MAX_FOLDER_DOWNLOAD_FILES = 1000;
export const MAX_FOLDER_DOWNLOAD_FOLDERS = 1000;
/** ~4 parallel files: enough to saturate a home link without tripling the
 * Drive quota burn or the number of half-written `.part` files. */
export const FOLDER_DOWNLOAD_CONCURRENCY = 4;

export type FolderDownloadSkipReason =
  | "native_doc"
  | "no_download_permission"
  | "shortcut_unresolved"
  | "shortcut_cycle";

export interface FolderDownloadSkippedItem {
  /** Display name on Drive (shortcut name for a shortcut). */
  name: string;
  /** Path inside the downloaded folder, e.g. `Sub/Doc.gdoc`. */
  relativePath: string;
  reason: FolderDownloadSkipReason;
}

export interface FolderDownloadFileInput {
  id: string;
  name: string;
  mimeType: string;
  size?: number | undefined;
  md5Checksum?: string | undefined;
  /** Drive resourceKey when the source row carried one (link-shared files). */
  resourceKey?: string | undefined;
  /** Raw Drive folder segments from the root, e.g. `["Sub", "Deep"]`. */
  relativeDir: string[];
  /** Telegram source target (present only for Telegram selections). */
  telegram?: { peerId: string; messageId: number } | undefined;
}

/** One downloadable file, with its final on-disk name already decided:
 * every path segment is sanitized and names are de-duplicated per
 * directory (Drive allows several files with the same name in one folder;
 * the local filesystem does not). */
export interface FolderDownloadFile extends FolderDownloadFileInput {
  /** Sanitized file name, unique inside its directory. */
  destName: string;
  /** Sanitized relative path incl. the file name, e.g. `["Sub", "a (1).mp3"]`. */
  destRelativePath: string[];
}

export interface FolderDownloadScan {
  rootName: string;
  files: FolderDownloadFile[];
  skipped: FolderDownloadSkippedItem[];
  /** True when a safety cap stopped the walk early: the file list is
   * incomplete and the dialog must say so. */
  truncated: boolean;
  totalBytes: number;
  totalFiles: number;
}

export interface ScanFolderTreeOptions {
  /** When true, only playable media files are collected; everything else
   * is silently excluded (a filter choice, not a skip to report). */
  mediaOnly?: boolean;
  maxFiles?: number;
  maxFolders?: number;
  signal?: AbortSignal;
  /** Injectable for tests: defaults list real Drive children. */
  listEntries?: (
    token: string,
    folderId: string,
    signal?: AbortSignal,
  ) => Promise<DriveFileItem[]>;
  /** Injectable for tests: defaults to a real files.get. */
  fetchTarget?: (
    token: string,
    fileId: string,
    signal?: AbortSignal,
  ) => Promise<DriveFileItem>;
}

export interface FolderFileProgressInput {
  downloaded: number;
  total?: number | undefined;
  done: boolean;
}

export interface FolderProgress {
  completed: number;
  total: number;
  downloadedBytes: number;
  /** Sum of KNOWN totals only; undefined totals contribute 0. */
  totalBytes: number;
  percent?: number | undefined;
}

/** One file to download, with its root already decided: `[]` for a loose
 * selected file (straight into the download dir), `[folderName]` for a
 * file inside a selected folder. `file.destRelativePath` is relative to
 * that root. */
export interface PlannedBulkFile {
  file: FolderDownloadFile;
  rootSegments: string[];
}

/** A selected loose file that cannot be downloaded at all (gone from
 * Drive). It counts as a failed file in the final summary — it is never
 * silently dropped. */
export interface BulkDownloadUnavailableItem {
  name: string;
  kind: DownloadErrorKind;
}

export interface BulkDownloadPlan {
  files: PlannedBulkFile[];
  skipped: FolderDownloadSkippedItem[];
  unavailable: BulkDownloadUnavailableItem[];
  /** Sanitized, de-duplicated root folder names, in selection order —
   * created even when every file inside was skipped, so the user still
   * sees the (empty) folder. */
  roots: string[];
  truncated: boolean;
  totalBytes: number;
  totalFiles: number;
}

export interface ExpandSelectionOptions {
  signal?: AbortSignal;
  /** Injectable for tests: defaults to the real `scanFolderTree`. */
  scanFolder?: (
    token: string,
    folderId: string,
    folderName: string,
    options?: ScanFolderTreeOptions,
  ) => Promise<FolderDownloadScan>;
  /** Injectable for tests: defaults to the real best-effort metadata read. */
  fetchMetadata?: (
    fileId: string,
    signal?: AbortSignal,
    resourceKey?: string,
  ) => Promise<{ metadata: DriveFileMetadata; fileGone: boolean }>;
}
