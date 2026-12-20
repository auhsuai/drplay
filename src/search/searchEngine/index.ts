import MiniSearch from "minisearch";
import { normalizeText } from "../../utils/normalizeText";
import { sortByFields } from "../hitSort";
import type { SearchSortSpec, SortableHitFields } from "../hitSort";
import { metadataRowPrefix } from "../../utils/metadata/cacheKeys";
import type { CachedMetadata } from "../../utils/metadata/types";
import {
  isRealCacheEntry,
  stripExtension,
} from "../../utils/metadata/pipelineHelpers";
import type { DriveFile, MetadataCacheRow, TelegramTrackRow } from "../../db/db";
import { parseRootCapabilities } from "../../utils/rootFolders";
import type { RootCapabilities, RootSource } from "../../utils/rootFolders";
import {
  mapTelegramTrackRow,
  parseTelegramTopicFolderId,
  TELEGRAM_TRACK_CAPABILITIES,
  telegramRootId,
} from "../../utils/telegramTrackMapping";

// Pure functions over MiniSearch (v7), Vietnamese-aware via the shared
// normalizeText util. Hosted in search.worker.ts via useSearchWorker.

export interface SearchDoc {
  id: string;
  /** Public id when the MiniSearch internal id had to be disambiguated. */
  hitId?: string;
  name: string;
  isFolder: boolean;
  title?: string;
  artist?: string;
  parentId: string;
  mimeType: string;
  size?: number;
  modifiedTime?: string;
  resourceKey?: string;
  sourceKind?: RootSource;
  source?: RootSource;
  peerId?: string;
  messageId?: number;
  topicId?: number;
  durationSecs?: number;
  originalName?: string;
  capabilities?: RootCapabilities;
}

export interface SearchHit {
  id: string;
  score: number;
  name: string;
  isFolder: boolean;
  title: string;
  artist: string | null;
  parentId: string;
  mimeType: string;
  size?: number;
  modifiedTime?: string;
  resourceKey?: string;
  sourceKind?: RootSource;
  source?: RootSource;
  peerId?: string;
  messageId?: number;
  topicId?: number;
  durationSecs?: number;
  originalName?: string;
  capabilities?: RootCapabilities;
}

// Result of a query INCLUDING the cap bookkeeping. The cap itself is unchanged
// (sort-before-slice); `totalMatches` is the match count BEFORE the slice,
// which MiniSearch already materializes (no `maxResults` is passed and the
// full set is sorted anyway), so reporting it costs nothing.
export interface SearchQueryResult {
  hits: SearchHit[];
  /** Matches that passed the scope filter, BEFORE the limit was applied. */
  totalMatches: number;
  /** True when the cap dropped matches the user cannot see. */
  truncated: boolean;
}

const EMPTY_QUERY_RESULT: SearchQueryResult = {
  hits: [],
  totalMatches: 0,
  truncated: false,
};

// Sentinel id of the synthetic "Root Folders" node (driveConstants). Repeated
// here as a literal because the worker/engine must stay import-light (the
// real constant imports nothing heavy, but the engine is hosted in a Worker
// realm where driveConstants pulls the whole shared-constants module).
const VIRTUAL_ROOT_ID = "__drplay_virtual_root__";

// Query context: which roots the search is scoped to and (in recursive mode)
// which folder's subtree is being browsed. Optional precomputed artifacts let
// the worker cache the O(n) BFS across keystrokes (B1.3) — the engine only
// computes them when absent (inline executor / tests).
//
// Three modes, deliberately exhaustive at every decision point:
// - "global"    → every doc inside the configured roots;
// - "recursive" → the open folder's whole subtree (the folder itself excluded);
// - "folder"    → ONLY the direct children of the open folder (no recursion).
export interface SearchQueryScope {
  mode: "global" | "recursive" | "folder";
  rootIds: string[];
  currentFolderId?: string;
  /** Precomputed parent->children adjacency (cached by the worker). */
  parentToChildren?: Map<string, Set<string>>;
  /** Precomputed root membership set (cached by the worker). */
  inRootIds?: Set<string>;
}

