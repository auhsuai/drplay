import MiniSearch from "minisearch";
import { normalizeText } from "../../utils/normalizeText";
import { evaluateCompiledFilter } from "../filters";
import { analyzeSearchQuery } from "../filterQuery";
import { filterableItemFromStoredFields } from "../filterAdapter";
import { sortByFields } from "../hitSort";
import type { SearchSortSpec, SortableHitFields } from "../hitSort";
import { stripExtension } from "../../utils/metadata/pipelineHelpers";
import { parseRootCapabilities } from "../../utils/rootFolders";
import type { RootSource } from "../../utils/rootFolders";
import {
  parseTelegramTopicFolderId,
  telegramRootId,
} from "../../utils/telegramTrackMapping";
import {
  DEFAULT_RELEVANCE,
  EMPTY_QUERY_RESULT,
  FUZZY,
  VIRTUAL_ROOT_ID,
} from "./constants";
import {
  buildParentToChildren,
  computeRootMembership,
  computeSubtreeIds,
  type SearchResultLike,
} from "./scoping";
import type {
  SearchDoc,
  SearchHit,
  SearchQueryResult,
  SearchQueryScope,
} from "./types";

/**
 * Compile-time exhaustiveness guard for mode unions: reaching it means a new
 * variant was added to a union without a branch, which must fail the build
 * instead of silently falling through to some other mode's behaviour.
 */
export function assertNever(value: never): never {
  throw new Error(`unhandled variant: ${String(value)}`);
}

// Whitespace-split + normalization: one token per non-empty term, normalized
// to the same term space used at index time (processTerm).
function tokenizeQuery(query: string): string[] {
  return query.split(/\s+/).filter(Boolean).map(normalizeText);
}

// ---- Sorting (B3) ----------------------------------------------------------
// Sorts the FULL filtered result set BEFORE the caller slices to the limit.
// The ordering rules themselves live in ./hitSort (shared with the Drive
// results merged on the main thread); this adapter only maps MiniSearch's
// stored fields onto the sorter's shape. Folders-first, direction, invalid-pin
// and stability semantics are all the shared sorter's.
function sortResults(
  results: SearchResultLike[],
  index: MiniSearch<SearchDoc>,
  sort: SearchSortSpec,
): SearchResultLike[] {
  return sortByFields(
    results,
    (result): SortableHitFields => {
      // MiniSearch types stored fields as Record<string, unknown> (v7.2.0), so
      // each field is narrowed here; the sorter then stays type-safe.
      const stored = index.getStoredFields(result.id);
      const fields: SortableHitFields = {
        isFolder: stored?.isFolder === true,
        name: typeof stored?.name === "string" ? stored.name : "",
      };
      if (typeof stored?.size === "number") fields.size = stored.size;
      if (typeof stored?.modifiedTime === "string")
        fields.modifiedTime = stored.modifiedTime;
      return fields;
    },
    sort,
  );
}

export function queryIndex(
  index: MiniSearch<SearchDoc>,
  query: string,
  limit: number,
  scope?: SearchQueryScope,
  sort?: SearchSortSpec,
): SearchHit[] {
  return queryIndexWithStats(index, query, limit, scope, sort).hits;
}

