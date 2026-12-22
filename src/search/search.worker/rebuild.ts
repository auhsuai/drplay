import type {
  PlayCountRow,
  RecentTrackRow,
  TelegramTrackRow,
} from "../../db/db";
import { loadRealMetadata } from "../searchEngine";
import {
  resetMembershipCache,
  searchWorkerRuntime,
  searchWorkerState,
} from "./state";
import type { SearchWorkerDeps } from "./types";

// Reads the full library + real metadata and builds a fresh index. Only the
// rebuild path touches the DB, so idle workers cost nothing.
//
// Per-user scoping (schema v10): the DB read stays whole-table, but the index
// only ever sees the ACTIVE owner's rows — the email rides on every query
// frame (searchWorkerRuntime.activeOwnerEmail above) because the worker realm
// has no localStorage.
// This is the single filter point shared by the real worker and the inline
// executor. Metadata rows are scoped the SAME way (C11): they are keyed
// `metadata_<email>_<fileId>`, so loadRealMetadata() only accepts the active
// owner's prefix — a rebuild for user A can never decorate A's files with user
// B's parsed titles/covers. With no owner (`null`) it decorates nothing.
async function performRebuild(deps: SearchWorkerDeps): Promise<boolean> {
  const generation = searchWorkerRuntime.rebuildGeneration;
  const owner = searchWorkerRuntime.activeOwnerEmail;
  const telegramRead = deps.db.telegramTracks
    ? deps.db.telegramTracks.toArray()
    : Promise.resolve<TelegramTrackRow[]>([]);
  const playCountsRead = deps.db.playCounts
    ? deps.db.playCounts.toArray()
    : Promise.resolve<PlayCountRow[]>([]);
  const recentTracksRead = deps.db.recentTracks
    ? deps.db.recentTracks.toArray()
    : Promise.resolve<RecentTrackRow[]>([]);
  const [files, metaRows, telegramRows, playCounts, recentTracks] =
    await Promise.all([
      deps.db.files.toArray(),
      deps.db.metadataCache.toArray(),
      telegramRead,
      playCountsRead,
      recentTracksRead,
    ]);
  const realMeta = loadRealMetadata(owner === null ? [] : metaRows, owner);
  if (
    generation !== searchWorkerRuntime.rebuildGeneration ||
    owner !== searchWorkerRuntime.activeOwnerEmail
  ) {
    // An invalidate (or an owner switch) landed while the DB reads were in
    // flight: this snapshot is already stale, so don't publish it — the next
    // query rebuilds fresh.
    return false;
  }
  const ownerRows =
    owner === null ? files : files.filter((f) => f.userEmail === owner);
  const ownerTelegramRows =
    owner === null ? [] : telegramRows.filter((row) => row.accountId === owner);
  const ownerPlayCounts =
    owner === null ? [] : playCounts.filter((row) => row.userEmail === owner);
  const ownerRecentTracks =
    owner === null ? [] : recentTracks.filter((row) => row.userEmail === owner);
  searchWorkerState.index = deps.build(ownerRows, realMeta, ownerTelegramRows, {
    playCounts: ownerPlayCounts,
    recentTracks: ownerRecentTracks,
  });
  searchWorkerState.stale = false;
  searchWorkerState.indexOwnerEmail = owner;
  // The membership/adjacency cache describes the PREVIOUS index; a new index
  // must never be queried through it (hierarchy/moves would leak stale edges).
  resetMembershipCache();
  return true;
}

// Serializes rebuilds: concurrent queries while stale share ONE rebuild
// promise instead of racing. Resolves true when a USABLE index was published
// by that rebuild, false when it was aborted (invalidate/owner switch).
// On failure the promise is cleared but stale stays true, so the next query
// retries instead of serving a broken index.
export function ensureFreshIndex(deps: SearchWorkerDeps): Promise<boolean> {
  if (searchWorkerState.index !== null && !searchWorkerState.stale) {
    return Promise.resolve(true);
  }
  if (searchWorkerState.rebuildPromise === null) {
    searchWorkerState.rebuildPromise = performRebuild(deps).finally(() => {
      searchWorkerState.rebuildPromise = null;
    });
  }
  return searchWorkerState.rebuildPromise;
}

// Bounded attempts: an invalidate storm (bulk import) must never spin the
// handler forever. Each attempt rebuilds against the LATEST snapshot, so a
// request that keeps losing the race gives up with an empty answer instead of
// serving an index that fails the freshness check.
export const MAX_REBUILD_ATTEMPTS = 3;

// A published index may only serve a query when it was built from the CURRENT
// owner's rows and has not been invalidated since. Everything else fails
// closed (never query an index that fails this predicate).
export function isIndexUsableFor(userEmail: string): boolean {
  const st = searchWorkerState;
  return (
    st.index !== null &&
    !st.stale &&
    st.indexOwnerEmail === userEmail &&
    searchWorkerRuntime.activeOwnerEmail === userEmail
  );
}
