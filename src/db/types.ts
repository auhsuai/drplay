import type { Track } from "../types";
import type { RootCapabilities } from "../utils/rootFolders";

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  parentId: string; // The primary parent ID
  size?: number | undefined;
  /** Drive creation time (feeds the `added:` filter). Optional, unindexed. */
  createdTime?: string | undefined;
  modifiedTime?: string | undefined;
  /** Drive md5 checksum when available (metadata cache identity). */
  md5Checksum?: string | undefined;
  trashed: boolean;
  isFolder: boolean;
  metadata?: unknown; // For future ID3 tag caching
  userEmail: string; // Owning account (schema v10 per-user scoping)
  // Optional Drive metadata carried from folder listings (plain optional
  // properties, no index -> no schema version bump needed).
  capabilities?: RootCapabilities | undefined;
  resourceKey?: string | undefined;
  /**
   * Id of the full-sync pass that last saw this file (stamping sweep, slice
   * 3A). The completion sweep deletes a row only when this value is NOT the
   * running pass's id, so "the pass never listed it" can be distinguished from
   * "the pass listed it but could not classify it".
   *
   * Plain optional property with NO index and therefore NO schema version bump:
   * Dexie persists any property of a stored object and only a new INDEX needs a
   * version (same precedent as `RecentTrackRow.watchPosition` and
   * `UploadSessionRow.fileId`). Rows written before this field simply lack it.
   */
  seenPassId?: string | undefined;
}

export interface SyncState {
  key: string;
  value: unknown;
}

export interface ErrorLogEntry {
  id: string;
  ts: number;
  level: "error" | "warn" | "info";
  source: string;
  message: string;
  stack?: string | undefined;
  kind?: string | undefined;
}

export interface KvRow {
  key: string;
  value: unknown;
}
/**
 * Row shape of the `favorites` / `favoritesV2` tables: a Track stored FLAT
 * (`title`/`artist`/... at the top level, never nested under `track`) plus the
 * owning account and the sync stamps.
 *
 * `updatedAt` (`deleted` = tombstone) is a plain optional property with NO
 * index, so an older row simply reads back without it — no Dexie version bump
 * and no migration (same precedent as `RecentTrackRow.watchPosition`).
 */
export type FavoriteTableRow = Track & {
  userEmail: string;
  createdAt?: number | undefined;
  updatedAt?: number | undefined;
  deleted?: boolean | undefined;
};

/**
 * Row shape of the `pins` table (Pin to Top): one pinned Drive item id per
 * account. The item's title/isFolder live in `files` already, so only the id
 * and the sync stamps are stored.
 *
 * `deleted` is the sync tombstone flag (plain optional property, not indexed):
 * reads hide it, and `updatedAt` is the indexed LWW stamp for sync.
 */
export interface PinTableRow {
  id: string;
  userEmail: string;
  createdAt?: number | undefined;
  updatedAt?: number | undefined;
  deleted?: boolean | undefined;
  unopenable?: boolean | undefined;
}

/** Cached metadata for one Telegram audio message (schema v17/v18 topicId). */
export interface TelegramTrackRow {
  accountId: string;
  peerId: string;
  messageId: number;
  title: string;
  performer: string;
  durationSecs: number;
  fileName: string;
  fileSize: number;
  indexedAt: number;
  /** Forum topic id; null/absent for non-forum channels. Added in schema v18. */
  topicId?: number | null | undefined;
  /**
   * ISO-8601 Telegram message modified time (edit_date if present, else date).
   * Plain optional property with NO index, so old rows lacking it stay valid
   * and render "—" until a rescan backfills them (no schema version bump).
   */
  modifiedTime?: string | undefined;
}

/** Account-scoped Telegram channel scan cursor/checkpoint (schema v17). */
export interface TelegramScanRow {
  accountId: string;
  peerId: string;
  initialComplete: boolean;
  highestMessageId: number;
  nextOffsetId: number | null;
  updatedAt: number;
  /**
   * True once a pass has run with modified-time extraction. Undefined on rows
   * written before that feature, which triggers one full backfill rescan.
   * Plain optional property with NO index (no schema version bump).
   */
  datesBackfilled?: boolean | undefined;
}