// Same query as `queryIndex`, plus the cap bookkeeping the UI needs to admit
// that its list is truncated. The cap semantics are untouched: the FULL match
// set is sorted first, then sliced to `limit`.
export function queryIndexWithStats(
  index: MiniSearch<SearchDoc>,
  query: string,
  limit: number,
  scope?: SearchQueryScope,
  sort?: SearchSortSpec,
): SearchQueryResult {
  if (query.trim() === "") return EMPTY_QUERY_RESULT;

  // Root scope resolution (B1/B2): a scope is MANDATORY — there is no
  // unscoped global path left, so a caller that forgets it fails closed
  // instead of leaking the whole library. An EMPTY rootIds likewise fails
  // closed (present but zero valid roots).
  if (scope === undefined) return EMPTY_QUERY_RESULT;
  const analyzed = analyzeSearchQuery(query, scope.filterLanguage ?? "en");
  // Free-text-only queries keep the EXACT legacy token path (no parser
  // normalization differences). Structured queries search only free-text
  // tokens; invalid conditions are ignored while valid ones still filter.
  const searchText = analyzed.isFreeTextOnly
    ? tokenizeQuery(query).join(" ")
    : analyzed.freeText;
  if (searchText.trim() === "" && !analyzed.hasStructuredConditions) {
    return EMPTY_QUERY_RESULT;
  }
  const parentToChildren =
    scope.parentToChildren ?? buildParentToChildren(index);
  const inRootIds =
    scope.inRootIds ??
    (scope.rootIds.length === 0
      ? new Set<string>()
      : computeRootMembership(index, parentToChildren, scope.rootIds));
  if (inRootIds.size === 0) return EMPTY_QUERY_RESULT;
  let filterIds: Set<string> | null = null;
  let topicFolderIds: Set<string> | null = null;
  const topicFolder = parseTelegramTopicFolderId(scope.currentFolderId ?? "");
  if (
    topicFolder !== null &&
    (scope.mode === "recursive" || scope.mode === "folder")
  ) {
    const rootId = telegramRootId(topicFolder.peerId);
    if (!inRootIds.has(rootId)) return EMPTY_QUERY_RESULT;
    const topicIds = new Set<string>();
    const wildcard = index.search(MiniSearch.wildcard) as SearchResultLike[];
    for (const result of wildcard) {
      const stored = index.getStoredFields(result.id);
      if (
        stored?.sourceKind === "telegram" &&
        stored.peerId === topicFolder.peerId &&
        stored.topicId === topicFolder.topicId
      ) {
        topicIds.add(String(result.id));
      }
    }
    if (topicIds.size === 0) return EMPTY_QUERY_RESULT;
    filterIds = topicIds;
    topicFolderIds = topicIds;
  } else
    switch (scope.mode) {
      case "global": {
        // filterIds stays null → the root membership is the whole scope.
        break;
      }
      case "recursive": {
        // VIRTUAL_ROOT is the one recursive scope that intentionally means "every
        // configured root" (the synthetic multi-root container has no subtree).
        if (scope.currentFolderId === VIRTUAL_ROOT_ID) {
          // filterIds stays null → the root membership is the whole scope.
        } else if (
          scope.currentFolderId === undefined ||
          scope.currentFolderId === ""
        ) {
          // FAIL CLOSED: recursive mode without a folder id is a caller bug (a
          // frame lost its context). Degrading to the global root scope would
          // silently widen the user's search beyond the folder they are in.
          return EMPTY_QUERY_RESULT;
        } else {
          // The current folder MUST itself be inside the configured roots (B3).
          // An ancestor that lives outside every root (but happens to contain a
          // configured root deeper down) must not resurrect scoped results: the
          // intersection of its subtree with the roots is not the user's scope.
          if (!inRootIds.has(scope.currentFolderId)) return EMPTY_QUERY_RESULT;
          // Recursive mode narrows the root scope to the current folder's
          // subtree. The current folder itself is NOT part of the results — only
          // its descendants (the UI shows it as the container, not a hit).
          const subtree = computeSubtreeIds(
            parentToChildren,
            scope.currentFolderId,
          );
          subtree.delete(scope.currentFolderId);
          filterIds = subtree;
          if (filterIds.size === 0) return EMPTY_QUERY_RESULT;
        }
        break;
      }
      case "folder": {
        // Folder-only mode: exactly the direct children of the open folder, no
        // recursion and no hierarchy walk — one adjacency lookup. The folder
        // itself is never a hit because it is not in its OWN children set (no
        // delete() needed, unlike the recursive branch).
        const currentFolderId = scope.currentFolderId;
        if (currentFolderId === VIRTUAL_ROOT_ID) {
          // The synthetic multi-root container has no children of its own, so
          // its "direct children" are the configured roots themselves: a root
          // matches only by its own name, never by anything inside it.
          const rootScope = new Set<string>();
          for (const rootId of scope.rootIds) {
            if (inRootIds.has(rootId)) rootScope.add(rootId);
          }
          if (rootScope.size === 0) return EMPTY_QUERY_RESULT;
          filterIds = rootScope;
          break;
        }
        // Same fail-closed rule as recursive mode: folder mode without a real
        // folder id must never degrade into a wider scope.
        if (currentFolderId === undefined || currentFolderId === "") {
          return EMPTY_QUERY_RESULT;
        }
        // Out-of-root folder (an ancestor of a root, an unconfigured branch):
        // its children are not the user's scope.
        if (!inRootIds.has(currentFolderId)) return EMPTY_QUERY_RESULT;
        // A leaf folder (or a folder whose children are all unindexed) has an
        // empty child set: nothing can match, so fail closed without querying.
        const directChildren = parentToChildren.get(currentFolderId);
        if (directChildren === undefined || directChildren.size === 0) {
          return EMPTY_QUERY_RESULT;
        }
        filterIds = directChildren;
        break;
      }
      default: {
        return assertNever(scope.mode);
      }
    }

  // MiniSearch filter option (verified: node_modules/minisearch/dist/es/
  // index.js:1295-1301 — the filter runs while results are being assembled,
  // BEFORE the byScore sort at :1307 and before the engine's own slice, so
  // out-of-root docs can never consume a limit slot).
  const filter = filterIds
    ? (result: { id: unknown }): boolean => {
        const id = String(result.id);
        return inRootIds.has(id) && filterIds.has(id);
      }
    : (result: { id: unknown }): boolean => inRootIds.has(String(result.id));

  let results: SearchResultLike[] =
    searchText.trim() === ""
      ? index.search(MiniSearch.wildcard, { filter })
      : index.search(searchText, {
          combineWith: "AND",
          prefix: true,
          fuzzy: FUZZY,
          filter,
        });

  // Structured filters are evaluated against the INDEXED docs BEFORE sorting
  // and the limit cap, so filtered-out matches never consume result slots.
  if (analyzed.hasStructuredConditions) {
    const rootIds = new Set(scope.rootIds);
    const parentCache = new Map<string, string | undefined>();
    const parentIdOf = (id: string): string | undefined => {
      if (parentCache.has(id)) return parentCache.get(id);
      const stored = index.getStoredFields(id);
      const parentId =
        typeof stored?.parentId === "string" && stored.parentId !== ""
          ? stored.parentId
          : undefined;
      parentCache.set(id, parentId);
      return parentId;
    };
    const rootIdFor = (id: string): string | undefined => {
      let current: string | undefined = id;
      const seen = new Set<string>();
      while (current !== undefined && current !== "") {
        if (rootIds.has(current)) return current;
        if (seen.has(current)) return undefined;
        seen.add(current);
        current = parentIdOf(current);
      }
      return undefined;
    };
    let currentFolderSet: Set<string> | null = null;
    if (topicFolderIds !== null) {
      // A Telegram topic is a synthetic folder whose direct children are the
      // indexed tracks carrying its topicId; mirror the display evaluator.
      currentFolderSet = topicFolderIds;
    } else if (
      scope.currentFolderId !== undefined &&
      scope.currentFolderId !== "" &&
      scope.currentFolderId !== VIRTUAL_ROOT_ID
    ) {
      currentFolderSet = computeSubtreeIds(
        parentToChildren,
        scope.currentFolderId,
      );
      currentFolderSet.delete(scope.currentFolderId);
    }
    const nowMs = Date.now();
    results = results.filter((result) => {
      const id = String(result.id);
      const stored = index.getStoredFields(result.id);
      const rootId = rootIdFor(id);
      const rootSource = rootId ? scope.rootSources?.[rootId] : undefined;
      const rootName = rootId ? scope.rootNames?.[rootId] : undefined;
      const item = filterableItemFromStoredFields(stored, id, {
        inLibrary: inRootIds.has(id),
        inCurrentFolder: currentFolderSet?.has(id) ?? false,
        rootId,
        rootName,
        ...(rootSource !== undefined ? { source: rootSource } : {}),
      });
      return evaluateCompiledFilter(analyzed.structuredFilter, item, { nowMs })
        .matched;
    });
  }

  // Default (no sort spec) is relevance — the same folders-first partition as
  // an explicit {field:"relevance"}, so the two paths can never diverge.
  const sorted = sortResults(results, index, sort ?? DEFAULT_RELEVANCE);

  // Pre-slice truth. MiniSearch received no maxResults, so `results` is the
  // COMPLETE filtered match set and its length is the real total at zero extra
  // cost. The cap itself is untouched: sort first, then slice.
  const totalMatches = sorted.length;
  const capped = sorted.slice(0, Math.max(0, limit));

  return {
    hits: capped.map((result) => {
      // MiniSearch types stored fields as Record<string, unknown> (v7.2.0), so
      // the typed getter + typeof narrowing keeps this mapping strict-lint
      // clean.
      const stored = index.getStoredFields(result.id);
      const name = typeof stored?.name === "string" ? stored.name : "";
      const isFolder = stored?.isFolder === true;
      const storedTitle =
        typeof stored?.title === "string" ? stored.title : undefined;
      const storedArtist =
        typeof stored?.artist === "string" ? stored.artist : undefined;

      const readSource = (): RootSource | undefined => {
        if (
          stored?.sourceKind === "google" ||
          stored?.sourceKind === "telegram" ||
          stored?.sourceKind === "shared" ||
          stored?.sourceKind === "hhpanda" ||
          stored?.sourceKind === "sieutamphim" ||
          stored?.sourceKind === "sports" ||
          stored?.sourceKind === "source3"
        ) {
          return stored.sourceKind;
        }
        return undefined;
      };
      const sourceKind = readSource();
      const source: RootSource | undefined =
        stored?.source === "google" ||
        stored?.source === "telegram" ||
        stored?.source === "shared" ||
        stored?.source === "hhpanda" ||
        stored?.source === "sieutamphim" ||
        stored?.source === "sports" ||
        stored?.source === "source3"
          ? stored.source
          : undefined;
      const hit: SearchHit = {
        id:
          typeof stored?.hitId === "string" ? stored.hitId : String(result.id),
        score: result.score,
        name,
        isFolder,
        // Real title when present; else filename minus extension (folders keep
        // their full name).
        title: storedTitle ?? (isFolder ? name : stripExtension(name)),
        artist: storedArtist ?? null,
        parentId: typeof stored?.parentId === "string" ? stored.parentId : "",
        mimeType: typeof stored?.mimeType === "string" ? stored.mimeType : "",
      };
      if (typeof stored?.size === "number") hit.size = stored.size;
      if (typeof stored?.createdTime === "string")
        hit.createdTime = stored.createdTime;
      if (typeof stored?.modifiedTime === "string")
        hit.modifiedTime = stored.modifiedTime;
      if (typeof stored?.md5Checksum === "string")
        hit.md5Checksum = stored.md5Checksum;
      if (typeof stored?.resourceKey === "string")
        hit.resourceKey = stored.resourceKey;
      if (sourceKind !== undefined) hit.sourceKind = sourceKind;
      if (source !== undefined) hit.source = source;
      if (typeof stored?.peerId === "string") hit.peerId = stored.peerId;
      if (typeof stored?.messageId === "number")
        hit.messageId = stored.messageId;
      if (typeof stored?.topicId === "number") hit.topicId = stored.topicId;
      if (typeof stored?.durationSecs === "number")
        hit.durationSecs = stored.durationSecs;
      if (typeof stored?.originalName === "string")
        hit.originalName = stored.originalName;
      const capabilities = parseRootCapabilities(stored?.capabilities);
      if (capabilities !== undefined) hit.capabilities = capabilities;
      return hit;
    }),
    totalMatches,
    truncated: totalMatches > capped.length,
  };
}

export function matchesNormalized(text: string, query: string): boolean {
  if (query.trim() === "") return false;
  const tokens = tokenizeQuery(query);
  // Substring semantics on the normalized text keep the old small-list
  // behavior: every query token must appear (AND), anywhere in the string.
  const normalizedText = normalizeText(text);
  return tokens.every((token) => normalizedText.includes(token));
}
