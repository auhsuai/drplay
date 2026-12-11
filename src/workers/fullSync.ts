import { db } from "../db/db";
import { upsertFileRows } from "../db/fileRows";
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
  appendUnclassifiableIds,
  clearFullSyncCheckpoint,
  createPassId,
  FULL_SYNC_CHECKPOINT_VERSION,
  newChainCheckpoint,
  readChainCheckpoints,
  readCheckpointMeta,
  writeChainCheckpoint,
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

// Statuses Drive returns for a pageToken it no longer accepts. Only a token
// RESTORED FROM A CHECKPOINT is retried from page 1: a token this pass created
// itself returning one of these is a real failure (the response stream changed
// under us), exactly as it was before the chains existed.
const INVALID_CHECKPOINT_PAGE_TOKEN_STATUSES: ReadonlySet<number> = new Set([
  400, 404, 410,
]);

/** Chains that could not finish the pass (their cursors stay resumable). */
interface SyncFailure {
  failedChains: Set<MediaListChainId>;
}

function buildFilesUrl(query: string, pageToken: string): URL {
  const url = new URL(DRIVE_FILES_URL);
  url.searchParams.append("q", query);
  url.searchParams.append("fields", `nextPageToken,files(${FILES_FIELDS})`);
  url.searchParams.append("pageSize", FILES_PAGE_SIZE);
  if (pageToken) url.searchParams.append("pageToken", pageToken);
  return url;
}

interface PageWriteResult {
  /** Rows actually written (parentless skips excluded) — checkpoint counter. */
  writtenCount: number;
  unclassifiableIds: string[];
}

// Classification + persistence of ONE page, shared by every chain. Returns null
// when the page must fail the pass (the Dexie write rejected); the caller owns
// the terminal signal.
async function persistPage(
  rawFiles: DriveFileItem[],
  ownerEmail: string,
): Promise<PageWriteResult | null> {
  // Classification precondition: a row is only ever built from a resource
  // whose name AND mimeType are usable. Without this, an absent/blank
  // mimeType defaults `isFolder` to false and the completion sweep deletes
  // the row as unsupported media (its name has no playable extension).
  // `skippedCount` keeps its historical "missing id" meaning so the log
  // below stays accurate.
  const {
    valid: validFiles,
    skippedCount,
    unclassifiable,
  } = partitionClassifiableFiles(rawFiles);
  // A page with unpersistable files is not a failure of this sync pass,
  // but dropping them silently hides data-loss from the user; emit one
  // summary line per page instead of spamming one line per file.
  if (skippedCount > 0) {
    logWorkerError(
      LOG_MODULE_FILES,
      { kind: "skip", skippedCount, total: rawFiles.length },
      new Error(`${String(skippedCount)} file(s) skipped: missing id`),
      "warn",
    );
  }

  // One aggregate line per page for the unclassifiable bucket. NOT a
  // failure: full sync keeps no cursor that could be protected (the next
  // pass re-lists everything), and failing every pass would leave the
  // library permanently unindexed. The ids are remembered (and checkpointed)
  // so the sweep below never deletes one of these rows.
  if (unclassifiable.length > 0) {
    logWorkerError(
      LOG_MODULE_FILES,
      {
        kind: "unclassifiable",
        count: unclassifiable.length,
        total: rawFiles.length,
      },
      new Error(
        `${String(unclassifiable.length)} file(s) skipped: unusable name/mimeType`,
      ),
      "warn",
    );
  }

  // Canonical-parent rule: parentId is derived INSIDE upsertFileRows
  // from parents[0] of this very response; buildOwnerRow stamps
  // ownerEmail authoritatively. Only classifiable resources reach this
  // map, so `isFolder` is never defaulted from a missing mimeType.
  const filesToUpsert = validFiles.map((f) =>
    buildOwnerRow(f, f.mimeType === FOLDER_MIME, ownerEmail),
  );

  let writtenCount = 0;
  if (filesToUpsert.length > 0) {
    try {
      const result = await upsertFileRows(filesToUpsert, ownerEmail);
      writtenCount = result.writtenCount;
      // Telemetry only: a parentless row is an intentional skip (it stays
      // out of db.files and therefore out of search), never a page failure.
      // The next pass re-lists with parents, so this self-heals.
      if (result.skippedParentlessCount > 0) {
        logWorkerError(
          LOG_MODULE_FILES,
          {
            kind: "parentless-skip",
            skippedParentlessCount: result.skippedParentlessCount,
            total: filesToUpsert.length,
          },
          new Error(
            `${String(result.skippedParentlessCount)} file(s) skipped: no provable parent (not indexed)`,
          ),
          "warn",
        );
      }
      self.postMessage({ type: "SYNC_PROGRESS" });
    } catch (err) {
      logWorkerError(
        LOG_MODULE,
        { phase: "upsertFileRows", count: filesToUpsert.length },
        err,
        "error",
      );
      return null;
    }
  }

  return {
    writtenCount,
    unclassifiableIds: unclassifiable.map((f) => f.id),
  };
}

