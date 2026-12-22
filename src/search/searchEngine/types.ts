import type { RootCapabilities, RootSource } from "../../utils/rootFolders";
import type { FilterLanguage } from "../filters";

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
  createdTime?: string;
  modifiedTime?: string;
  md5Checksum?: string;
  resourceKey?: string;
  sourceKind?: RootSource;
  source?: RootSource;
  peerId?: string;
  messageId?: number;
  topicId?: number;
  durationSecs?: number;
  originalName?: string;
  capabilities?: RootCapabilities;
  // Filter-decoration fields (Phase 2): optional/absent means unknown.
  album?: string;
  genre?: string;
  year?: number;
  /** Audio bitrate in kbps (filter unit). */
  bitrate?: number;
  bitDepth?: number;
  sampleRate?: number;
  codec?: string;
  videoWidth?: number;
  videoHeight?: number;
  hasSubtitle?: boolean;
  hasCover?: boolean;
  playCount?: number;
  lastPlayedAt?: number;
  watched?: boolean;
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
  createdTime?: string;
  modifiedTime?: string;
  md5Checksum?: string;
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
  /** Language for parsing the P1 filter query; defaults to "en". */
  filterLanguage?: FilterLanguage;
  /** Configured root id -> display name (for the `root` filter field). */
  rootNames?: Readonly<Record<string, string>>;
  /** Configured root id -> source kind (for the `source` filter field). */
  rootSources?: Readonly<Record<string, RootSource>>;
}
