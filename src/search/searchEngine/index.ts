export { buildSearchIndex, loadRealMetadata } from "./buildIndex";
export type { SearchHistoryData } from "./buildIndex";
export {
  assertNever,
  matchesNormalized,
  queryIndex,
  queryIndexWithStats,
} from "./query";
export {
  buildParentToChildren,
  computeRootMembership,
  computeSubtreeIds,
} from "./scoping";
export type {
  SearchDoc,
  SearchHit,
  SearchQueryResult,
  SearchQueryScope,
} from "./types";
// Sort spec for query results; the type + comparator live in ./hitSort so the
// worker's MiniSearch results and the main-thread Drive results share ONE
// ordering. Re-exported here so every existing importer (search.worker.ts, the
// hooks, the tests) keeps its import path unchanged.
export type { SearchSortSpec } from "../hitSort";
