import { db } from "../../db/db";
import { buildSearchIndex, queryIndexWithStats } from "../searchEngine";
import type { SearchQueryScope } from "../searchEngine";
import {
  ensureFreshIndex,
  MAX_REBUILD_ATTEMPTS,
  isIndexUsableFor,
} from "./rebuild";
import {
  resetMembershipCache,
  resolveMembership,
  searchWorkerRuntime,
  searchWorkerState,
} from "./state";
import { failClosedQueryRequestId, isSearchWorkerRequest } from "./wireGuards";
import type { SearchWorkerDeps, SearchWorkerRequest } from "./types";

export {
  createSearchWorkerState,
  resetSearchWorkerState,
  searchWorkerState,
} from "./state";
export { isSearchWorkerRequest, isSearchWorkerResponse } from "./wireGuards";

export type {
  SearchQueryContext,
  SearchWorkerDeps,
  SearchWorkerRequest,
  SearchWorkerResponse,
  SearchWorkerState,
} from "./types";

// Classified error surfacing: every failure posts {type:'error'} with the
// failing phase in the message so the main thread can log with context.
function errorMessage(prefix: string, err: unknown): string {
  return `${prefix}: ${err instanceof Error ? err.message : String(err)}`;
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
    if (searchWorkerRuntime.activeOwnerEmail !== msg.userEmail) {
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
      searchWorkerRuntime.rebuildGeneration++;
      // The cached membership describes the OLD index — any index change
      // (file added/removed/moved) invalidates it together with the index.
      resetMembershipCache();
      return;
    case "query":
      if (msg.userEmail !== searchWorkerRuntime.activeOwnerEmail) {
        // Account switch: the current index belongs to the previous owner, so
        // it must not serve this (or any) query. Force a fresh scoped rebuild
        // and abort any in-flight rebuild that would publish the old owner's
        // snapshot (same generation guard as invalidate).
        searchWorkerRuntime.activeOwnerEmail = msg.userEmail;
        searchWorkerState.stale = true;
        searchWorkerRuntime.rebuildGeneration++;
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