/** Account-scoped Telegram forum topic cache (schema v18). */
export interface TelegramTopicRow {
  accountId: string;
  peerId: string;
  topicId: number;
  title: string;
  iconColor: number | null;
  iconEmojiId: string | null;
  closed: boolean;
  hidden: boolean;
  /** True once a rescan no longer returned the topic; tracks are kept. */
  deleted: boolean;
  updatedAt: number;
}

/** Account-scoped per-topic Telegram scan cursor/checkpoint (schema v18). */
export interface TelegramTopicScanRow {
  accountId: string;
  peerId: string;
  topicId: number;
  initialComplete: boolean;
  highestMessageId: number;
  nextOffsetId: number | null;
  updatedAt: number;
  /** Same optional backfill marker as TelegramScanRow (no schema bump). */
  datesBackfilled?: boolean | undefined;
}

/** Cached HHPanda show summary (schema v20). Keyed by [accountId+slug]. */
export interface HhpandaShowRow {
  accountId: string;
  /** Opaque Rust-side show ID (legacy column name kept for the compound PK). */
  slug: string;
  title: string;
  enName?: string | undefined;
  modified?: string | undefined;
  hasCover?: boolean | undefined;
  /** Legacy row could not be imported into the Rust registry. */
  unopenable?: boolean | undefined;
  /**
   * Absolute path of the permanent cover file written by video_source_1_cache_cover.
   * Plain optional property with NO index (no schema bump; same precedent as
   * HhpandaEpisodeRow.isNew).
   */
  coverPath?: string | undefined;
  updatedAt: number;
}

/**
 * One cached HHPanda episode/server row (schema v20). The synthetic UI item is
 * grouped from these rows by `ep` (sv1 Vietsub + sv2 Thuyết Minh may carry
 * different postIds/embeds).
 */
export interface HhpandaEpisodeRow {
  accountId: string;
  /** Opaque Rust-side show ID. */
  showSlug: string;
  ep: string;
  sv: 1 | 2;
  /** Opaque Rust-side episode/source ID passed to playback/download. */
  sourceId: string;
  label?: string | undefined;
  /**
   * True while this (ep, sv) is a newly detected episode the user has not
   * opened/seen in the show folder yet. Plain optional property with NO index
   * (no schema version bump; same precedent as TelegramScanRow.datesBackfilled).
   */
  isNew?: boolean | undefined;
  unopenable?: boolean | undefined;
  updatedAt: number;
}

/** Account-scoped HHPanda refresh state (schema v20). */
export interface HhpandaSyncStateRow {
  accountId: string;
  /**
   * `shows` for the root listing, `show:<slug>` for one show's episodes,
   * `updates` for the incremental-updates cursor.
   */
  scope: string;
  lastSyncedAt: number;
  cursor?: string | null | undefined;
  updatedAt: number;
}

/** Cached SieuTamPhim show summary (schema v21). Keyed by [accountId+slug]. */
export interface StpShowRow {
  accountId: string;
  /** Opaque Rust-side show ID (legacy column name kept for the compound PK). */
  slug: string;
  title: string;
  lastmod?: string | undefined;
  hasCover?: boolean | undefined;
  /** Legacy row could not be imported into the Rust registry. */
  unopenable?: boolean | undefined;
  sourceUnavailable?: boolean | undefined;
  /**
   * Local cover file path for the S5 poster disk cache. Plain optional
   * property with NO index (no schema bump; same precedent as coverPath on
   * HhpandaShowRow).
   */
  coverPath?: string | undefined;
  updatedAt: number;
}

/** One cached SieuTamPhim episode row, one row per episode (schema v21). */
export interface StpEpisodeRow {
  accountId: string;
  /** Opaque Rust-side show ID. */
  showSlug: string;
  ep: string;
  label?: string | undefined;
  servers: string[];
  hasHx: boolean;
  hasKp: boolean;
  /**
   * True while this episode was added by an incremental update and the user
   * has not opened the show folder yet. Plain optional property with NO index
   * (no schema version bump; same precedent as HhpandaEpisodeRow.isNew).
   */
  isNew?: boolean | undefined;
  unopenable?: boolean | undefined;
  updatedAt: number;
}

