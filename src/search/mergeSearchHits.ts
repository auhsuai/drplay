import { sortByFields } from "./hitSort";
import type { SearchSortSpec, SortableHitFields } from "./hitSort";
import type { SearchHit } from "./searchEngine";
import { EMPTY_PINNED_IDS, PIN_GROUP, pinGroupRank } from "../utils/pinSort";

// Merge step for hybrid search (S4): the local MiniSearch list plus the remote
// Drive list become ONE list the UI can render.
//
// Two sources, two very different hits:
// - local: real relevance score and real metadata title/artist;
// - remote: score 0 / artist null / title = filename minus extension (see
//   driveRowToSearchHit).
// So the merge NEVER re-ranks: it dedupes by id with local winning outright,
// then hands the combined list to the SAME sorter the engine uses
// (sortByFields). Relevance there is a stable partition (folders first, incoming
// order preserved inside each group), which is exactly the plan's decision 7:
// local order first, remote order after, within each folder/file group. No
// second comparator is allowed to exist here.
//
// Pure by construction: no network, no db, no global state, and neither input
// array nor the sort spec is mutated (the sorter returns a fresh array).

export interface MergeSearchOptions {
  /** Matches local engine báo TRƯỚC cap (totalMatches của worker), nếu có. */
  localTotalMatches?: number | undefined;
  /** Local engine đã cắt cap chưa (truncated của worker). */
  localTruncated?: boolean | undefined;
}

export interface MergeSearchResult {
  /** Danh sách cuối cùng đã sort + cắt cap; local thắng khi trùng id. */
  hits: SearchHit[];
  /** Số hit remote THỰC SỰ được thêm (sau khử trùng). */
  addedFromRemote: number;
  /** Tổng số match trước khi cắt cap (local total + remote thêm mới). */
  totalMatches: number;
  /** true khi cap đã bỏ bớt thứ người dùng không thấy được. */
  truncated: boolean;
}

// The sorter's view of a hit: only the fields the ordering rules read, so the
// merge cannot accidentally sort by something the engine ignores.
// Same source-aware identity rule as the library: a Drive hit and a Telegram
// track may share the raw id without collapsing into one row.
function hitIdentity(hit: Pick<SearchHit, "id" | "sourceKind">): string {
  return hit.sourceKind === "telegram" ? `telegram:${hit.id}` : hit.id;
}

function toSortableFields(hit: SearchHit): SortableHitFields {
  const fields: SortableHitFields = { isFolder: hit.isFolder, name: hit.name };
  // exactOptionalPropertyTypes: keep "absent" and "undefined" identical to the
  // sorter, which treats both as invalid (pinned to the bottom).
  if (hit.size !== undefined) fields.size = hit.size;
  if (hit.modifiedTime !== undefined) fields.modifiedTime = hit.modifiedTime;
  return fields;
}

// Page size. `slice(0, NaN)` returns [] and `slice(0, -1)` drops the tail, so a
// bad cap is normalized instead of silently returning nonsense: non-finite
// (NaN/±Infinity) means "show nothing", and fractional/negative values are
// clamped to a whole non-negative count.
function toCap(limit: number): number {
  if (!Number.isFinite(limit)) return 0;
  return Math.max(0, Math.trunc(limit));
}

/**
 * Merge local and remote hits into the final, sorted, capped page.
 *
 * Dedupe: an id already claimed by a local hit is never re-added from remote,
 * so the local object (real score/title/artist) survives verbatim. Remote hits
 * that repeat an id inside their own list collapse to the first one too.
 * Local hits are never dropped — the engine is the unique-id source, and it is
 * better to show a hit the engine produced than to police it here.
 *
 * @param localHits engine hits, already in the user's sort order.
 * @param remoteHits scope-filtered Drive hits, in Drive's order.
 * @param sort the SAME spec sent to the engine.
 * @param limit maximum rows to return; 0/negative/non-finite means an empty page.
 * @param options the worker's pre-cap bookkeeping, when available.
 * @param pinnedIds live pinned ids; orders the 4 pin groups BEFORE the cap.
 */
export function mergeSearchHits(
  localHits: readonly SearchHit[],
  remoteHits: readonly SearchHit[],
  sort: SearchSortSpec,
  limit: number,
  options?: MergeSearchOptions,
  pinnedIds: ReadonlySet<string> = EMPTY_PINNED_IDS,
): MergeSearchResult {
  // Local first: every local id is claimed before any remote hit is considered,
  // which is what makes "local wins" true regardless of remote order.
  const merged: SearchHit[] = [...localHits];
  const claimedIds = new Set<string>();
  for (const hit of localHits) claimedIds.add(hitIdentity(hit));

  let addedFromRemote = 0;
  for (const hit of remoteHits) {
    const identity = hitIdentity(hit);
    if (claimedIds.has(identity)) continue;
    claimedIds.add(identity);
    merged.push(hit);
    addedFromRemote += 1;
  }

  // Pin groups are the primary order: pinned folder > folder > pinned file >
  // file. Partitioning first and sorting each bucket with the SAME sorter
  // keeps the selected search sort inside each group (rank already encodes
  // folder-first, so a bucket is single-kind and the sorter orders within it).
  // This runs BEFORE the cap so a pinned hit can never be sliced away.
  const pinnedFolders: SearchHit[] = [];
  const folders: SearchHit[] = [];
  const pinnedFiles: SearchHit[] = [];
  const files: SearchHit[] = [];
  for (const hit of merged) {
    switch (pinGroupRank(hit, pinnedIds)) {
      case PIN_GROUP.PINNED_FOLDER:
        pinnedFolders.push(hit);
        break;
      case PIN_GROUP.FOLDER:
        folders.push(hit);
        break;
      case PIN_GROUP.PINNED_FILE:
        pinnedFiles.push(hit);
        break;
      case PIN_GROUP.FILE:
        files.push(hit);
        break;
    }
  }
  // One ordering for both sources. Relevance keeps `merged`'s order inside each
  // group (local before remote), because the sorter only partitions.
  const sorted = [pinnedFolders, folders, pinnedFiles, files]
    .filter((group) => group.length > 0)
    .flatMap((group) => sortByFields(group, toSortableFields, sort));
  const hits = sorted.slice(0, toCap(limit));

  // Local matches the worker counted but did not return still count as matches;
  // remote hits dropped as duplicates were never matches of their own.
  const localTotalMatches = options?.localTotalMatches ?? localHits.length;

  return {
    hits,
    addedFromRemote,
    totalMatches: localTotalMatches + addedFromRemote,
    // Either half can be the reason the user sees less than exists.
    truncated: options?.localTruncated === true || sorted.length > hits.length,
  };
}
