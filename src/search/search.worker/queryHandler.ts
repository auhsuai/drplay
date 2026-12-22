import type { SearchQueryScope } from "../searchEngine";
import {
  ensureFreshIndex,
  isIndexUsableFor,
  MAX_REBUILD_ATTEMPTS,
} from "./rebuild";
import {
  resolveMembership,
  searchWorkerRuntime,
  searchWorkerState,
} from "./state";
import type { SearchWorkerDeps, SearchWorkerRequest } from "./types";

// Classified error surfacing: every failure posts {type:'error'} with the
// failing phase in the message so the main thread can log with context.
function errorMessage(prefix: string, err: unknown): string {
  return `${prefix}: ${err instanceof Error ? err.message : String(err)}`;
}

export async function handleQuery(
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