// One chain, paged sequentially from `initialState.pageToken` (a checkpoint
// cursor on resume, "" on a fresh start). The final state is checkpointed after
// EVERY persisted page, so the next pass continues at the unread page. Never
// posts a terminal signal: the orchestrator owns the single SYNC_ERROR/COMPLETE.
async function runChain(
  chain: MediaListChain,
  initialState: FullSyncChainCheckpoint,
  ownerEmail: string,
  failure: SyncFailure,
): Promise<FullSyncChainCheckpoint> {
  let state = initialState;
  // True only for the FIRST request of a resumed chain — the one page token
  // this pass did not mint itself.
  let tokenFromCheckpoint = state.pageToken !== "";

  for (;;) {
    // Another chain already failed: stop cleanly before spending a request on
    // a page whose pass is about to be reported as failed anyway.
    if (failure.failedChains.size > 0) return state;

    // Same-page 401 retry lives in fetchDriveWithAuthRetry — the retry
    // never advances pagination (Drive leaves its cursor untouched on 401).
    const res = await fetchDriveWithAuthRetry(
      "files",
      "full-sync/" + chain.id,
      buildFilesUrl(chain.query, state.pageToken),
    );

    if (!res.ok) {
      if (
        tokenFromCheckpoint &&
        INVALID_CHECKPOINT_PAGE_TOKEN_STATUSES.has(res.status)
      ) {
        // The stored cursor expired between passes (Drive drops page tokens
        // after a while). Falling back to page 1 of THIS chain is safe: the
        // upsert is idempotent, so re-listing costs requests but never a row.
        // The token value itself is never logged.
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
      // Non-ok with no retry left (refresh refused/failed or a non-401
      // status): flag the failure so the orchestrator reports SYNC_ERROR.
      // logWorkerError here only records an error-log line, it is NOT a
      // terminal signal — reporting success would persist the fresh
      // startPageToken over a partially synced library (permanently skipping
      // the un-fetched pages) AND brand the pass complete.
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
    }>("files", res);

    const page = await persistPage(data.files || [], ownerEmail);
    if (page === null) {
      // Partial failure: stop this chain; the orchestrator reports SYNC_ERROR
      // and the cursor stays at the page that was never persisted.
      failure.failedChains.add(chain.id);
      return state;
    }

    state = {
      ...state,
      pageToken: data.nextPageToken ?? "",
      pagesWritten: state.pagesWritten + 1,
      filesWritten: state.filesWritten + page.writtenCount,
    };
    if (page.unclassifiableIds.length > 0) {
      state = appendUnclassifiableIds(state, page.unclassifiableIds);
    }

    // Rows are already written (bulkPut on [userEmail+id] is idempotent), so a
    // failed checkpoint write must NOT fail the pass: the next resume simply
    // replays at most one page, without losing or duplicating a row.
    try {
      await writeChainCheckpoint(chain.id, state);
    } catch (err) {
      logWorkerError(
        LOG_MODULE,
        { kind: "checkpoint-write", chain: chain.id },
        err,
        "warn",
      );
    }

    if (state.pageToken === "") return state;
  }
}

// Wraps one chain so a throw is converted into a failed chain, except a worker
// abort → the pass stops silently (the orchestrator posts nothing).
async function runChainGuarded(
  chain: MediaListChain,
  initialState: FullSyncChainCheckpoint,
  ownerEmail: string,
  failure: SyncFailure,
): Promise<FullSyncChainCheckpoint> {
  try {
    return await runChain(chain, initialState, ownerEmail, failure);
  } catch (err) {
    if (err instanceof WorkerAbortError) throw err;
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
  const failure: SyncFailure = { failedChains: new Set() };
  const chainStates = new Map<MediaListChainId, FullSyncChainCheckpoint>();
  const pending: Array<{
    chain: MediaListChain;
    state: FullSyncChainCheckpoint;
  }> = [];

  for (const chain of chains) {
    const restored = stored.get(chain.id);
    if (restored !== undefined && restored.pageToken === "") {
      // Finished in an earlier run of the SAME pass: no request, but its
      // unclassifiable ids still participate in the sweep below.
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
          failure,
        );
        chainStates.set(entry.chain.id, finalState);
      }
    },
  );

  // allSettled: one rejected slot must not hide the outcome of the others. A
  // rejection here can only be a WorkerAbortError (runChainGuarded converts
  // every other throw into a failed chain).
  const settled = await Promise.allSettled(pool);
  if (settled.some((result) => result.status === "rejected")) return;

  // ---------------------------------------------------------------------
  // Phase C — terminal outcome of the whole pass.
  // ---------------------------------------------------------------------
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

  // Union of the ids this pass could not classify, across every chain.
  const unclassifiableIds = new Set<string>();
  let idsTruncated = false;
  for (const state of chainStates.values()) {
    for (const id of state.unclassifiableIds) unclassifiableIds.add(id);
    if (state.idsTruncated) idsTruncated = true;
  }

  // One-time cleanup (Task 1 — hide-unplayable-formats): rows synced before
  // this change may hold containers the shipped engine has never been verified
  // against end to end (alac/ape/dsf/dff/wv/tak). Delete every non-folder row
  // whose name has no playable extension (folders keep their rows — isFolder
  // exempts them even though their names have no media extension). Runs only
  // at full-sync completion (delta sync never mass-deletes) and is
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
  // S-02: ids this pass could not classify are excluded. Such a file has no
  // trustworthy `isFolder`, so a row already stored for it (e.g. a folder
  // written before the classification precondition existed) is exempt: its
  // name has no playable extension, so the sweep would delete a real folder
  // and orphan its whole subtree. A cleanup failure must not fake a successful
  // sweep — the catch below still logs it (unchanged).
  if (idsTruncated) {
    // The persisted id set overflowed its cap, so it is an INCOMPLETE
    // protection list: sweeping now could delete a real folder whose id was
    // dropped. Skipping one cleanup is recoverable; deleting a folder is not.
    logWorkerError(
      LOG_MODULE,
      {
        kind: "sweep-skipped-id-truncated",
        persistedIds: unclassifiableIds.size,
      },
      new Error(
        "cleanup sweep skipped: the unclassifiable id list was truncated",
      ),
      "warn",
    );
  } else {
    try {
      await db.files
        .filter(
          (f) =>
            f.userEmail === ownerEmail &&
            !unclassifiableIds.has(f.id) &&
            !f.isFolder &&
            !isPlayableMediaFile(f.name),
        )
        .delete();
    } catch (err) {
      logWorkerError(LOG_MODULE, { phase: "cleanupNonPlayable" }, err, "warn");
    }
  }

  self.postMessage({ type: "SYNC_COMPLETE" });
}
