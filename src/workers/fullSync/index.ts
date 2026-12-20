import { db } from "../../db/db";
import {
  getMediaListChains,
  type MediaListChain,
  type MediaListChainId,
} from "../../utils/audioQuery";
import { parseDriveJson } from "../driveFetch";
import { logWorkerError, WorkerAbortError } from "../workerError";
import {
  clearFullSyncCheckpoint,
  createPassId,
  FULL_SYNC_CHECKPOINT_VERSION,
  newChainCheckpoint,
  readChainCheckpoints,
  readCheckpointMeta,
  writeCheckpointMeta,
  type FullSyncChainCheckpoint,
} from "../fullSyncCheckpoint";
import {
  DRIVE_START_PAGE_TOKEN_URL,
  fetchDriveWithAuthRetry,
  hasCurrentToken,
  START_PAGE_TOKEN_KEY,
  throwIfSyncAborted,
} from "../syncState";
import { runChainGuarded } from "./chains";
import { LOG_MODULE, MAX_CONCURRENT_CHAINS } from "./constants";
import { sweepUnseenUnplayableRows } from "./sweep";
import type { SyncFailure } from "./types";

export { PassInvalidatedError } from "../fullSyncCommit";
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
