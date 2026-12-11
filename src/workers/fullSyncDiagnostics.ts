import { logWorkerError } from "./workerError";
import type { PageStats } from "./fullSyncCommit";

export const LOG_MODULE_FILES = "proSync/full-sync/files";

// One aggregate line per condition per page — never one line per file. Logging
// happens after the page committed: the sink writes to the errorLogs table,
// which is outside the page transaction's store scope.
export function logPageDiagnostics(stats: PageStats): void {
  if (stats.missingIdCount > 0) {
    logWorkerError(
      LOG_MODULE_FILES,
      {
        kind: "skip",
        skippedCount: stats.missingIdCount,
        total: stats.totalCount,
      },
      new Error(`${String(stats.missingIdCount)} file(s) skipped: missing id`),
      "warn",
    );
  }
  // Not a failure: the ids are stamped (not checkpointed) so the sweep below
  // never deletes one of these rows.
  if (stats.unclassifiableCount > 0) {
    logWorkerError(
      LOG_MODULE_FILES,
      {
        kind: "unclassifiable",
        count: stats.unclassifiableCount,
        total: stats.totalCount,
      },
      new Error(
        `${String(stats.unclassifiableCount)} file(s) skipped: unusable name/mimeType`,
      ),
      "warn",
    );
  }
  // Telemetry only: a parentless row is an intentional skip (it stays out of
  // db.files and therefore out of search), never a page failure. The next pass
  // re-lists with parents, so this self-heals.
  if (stats.skippedParentlessCount > 0) {
    logWorkerError(
      LOG_MODULE_FILES,
      {
        kind: "parentless-skip",
        skippedParentlessCount: stats.skippedParentlessCount,
        total: stats.upsertRowCount,
      },
      new Error(
        `${String(stats.skippedParentlessCount)} file(s) skipped: no provable parent (not indexed)`,
      ),
      "warn",
    );
  }
}
