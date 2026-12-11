import { db } from "../db/db";
import { upsertFileRowsInTransaction } from "../db/fileRows";
import {
  getMediaListChains,
  type MediaListChain,
  type MediaListChainId,
} from "../utils/audioQuery";
import { isPlayableMediaFile } from "../utils/mediaKind";
import { FOLDER_MIME } from "../utils/driveApi";
import { parseDriveJson } from "./driveFetch";
import type { DriveFile as DriveFileItem } from "./driveMapping";
import { partitionClassifiableFiles } from "./driveMapping";
import { logWorkerError, WorkerAbortError } from "./workerError";
import {
  clearFullSyncCheckpoint,
  createPassId,
  FULL_SYNC_CHECKPOINT_VERSION,
  FULL_SYNC_META_KEY,
  fullSyncChainKey,
  newChainCheckpoint,
  readChainCheckpoints,
  readCheckpointMeta,
  writeCheckpointMeta,
  type FullSyncChainCheckpoint,
} from "./fullSyncCheckpoint";
import {
  buildOwnerRow,
  DRIVE_FILES_URL,
  DRIVE_START_PAGE_TOKEN_URL,
  fetchDriveWithAuthRetry,
  FILES_FIELDS,
  hasCurrentToken,
  START_PAGE_TOKEN_KEY,
  throwIfSyncAborted,
} from "./syncState";

const LOG_MODULE = "proSync/full-sync";
const LOG_MODULE_FILES = "proSync/full-sync/files";

const FILES_PAGE_SIZE = "1000";

// The pass walks three INDEPENDENT listing chains (folders / audio / video) in
// parallel, one page at a time each. Drive quota is not the constraint: one
// files.list page costs 100 units against a 325,000/min budget, so three
// concurrent chains are a rounding error. The real cost is per page — one
// network round trip plus one local Dexie write — so the pool exists to keep
// the number of simultaneous requests bounded (today: one slot per chain) while
// each chain still pages strictly sequentially, which is what makes a per-chain
// cursor a valid resume point.
const MAX_CONCURRENT_CHAINS = 3;

// A page token Drive no longer accepts is a 4xx, but three 4xx classes are NOT
// "this cursor is stale":
// - 401 is the token-refresh path (fetchDriveWithAuthRetry owns it; it returns
//   the 401 only after the refresh budget is spent),
// - 403 and 429 are rate-limit/permission verdicts that fetchDrive already
//   retried by policy (bounded), so restarting would silently turn a throttled
//   or forbidden account into a full re-listing.
// Any OTHER 4xx (400, 404, 405, 410, ...) on a token RESTORED FROM A CHECKPOINT
// means the stored cursor expired, and only then may the chain restart once.
const NON_RESTARTABLE_CLIENT_STATUSES: ReadonlySet<number> = new Set([
  401, 403, 429,
]);

function rejectsCheckpointPageToken(status: number): boolean {
  return (
    status >= 400 &&
    status < 500 &&
    !NON_RESTARTABLE_CLIENT_STATUSES.has(status)
  );
}

// How many `files.get` confirmations the completion sweep keeps in flight. The
// sweep is a one-time tail over a (usually tiny) candidate set; four keeps a
// large legacy mirror from stalling the worker without hammering Drive.
const SWEEP_CONFIRM_CONCURRENCY = 4;
// Only the fields the sweep's verdict needs.
const SWEEP_CONFIRM_FIELDS = "id,name,mimeType,trashed";

/**
 * The pass lost its right to write: the checkpoint meta is gone, or it names a
 * different pass/account (logout, account switch, another run completing).
 * Thrown INSIDE the page transaction so the page rolls back, and handled by
 * stopping the pass silently — no terminal signal belongs to a pass that no
 * longer owns the data.
 */
export class PassInvalidatedError extends Error {
  constructor() {
    super(
      "full sync pass invalidated: the checkpoint no longer names this pass and account",
    );
    this.name = "PassInvalidatedError";
  }
}

/** Chains that could not finish the pass (their cursors stay resumable). */
interface SyncFailure {
  failedChains: Set<MediaListChainId>;
  /** Drive admitted the listing was partial: the pass must not look complete. */
  incompleteSearch: boolean;
}

function mustStopPass(failure: SyncFailure): boolean {
  return failure.failedChains.size > 0 || failure.incompleteSearch;
}

