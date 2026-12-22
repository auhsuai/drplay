import type { SearchQueryContext } from "../../search/search.worker";
import { IDENTITY_SEPARATOR } from "./constants";
type ContextShape = SearchQueryContext;
import type { SearchStatus, StoredResult, StoredSettlement } from "./types";

// Cap bookkeeping off the wire, validated here so a malformed frame can never
// reach the view. Fail closed: an absent, wrong-typed, non-finite or negative
// `totalMatches` is DROPPED (treated as "unknown"), and `truncated` is only
// ever true when the frame explicitly said so for a usable count. Old frames
// therefore read exactly like "not truncated" instead of throwing.
export function readTruncation(response: {
  totalMatches?: unknown;
  truncated?: unknown;
}): { totalMatches: number | undefined; truncated: boolean } {
  const raw = response.totalMatches;
  const totalMatches =
    typeof raw === "number" &&
    Number.isFinite(raw) &&
    raw >= 0 &&
    Number.isInteger(raw)
      ? raw
      : undefined;
  return {
    totalMatches,
    truncated: totalMatches !== undefined && response.truncated === true,
  };
}

export function buildRootsKey(rootIds: readonly string[]): string {
  return [...rootIds].sort().join(IDENTITY_SEPARATOR);
}

export function buildRootMetaKey(
  rootNames: ContextShape["rootNames"],
  rootSources: ContextShape["rootSources"],
): string {
  const names = Object.entries(rootNames ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const sources = Object.entries(rootSources ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (names.length === 0 && sources.length === 0) return "";
  return JSON.stringify({ names, sources });
}

export function buildSearchIdentity(
  query: string,
  accountEmail: string,
  rootsKey: string,
  mode: ContextShape["mode"],
  currentFolderId: ContextShape["currentFolderId"],
  sortField: ContextShape["sortField"],
  sortDir: ContextShape["sortDir"],
  filterLanguage: ContextShape["filterLanguage"] = "en",
  rootMetaKey = "",
): string {
  return [
    query,
    accountEmail,
    rootsKey,
    mode,
    currentFolderId ?? "",
    sortField,
    sortDir,
    filterLanguage,
    rootMetaKey,
  ].join(IDENTITY_SEPARATOR);
}

// Root ids derived from the CONTENT key, not the caller's array identity: a
// caller that builds the array inline on every render must not make the
// dispatch effect re-fire (that would bump the requestId per render forever).
export function buildPostedRootIds(rootsKey: string): string[] {
  return rootsKey === ""
    ? []
    : rootsKey.split(IDENTITY_SEPARATOR).filter(Boolean);
}

export function buildDispatchFrame(
  query: string,
  limit: number,
  accountEmail: string,
  mode: ContextShape["mode"],
  currentFolderId: ContextShape["currentFolderId"],
  sortField: ContextShape["sortField"],
  sortDir: ContextShape["sortDir"],
  postedRootIds: string[],
  filterLanguage: ContextShape["filterLanguage"] = "en",
  rootNames?: ContextShape["rootNames"],
  rootSources?: ContextShape["rootSources"],
) {
  return {
    query,
    limit,
    // Same value the identity above uses, so the index scope and the result
    // identity can never disagree about the owner.
    userEmail: accountEmail,
    context: {
      mode,
      rootIds: postedRootIds,
      ...(currentFolderId !== undefined ? { currentFolderId } : {}),
      sortField,
      sortDir,
      filterLanguage,
      ...(rootNames !== undefined ? { rootNames } : {}),
      ...(rootSources !== undefined ? { rootSources } : {}),
    },
  };
}

// Render-derived exposure rule: a result is only visible while it belongs to
// BOTH the identity and the epoch being rendered. Returning to an earlier
// identity (clear -> retype, scope round-trip) yields a fresh epoch, so the
// old hits stay hidden until the new request answers — no effect, no
// debounce, no round-trip.
// ONE exposure predicate for hits AND cap bookkeeping: a stored result is
// visible only while it belongs to BOTH the identity and the epoch being
// rendered, so a stale frame's counts are structurally unable to reach the
// view.
export function resolveExposedResult(
  result: StoredResult | null,
  identity: string,
  epoch: number,
): StoredResult | null {
  return result !== null &&
    result.identity === identity &&
    result.epoch === epoch
    ? result
    : null;
}

// Status uses the SAME identity+epoch exposure predicate as `hits`: a
// settlement only counts for the lifecycle being rendered, so a response
// that answers an older request can never end the current one's pending
// state. A non-empty query with no matching settlement reads "pending".
export function resolveSearchStatus(
  query: string,
  settled: StoredSettlement | null,
  identity: string,
  epoch: number,
): SearchStatus {
  if (query.trim() === "") return "idle";
  return settled !== null &&
    settled.identity === identity &&
    settled.epoch === epoch
    ? settled.status
    : "pending";
}

export function resolveSearchTotalMatches(
  query: string,
  exposed: StoredResult | null,
): number | undefined {
  if (query.trim() === "") return undefined;
  return exposed?.totalMatches;
}

export function resolveSearchTruncated(
  query: string,
  exposed: StoredResult | null,
): boolean {
  if (query.trim() === "") return false;
  return exposed?.truncated === true;
}