/** Account-scoped SieuTamPhim refresh state (schema v21). */
export interface StpSyncStateRow {
  accountId: string;
  /**
   * `shows` for the root listing, `show:<slug>` for one show's episodes,
   * `updates` for the incremental-updates cursor.
   */
  scope: string;
  lastSyncedAt: number;
  cursor?: string | null | undefined;
  updatedAt: number;
}

/** Cached Video source 3 show summary (schema v26). Keyed by [accountId+slug]. */
export interface Source3ShowRow {
  accountId: string;
  /** Opaque Rust-side show ID (`vs3_` + 24 hex). */
  slug: string;
  title: string;
  originTitle?: string | undefined;
  year?: number | undefined;
  episodeBadge?: string | undefined;
  langBadge?: string | undefined;
  hasCover?: boolean | undefined;
  coverPath?: string | undefined;
  unopenable?: boolean | undefined;
  sourceUnavailable?: boolean | undefined;
  updatedAt: number;
}

/** Cached Video source 3 server folder (schema v26). */
export interface Source3ServerRow {
  accountId: string;
  showSlug: string;
  serverKey: string;
  label: string;
  kind: "hls" | "wrapped_hls";
  episodeCount: number;
  unopenable?: boolean | undefined;
  updatedAt: number;
}

export interface Source3ChoiceRecord {
  id: string;
  serverKey: string;
  serverLabel: string;
  kind: "hls" | "wrapped_hls";
  playable: boolean;
}

/** Cached Video source 3 episode row per show+server+episode key (schema v26). */
export interface Source3EpisodeRow {
  accountId: string;
  showSlug: string;
  serverKey: string;
  epKey: string;
  label?: string | undefined;
  choices: Source3ChoiceRecord[];
  isNew?: boolean | undefined;
  unopenable?: boolean | undefined;
  updatedAt: number;
}

/** Account-scoped Video source 3 refresh state (schema v26). */
export interface Source3SyncStateRow {
  accountId: string;
  /** `shows` for the root listing, `show:<showId>` for one show's cache. */
  scope: string;
  lastSyncedAt: number;
  cursor?: string | null | undefined;
  updatedAt: number;
}

/**
 * One cached sports match fixture + per-match live health (schema v22).
 * Keyed by [accountId+id]; `kickoff` is epoch ms (indexed for the active-window
 * scheduler checks). Health fields are preserved across list refreshes.
 */
export interface SportsFixtureRow {
  accountId: string;
  id: string;
  /** Kickoff epoch ms (derived from kickoffUtc). */
  kickoff: number;
  leagueKey: string;
  leagueName: string;
  countryCode?: string | undefined;
  competitionKey?: string | undefined;
  competitionType?: string | undefined;
  homeTeam: string;
  awayTeam: string;
  homeTeamId?: string | undefined;
  homeTeamAbbr?: string | undefined;
  homeTeamLogoId?: string | undefined;
  homeTeamKind?: "club" | "national" | undefined;
  awayTeamId?: string | undefined;
  awayTeamAbbr?: string | undefined;
  awayTeamLogoId?: string | undefined;
  awayTeamKind?: "club" | "national" | undefined;
  title: string;
  kickoffUtc: string;
  status: string;
  clock?: string | undefined;
  period?: number | undefined;
  scoreHome?: number | undefined;
  scoreAway?: number | undefined;
  penaltyHome?: number | undefined;
  penaltyAway?: number | undefined;
  phase?: string | undefined;
  aggregateHome?: number | undefined;
  aggregateAway?: number | undefined;
  legLabel?: string | undefined;
  headline?: string | undefined;
  sources: string[];
  endedAtUtc?: string | undefined;
  estimatedEndedAtUtc?: string | undefined;
  /** Epoch ms when the match was observed finished (or its fallback estimate). */
  finishedAt?: number | undefined;
  health?: "green" | "orange" | "red" | undefined;
  healthReason?: string | undefined;
  healthCheckedAt?: number | undefined;
  updatedAt: number;
}

