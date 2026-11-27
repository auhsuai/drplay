/**
 * Folder-level chapter scanning: the pass that fills the chapter cache for one
 * Drive folder, cheaply enough that it can be offered as a button.
 *
 * ## What this module is, and is not
 *
 * It is a SCHEDULER. Listing, reading and caching each already have an owner
 * (`drivePagination.listFolderVideoFiles`, `reader.loadChaptersForTrack`,
 * `cache`), and this file only decides WHAT to read, HOW MANY at a time, and
 * what to report. Duplicating any of those three here would create a second
 * definition of "what a cached answer is" — the exact drift the chapter feature
 * is built to avoid.
 *
 * ## Why cache-first, in one sentence
 *
 * A chapter read costs ~12 KB of Range requests against Drive
 * (`src-tauri/src/chapters/mod.rs`), so re-reading a folder of 130 episodes on
 * every visit would be ~1.6 MB of traffic that cannot produce a new answer.
 * Every file therefore asks the cache FIRST and only a miss reaches the network;
 * because `loadChaptersForTrack` caches the negative answer as well, the second
 * scan of an untouched folder issues ZERO reads.
 *
 * ## Why the scan never throws
 *
 * It runs from a Settings button, not from playback, but it still must never
 * fail the app: a listing error, a broken IndexedDB, a token that expired
 * mid-pass each become a COUNT in the returned summary. The UI can then say
 * "3 failed" instead of showing an unhandled rejection.
 */

import { captureError } from "../errorLog";
import { sleep } from "../retryDelay";
import { createSemaphore } from "../asyncLimit";
import { hasVideoExtension, isVideoNameNoise } from "../audioQuery";
import { listFolderVideoFiles } from "../drivePagination";
import { DEFAULT_USER_EMAIL, getCurrentUserEmail } from "../storageKeys";
import type { DriveFileItem } from "../driveTypes";
import { deleteCachedChaptersForTrack, readCachedChapters } from "./cache";
import { containerHintFromName, loadChaptersForTrack } from "./reader";
import type { ChapterErrorCode } from "./reader";
import { readFolderScanLedger, writeFolderScanLedger } from "./scanLedger";

const SOURCE = "chapters/folderScan";

/**
 * How many chapter reads may be in flight at once.
 *
 * Four, deliberately low. A scan is user-initiated but it is NOT urgent, and
 * each read is a handful of Range requests against Drive, which meters per-user
 * quota and answers a burst with 403 `userRateLimitExceeded`. An unbounded
 * fan-out over a 130-episode folder is 130 simultaneous readers — that is a
 * guaranteed rate-limit, not a speed-up. Four is also the ceiling the rest of
 * the app already uses for bulk Drive work (`useDriveBulkOps`), so one folder
 * scan cannot starve a concurrent download or browse.
 */
export const FOLDER_SCAN_CONCURRENCY = 4;

/**
 * Total tries per file, including the first. Three attempts converts a blip
 * (one dropped connection, one slow range read) into a hit; more than that
 * mostly extends the scan for a file that is genuinely unreachable, and the
 * user can simply press the button again.
 */
export const FOLDER_SCAN_MAX_ATTEMPTS = 3;

/**
 * Backoff base for the retries: 400 ms doubles per attempt (400, 800), which
 * keeps a three-attempt file under ~1.5 s of waiting. Drive's own 429 guidance
 * wants seconds, but a retry that waits seconds per file would make a folder
 * with a dead link look frozen; the scan prefers a fast, visible failure and a
 * second manual pass over an invisible one-minute wait.
 */
export const FOLDER_SCAN_RETRY_BASE_DELAY_MS = 400;

/**
 * The failure slugs worth a second try.
 *
 * Mirrors the reader's own classification but is NOT the same list: `unauthorized`
 * is transient on the Rust side (an expired token) yet retrying it inside a scan
 * cannot help, because no request in this pass can mint a new token — the user
 * must sign in again. `skipped` ("no proxy port yet") is likewise not retried:
 * the engine needs a play first, and hammering it changes nothing.
 *
 * `no_chapters` / `unsupported_container` never appear here: they are verdicts
 * about the file, they were cached, and asking again returns the same answer.
 */
const RETRYABLE_SCAN_REASONS: ReadonlySet<string> = new Set<
  ChapterErrorCode | "unknown-error"
