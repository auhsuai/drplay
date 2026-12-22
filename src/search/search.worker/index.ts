import type MiniSearch from "minisearch";
import { db } from "../../db/db";
import type {
  PlayCountRow,
  RecentTrackRow,
  TelegramTrackRow,
} from "../../db/db";
import {
  buildSearchIndex,
  buildParentToChildren,
  computeRootMembership,
  loadRealMetadata,
  queryIndexWithStats,
} from "../searchEngine";
import type { SearchDoc, SearchQueryScope } from "../searchEngine";
import { failClosedQueryRequestId, isSearchWorkerRequest } from "./wireGuards";
import type {
  SearchWorkerDeps,
  SearchWorkerRequest,
  SearchWorkerState,
} from "./types";

export { isSearchWorkerRequest, isSearchWorkerResponse } from "./wireGuards";

export type {
  SearchQueryContext,
  SearchWorkerDeps,
  SearchWorkerRequest,
  SearchWorkerResponse,
  SearchWorkerState,
} from "./types";

export function createSearchWorkerState(): SearchWorkerState {
  return {
    index: null,
    stale: true,
    rebuildPromise: null,
    indexOwnerEmail: null,
  };
}

export const searchWorkerState: SearchWorkerState = createSearchWorkerState();

// Bumped on every invalidate so an in-flight rebuild can detect that its DB
// snapshot predates the invalidation and must not publish a stale index.
let rebuildGeneration = 0;

// The account the current index was built for. The worker realm has no
// localStorage, so the owner rides on every query frame (same pattern as the
// sync worker's "userEmail on the wire frame"); a change forces a rebuild
// scoped to the new owner before anything is served.
let activeOwnerEmail: string | null = null;

// Root-membership cache (B1.3): the O(n) BFS over the whole index reruns only
// when the owner, the root set, or the index generation changes — NOT on
// every keystroke. Signature = owner + sorted root ids.
let membershipCache: {
  signature: string;
  parentToChildren: Map<string, Set<string>>;
  inRootIds: Set<string>;
} | null = null;

function membershipSignature(ownerEmail: string, rootIds: string[]): string {
  return `${ownerEmail}|${[...rootIds].sort().join("|")}`;
}

function resetMembershipCache(): void {
  membershipCache = null;
}

// Resolves (or reuses) the cached membership artifacts for this query frame.
// rootIds are deduped/sorted by the signature; an EMPTY list yields an empty
// membership (fail closed — the caller answers [] without touching the
// index) without paying for a BFS.
function resolveMembership(
  index: MiniSearch<SearchDoc>,
  ownerEmail: string,
  rootIds: string[],
): {
  parentToChildren: Map<string, Set<string>>;
  inRootIds: Set<string>;
} | null {
  if (rootIds.length === 0) return null;
  const signature = membershipSignature(ownerEmail, rootIds);
  if (membershipCache && membershipCache.signature === signature) {
    return membershipCache;
  }
  const parentToChildren = buildParentToChildren(index);
  const inRootIds = computeRootMembership(index, parentToChildren, rootIds);
  membershipCache = { signature, parentToChildren, inRootIds };
  return membershipCache;
}

// Test seam: wipes the module-level index state between test cases.
export function resetSearchWorkerState(): void {
  searchWorkerState.index = null;
  searchWorkerState.stale = true;
  searchWorkerState.rebuildPromise = null;
  searchWorkerState.indexOwnerEmail = null;
  rebuildGeneration = 0;
  activeOwnerEmail = null;
  resetMembershipCache();
}

// Classified error surfacing: every failure posts {type:'error'} with the
// failing phase in the message so the main thread can log with context.
function errorMessage(prefix: string, err: unknown): string {
  return `${prefix}: ${err instanceof Error ? err.message : String(err)}`;
}