/** Account-scoped sports refresh state (schema v22). */
export interface SportsSyncStateRow {
  accountId: string;
  scope: string;
  lastSyncedAt: number;
  cursor?: string | null | undefined;
  updatedAt: number;
}

/** One split-copy part as persisted with its manifest (schema v19). */
export interface TelegramManifestPartRow {
  index: number;
  fileName: string;
  size: number;
  sha256: string;
  messageId: number;
  status: "ok" | "missing" | "corrupt";
  reason?: string | undefined;
}

/**
 * Cached Telegram split-copy manifest (schema v19). Keyed by
 * [accountId+peerId+messageId] where messageId is the manifest document
 * message. Broken manifests are kept with status "invalid" (never deleted by
 * a scan); rows absent from a rescan are also never deleted.
 */
export interface TelegramManifestRow {
  accountId: string;
  peerId: string;
  messageId: number;
  topicId: number | null;
  fileName: string;
  modifiedTime?: string | undefined;
  status: "ok" | "incomplete" | "invalid";
  errorCode?: string | undefined;
  errorDetail?: string | undefined;
  originalName?: string | undefined;
  totalSize: number;
  mimeType?: string | undefined;
  sha256?: string | undefined;
  manifestPeerId?: string | undefined;
  manifestTopicId?: number | null | undefined;
  createdAt?: string | undefined;
  parts: TelegramManifestPartRow[];
  partMessageIds: number[];
  indexedAt: number;
}

export interface PlaylistRow {
  id: string;
  name: string;
  createdAt: number;
  tracks: Track[];
  coverImage?: string | undefined;
  // Pinned playlists sort first in the sidebar (display-only flag, no index).
  pinned?: boolean | undefined;
  userEmail: string;
  /**
   * Last local write (epoch ms), the stamp the sync merge compares for
   * "newer wins". A plain optional property with NO index, so rows written
   * before the sync feature simply read back as "unknown" — no Dexie version
   * bump (same precedent as `RecentTrackRow.watchPosition`).
   */
  updatedAt?: number | undefined;
  /**
   * Sync tombstone: the row is kept (reads hide it) so the deletion can be
   * advertised to the other devices, and pruned once it is older than
   * `TOMBSTONE_MAX_AGE_MS` (utils/sync/syncRows#pruneLocalTombstones).
   * Optional + unindexed for the same reason as `updatedAt`.
   */
  deleted?: boolean | undefined;
}
export interface RecentTrackRow {
  id: string;
  track: Track;
  userEmail: string;
  createdAt: number;
  /**
   * Playhead (seconds) at the last flush for this file. OVERWRITTEN, never
   * accumulated and never maxed: watching to 10:00 then to 7:00 records 7:00.
   *
   * Both fields are plain optional properties with NO index, so an older row
   * that lacks them is simply read as "unknown" — no Dexie version bump and no
   * migration (same precedent as `Track.modifiedTime`).
   */
  watchPosition?: number | undefined;
  /** Engine duration (seconds) at that same flush, for the ratio. */
  watchDuration?: number | undefined;
  /**
   * Epoch ms of the last watch POSITION write for this row (not the play
   * time). The watch-history sync merge is last-write-wins on this stamp
   * (`utils/sync/syncDocs#recentTrackStamp`), so a play (`createdAt`) must not
   * make an old position look fresh.
   *
   * Plain optional property, NO index ⇒ no Dexie version bump (same precedent
   * as `watchPosition` above); rows written before it read back as undefined
   * and the collector falls back to `createdAt`.
   */
  watchUpdatedAt?: number | undefined;
}
/**
 * One in-flight resumable upload, persisted so a restart can CONTINUE it
 * instead of re-uploading the file from byte 0 (P5b).
 *
 * `sessionUri` is a signed WRITE credential for that one file: nothing logs it,
 * nothing puts it in an error message, and nothing surfaces it in UI state.
 * It is stored because it is the only way to address the session Drive already
 * holds; `uploadedBytes` is bookkeeping (the engine still asks the session for
 * the authoritative offset), and `updatedAt` is the TTL clock — Google garbage
 * collects an idle session after about a week, so `uploadSessionStore` reads
 * only rows inside that window.
 *
 * Keyed by [userEmail+uploadId] like every other per-user table: upload ids are
 * client-generated, so two accounts can legitimately hold the same one, and a
 * resume must never see another account's URI.
 */
