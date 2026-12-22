import { db, type UploadSessionRow } from "../db/db";
import { captureError } from "./errorLog";
import { getActiveAccountId } from "./activeAccount";

// Persistence for in-flight resumable uploads (P5b).
//
// The Rust engine stores nothing: the resumable session URI lives here, and a
// restart hands it back through the queue so the file continues instead of
// being uploaded a second time. That makes the URI the most sensitive value the
// upload feature owns — a write credential for one file — so this module keeps
// three rules:
//
// 1. Account-scoped on every path. Rows are keyed by [userEmail+uploadId] and
//    every read/write pins the CURRENT active account (`getActiveAccountId`) instead
//    of trusting a caller-supplied one, so a stale job object can never leak a
//    session into the wrong account.
// 2. Nothing throws. Callers are the scheduler's hot paths (a progress event,
//    a terminal transition); a Dexie failure there must degrade to "this
//    upload simply is not resumable", never abort a transfer. Every function
//    catches, reports and returns the empty answer.
// 3. Never log the URI. Error messages name the failure and the upload id at
//    most; the credential itself appears in no message, no stack and no UI.
//
// TTL: Google garbage collects an idle resumable session after about a week, so
// a row older than UPLOAD_SESSION_TTL_MS is dead weight — it is filtered out of
// the resumable read immediately and deleted by `pruneExpiredUploadSessions`.

const LOG_SOURCE = "uploadSessionStore";

/** Google's documented lifetime for an idle resumable upload session. */
export const UPLOAD_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The statuses a restart may try to continue: a `failed` row is a decision for
 *  the user (P6), not something to re-queue silently. */
const RESUMABLE_STATUSES = ["queued", "uploading", "paused"] as const;

/** Every status a restart restores as a queue entry: live work plus failed
 *  rows (restored as `failed` with their reason, never auto-uploaded). */
const RESTORABLE_STATUSES = [
  "queued",
  "uploading",
  "paused",
  "failed",
] as const;

function describe(err: unknown): string {
  return err instanceof Error || err instanceof DOMException
    ? err.name
    : "unknown";
}

/** The row's own key. Dexie compound keys are tuples, not the row object. */
function keyOf(uploadId: string): [string, string] {
  return [getActiveAccountId(), uploadId];
}

/**
 * Inserts or replaces the row for one upload under the current account.
 * The caller's `userEmail` is always overwritten: the account is a property of
 * the app's session, not of the job that happens to be writing.
 */
export async function putUploadSession(row: UploadSessionRow): Promise<void> {
  try {
    await db.uploadSessions.put({
      ...row,
      userEmail: getActiveAccountId(),
      updatedAt: row.updatedAt > 0 ? row.updatedAt : Date.now(),
    });
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-session-put-failed:${describe(err)}`,
    });
  }
}

/**
 * Applies a partial update to one row. The row does not have to exist: a patch
 * for a pruned/never-written session is a no-op, not an error.
 *
 * `updatedAt` is stamped HERE rather than by the caller, so every mutation
 * (progress, pause, failure) re-arms the TTL clock from one place.
 */
export async function patchUploadSession(
  uploadId: string,
  patch: Partial<
    Omit<UploadSessionRow, "uploadId" | "userEmail" | "updatedAt">
  >,
): Promise<void> {
  try {
    await db.uploadSessions.update(keyOf(uploadId), {
      ...patch,
      updatedAt: Date.now(),
    });
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-session-patch-failed:${describe(err)}`,
    });
  }
}

/** One persisted queue entry by id for the current account, if any. Used by
 *  the retry path to recover the write-only session URI without putting it in
 *  UI state. Never throws. */
export async function getUploadSession(
  uploadId: string,
): Promise<UploadSessionRow | undefined> {
  try {
    return await db.uploadSessions.get(keyOf(uploadId));
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-session-get-failed:${describe(err)}`,
    });
    return undefined;
  }
}

/** Drops one row (the upload finished, was cancelled, or can never resume). */
export async function deleteUploadSession(uploadId: string): Promise<void> {
  try {
    await db.uploadSessions.delete(keyOf(uploadId));
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-session-delete-failed:${describe(err)}`,
    });
  }
}

/**
 * Every session of the current account that a restart may continue, newest
 * first. Expired rows are filtered out on read (not deleted): the caller decides
 * whether to prune, and a stale row must never be handed to the engine.
 */
export async function listResumableUploadSessions(): Promise<
  UploadSessionRow[]
> {
  try {
    const cutoff = Date.now() - UPLOAD_SESSION_TTL_MS;
    const rows = await db.uploadSessions
      .where("status")
      .anyOf(RESUMABLE_STATUSES)
      .toArray();
    return rows
      .filter(
        (row) =>
          row.userEmail === getActiveAccountId() && row.updatedAt > cutoff,
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-session-list-failed:${describe(err)}`,
    });
    return [];
  }
}

/**
 * Every entry of the current account a restart restores (queued, uploading,
 * paused and failed), newest first. Same TTL filter as the resumable read.
 */
export async function listRestorableUploadSessions(): Promise<
  UploadSessionRow[]
> {
  try {
    const cutoff = Date.now() - UPLOAD_SESSION_TTL_MS;
    const rows = await db.uploadSessions
      .where("status")
      .anyOf([...RESTORABLE_STATUSES])
      .toArray();
    return rows
      .filter(
        (row) =>
          row.userEmail === getActiveAccountId() && row.updatedAt > cutoff,
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-session-list-restorable-failed:${describe(err)}`,
    });
    return [];
  }
}

/**
 * Account-boundary wipe (logout): deletes EVERY session row owned by
 * `userEmail`, whatever its status — the row holds the resumable session URI,
 * a write credential for one Drive file, so it must not outlive the account
 * that created it. Rows of OTHER accounts are never touched (the `userEmail`
 * index scopes the delete).
 *
 * Invalid email REJECTS eagerly with a named TypeError BEFORE touching the
 * database: unlike the helpers above, the caller asked for a wipe it cannot
 * scope, and silence would look like success. A Dexie failure, by contrast, is
 * logged and RESOLVED — logout is fire-and-forget, so it treats resolution as
 * "wipe finished" and must never be blocked by IDB. Mirrors
 * `wipeFileRowsForUser`. Never logs the URI: the message names the failure only.
 */
export async function wipeUploadSessionsForUser(
  userEmail: string,
): Promise<void> {
  if (typeof userEmail !== "string" || userEmail.trim().length === 0) {
    throw new TypeError(
      `Expected wipeUploadSessionsForUser userEmail to be a non-empty account email identifying the rows to wipe, got \`${userEmail}\``,
    );
  }

  try {
    await db.uploadSessions.where("userEmail").equals(userEmail).delete();
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-session-wipe-failed:${describe(err)}`,
    });
  }
}

/**
 * Deletes the current account's expired rows and returns how many went away.
 * Called once per restore (app start), where a table read already happens.
 */
export async function pruneExpiredUploadSessions(): Promise<number> {
  try {
    const cutoff = Date.now() - UPLOAD_SESSION_TTL_MS;
    const expired = await db.uploadSessions
      .where("userEmail")
      .equals(getActiveAccountId())
      .filter((row) => row.updatedAt <= cutoff)
      .toArray();
    if (expired.length === 0) return 0;
    await db.uploadSessions.bulkDelete(
      expired.map((row) => [row.userEmail, row.uploadId]),
    );
    return expired.length;
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-session-prune-failed:${describe(err)}`,
    });
    return 0;
  }
}
