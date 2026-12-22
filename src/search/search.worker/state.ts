import type MiniSearch from "minisearch";
import { buildParentToChildren, computeRootMembership } from "../searchEngine";
import type { SearchDoc } from "../searchEngine";
import type { SearchWorkerState } from "./types";

export function createSearchWorkerState(): SearchWorkerState {
  return {
    index: null,
    stale: true,
    rebuildPromise: null,
    indexOwnerEmail: null,
  };
}

export const searchWorkerState: SearchWorkerState = createSearchWorkerState();

export const searchWorkerRuntime = {
  // Bumped on every invalidate so an in-flight rebuild can detect that its DB
  // snapshot predates the invalidation and must not publish a stale index.
  rebuildGeneration: 0,
  // The account the current index was built for. The worker realm has no
  // localStorage, so the owner rides on every query frame (same pattern as the
  // sync worker's "userEmail on the wire frame"); a change forces a rebuild
  // scoped to the new owner before anything is served.
  activeOwnerEmail: null as string | null,
};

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

export function resetMembershipCache(): void {
  membershipCache = null;
}

// Resolves (or reuses) the cached membership artifacts for this query frame.
// rootIds are deduped/sorted by the signature; an EMPTY list yields an empty
// membership (fail closed — the caller answers [] without touching the
// index) without paying for a BFS.
export function resolveMembership(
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
  searchWorkerRuntime.rebuildGeneration = 0;
  searchWorkerRuntime.activeOwnerEmail = null;
  resetMembershipCache();
}
