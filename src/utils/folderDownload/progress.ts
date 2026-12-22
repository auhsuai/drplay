import type { DownloadErrorKind } from "../fileDownload";
import type { FolderFileProgressInput, FolderProgress } from "./types";

/** Aggregate per-file progress into the folder-level bar. `percent` is
 * undefined while no file has reported a total yet (never a fake 0%). */
export function computeFolderProgress(
  states: FolderFileProgressInput[],
): FolderProgress {
  let completed = 0;
  let downloadedBytes = 0;
  let totalBytes = 0;
  for (const s of states) {
    if (s.done) completed++;
    downloadedBytes += s.downloaded;
    totalBytes += s.total ?? 0;
  }
  return {
    completed,
    total: states.length,
    downloadedBytes,
    totalBytes,
    percent:
      totalBytes > 0
        ? Math.min(100, Math.floor((downloadedBytes * 100) / totalBytes))
        : undefined,
  };
}

/**
 * Whether one file's failure kind must stop the WHOLE folder job instead
 * of being recorded as a per-file failure and skipped: an unrefreshable
 * sign-in, a destination that cannot be written, or a full disk. Every
 * other kind (network, timeout, rate limit, not found, checksum, size…)
 * fails only that file — the queue keeps going and the summary lists it
 * for retry.
 */
export function isFolderDownloadFatalKind(kind: DownloadErrorKind): boolean {
  return (
    kind === "unauthorized" ||
    kind === "no_space" ||
    kind === "destination" ||
    kind === "save"
  );
}
