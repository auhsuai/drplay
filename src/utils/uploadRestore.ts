import { invoke } from "@tauri-apps/api/core";
import type { UploadSessionRow } from "../db/db";
import { captureError } from "./errorLog";
import { pruneExpiredFolderMaps } from "./uploadFolderMapStore";
import { registerUploadPath } from "./uploadPathGate";
import {
  enqueueDriveToTelegramCopies,
  enqueueTelegramCopies,
  enqueueUploads,
  getUploadJob,
} from "./uploadQueue";
import {
  deleteUploadSession,
  listRestorableUploadSessions,
  pruneExpiredUploadSessions,
} from "./uploadSessionStore";
import type { UploadJobError } from "./uploadJobTypes";
import {
  DRIVE_TO_TELEGRAM_ERROR_CODES,
  UPLOAD_ERROR_CODES,
} from "./uploadJobConstants";

// Restore the uploads a previous run left unfinished (P5b) — the read side of
// the session table.
//
// Called once, after sign-in, when the app starts. For every persisted session
// the question is "can this file still be continued?", and the three answers are
// deliberately different:
//
// * the source is gone, or its size changed → the persisted offset no longer
//   identifies a point in this file. Drop the row and do NOT queue anything: a
//   different size means a different file, and resuming into it would write
//   garbage to Drive.
// * the probe itself failed (scope/stat error) → unknown, so the row is KEPT and
//   nothing is queued. A transient failure must not throw away a session that is
//   still resumable on the next launch.
// * file present with the same size → re-queue the job under its ORIGINAL
//   upload id with the session URI, so the engine continues it from the offset
//   the session reports.
//
// Idempotency: a session whose id is already in the queue is skipped, so calling
// this twice (a second sign-in, a retry after a failed boot) cannot duplicate a
// job. A session is never re-created from byte 0 here — that decision belongs to
// the user (P6), because a silent restart would leave the file on Drive twice.

const LOG_SOURCE = "uploadRestore";

/**
 * The fs plugin's `stat` command. `@tauri-apps/plugin-fs` IS a JS dependency now
 * (the sync export writes through it), but this call still goes through the core
 * IPC on purpose: the raw `plugin:fs|stat` payload is exactly what
 * `readProbeResult` validates, and switching to the wrapper would change that
 * payload for no gain here.
 */
const FS_STAT_COMMAND = "plugin:fs|stat";

/** What we learned about a session's source file. */
type SourceProbe =
  { kind: "ok"; size: number } | { kind: "gone" } | { kind: "unknown" };

function describe(err: unknown): string {
  return err instanceof Error || err instanceof DOMException
    ? err.name
    : "unknown";
}

/** Reads `{ isFile, size }` out of whatever the plugin answered. Anything
 *  unreadable is "unknown", never "gone": only positive evidence may delete. */
function readProbeResult(info: unknown): SourceProbe {
  if (typeof info !== "object" || info === null) return { kind: "unknown" };
  const record = info as { isFile?: unknown; size?: unknown };
  // A path that is now a directory cannot be the file we were uploading.
  if (record.isFile === false) return { kind: "gone" };
  const size =
    typeof record.size === "number" ? record.size : Number(record.size);
  if (!Number.isFinite(size)) return { kind: "unknown" };
  return { kind: "ok", size };
}

/**
 * "Is this file still there, and is it the same file?" The scope registration
 * runs first because it is the existence check the Rust side already owns (its
 * path validation canonicalises the path and rejects anything missing), and
 * because `stat` needs the path in scope anyway.
 */
async function probeSourceFile(filePath: string): Promise<SourceProbe> {
  const inScope = await registerUploadPath(filePath);
  if (!inScope) return { kind: "gone" };
  try {
    return readProbeResult(
      await invoke<unknown>(FS_STAT_COMMAND, { path: filePath }),
    );
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-restore-stat-failed:${describe(err)}`,
    });
    return { kind: "unknown" };
  }
}

/**
 * Re-queues every session that can still be continued and returns how many jobs
 * were added. Never throws: a boot path must not be blocked by a failed restore.
 */
export async function restorePendingUploads(): Promise<number> {
  // P12d: the folder maps a folder upload leaves in `db.kv` are not tied to a
  // session row, so nothing else would ever age them out. Pruned here, on the
  // same boot pass and AWAITED before the restore decides anything: the caller
  // already waits for the session prune, and letting the two race would mean a
  // kv delete landing in the middle of a folder-create batch's own write.
  const prunedFolderMaps = await pruneExpiredFolderMaps();
  if (prunedFolderMaps > 0) {
    void captureError({
      level: "info",
      source: LOG_SOURCE,
      message: `upload-restore-pruned-folder-maps:${String(prunedFolderMaps)}`,
    });
  }

  const pruned = await pruneExpiredUploadSessions();
  const rows = await listRestorableUploadSessions();
  if (rows.length === 0) return 0;

  let restored = 0;
  for (const row of rows) {
    // Already queued in this session (second call, or a job that started before
    // the restore finished): nothing to do.
    if (getUploadJob(row.uploadId)) continue;
    const initialError =
      row.status === "failed" ? restoredError(row) : undefined;

    if (row.kind === "telegramCopy") {
      if (
        row.telegramPeerId === undefined ||
        row.telegramMessageId === undefined ||
        row.telegramAccountId === undefined
      ) {
        await deleteUploadSession(row.uploadId);
        continue;
      }
      enqueueRestoredCopy(
        row,
        {
          peerId: row.telegramPeerId,
          messageId: row.telegramMessageId,
          accountId: row.telegramAccountId,
          manifest: row.telegramManifest === true,
        },
        initialError,
      );
      restored += 1;
      continue;
    }

    if (row.kind === "driveToTelegram") {
      if (
        row.driveFileId === undefined ||
        row.telegramPeerId === undefined ||
        row.telegramAccountId === undefined
      ) {
        await deleteUploadSession(row.uploadId);
        continue;
      }
      enqueueRestoredDriveCopy(row, initialError);
      restored += 1;
      continue;
    }

    // A failed entry is restored as-is with its reason: it is the user's
    // decision to retry, and no byte may be sent automatically. Do not probe
    // the source here; retry will surface a gone file as the same visible error.
    if (initialError !== undefined) {
      enqueueRestored(row, initialError);
      restored += 1;
      continue;
    }

    const probe = await probeSourceFile(row.filePath);
    if (probe.kind === "ok" && probe.size === row.totalSize) {
      enqueueRestored(row);
      restored += 1;
      continue;
    }
    if (probe.kind === "unknown") {
      // Keep the row: no positive evidence the file is gone.
      continue;
    }
    // Gone, or a different file: this session can never be continued.
    await deleteUploadSession(row.uploadId);
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-restore-dropped:${row.fileName}:${
        probe.kind === "gone" ? "source-missing" : "source-size-changed"
      }`,
    });
  }

  if (pruned > 0) {
    void captureError({
      level: "info",
      source: LOG_SOURCE,
      message: `upload-restore-pruned:${String(pruned)}`,
    });
  }
  return restored;
}