/**
 * Compile-time exhaustiveness guard for mode unions: reaching it means a new
 * variant was added to a union without a branch, which must fail the build
 * instead of silently falling through to some other mode's behaviour.
 */
export function assertNever(value: never): never {
  throw new Error(`unhandled variant: ${String(value)}`);
}

// Sort spec for query results; the type + comparator live in ./hitSort so the
// worker's MiniSearch results and the main-thread Drive results share ONE
// ordering. Re-exported here so every existing importer (search.worker.ts, the
// hooks, the tests) keeps its import path unchanged.
export type { SearchSortSpec } from "../hitSort";

// The no-spec default. Equal to what the hook sends, so the engine's default
// ordering and an explicit relevance request can never disagree.
const DEFAULT_RELEVANCE: SearchSortSpec = { field: "relevance", dir: "desc" };

// Name matches matter most, then real ID3 title, then artist (plan: exact >
// prefix > fuzzy; name > title > artist).
const NAME_BOOST = 3;
const TITLE_BOOST = 2;
const ARTIST_BOOST = 1.5;
// Fractional fuzziness: max edit distance = 20% of the term length.
const FUZZY = 0.2;

// Whitespace-split + normalization: one token per non-empty term, normalized
// to the same term space used at index time (processTerm).
function tokenizeQuery(query: string): string[] {
  return query.split(/\s+/).filter(Boolean).map(normalizeText);
}

/**
 * Builds the fileId -> real-metadata map used to decorate search docs.
 *
 * `ownerEmail` (C11) is the account the index is being built for: metadata rows
 * are keyed `metadata_<email>_<fileId>`, so only rows under THIS owner's prefix
 * are accepted and the id is `key.slice(prefix.length)` — never a
 * `replace("metadata_", "")` and never a naive split, because an email's
 * local-part may itself contain "_".
 *
 * `null` (no account known — e.g. an owner-less rebuild) decorates NOTHING:
 * there is no "unscoped" metadata path left, which is exactly what used to leak
 * another account's titles into search results.
 */
export function loadRealMetadata(
  rows: MetadataCacheRow[],
  ownerEmail: string | null,
): Map<string, CachedMetadata> {
  const result = new Map<string, CachedMetadata>();
  if (ownerEmail === null) return result;
  const prefix = metadataRowPrefix(ownerEmail);
  for (const row of rows) {
    if (!isRealCacheEntry(row.entry)) continue;
    if (!row.key.startsWith(prefix)) continue;
    const fileId = row.key.slice(prefix.length);
    // An empty remainder is the owner prefix itself, not a file.
    if (fileId === "") continue;
    result.set(fileId, row.entry.data);
  }
  return result;
}