function buildFilesUrl(query: string, pageToken: string): URL {
  const url = new URL(DRIVE_FILES_URL);
  url.searchParams.append("q", query);
  url.searchParams.append("fields", `nextPageToken,files(${FILES_FIELDS})`);
  url.searchParams.append("pageSize", FILES_PAGE_SIZE);
  if (pageToken) url.searchParams.append("pageToken", pageToken);
  return url;
}

function buildSweepConfirmUrl(fileId: string): URL {
  const url = new URL(`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}`);
  url.searchParams.append("fields", SWEEP_CONFIRM_FIELDS);
  return url;
}

/** Diagnostics of ONE committed page. Logged AFTER the transaction commits. */
interface PageStats {
  totalCount: number;
  writtenCount: number;
  skippedParentlessCount: number;
  /** Rows the mapper was asked to write (before parentless skips). */
  upsertRowCount: number;
  /** Files dropped for a missing id (historical "skip" log). */
  missingIdCount: number;
  unclassifiableCount: number;
}

interface PageCommit {
  stats: PageStats;
  /** Cursor to resume from: the page's nextPageToken, "" when finished. */
  nextState: FullSyncChainCheckpoint;
}

// The pass meta read INSIDE the page transaction must still name this pass and
// this account. Anything else (cleared by a completing run, replaced by another
// account's pass) means this pass no longer owns the mirror.
function isCurrentPassMeta(
  value: unknown,
  passId: string,
  ownerEmail: string,
): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as { passId?: unknown; ownerEmail?: unknown };
  return record.passId === passId && record.ownerEmail === ownerEmail;
}

// One page = ONE transaction over rows AND cursor (slice 3A). The cursor of a
// page that was not persisted would skip that page forever, and rows written
// without their cursor would be re-read on every resume — so both commit
// together or neither does. Network and JSON parsing happen BEFORE this call:
// nothing that is not a Dexie promise may be awaited inside the transaction.
async function commitPage(
  chain: MediaListChain,
  state: FullSyncChainCheckpoint,
  rawFiles: DriveFileItem[],
  nextPageToken: string,
  ownerEmail: string,
  passId: string,
): Promise<PageCommit> {
  // Classification precondition: a row is only ever built from a resource
  // whose name AND mimeType are usable. Without this, an absent/blank
  // mimeType defaults `isFolder` to false and the completion sweep treats the
  // row as unsupported media.
  const { valid, skippedCount, unclassifiable } =
    partitionClassifiableFiles(rawFiles);
  const filesToUpsert = valid.map((f) =>
    buildOwnerRow(f, f.mimeType === FOLDER_MIME, ownerEmail),
  );
  const unclassifiableIds = unclassifiable.map((f) => f.id);

  const commit: PageCommit = {
    stats: {
      totalCount: rawFiles.length,
      writtenCount: 0,
      skippedParentlessCount: 0,
      upsertRowCount: filesToUpsert.length,
      missingIdCount: skippedCount,
      unclassifiableCount: unclassifiable.length,
    },
    nextState: state,
  };

  // Dexie may wrap a thrown error when it aborts; the flag (kept on an object
  // because the assignment happens inside the transaction closure) makes the
  // sentinel unambiguous either way.
  const passGuard = { invalidated: false };
  try {
    await db.transaction("rw", db.files, db.syncState, async () => {
      const metaRow = await db.syncState.get(FULL_SYNC_META_KEY);
      if (!isCurrentPassMeta(metaRow?.value, passId, ownerEmail)) {
        passGuard.invalidated = true;
        throw new PassInvalidatedError();
      }

      const upsert =
        filesToUpsert.length > 0
          ? await upsertFileRowsInTransaction(
              filesToUpsert,
              ownerEmail,
              undefined,
              { seenPassId: passId },
            )
          : { writtenCount: 0, skippedParentlessCount: 0 };

      // Unclassifiable resources never reach the mapper, so their EXISTING row
      // (e.g. a folder written before the classification precondition) is
      // stamped here instead. That is the whole protection: the sweep deletes
      // only rows the pass did not see. A missing row is a no-op.
      for (const fileId of unclassifiableIds) {
        await db.files.update([ownerEmail, fileId], { seenPassId: passId });
      }

      const nextState: FullSyncChainCheckpoint = {
        ...state,
        pageToken: nextPageToken,
        pagesWritten: state.pagesWritten + 1,
        filesWritten: state.filesWritten + upsert.writtenCount,
      };
      // Same transaction: a cursor without its rows (or the reverse) is exactly
      // the inconsistency this commit exists to prevent.
      await db.syncState.put({
        key: fullSyncChainKey(chain.id),
        value: nextState,
      });

      commit.stats.writtenCount = upsert.writtenCount;
      commit.stats.skippedParentlessCount = upsert.skippedParentlessCount;
      commit.nextState = nextState;
    });
  } catch (err) {
    // Dexie may wrap a thrown error when it aborts; the flag makes the sentinel
    // unambiguous either way.
    if (passGuard.invalidated || err instanceof PassInvalidatedError) {
      throw new PassInvalidatedError();
    }
    throw err;
  }

  return commit;
}

