import { db } from "../../db/db";
import { buildSearchIndex, queryIndexWithStats } from "../searchEngine";
import { handleQuery } from "./queryHandler";
import {
  resetMembershipCache,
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