export function buildSearchIndex(
  files: DriveFile[],
  realMetadata: ReadonlyMap<string, CachedMetadata>,
  telegramTracks: readonly TelegramTrackRow[] = [],
): MiniSearch<SearchDoc> {
  const index = new MiniSearch<SearchDoc>({
    idField: "id",
    fields: ["name", "title", "artist"],
    // title/artist are indexed AND stored: queryIndex must return the real
    // metadata title/artist on SearchHit (interface contract) and MiniSearch
    // exposes stored fields only through storeFields.
    storeFields: [
      "name",
      "isFolder",
      "parentId",
      "mimeType",
      "size",
      "modifiedTime",
      "title",
      "artist",
      "hitId",
      "resourceKey",
      "sourceKind",
      "source",
      "peerId",
      "messageId",
      "topicId",
      "durationSecs",
      "originalName",
      "capabilities",
    ],
    // v7 API: constructor-level `boost` no longer exists (v6 signature); it
    // lives in SearchOptions — set via `searchOptions` so the name > title >
    // artist priority applies to every search (merged under per-call options).
    searchOptions: {
      boost: { name: NAME_BOOST, title: TITLE_BOOST, artist: ARTIST_BOOST },
    },
    // Vietnamese normalization at both index and query time keeps them on the
    // same term space. null drops terms that normalized to nothing (e.g. a
    // lone combining mark) — MiniSearch skips falsy processTerm results.
    processTerm: (term) => normalizeText(term) || null,
  });

  const docs: SearchDoc[] = files.map((f) => {
    const doc: SearchDoc = {
      id: f.id,
      name: f.name,
      isFolder: f.isFolder,
      parentId: f.parentId,
      mimeType: f.mimeType,
    };
    // exactOptionalPropertyTypes: only write optional fields when defined.
    if (f.size !== undefined) doc.size = f.size;
    if (f.modifiedTime !== undefined) doc.modifiedTime = f.modifiedTime;
    if (f.resourceKey !== undefined) doc.resourceKey = f.resourceKey;
    // title/artist come ONLY from real metadata and only for files — folders
    // are never decorated, even if a stray metadata row exists for them.
    if (!f.isFolder) {
      const meta = realMetadata.get(f.id);
      if (meta) {
        doc.title = meta.title;
        doc.artist = meta.artist;
      }
    }
    return doc;
  });

  const usedIds = new Set(docs.map((doc) => doc.id));
  const seenTelegramIds = new Set<string>();
  for (const row of telegramTracks) {
    const display = mapTelegramTrackRow(row);
    if (seenTelegramIds.has(display.id)) continue;
    seenTelegramIds.add(display.id);
    // MiniSearch requires unique internal ids. Keep the public id stable, and
    // only disambiguate when a Drive file already owns the same raw id.
    let internalId = display.id;
    if (usedIds.has(internalId)) internalId = `telegram:${display.id}`;
    usedIds.add(internalId);
    const doc: SearchDoc = {
      id: internalId,
      hitId: display.id,
      name: display.originalName,
      isFolder: false,
      title: display.title,
      parentId: display.rootId,
      mimeType: "audio/mpeg",
      sourceKind: "telegram",
      source: "telegram",
      peerId: row.peerId,
      messageId: row.messageId,
      ...(display.topicId !== undefined ? { topicId: display.topicId } : {}),
      durationSecs: display.durationSecs,
      originalName: display.originalName,
      capabilities: { ...TELEGRAM_TRACK_CAPABILITIES },
    };
    if (display.artist !== "") doc.artist = display.artist;
    if (display.size !== undefined) doc.size = display.size;
    if (display.modifiedTime !== undefined)
      doc.modifiedTime = display.modifiedTime;
    docs.push(doc);
  }

  index.addAll(docs);
  return index;
}

// ---- Root scoping (B1/B2) -------------------------------------------------
// Membership and subtree resolution run over the INDEXED docs (not the DB),
// so both the real worker and the inline executor share one implementation.

// Adjacency parent -> children, deduped via Set, self-parent edges dropped
// (direct cycles can never contribute a distinct child anyway).
export function buildParentToChildren(
  index: MiniSearch<SearchDoc>,
): Map<string, Set<string>> {
  const adjacency = new Map<string, Set<string>>();
  for (const doc of index.documentCount ? searchAllDocs(index) : []) {
    if (doc.parentId === doc.id) continue;
    const children = adjacency.get(doc.parentId);
    if (children) children.add(doc.id);
    else adjacency.set(doc.parentId, new Set([doc.id]));
  }
  return adjacency;
}

// MiniSearch exposes no public "all documents" API; wildcard search returns
// every doc with stored fields intact — good enough for one rebuild pass.
function searchAllDocs(index: MiniSearch<SearchDoc>): SearchDoc[] {
  const results = index.search(MiniSearch.wildcard) as Array<
    SearchResultLike & Record<string, unknown>
  >;
  const docs: SearchDoc[] = [];
  for (const result of results) {
    const doc: SearchDoc = {
      id: String(result.id),
      name: typeof result.name === "string" ? result.name : "",
      isFolder: result.isFolder === true,
      parentId: typeof result.parentId === "string" ? result.parentId : "",
      mimeType: typeof result.mimeType === "string" ? result.mimeType : "",
    };
    if (typeof result.size === "number") doc.size = result.size;
    if (typeof result.modifiedTime === "string")
      doc.modifiedTime = result.modifiedTime;
    docs.push(doc);
  }
  return docs;
}