// Reads the full library + real metadata and builds a fresh index. Only the
// rebuild path touches the DB, so idle workers cost nothing.
//
// Per-user scoping (schema v10): the DB read stays whole-table, but the index
// only ever sees the ACTIVE owner's rows — the email rides on every query
// frame (activeOwnerEmail above) because the worker realm has no localStorage.
// This is the single filter point shared by the real worker and the inline
// executor. Metadata rows are scoped the SAME way (C11): they are keyed
// `metadata_<email>_<fileId>`, so loadRealMetadata() only accepts the active
// owner's prefix — a rebuild for user A can never decorate A's files with user
// B's parsed titles/covers. With no owner (`null`) it decorates nothing.
async function performRebuild(deps: SearchWorkerDeps): Promise<boolean> {
  const generation = rebuildGeneration;
  const owner = activeOwnerEmail;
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
  if (generation !== rebuildGeneration || owner !== activeOwnerEmail) {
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
function ensureFreshIndex(deps: SearchWorkerDeps): Promise<boolean> {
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
const MAX_REBUILD_ATTEMPTS = 3;

// A published index may only serve a query when it was built from the CURRENT
// owner's rows and has not been invalidated since. Everything else fails
// closed (never query an index that fails this predicate).
function isIndexUsableFor(userEmail: string): boolean {
  const st = searchWorkerState;
  return (
    st.index !== null &&
    !st.stale &&
    st.indexOwnerEmail === userEmail &&
    activeOwnerEmail === userEmail
  );
}

async function handleQuery(
  msg: Extract<SearchWorkerRequest, { type: "query" }>,
  deps: SearchWorkerDeps,
): Promise<void> {
  if (msg.query.trim() === "") {
    // Empty queries never touch the index — the UI shows the normal listing.
    deps.post({ type: "results", requestId: msg.requestId, hits: [] });
    return;
  }
  // Root scope (I1/B2): an empty rootIds list fails closed — no hits —
  // without touching the index at all (no rebuild, no BFS). The context is
  // mandatory on the wire, so there is no unscoped path left.
  const context = msg.context;
  if (context.rootIds.length === 0) {
    deps.post({ type: "results", requestId: msg.requestId, hits: [] });
    return;
  }
  for (let attempt = 0; attempt < MAX_REBUILD_ATTEMPTS; attempt += 1) {
    let published = false;
    try {
      published = await ensureFreshIndex(deps);
    } catch (err) {
      deps.post({
        type: "error",
        requestId: msg.requestId,
        message: errorMessage("rebuild-failed", err),
      });
      return;
    }
    if (isIndexUsableFor(msg.userEmail)) break;
    // Owner mismatch is permanent for THIS request (the frame belongs to the
    // previous account): answer empty, never retry against the new owner.
    if (activeOwnerEmail !== msg.userEmail) {
      deps.post({ type: "results", requestId: msg.requestId, hits: [] });
      return;
    }
    // Nothing was published and this was the last attempt: give up with a
    // SAFE empty answer (never an index that failed the freshness check).
    if (!published && attempt === MAX_REBUILD_ATTEMPTS - 1) {
      deps.post({ type: "results", requestId: msg.requestId, hits: [] });
      return;
    }
    // Otherwise loop: the next ensureFreshIndex() rebuilds from the snapshot
    // taken after the invalidate that aborted the previous attempt.
  }
  // Final re-assertion after the loop (a concurrent rebuild/invalidate may
  // have landed between the last await and this point).
  if (!isIndexUsableFor(msg.userEmail) || searchWorkerState.index === null) {
    deps.post({ type: "results", requestId: msg.requestId, hits: [] });
    return;
  }
  try {
    const membership = resolveMembership(
      searchWorkerState.index,
      msg.userEmail,
      context.rootIds,
    );
    const scope: SearchQueryScope = {
      mode: context.mode,
      rootIds: context.rootIds,
      ...(context.currentFolderId !== undefined
        ? { currentFolderId: context.currentFolderId }
        : {}),
      ...(membership ?? {}),
      filterLanguage: context.filterLanguage,
      ...(context.rootNames !== undefined
        ? { rootNames: context.rootNames }
        : {}),
      ...(context.rootSources !== undefined
        ? { rootSources: context.rootSources }
        : {}),
    };
    const sortSpec = { field: context.sortField, dir: context.sortDir };
    const result = deps.query(
      searchWorkerState.index,
      msg.query,
      msg.limit,
      scope,
      sortSpec,
    );
    // ADDITIVE wire field: `hits` keeps its meaning and order (the engine
    // sorts before slicing), and the pre-slice count + truncation flag ride
    // alongside so the UI can admit the list is capped. The fail-closed empty
    // answers above still post the LEGACY shape, so old frames stay valid.
    deps.post({
      type: "results",
      requestId: msg.requestId,
      hits: result.hits,
      totalMatches: result.totalMatches,
      truncated: result.truncated,
    });
  } catch (err) {
    deps.post({
      type: "error",
      requestId: msg.requestId,
      message: errorMessage("query-failed", err),
    });
  }
}

export async function handleSearchWorkerMessage(
  msg: SearchWorkerRequest,
  deps: SearchWorkerDeps,
): Promise<void> {
  if (!isSearchWorkerRequest(msg)) {
    const requestId = failClosedQueryRequestId(msg);
    if (requestId !== null) {
      deps.post({ type: "results", requestId, hits: [] });
    }
    return;
  }
  switch (msg.type) {
    case "init":
      deps.post({ type: "ready" });
      return;
    case "invalidate":
      searchWorkerState.stale = true;
      rebuildGeneration++;
      // The cached membership describes the OLD index — any index change
      // (file added/removed/moved) invalidates it together with the index.
      resetMembershipCache();
      return;
    case "query":
      if (msg.userEmail !== activeOwnerEmail) {
        // Account switch: the current index belongs to the previous owner, so
        // it must not serve this (or any) query. Force a fresh scoped rebuild
        // and abort any in-flight rebuild that would publish the old owner's
        // snapshot (same generation guard as invalidate).
        activeOwnerEmail = msg.userEmail;
        searchWorkerState.stale = true;
        rebuildGeneration++;
        resetMembershipCache();
      }
      await handleQuery(msg, deps);
      return;
  }
}

// Worker glue — attached ONLY inside a real worker scope (window absent), so
// importing this module on the main thread (the hook's inline fallback) never
// installs a stray window 'message' listener.
if (typeof self !== "undefined" && typeof window === "undefined") {
  const workerDeps: SearchWorkerDeps = {
    db: {
      files: db.files,
      metadataCache: db.metadataCache,
      telegramTracks: db.telegramTracks,
      playCounts: db.playCounts,
      recentTracks: db.recentTracks,
    },
    build: buildSearchIndex,
    query: queryIndexWithStats,
    post: (r) => {
      self.postMessage(r);
    },
  };
  self.onmessage = (e: MessageEvent) => {
    if (!isSearchWorkerRequest(e.data)) {
      const requestId = failClosedQueryRequestId(e.data);
      if (requestId !== null) {
        self.postMessage({ type: "results", requestId, hits: [] });
      }
      return;
    }
    void handleSearchWorkerMessage(e.data, workerDeps);
  };
}
