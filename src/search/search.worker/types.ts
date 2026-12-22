import type MiniSearch from "minisearch";
import type {
  DriveFile,
  MetadataCacheRow,
  PlayCountRow,
  RecentTrackRow,
  TelegramTrackRow,
} from "../../db/db";
import type { CachedMetadata } from "../../utils/metadata";
import type { RootSource } from "../../utils/rootFolders";
import type { FilterLanguage } from "../filters";
import type {
  SearchDoc,
  SearchHistoryData,
  SearchHit,
  queryIndexWithStats,
} from "../searchEngine";

// Wire protocol between the search worker and the UI thread (Task 3 consumes
// these exact names). The index builds LAZILY: 'init' answers 'ready' without
// touching the DB, and the first non-empty query performs the rebuild.

export interface SearchQueryContext {
  mode: "global" | "recursive" | "folder";
  rootIds: string[];
  currentFolderId?: string;
  sortField: "relevance" | "name" | "modifiedTime" | "size";
  sortDir: "asc" | "desc";
  /** App language gates which filter aliases are accepted (en vs vi). */
  filterLanguage: FilterLanguage;
  /** Optional root id -> display name / source, for `root` and `source` filters. */
  rootNames?: Record<string, string>;
  rootSources?: Record<string, RootSource>;
}

export type SearchWorkerRequest =
  | { type: "init" }
  | { type: "invalidate" }
  | {
      type: "query";
      requestId: number;
      query: string;
      limit: number;
      userEmail: string;
      /** Root/sort scope. REQUIRED (fail-closed): every query must state the
       * roots it is scoped to, so a frame can never degrade into an unscoped
       * global query. A frame without a valid context is rejected by the wire
       * guard and answers nothing. */
      context: SearchQueryContext;
    };

export type SearchWorkerResponse =
  | { type: "ready" }
  | {
      type: "results";
      requestId: number;
      hits: SearchHit[];
      /** Matches BEFORE the result cap was applied. Optional and ADDITIVE:
       * pre-cap frames (and every fail-closed empty answer) omit it, and the
       * wire guard keeps ignoring unknown/extra fields, so an old frame stays
       * valid and a new consumer must treat `undefined` as "not truncated". */
      totalMatches?: number;
      /** True when the cap dropped matches the user cannot see. Optional for
       * the same compatibility reason as `totalMatches`. */
      truncated?: boolean;
    }
  | { type: "error"; requestId?: number; message: string };

// Injectable deps so unit tests drive the handler without a real Worker or
// IndexedDB (precedent: proSync.worker.ts refreshTokenAndRetry deps).
export interface SearchWorkerDeps {
  db: {
    files: { toArray(): Promise<DriveFile[]> };
    metadataCache: { toArray(): Promise<MetadataCacheRow[]> };
    telegramTracks?: { toArray(): Promise<TelegramTrackRow[]> };
    playCounts?: { toArray(): Promise<PlayCountRow[]> };
    recentTracks?: { toArray(): Promise<RecentTrackRow[]> };
  };
  build: (
    files: DriveFile[],
    meta: ReadonlyMap<string, CachedMetadata>,
    telegramTracks?: readonly TelegramTrackRow[],
    history?: SearchHistoryData,
  ) => MiniSearch<SearchDoc>;
  /** The stats-returning query. `queryIndex` stays the hits-only wrapper for
   * every other caller; the worker needs the cap bookkeeping to answer with
   * it. Same arguments, so injected test doubles read identically. */
  query: typeof queryIndexWithStats;
  post: (r: SearchWorkerResponse) => void;
}

// Rebuild pipeline state. Module-level so the worker's onmessage glue and the
// hook's inline fallback share ONE source of truth; vitest keeps it fresh per
// test FILE, and tests reset it per case via resetSearchWorkerState().
export interface SearchWorkerState {
  index: MiniSearch<SearchDoc> | null;
  stale: boolean;
  rebuildPromise: Promise<boolean> | null;
  /** Owner whose rows the CURRENT index was built from (null = no index). */
  indexOwnerEmail: string | null;
}