interface SearchResultLike {
  id: unknown;
  score: number;
}

// BFS from the configured roots over the adjacency map. A root id that does
// not exist as an INDEXED DOC is still a valid BFS seed when some doc names
// it as its parent (the Drive sentinel "root" is not a file row — My Drive's
// top-level items carry parentId="root" without any row id="root"); the BFS
// simply starts from its children. A root with neither a doc nor children is
// skipped silently. Overlap between roots dedupes through the visited set.
// Unreachable docs (orphans, cycles) never get visited — fail closed.
export function computeRootMembership(
  index: MiniSearch<SearchDoc>,
  parentToChildren: Map<string, Set<string>>,
  rootIds: string[],
): Set<string> {
  const docsById = docsByIdFromIndex(index);
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const rootId of rootIds) {
    if (visited.has(rootId)) continue;
    if (docsById.has(rootId)) {
      visited.add(rootId);
      queue.push(rootId);
      continue;
    }
    // Sentinel-style root: not a doc itself, but its direct children
    // (parentId === rootId) are the BFS frontier.
    const children = parentToChildren.get(rootId);
    if (!children) continue;
    visited.add(rootId);
    for (const child of children) {
      if (visited.has(child)) continue;
      visited.add(child);
      queue.push(child);
    }
  }
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) continue;
    const children = parentToChildren.get(current);
    if (!children) continue;
    for (const child of children) {
      if (visited.has(child)) continue;
      visited.add(child);
      queue.push(child);
    }
  }
  return visited;
}

// BFS from ONE folder: its full descendant set, itself included (callers that
// must exclude the folder delete its id from the returned set).
export function computeSubtreeIds(
  parentToChildren: Map<string, Set<string>>,
  folderId: string,
): Set<string> {
  const visited = new Set<string>();
  const queue = [folderId];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) continue;
    if (visited.has(current)) continue;
    visited.add(current);
    const children = parentToChildren.get(current);
    if (!children) continue;
    for (const child of children) {
      if (!visited.has(child)) queue.push(child);
    }
  }
  return visited;
}

function docsByIdFromIndex(
  index: MiniSearch<SearchDoc>,
): Map<string, SearchDoc> {
  const docs = new Map<string, SearchDoc>();
  for (const doc of searchAllDocs(index)) {
    docs.set(doc.id, doc);
  }
  return docs;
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
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return EMPTY_QUERY_RESULT;

  // Root scope resolution (B1/B2): a scope is MANDATORY — there is no
  // unscoped global path left, so a caller that forgets it fails closed
  // instead of leaking the whole library. An EMPTY rootIds likewise fails
  // closed (present but zero valid roots).
  if (scope === undefined) return EMPTY_QUERY_RESULT;
  const parentToChildren =
    scope.parentToChildren ?? buildParentToChildren(index);
  const inRootIds =
    scope.inRootIds ??
    (scope.rootIds.length === 0
      ? new Set<string>()
      : computeRootMembership(index, parentToChildren, scope.rootIds));
  if (inRootIds.size === 0) return EMPTY_QUERY_RESULT;
  let filterIds: Set<string> | null = null;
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

  const results = index.search(tokens.join(" "), {
    combineWith: "AND",
    prefix: true,
    fuzzy: FUZZY,
    filter,
  });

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
          stored?.sourceKind === "shared"
        ) {
          return stored.sourceKind;
        }
        return undefined;
      };
      const sourceKind = readSource();
      const source: RootSource | undefined =
        stored?.source === "google" ||
        stored?.source === "telegram" ||
        stored?.source === "shared"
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
      if (typeof stored?.modifiedTime === "string")
        hit.modifiedTime = stored.modifiedTime;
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