// One aggregate line per condition per page — never one line per file. Logging
// happens after the page committed: the sink writes to the errorLogs table,
// which is outside the page transaction's store scope.
function logPageDiagnostics(stats: PageStats): void {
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

// Between pages the pass re-reads the meta it is writing under (slice 3B). The
// read inside the page transaction (commitPage) is the authoritative gate; this
// earlier check exists so a pass that lost its right to write stops BEFORE
// spending another Drive request on a page it cannot commit.
//
// It reads db.syncState directly — deliberately NOT readCheckpointMeta, whose
// contract is to DELETE a checkpoint owned by another account. A pass that is
// merely out of date must never destroy another account's resume data.
async function assertPassOwnership(
  passId: string,
  ownerEmail: string,
): Promise<void> {
  let metaValue: unknown;
  try {
    const row = await db.syncState.get(FULL_SYNC_META_KEY);
    metaValue = row?.value;
  } catch (err) {
    // Fail-open: the transaction-level check still guards every write, and a
    // transient read failure must not fail an otherwise healthy pass.
    logWorkerError(LOG_MODULE, { phase: "pass-ownership" }, err, "warn");
    return;
  }
  if (!isCurrentPassMeta(metaValue, passId, ownerEmail)) {
    throw new PassInvalidatedError();
  }
}

// One chain, paged sequentially from `initialState.pageToken` (a checkpoint
// cursor on resume, "" on a fresh start). Every page is committed with its
// cursor, so the next pass continues at the first unread page. Never posts a
// terminal signal: the orchestrator owns the single SYNC_ERROR/COMPLETE.
async function runChain(
  chain: MediaListChain,
  initialState: FullSyncChainCheckpoint,
  ownerEmail: string,
  passId: string,
  failure: SyncFailure,
): Promise<FullSyncChainCheckpoint> {
  let state = initialState;
  // True only for the FIRST request of a resumed chain — the one page token
  // this pass did not mint itself.
  let tokenFromCheckpoint = state.pageToken !== "";

  for (;;) {
    // Another chain already failed (or Drive admitted a partial listing): stop
    // cleanly before spending a request on a page the pass cannot use.
    if (mustStopPass(failure)) return state;

    // Cancellation and ownership are checked BEFORE every request: an aborted
    // pass (logout) or an invalidated one (checkpoint gone / other account)
    // must neither spend a request nor write. Both are silent stops — the
    // orchestrator posts no terminal signal for them.
    throwIfSyncAborted("files/" + chain.id);
    await assertPassOwnership(passId, ownerEmail);

    // Same-page 401 retry lives in fetchDriveWithAuthRetry — the retry
    // never advances pagination (Drive leaves its cursor untouched on 401).
    const res = await fetchDriveWithAuthRetry(
      "files",
      "full-sync/" + chain.id,
      buildFilesUrl(chain.query, state.pageToken),
    );

    if (!res.ok) {
      if (tokenFromCheckpoint && rejectsCheckpointPageToken(res.status)) {
        // The stored cursor expired between passes. Falling back to page 1 of
        // THIS chain is safe: the upsert is idempotent, so re-listing costs
        // requests but never a row. Exactly ONE restart: the flag is cleared
        // here, so the restarted request failing ends the chain. The token
        // value itself is never logged.
        logWorkerError(
          LOG_MODULE_FILES,
          {
            kind: "invalid-page-token",
            chain: chain.id,
            status: res.status,
          },
          new Error(
            `Stored page token rejected (${String(res.status)}), restarting this chain from its first page`,
          ),
          "warn",
        );
        state = { ...state, pageToken: "" };
        tokenFromCheckpoint = false;
        continue;
      }
      // Non-ok with no retry left (refresh refused/failed, a permission or
      // rate-limit verdict, or a token this pass minted itself being rejected):
      // flag the failure so the orchestrator reports SYNC_ERROR exactly once.
      // Reporting success would persist the fresh startPageToken over a
      // partially synced library AND brand the pass complete.
      logWorkerError(
        LOG_MODULE,
        { phase: "files", status: res.status, chain: chain.id },
        new Error(`Failed to fetch files (${String(res.status)})`),
        "warn",
      );
      failure.failedChains.add(chain.id);
      return state;
    }

    // From here on every page token is one this pass produced itself.
    tokenFromCheckpoint = false;

    const data = await parseDriveJson<{
      files?: DriveFileItem[];
      nextPageToken?: string;
      incompleteSearch?: boolean;
    }>("files", res);

    const commit = await commitPage(
      chain,
      state,
      data.files ?? [],
      data.nextPageToken ?? "",
      ownerEmail,
      passId,
    );
    state = commit.nextState;

    if (commit.stats.upsertRowCount > 0) {
      self.postMessage({ type: "SYNC_PROGRESS" });
    }
    logPageDiagnostics(commit.stats);

    if (data.incompleteSearch === true) {
      // Drive's own admission that the listing is partial. The page was
      // committed (its rows are real data), but nothing downstream may believe
      // this pass mirrored the library: no sweep, no delta cursor, no COMPLETE.
      logWorkerError(
        LOG_MODULE_FILES,
        { kind: "incomplete-search", chain: chain.id },
        new Error(
          "Drive returned an incomplete listing; the pass cannot be trusted as a full mirror",
        ),
        "warn",
      );
      failure.incompleteSearch = true;
      return state;
    }

    if (state.pageToken === "") return state;
  }
}

// Wraps one chain so a throw is converted into a failed chain, except a worker
// abort or an invalidated pass → the pass stops silently (no terminal signal).
async function runChainGuarded(
  chain: MediaListChain,
  initialState: FullSyncChainCheckpoint,
  ownerEmail: string,
  passId: string,
  failure: SyncFailure,
): Promise<FullSyncChainCheckpoint> {
  try {
    return await runChain(chain, initialState, ownerEmail, passId, failure);
  } catch (err) {
    if (err instanceof WorkerAbortError) throw err;
    if (err instanceof PassInvalidatedError) throw err;
    logWorkerError(
      LOG_MODULE,
      { phase: "files", chain: chain.id },
      err,
      "error",
    );
    failure.failedChains.add(chain.id);
    return initialState;
  }
}

/**
 * Verdict of ONE confirmation response. Deletion requires POSITIVE proof from
 * Drive that the row no longer belongs in the mirror: an untrashed, existing,
 * non-folder file whose CURRENT name is not playable media. Anything else — a
 * folder (the stored name never proves a file is not a container), a trashed
 * file, a response missing a field, an unparseable body, an unexpected status —
 * is a "keep": a stale row costs one more full-sync cycle, a wrongly deleted
 * folder orphans its whole subtree.
 */
function shouldDeleteProbedRow(probe: unknown): boolean {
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
async function sweepUnseenUnplayableRows(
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

export async function performFullSync(ownerEmail: string) {
  if (!hasCurrentToken()) return;

  // ---------------------------------------------------------------------
  // Phase A — pass identity. A checkpoint means an earlier pass was
  // interrupted: adopt ITS start token instead of asking Drive for a new one
  // (a fresh token would move the delta window past pages this pass still has
  // to read). Only a brand new pass fetches the start-page token and pins it
  // in the checkpoint BEFORE listing anything.
  // ---------------------------------------------------------------------
  const meta = await readCheckpointMeta(ownerEmail);
  let passId: string;
  let startToken: string;

  if (meta !== null) {
    passId = meta.passId;
    startToken = meta.startToken;
  } else {
    let freshStartToken = "";

    // Start-page token with the shared 401 → refresh → same-URL retry loop.
    // The caller owns the terminal signal (B18-4): a 401 that survives the
    // refresh/retry flow — budget exhausted or refresh failed — aborts the pass
    // with SYNC_ERROR below without touching stored state. A non-ok non-401
    // response falls through to the pagination below with startToken empty (the
    // tail then skips the save).
    try {
      const tokenRes = await fetchDriveWithAuthRetry(
        START_PAGE_TOKEN_KEY,
        "full-sync/startPageToken",
        new URL(DRIVE_START_PAGE_TOKEN_URL),
      );
      if (tokenRes.status === 401) {
        self.postMessage({ type: "SYNC_ERROR" });
        return;
      }
      if (tokenRes.ok) {
        const tokenData = await parseDriveJson<{ startPageToken: string }>(
          START_PAGE_TOKEN_KEY,
          tokenRes,
        );
        freshStartToken = tokenData.startPageToken;
      }
    } catch (err) {
      if (err instanceof WorkerAbortError) return;
      logWorkerError(LOG_MODULE, { phase: START_PAGE_TOKEN_KEY }, err, "error");
      // Network/parse failure before any page was fetched: report exactly one
      // honest terminal signal (the pass cannot proceed past the token phase).
      self.postMessage({ type: "SYNC_ERROR" });
      return;
    }

    passId = createPassId();
    startToken = freshStartToken;
    // No page is listed before the pass is pinned: a crash during listing must
    // be resumable, and startToken must survive it (it is only written to the
    // delta cursor at the very end of the pass).
    try {
      await writeCheckpointMeta({
        version: FULL_SYNC_CHECKPOINT_VERSION,
        passId,
        ownerEmail,
        startToken,
      });
    } catch (err) {
      logWorkerError(LOG_MODULE, { phase: "checkpoint-meta" }, err, "error");
      self.postMessage({ type: "SYNC_ERROR" });
      return;
    }
  }

  // ---------------------------------------------------------------------
  // Phase B — the three listing chains, at most MAX_CONCURRENT_CHAINS at a
  // time. Each chain is an independent sequential pagination loop.
  // ---------------------------------------------------------------------
  const chains = getMediaListChains();
  const stored = await readChainCheckpoints(
    passId,
    chains.map((chain) => chain.id),
  );
  const failure: SyncFailure = {
    failedChains: new Set(),
    incompleteSearch: false,
  };
  const chainStates = new Map<MediaListChainId, FullSyncChainCheckpoint>();
  const pending: Array<{
    chain: MediaListChain;
    state: FullSyncChainCheckpoint;
  }> = [];

  for (const chain of chains) {
    const restored = stored.get(chain.id);
    if (restored !== undefined && restored.pageToken === "") {
      // Finished in an earlier run of the SAME pass: no request. Its rows are
      // already stamped, so the sweep below still spares them.
      chainStates.set(chain.id, restored);
      continue;
    }
    const state = restored ?? newChainCheckpoint(passId);
    chainStates.set(chain.id, state);
    pending.push({ chain, state });
  }

  let nextChainIndex = 0;
  const pool = Array.from(
    { length: Math.min(MAX_CONCURRENT_CHAINS, pending.length) },
    async () => {
      for (;;) {
        const entry = pending[nextChainIndex];
        nextChainIndex += 1;
        if (entry === undefined) return;
        const finalState = await runChainGuarded(
          entry.chain,
          entry.state,
          ownerEmail,
          passId,
          failure,
        );
        chainStates.set(entry.chain.id, finalState);
      }
    },
  );

  // allSettled: one rejected slot must not hide the outcome of the others. A
  // rejection here can only be a WorkerAbortError (worker cancelled) or a
  // PassInvalidatedError (the checkpoint no longer names this pass/account) —
  // runChainGuarded converts every other throw into a failed chain. Both mean
  // "stop silently": the orchestrator posts nothing.
  const settled = await Promise.allSettled(pool);
  if (settled.some((result) => result.status === "rejected")) return;

  // An abort that landed while the LAST page of each chain was committing is
  // not visible to any loop above (every chain already returned normally). It
  // must still end the pass silently instead of saving the delta cursor and
  // posting COMPLETE for a pass the caller cancelled.
  throwIfSyncAborted("full-sync/tail");

  // ---------------------------------------------------------------------
  // Phase C — terminal outcome of the whole pass.
  // ---------------------------------------------------------------------
  if (failure.incompleteSearch) {
    // Drive told us the listing itself is partial. The pages that were read
    // are committed (data is never thrown away), but the pass cannot claim to
    // mirror the library: no delta cursor, no sweep, no COMPLETE. The
    // checkpoint is dropped so the next run starts a fresh pass from page 1
    // instead of resuming a listing whose holes are permanent.
    await clearFullSyncCheckpoint();
    self.postMessage({ type: "SYNC_ERROR" });
    return;
  }

  if (failure.failedChains.size > 0) {
    // Exactly one terminal signal per exit path. No startPageToken save, no
    // sweep, no checkpoint clear: each failed chain keeps the cursor of the
    // page it never read, so the next run resumes instead of restarting.
    logWorkerError(
      LOG_MODULE,
      {
        kind: "chain-failure",
        failedCount: failure.failedChains.size,
        total: chains.length,
      },
      new Error(
        "full sync incomplete: at least one listing chain failed, the pass resumes from its checkpoints",
      ),
      "warn",
    );
    self.postMessage({ type: "SYNC_ERROR" });
    return;
  }

  if (startToken) {
    // Checkpoint persistence is PART of the pass's success: if the fresh
    // startPageToken cannot be stored, the pass must not be branded complete
    // (the next delta run would then re-consume a window this pass already
    // applied) and the cleanup sweep must not run on a pass whose checkpoint
    // is unrecorded. Report one terminal signal and stop here.
    try {
      await db.syncState.put({ key: START_PAGE_TOKEN_KEY, value: startToken });
    } catch (err) {
      logWorkerError(LOG_MODULE, { phase: "saveStartToken" }, err, "error");
      self.postMessage({ type: "SYNC_ERROR" });
      return;
    }
  }

  // The pass completed and the delta cursor now covers it: the resume data has
  // no further use. Best-effort by contract (clearFullSyncCheckpoint never
  // throws), and it must not run before the cursor is saved.
  await clearFullSyncCheckpoint();

  // Union of the ids an OLDER checkpoint recorded as unclassifiable, across
  // every chain. Only its count is used now: the protection itself is the
  // per-row `seenPassId` stamp, and `idsTruncated` is still honoured because a
  // legacy checkpoint can claim its list was dropped past a cap.
  const persistedIds = new Set<string>();
  let idsTruncated = false;
  for (const state of chainStates.values()) {
    for (const id of state.unclassifiableIds) persistedIds.add(id);
    if (state.idsTruncated) idsTruncated = true;
  }

  // One-time cleanup (Task 1 — hide-unplayable-formats): rows synced before
  // this change may hold containers the shipped engine has never been verified
  // against end to end (alac/ape/dsf/dff/wv/tak). A candidate is a non-folder
  // row of THIS account whose name has no playable extension AND which this
  // pass never saw. "Never saw" is proven by the pass stamp written with every
  // page (A4) — never by absence alone — and every candidate is CONFIRMED
  // against Drive before it is deleted (see sweepUnseenUnplayableRows).
  // Runs only at full-sync completion (delta sync never mass-deletes) and is
  // best-effort: a cleanup failure must not fail the whole sync.
  //
  // Phase A: "playable" is now BOTH kinds — isPlayableMediaFile, not
  // hasAudioExtension. An audio-only predicate here would delete every .mkv /
  // .mp4 row the union query above just inserted, so the library would appear
  // and then silently self-empty on every full sync.
  //
  // Per-user scoping (schema v10): filesV2 is now keyed [userEmail+id], so
  // the table is shared across accounts and this sweep MUST be scoped to the
  // account being synced — another account's stale-but-real non-playable row
  // belongs to THEIR mirror, and deleting it here would corrupt their library
  // until their own next full sync re-fetches everything. Rows with NO
  // userEmail are deliberately KEPT (undefined never equals ownerEmail):
  // safer to leave an unknown-owner legacy row than to mass-delete rows whose
  // ownership cannot be proven.
  //
  // Slice 3B: an abort during the sweep stops it silently. The delta cursor is
  // already saved at this point, so nothing is lost — but a COMPLETE for a pass
  // the caller aborted would be a second, contradictory terminal signal.
  try {
    await sweepUnseenUnplayableRows(ownerEmail, passId, {
      idsTruncated,
      persistedIds: persistedIds.size,
    });
  } catch (err) {
    if (err instanceof WorkerAbortError) return;
    throw err;
  }

  self.postMessage({ type: "SYNC_COMPLETE" });
}