export interface UploadSessionRow {
  uploadId: string;
  userEmail: string;
  filePath: string;
  parentId: string;
  fileName: string;
  mimeType: string;
  totalSize: number;
  chunkSize: number;
  /** Resumable session URI — a write credential. NEVER log or surface in UI.
   *  Absent for a queue entry that has not reached the engine's session stage
   *  yet (waiting/paused queued, or failed before a session existed). */
  sessionUri?: string | undefined;
  /**
   * The Drive file id this upload owns (P6), minted by Rust (`files.generateIds`)
   * and reported on the `session` stage. Persisted so a retry hands it back
   * (`clientGeneratedId`) and Drive answers `409` instead of creating a second
   * file.
   *
   * Not indexed and not a version bump: Dexie stores plain properties as they
   * are, and only a new INDEX needs a new schema version. Rows written before
   * P6 simply have no value here.
   */
  fileId?: string | undefined;
  /**
   * The pick batch this upload belongs to (P9), plus the folder-upload shape:
   * `folderName` (undefined for loose files) and `relativePath` (equal to
   * `fileName` for a loose file, `folder/sub/file.mp3` for a folder upload).
   * Persisted so a restarted job keeps the grouping and the path it was picked
   * with.
   *
   * Not indexed and NOT a version bump — same precedent as `fileId` above:
   * Dexie stores plain properties as they are and only a new INDEX needs a new
   * schema version. Rows written before P9 have no values here; the restore
   * derives `relativePath` from `fileName` for them.
   */
  batchId?: string | undefined;
  folderName?: string | undefined;
  relativePath?: string | undefined;
  /** Existing Drive file id replaced in place (Slice 2). Not indexed. */
  replaceFileId?: string | undefined;
  /** Actual name sent to Drive when it differs from `fileName`. */
  effectiveFileName?: string | undefined;
  /** Resolved duplicate-name conflict action (Slice 2 plumbing). */
  conflictAction?: "skip" | "replace" | "keepBoth" | undefined;
  /** Telegram copy jobs reuse this row to restore/resume; absent = upload. */
  kind?: "telegramCopy" | "driveToTelegram" | undefined;
  /** `telegramCopy`: source peer; `driveToTelegram`: target peer (`self` =
   *  Saved Messages). */
  telegramPeerId?: string | undefined;
  telegramMessageId?: number | undefined;
  /** Google account scope for both Telegram copy directions. */
  telegramAccountId?: string | undefined;
  /** `telegramCopy`: true when the source message is a split-copy manifest. */
  telegramManifest?: boolean | undefined;
  /** `driveToTelegram` fields (plain optional, no schema bump needed). */
  driveFileId?: string | undefined;
  driveResourceKey?: string | undefined;
  telegramTopicId?: number | undefined;
  telegramTargetName?: string | undefined;
  uploadedBytes: number;
  /** `queued` is a waiting entry that has not been handed a stream yet. */
  status: "queued" | "uploading" | "paused" | "failed";
  /** Why the last attempt failed (survives a restart so the failed row is
   *  restored with its reason). Plain code/prose, never the session URI. */
  errorCode?: string | undefined;
  errorMessage?: string | undefined;
  retryAfterSecs?: number | undefined;
  updatedAt: number;
}

export interface PlayCountRow {
  id: string;
  track: Track;
  count: number;
  userEmail: string;
}
export interface FolderVisitRow {
  id: string;
  name: string;
  count: number;
  lastVisited: number;
  userEmail: string;
  unopenable?: boolean | undefined;
}
export interface MetadataCacheRow {
  key: string;
  entry: unknown;
}

