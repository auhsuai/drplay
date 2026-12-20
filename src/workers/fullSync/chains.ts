import { db } from "../../db/db";
import type { MediaListChain } from "../../utils/audioQuery";
import { parseDriveJson } from "../driveFetch";
import type { DriveFile as DriveFileItem } from "../driveMapping";
import { logWorkerError, WorkerAbortError } from "../workerError";
import {
  FULL_SYNC_META_KEY,
  type FullSyncChainCheckpoint,
} from "../fullSyncCheckpoint";
import { fetchDriveWithAuthRetry, throwIfSyncAborted } from "../syncState";
import {
  commitPage,
  isCurrentPassMeta,
  PassInvalidatedError,
} from "../fullSyncCommit";
import { LOG_MODULE_FILES, logPageDiagnostics } from "../fullSyncDiagnostics";
import { buildFilesUrl } from "../fullSyncRequests";
import {
  LOG_MODULE,
  NON_RESTARTABLE_CLIENT_STATUSES,
} from "./constants";
import type { SyncFailure } from "./types";

export function rejectsCheckpointPageToken(status: number): boolean {
  return (
    status >= 400 &&
    status < 500 &&
    !NON_RESTARTABLE_CLIENT_STATUSES.has(status)
  );
}

export function mustStopPass(failure: SyncFailure): boolean {
  return failure.failedChains.size > 0 || failure.incompleteSearch;
}

// Between pages the pass re-reads the meta it is writing under (slice 3B). The
// read inside the page transaction (commitPage) is the authoritative gate; this
// earlier check exists so a pass that lost its right to write stops BEFORE
// spending another Drive request on a page it cannot commit.
//
// It reads db.syncState directly — deliberately NOT readCheckpointMeta, whose
// contract is to DELETE a checkpoint owned by another account. A pass that is
// merely out of date must never destroy another account's resume data.
export async function assertPassOwnership(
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
export async function runChainGuarded(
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