>(["network", "timeout", "http_status", "short_read", "unknown-error"]);

/** One file's result, in the terms the UI and the tests act on. */
export type FolderScanOutcomeStatus =
  "reused" | "fetched" | "changed" | "failed";

export interface FolderScanOutcome {
  trackId: string;
  status: FolderScanOutcomeStatus;
  /** Why a `failed` outcome failed; absent for every other status. */
  reason?: ChapterErrorCode | "unknown-error" | "no-port";
}

/** Progress payload; `total` counts VIDEO files in the folder. */
export interface FolderScanProgress {
  done: number;
  total: number;
}

export interface FolderScanSummary {
  /** Video files the listing returned. */
  total: number;
  /** Files whose cached answer already described this exact version. */
  reused: number;
  /** Files read for the first time in this folder. */
  fetched: number;
  /** Files whose `fileSize`/`modifiedTime` moved since the last scan. */
  changed: number;
  /** Cache rows deleted because the file left the folder. */
  removed: number;
  /** Files that could not be read after the retry budget. */
  failed: number;
  /** Files that reached a final outcome (equals total on a complete scan). */
  processed: number;
  /**
   * Files whose cache rows this pass DELETED because they left the folder.
   *
   * Reported as its own id list rather than as `outcomes`: a removed file is
   * not in the folder any more, so it has no place in a per-file status list
   * that describes what the folder currently holds.
   */
  removedIds: string[];
  /** True when the caller's signal stopped the pass before the end. */
  cancelled: boolean;
  /** True when the folder could not be listed at all (nothing was scanned). */
  listFailed: boolean;
  /** Per-file results, in listing order for the files that were reached. */
  outcomes: FolderScanOutcome[];
}

export interface ScanFolderChaptersInput {
  /** Drive access token for the listing. */
  token: string;
  folderId: string;
  /** UI language used to choose a chapter title variant (classifier input). */
  locale: string;
  /** Injected clock: this module never reads the wall clock. */
  cachedAt: number;
  /** Optional cancel — aborting stops dispatching and lists what it kept. */
  signal?: AbortSignal | undefined;
  /** Called after every file settles, so a bar can move. */
  onProgress?: ((progress: FolderScanProgress) => void) | undefined;
}