/**
 * One stored skip segment (intro / outro / sponsor / ...) for one account.
 *
 * FLAT on purpose: Dexie builds an index from a real property path, so a
 * discriminated union like `{ scope: { kind, trackId | folderId } }` cannot be
 * indexed at all — the key would have to be `scope.trackId` on some rows and
 * `scope.folderId` on others, and a compound index over a missing path is not
 * usable. Flattening to `scopeKind` + the two optional id columns keeps
 * "every segment of this track" and "every segment of this folder" ordinary
 * indexed queries instead of full-table scans. `utils/skipSegments/repository`
 * owns the mapping back to the domain `SkipSegment` (whose `scope` is a union).
 *
 * `category` is a plain `string` here, NOT the `SkipCategory` union: `db.ts` is
 * the lower layer and must not import from `utils/skipSegments` (that module
 * imports `db`, so the reverse edge would be a cycle). The repository validates
 * the value against `SKIP_CATEGORIES` when it rebuilds the domain object.
 */
export interface SkipSegmentRow {
  id: string;
  userEmail: string;
  scopeKind: "file" | "folder";
  /** Set iff `scopeKind === "file"`. */
  trackId?: string | undefined;
  /** Set iff `scopeKind === "folder"`. */
  folderId?: string | undefined;
  start: number;
  end: number;
  category: string;
  label?: string | undefined;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  /** Sync tombstone: the row is kept so Drive sync can delete it remotely. */
  deleted?: boolean | undefined;
}

/**
 * One cached answer of the embedded-chapter reader for one file VERSION.
 *
 * The primary key is the whole identity `[userEmail+trackId+fileSize+
 * modifiedTime]`, so "the file was re-encoded" is a different row rather than a
 * value to compare: a lookup either finds the answer for THIS version of THIS
 * file, or it misses and the reader asks again. Two consequences worth keeping
 * in mind:
 * - `fileSize`/`modifiedTime` are stored NORMALISED (`0` and `""` for
 *   "unknown"), never `undefined`: Dexie drops index entries whose key path is
 *   undefined, and a dropped entry would make the row unreachable (and the
 *   cache silently useless for tracks whose Drive metadata has no size).
 * - a superseded row is deleted when the new one is written (see
 *   `utils/chapters/cache`), so a file edited N times leaves ONE row, not N.
 *
 * `status: "none"` is the NEGATIVE cache: "this file carries no chapters, or a
 * container this reader does not understand". Without it every play of every
 * chapterless file would pay a full range read against Drive.
 */
export interface ChapterCacheRow {
  userEmail: string;
  trackId: string;
  /** Size the read was made against; `0` = unknown. */
  fileSize: number;
  /** `modifiedTime` the read was made against; `""` = unknown. */
  modifiedTime: string;
  /** `chapters` = a real list; `none` = a verdict about the file itself. */
  status: "chapters" | "none";
  /**
   * The wire DTOs exactly as the Rust command returned them, so a cache hit
   * re-runs the (pure, cheap) classifier instead of storing its verdict: a
   * keyword-table improvement then applies to already-cached files.
   */
  chapters: CachedChapterDto[];
  /** Epoch ms the answer was stored — diagnostics only, never a validity key. */
  cachedAt: number;
}

/** One title/language variant, as stored (mirrors the Rust `ChapterTitle`). */
export interface CachedChapterTitle {
  title: string;
  language: string | null;
}

/**
 * The stored form of one chapter. Field names match the Rust DTO
 * (`ChapterDto`) so the cache mapping is a copy, not a translation; kept
 * declared HERE rather than imported from `utils/chapters` because `db.ts` is
 * the lower layer and must not depend on a feature module.
 */
export interface CachedChapterDto {
  title: string;
  /** Seconds from the start of the track. */
  start: number;
  /** Seconds; EXCLUSIVE upper bound. */
  end: number;
  /** Track duration in seconds; `0` = unknown. */
  duration: number;
  titles: CachedChapterTitle[];
}
