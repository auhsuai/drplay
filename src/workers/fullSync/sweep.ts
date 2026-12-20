import { db } from "../../db/db";
import { isPlayableMediaFile } from "../../utils/mediaKind";
import { FOLDER_MIME } from "../../utils/driveApi";
import { logWorkerError } from "../workerError";
import { fetchDriveWithAuthRetry, throwIfSyncAborted } from "../syncState";
import { buildSweepConfirmUrl } from "../fullSyncRequests";
import { LOG_MODULE, SWEEP_CONFIRM_CONCURRENCY } from "./constants";

/**
 * Verdict of ONE confirmation response. Deletion requires POSITIVE proof from
 * Drive that the row no longer belongs in the mirror: an untrashed, existing,
 * non-folder file whose CURRENT name is not playable media. Anything else — a
 * folder (the stored name never proves a file is not a container), a trashed
 * file, a response missing a field, an unparseable body, an unexpected status —
 * is a "keep": a stale row costs one more full-sync cycle, a wrongly deleted
 * folder orphans its whole subtree.
 */
export function shouldDeleteProbedRow(probe: unknown): boolean {
  if (typeof probe !== "object" || probe === null || Array.isArray(probe)) {
    return false;
  }
  const { name, mimeType, trashed } = probe as {
    name?: unknown;
    mimeType?: unknown;
    trashed?: unknown;
  };
  if (trashed === true) return false;
  if (mimeType === FOLDER_MIME) return false;
  if (typeof name !== "string") return false;
  return !isPlayableMediaFile(name);
}

// One `files.get` confirmation for one candidate row. Returns true ONLY when
// Drive proves the row is stale (404, or a resource that no longer qualifies).
// Every failure keeps the row and is logged (file id is fine; token/email never).
async function isStaleMirrorRow(fileId: string): Promise<boolean> {
  let res: Response;
  try {
    res = await fetchDriveWithAuthRetry(
      "files",
      "full-sync/sweep-confirm",
      buildSweepConfirmUrl(fileId),
    );
  } catch (err) {
    logWorkerError(
      LOG_MODULE,
      { phase: "sweep-confirm", fileId, kind: "request" },
      err,
      "warn",
    );
    return false;
  }

  if (res.status === 404) return true;
  if (!res.ok) {
    logWorkerError(
      LOG_MODULE,
      { phase: "sweep-confirm", fileId, status: res.status },
      new Error(
        `sweep confirmation refused (${String(res.status)}), keeping the row`,
      ),
      "warn",
    );
    return false;
  }

  try {
    const probe: unknown = await res.json();
    return shouldDeleteProbedRow(probe);
  } catch (err) {
    logWorkerError(
      LOG_MODULE,
      { phase: "sweep-confirm", fileId, kind: "parse" },
      err,
      "warn",
    );
    return false;
  }
}

/**
 * Completion sweep, fail-closed (slice 3A). A row is a candidate when THIS pass
 * never saw it (`seenPassId` is not this pass) and its name has no playable
 * extension. Candidates are then CONFIRMED one by one against Drive, at most
 * SWEEP_CONFIRM_CONCURRENCY at a time, and only positively-stale ones are
 * deleted. Best-effort: a failure anywhere keeps rows and never fails the pass.
 */
export async function sweepUnseenUnplayableRows(
  ownerEmail: string,
  passId: string,
  truncation: { idsTruncated: boolean; persistedIds: number },
): Promise<void> {
  throwIfSyncAborted("full-sync/sweep");
  if (truncation.idsTruncated) {
    // A checkpoint left by an older build says its protection list was
    // dropped past a cap. Skipping one cleanup is recoverable; deleting a real
    // folder is not.
    logWorkerError(
      LOG_MODULE,
      {
        kind: "sweep-skipped-id-truncated",
        persistedIds: truncation.persistedIds,
      },
      new Error(
        "cleanup sweep skipped: the unclassifiable id list was truncated",
      ),
      "warn",
    );
    return;
  }

  let candidateKeys: Array<[string, string]>;
  try {
    candidateKeys = await db.files
      .filter(
        (f) =>
          f.userEmail === ownerEmail &&
          f.seenPassId !== passId &&
          !f.isFolder &&
          !isPlayableMediaFile(f.name),
      )
      .primaryKeys();
  } catch (err) {
    logWorkerError(LOG_MODULE, { phase: "cleanupNonPlayable" }, err, "warn");
    return;
  }
  // Nothing to confirm: no row of this account is a candidate, so this sweep
  // spends no network request at all.
  if (candidateKeys.length === 0) return;

  const staleKeys: Array<[string, string]> = [];
  let nextIndex = 0;
  const pool = Array.from(
    { length: Math.min(SWEEP_CONFIRM_CONCURRENCY, candidateKeys.length) },
    async () => {
      for (;;) {
        const key = candidateKeys[nextIndex];
        nextIndex += 1;
        if (key === undefined) return;
        // One abort check per confirmation: a logout during the sweep stops it
        // before the next `files.get` instead of after the whole candidate set.
        throwIfSyncAborted("full-sync/sweep-confirm");
        if (await isStaleMirrorRow(key[1])) staleKeys.push(key);
      }
    },
  );
  await Promise.all(pool);

  if (staleKeys.length === 0) return;
  try {
    await db.files.bulkDelete(staleKeys);
  } catch (err) {
    // Best-effort by contract: a failed delete leaves stale rows for the next
    // pass and must not brand an otherwise complete sync as failed.
    logWorkerError(
      LOG_MODULE,
      { phase: "cleanupNonPlayable", count: staleKeys.length },
      err,
      "warn",
    );
  }
}