/** Drive `size` is a decimal string; anything else is "unknown" (cache: 0). */
function toSizeBytes(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * The account this scan writes for, or `null` when the session is not settled.
 *
 * Same sentinel refusal as `cache`/`repository`: the email lands only after a
 * best-effort userinfo fetch, and writing during that window would put rows in
 * the shared `"default"` bucket the per-user keys exist to prevent. A scan with
 * no account is reported as a listing failure rather than silently doing
 * nothing, because the user pressed a button and deserves an answer.
 */
function resolveRealUserEmail(): string | null {
  const email = getCurrentUserEmail();
  if (!email || email === DEFAULT_USER_EMAIL) return null;
  return email;
}

/**
 * Whether the caller's signal has fired.
 *
 * A function instead of `signal?.aborted === true` at each site because
 * TypeScript's control-flow analysis narrows a `signal` parameter to
 * `false | undefined` after the first check and then rejects every later
 * comparison as "unintentional". The flag is mutated from OUTSIDE (a click on
 * Cancel) so a narrowed value is stale by design; calling through a function
 * boundary keeps every check real.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

/** Only playable VIDEO files: the folder query filters, this re-asserts it. */
function videoFiles(entries: readonly DriveFileItem[]): DriveFileItem[] {
  // `hasVideoExtension` is a bare `endsWith` check, and Drive's listing query is
  // a `name contains` SUBSTRING match — so a row can arrive whose name merely
  // contains the extension (`notes.d.ts` matches `.ts`, `photo.avif` matches
  // `.avi`). `isVideoNameNoise` is the shipped runtime mirror of that collision
  // table; without it a source file would cost a real Range read.
  return entries.filter(
    (entry) => hasVideoExtension(entry.name) && !isVideoNameNoise(entry.name),
  );
}

function emptySummary(listFailed: boolean): FolderScanSummary {
  return {
    total: 0,
    reused: 0,
    fetched: 0,
    changed: 0,
    removed: 0,
    failed: 0,
    processed: 0,
    removedIds: [],
    cancelled: false,
    listFailed,
    outcomes: [],
  };
}

/**
 * Read one file through the cache, with a bounded retry around the network part.
 *
 * `loadChaptersForTrack` is the ONLY caller-side path that writes the chapter
 * cache, which is why the scan uses it instead of hand-rolling
 * read-then-fetch-then-write: the cache key, the negative entry and the
 * "replace every older version of this file" transaction stay in one place.
 */
async function readWithRetry(
  input: {
    trackId: string;
    fileSize: number | undefined;
    modifiedTime: string | undefined;
    containerHint: string | undefined;
    locale: string;
    cachedAt: number;
  },
  signal: AbortSignal | undefined,
): Promise<
  | { ok: true }
  | { ok: false; reason: ChapterErrorCode | "unknown-error" | "no-port" }
> {
  let lastReason: ChapterErrorCode | "unknown-error" | "no-port" = "no-port";
  for (let attempt = 0; attempt < FOLDER_SCAN_MAX_ATTEMPTS; attempt++) {
    if (isAborted(signal)) return { ok: false, reason: lastReason };

    // `loadChaptersForTrack` never rejects; every failure is a typed status.
    const result = await loadChaptersForTrack(input);

    if (result.status === "chapters" || result.status === "none") {
      return { ok: true };
    }
    if (result.status === "skipped") {
      // No proxy port yet: nothing in this pass can create one, and a retry
      // loop against a stopped engine would just spin.
      return { ok: false, reason: "no-port" };
    }

    lastReason = result.reason;
    if (!RETRYABLE_SCAN_REASONS.has(result.reason)) {
      return { ok: false, reason: result.reason };
    }
    if (attempt === FOLDER_SCAN_MAX_ATTEMPTS - 1) break;
    if (isAborted(signal)) return { ok: false, reason: lastReason };

    // Exponential backoff, cancellable: an abort during the wait must end the
    // pass immediately instead of sleeping out the remaining attempts.
    const delay = FOLDER_SCAN_RETRY_BASE_DELAY_MS * 2 ** attempt;
    try {
      await sleep(delay, signal);
    } catch {
      return { ok: false, reason: lastReason };
    }
  }
  return { ok: false, reason: lastReason };
}

/**
 * Scan one folder's video files for chapter metadata, caching everything.
 *
 * NEVER rejects. The returned summary is the whole contract: per-file outcomes
 * plus the five counts the Settings row shows.
 */
export async function scanFolderChapters(
  input: ScanFolderChaptersInput,
): Promise<FolderScanSummary> {
  const email = resolveRealUserEmail();
  if (email === null) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: "scan-refused: no-account",
    });
    return { ...emptySummary(true) };
  }

  // Several read paths already bail on an aborted signal; do it once up front so
  // a cancel that arrives before the listing costs no Drive request at all.
  if (isAborted(input.signal)) {
    return { ...emptySummary(false), cancelled: true };
  }

  let entries: DriveFileItem[];
  try {
    entries = await listFolderVideoFiles(
      input.token,
      input.folderId,
      input.signal,
    );
  } catch (err: unknown) {
    // An abort during the listing is a cancel, not a failure: nothing was
    // scanned, and reporting "the folder could not be listed" would be a lie.
    if (isAborted(input.signal)) {
      return { ...emptySummary(false), cancelled: true };
    }
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `list-failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { ...emptySummary(true) };
  }

  const files = videoFiles(entries);
  const summary = emptySummary(false);
  summary.total = files.length;

  // The previous pass's view of this folder: the only evidence for "this file
  // was here before" (changed) and for "this file is gone" (removed).
  const previous = await readFolderScanLedger(email, input.folderId);
  const previousVersions = new Map<string, string>();
  for (const entry of previous?.entries ?? []) {
    // Same normalisation the cache key uses, so the comparison cannot disagree
    // with the key that decided the cache miss.
    previousVersions.set(
      entry.trackId,
      `${String(entry.fileSize)}:${entry.modifiedTime}`,
    );
  }

  const outcomeFor = new Map<string, FolderScanOutcome>();
  const removedIds: string[] = [];
  const record = (outcome: FolderScanOutcome): void => {
    // First writer wins: a file listed twice (a stale page) is one file, and
    // re-recording it would double-count in the summary.
    if (outcomeFor.has(outcome.trackId)) return;
    outcomeFor.set(outcome.trackId, outcome);
  };

  const semaphore = createSemaphore(FOLDER_SCAN_CONCURRENCY);

  const tasks = files.map(async (file) => {
    const fileSize = toSizeBytes(file.size);
    const modifiedTime = file.modifiedTime;

    // CACHE FIRST. A hit is the entire point of the feature: it means this file
    // costs the network nothing, so it must not even enter the semaphore
    // (holding a slot for a Dexie read would slow the real work down).
    const cached = await readCachedChapters({
      trackId: file.id,
      fileSize,
      modifiedTime,
    });
    if (cached !== null) {
      record({ trackId: file.id, status: "reused" });
      summary.reused += 1;
      summary.processed += 1;
      input.onProgress?.({ done: summary.processed, total: summary.total });
      return;
    }

    if (isAborted(input.signal)) return;

    const version = `${String(fileSize ?? 0)}:${modifiedTime ?? ""}`;
    const wasKnown = previousVersions.get(file.id);

    try {
      const result = await semaphore.run(async () => {
        // Re-check inside the slot: a task that waited for one must not start
        // a read after the user left the folder.
        if (isAborted(input.signal)) return null;
        return readWithRetry(
          {
            trackId: file.id,
            fileSize,
            modifiedTime,
            // The Drive filename is the only name a listing has, and it IS the
            // file's real name: the same `originalName` a Track would carry.
            containerHint: containerHintFromName(file.name, undefined),
            locale: input.locale,
            cachedAt: input.cachedAt,
          },
          input.signal,
        );
      }, input.signal);

      // `null` = the slot opened after an abort; nothing was read.
      if (result === null) return;

      if (!result.ok) {
        record({ trackId: file.id, status: "failed", reason: result.reason });
        summary.failed += 1;
      } else if (wasKnown !== undefined && wasKnown !== version) {
        // Same file, different version: it was in the folder last time.
        record({ trackId: file.id, status: "changed" });
        summary.changed += 1;
      } else {
        record({ trackId: file.id, status: "fetched" });
        summary.fetched += 1;
      }
    } catch (err: unknown) {
      // The semaphore rejects with the signal's reason when the caller aborts
      // while this task is queued; that is a cancel, not a file failure.
      if (isAborted(input.signal)) return;
      void captureError({
        level: "warn",
        source: SOURCE,
        message: `file-failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      record({ trackId: file.id, status: "failed", reason: "unknown-error" });
      summary.failed += 1;
    }

    summary.processed += 1;
    input.onProgress?.({ done: summary.processed, total: summary.total });
  });

  await Promise.all(tasks);

  // Every file the previous scan saw but this listing did not: its cache row is
  // unreachable by any future lookup (nothing will ask for that id again), so it
  // is deleted rather than left to bloat the table forever.
  //
  // NOT done for a cancelled pass: the listing is complete but the per-file loop
  // is not, and a "missing" conclusion drawn from a partial pass would delete
  // rows for files that are still there.
  const cancelled = isAborted(input.signal);
  summary.cancelled = cancelled;

  if (!cancelled && previous !== null) {
    const present = new Set(files.map((file) => file.id));
    for (const entry of previous.entries) {
      if (present.has(entry.trackId)) continue;
      // Count the row as removed only if one actually existed: a ledger entry
      // whose cache row was already gone (another account, a manual cache
      // clear) is not something this pass removed.
      const deleted = await deleteCachedChaptersForTrack(entry.trackId);
      if (deleted === 0) continue;
      summary.removed += 1;
      removedIds.push(entry.trackId);
    }
  }

  summary.outcomes = [...outcomeFor.values()];
  summary.removedIds = removedIds;

  // The ledger is the INPUT of the next incremental pass, so it is written only
  // when the pass actually saw the whole folder.
  if (!cancelled && !summary.listFailed) {
    await writeFolderScanLedger(email, {
      folderId: input.folderId,
      scannedAt: input.cachedAt,
      entries: files.map((file) => ({
        trackId: file.id,
        fileSize: toSizeBytes(file.size) ?? 0,
        modifiedTime: file.modifiedTime ?? "",
      })),
    });
  }

  return summary;
}