/** A restored failed row's error, or a generic server error if the old row
 *  predates persisted error fields. Unknown codes collapse to `server` so the
 *  job vocabulary stays closed. */
function restoredError(row: UploadSessionRow): UploadJobError {
  const raw = row.errorCode ?? "";
  const known =
    (UPLOAD_ERROR_CODES as readonly string[]).includes(raw) ||
    (DRIVE_TO_TELEGRAM_ERROR_CODES as readonly string[]).includes(raw);
  const code = known ? (raw as UploadJobError["code"]) : "server";
  return {
    code,
    message: row.errorMessage ?? `${code}: restored failed upload`,
    retryAfterSecs: row.retryAfterSecs,
  };
}

/** Re-queues one row under its original upload id, continuing its session. */
function enqueueRestored(
  row: UploadSessionRow,
  initialError?: UploadJobError,
): void {
  enqueueUploads(
    [
      {
        uploadId: row.uploadId,
        filePath: row.filePath,
        fileName: row.fileName,
        mimeType: row.mimeType,
        totalSize: row.totalSize,
        chunkSize: row.chunkSize,
        uploaded: row.uploadedBytes,
        // A row the user paused stays paused after boot: no byte is sent
        // until the user resumes it.
        startPaused: row.status === "paused",
        resumeSessionUri: row.sessionUri,
        // P6: the Drive id this session already owns. Sending it back is what
        // makes the retry idempotent: without it the engine would mint a fresh
        // id and a lost answer would leave the file on Drive twice. Rows written
        // before P6 have no id, and the engine mints one as it always did.
        clientGeneratedId: row.fileId,
        // P9: restore the pick batch and the folder-upload shape the row was
        // written with. A pre-P9 row has none of them: `batchId` is then minted
        // by `enqueueUploads` for this one-file call, and a loose file's
        // relative path is its name.
        batchId: row.batchId,
        folderName: row.folderName,
        relativePath: row.relativePath ?? row.fileName,
        // Slice 2: old rows read these as undefined and keep the create path.
        replaceFileId: row.replaceFileId,
        effectiveFileName: row.effectiveFileName,
        conflictAction: row.conflictAction,
        initialError,
      },
    ],
    row.parentId,
  );
}

/** Re-queues one persisted Drive -> Telegram copy row under its original id. */
function enqueueRestoredDriveCopy(
  row: UploadSessionRow,
  initialError?: UploadJobError,
): void {
  if (
    row.driveFileId === undefined ||
    row.telegramPeerId === undefined ||
    row.telegramAccountId === undefined
  ) {
    return;
  }
  enqueueDriveToTelegramCopies(
    [
      {
        uploadId: row.uploadId,
        driveFileId: row.driveFileId,
        resourceKey: row.driveResourceKey,
        fileName: row.fileName,
        mimeType: row.mimeType,
        totalSize: row.totalSize,
        parentId: row.parentId,
        target: {
          peerId: row.telegramPeerId,
          topicId: row.telegramTopicId,
          targetName: row.telegramTargetName ?? row.telegramPeerId,
        },
        accountId: row.telegramAccountId,
        uploaded: row.uploadedBytes,
        startPaused: row.status === "paused",
        batchId: row.batchId,
        initialError,
      },
    ],
    row.parentId,
  );
}

/** Re-queues one persisted Telegram copy row under its original copy id. */
function enqueueRestoredCopy(
  row: UploadSessionRow,
  copy: {
    peerId: string;
    messageId: number;
    accountId: string;
    manifest: boolean;
  },
  initialError?: UploadJobError,
): void {
  enqueueTelegramCopies(
    [
      {
        copyId: row.uploadId,
        peerId: copy.peerId,
        messageId: copy.messageId,
        accountId: copy.accountId,
        manifest: copy.manifest,
        fileName: row.fileName,
        mimeType: row.mimeType,
        totalSize: row.totalSize,
        chunkSize: row.chunkSize,
        uploaded: row.uploadedBytes,
        startPaused: row.status === "paused",
        resumeSessionUri: row.sessionUri,
        batchId: row.batchId,
        replaceFileId: row.replaceFileId,
        effectiveFileName: row.effectiveFileName,
        conflictAction: row.conflictAction,
        initialError,
      },
    ],
    row.parentId,
  );
}
