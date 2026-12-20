import type { Table } from "dexie";
import Dexie from "dexie";
import type { Track } from "../types";
import type { RootCapabilities } from "../utils/rootFolders";

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  parentId: string; // The primary parent ID
  size?: number | undefined;
  modifiedTime?: string | undefined;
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
  /** Resumable session URI — a write credential. NEVER log or surface in UI. */
  sessionUri: string;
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
  kind?: "telegramCopy" | undefined;
  telegramPeerId?: string | undefined;
  telegramMessageId?: number | undefined;
  telegramAccountId?: string | undefined;
  uploadedBytes: number;
  status: "uploading" | "paused" | "failed";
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

/**
 * Local IndexedDB mirror of the signed-in user's Drive data (file list,
 * favorites, play history, play counts, folder visits, error logs, app
 * config). The UI reads from here so browsing is instant, while Drive stays
 * the source of truth that gets fetched on demand. Every per-user table is
 * keyed by [userEmail+id] (schema v7, `files` followed in schema v10) so
 * multiple Google accounts never
 * overwrite each other's rows. Schema changes are forward-only: never alter a
 * table's primary key in place — add a new version with new tables and copy.
 */
export class DriveDatabase extends Dexie {
  // Compound PK [userEmail+id] (schema v10) — rebound to filesV2 below so app
  // code keeps talking to db.files.
  files!: Table<DriveFile, [string, string]>;
  syncState!: Table<SyncState, string>; // Primary key is 'key'
  // `updatedAt` / `deleted` are the sync stamps (optional, NOT indexed ⇒ no
  // version bump — Dexie persists plain properties and only a new INDEX needs
  // a new schema version; same precedent as UploadSessionRow.fileId).
  favorites!: Table<FavoriteTableRow, [string, string]>; // Compound PK [userEmail+id] (schema v7)
  pins!: Table<PinTableRow, [string, string]>; // Compound PK [userEmail+id] (schema v16)
  telegramTracks!: Table<TelegramTrackRow, [string, string, number]>; // (schema v17)
  telegramScans!: Table<TelegramScanRow, [string, string]>; // (schema v17)
  telegramTopics!: Table<TelegramTopicRow, [string, string, number]>; // (schema v18)
  telegramTopicScans!: Table<TelegramTopicScanRow, [string, string, number]>; // (schema v18)
  errorLogs!: Table<ErrorLogEntry, string>; // Primary key is 'id', index on 'ts'
  kv!: Table<KvRow, string>;
  playlists!: Table<PlaylistRow, string>;
  recentTracks!: Table<RecentTrackRow, [string, string]>;
  playCounts!: Table<PlayCountRow, [string, string]>;
  folderVisits!: Table<FolderVisitRow, [string, string]>;
  metadataCache!: Table<MetadataCacheRow, string>;
  skipSegments!: Table<SkipSegmentRow, string>;
  chapters!: Table<ChapterCacheRow, [string, string, number, string]>;
  uploadSessions!: Table<UploadSessionRow, [string, string]>;
  // Compound-key tables that replaced the raw-id versions (schema v7).
  recentTracksV2!: Table<RecentTrackRow, [string, string]>;
  playCountsV2!: Table<PlayCountRow, [string, string]>;
  folderVisitsV2!: Table<FolderVisitRow, [string, string]>;
  favoritesV2!: Table<FavoriteTableRow, [string, string]>;
  filesV2!: Table<DriveFile, [string, string]>; // [userEmail+id] PK (schema v10)

  constructor() {
    super("DrPlayDriveDB");

    // Keep old schema intact so existing data is preserved on upgrade.
    this.version(2).stores({
      // Primary key 'id', indexes on 'parentId', 'name', 'isFolder'
      files: "id, parentId, name, isFolder",
      syncState: "key",
      favorites: "id, userEmail",
    });

    // Version 3 adds the errorLogs table without touching the old tables.
    this.version(3).stores({
      files: "id, parentId, name, isFolder",
      syncState: "key",
      favorites: "id, userEmail",
      errorLogs: "id, ts",
    });

    // Version 4 adds the consolidated typed storage tables.
    this.version(4).stores({
      files: "id, parentId, name, isFolder",
      syncState: "key",
      favorites: "id, userEmail",
      errorLogs: "id, ts",
      kv: "key",
      playlists: "id, userEmail",
      recentTracks: "id, userEmail, createdAt",
      playCounts: "id, userEmail",
      folderVisits: "id, userEmail",
      metadataCache: "key",
    });

    // Version 5 adds a compound [userEmail+createdAt] index on recentTracks
    // so write-time pruning (history.ts RECENT_CAP) can delete stale rows per
    // user without reading the whole table. Adding an index preserves data
    // (only primary-key changes would clear it).
    this.version(5).stores({
      files: "id, parentId, name, isFolder",
      syncState: "key",
      favorites: "id, userEmail",
      errorLogs: "id, ts",
      kv: "key",
      playlists: "id, userEmail",
      recentTracks: "id, userEmail, createdAt, [userEmail+createdAt]",
      playCounts: "id, userEmail",
      folderVisits: "id, userEmail",
      metadataCache: "key",
    });

    // Version 6 adds compound [userEmail+count] indexes on playCounts and
    // folderVisits so write-time caps (history.ts PLAY_COUNT_CAP /
    // FOLDER_VISIT_CAP) can evict the least-played / least-visited rows per
    // user without reading the whole table, and so getHeavyRotation can read
    // the top 10 by count straight from the index. Adding indexes preserves
    // data (only primary-key changes would clear it).
    this.version(6).stores({
      files: "id, parentId, name, isFolder",
      syncState: "key",
      favorites: "id, userEmail",
      errorLogs: "id, ts",
      kv: "key",
      playlists: "id, userEmail",
      recentTracks: "id, userEmail, createdAt, [userEmail+createdAt]",
      playCounts: "id, userEmail, [userEmail+count]",
      folderVisits: "id, userEmail, [userEmail+count]",
      metadataCache: "key",
    });

    // Version 7 fixes the cross-user primary-key collision: the 4 per-user
    // tables were keyed by RAW id (track.id / folderId) with userEmail only
    // an index, so two users playing/favoriting/visiting the SAME id
    // overwrote each other's rows (IndexedDB put() is keyed by primary key).
    // Changing the PK of an existing table in-place throws UpgradeError, so
    // this version adds NEW tables with compound [userEmail+id] primary keys
    // and copies the old rows into them. Queries keep working because the
    // first part of a compound key is an implicit index (where('userEmail')
    // stays valid) and put({id, userEmail, ...}) auto-builds the compound
    // key from the keyPath.
    this.version(7)
      .stores({
        files: "id, parentId, name, isFolder",
        syncState: "key",
        favorites: "id, userEmail",
        errorLogs: "id, ts",
        kv: "key",
        playlists: "id, userEmail",
        recentTracks: "id, userEmail, createdAt, [userEmail+createdAt]",
        playCounts: "id, userEmail, [userEmail+count]",
        folderVisits: "id, userEmail, [userEmail+count]",
        metadataCache: "key",
        recentTracksV2: "[userEmail+id], createdAt, [userEmail+createdAt]",
        playCountsV2: "[userEmail+id], [userEmail+count]",
        folderVisitsV2: "[userEmail+id], [userEmail+count]",
        favoritesV2: "[userEmail+id], createdAt",
      })
      .upgrade(async (tx) => {
        await tx
          .table("recentTracksV2")
          .bulkPut(await tx.table("recentTracks").toArray());
        await tx
          .table("playCountsV2")
          .bulkPut(await tx.table("playCounts").toArray());
        await tx
          .table("folderVisitsV2")
          .bulkPut(await tx.table("folderVisits").toArray());
        await tx
          .table("favoritesV2")
          .bulkPut(await tx.table("favorites").toArray());
      });

    // Version 8 drops the obsolete raw-id tables now that every row lives in
    // the compound-key V2 tables.
    this.version(8).stores({
      favorites: null,
      recentTracks: null,
      playCounts: null,
      folderVisits: null,
      recentTracksV2: "[userEmail+id], createdAt, [userEmail+createdAt]",
      playCountsV2: "[userEmail+id], [userEmail+count]",
      folderVisitsV2: "[userEmail+id], [userEmail+count]",
      favoritesV2: "[userEmail+id], createdAt",
    });

    // Version 9 adds the uploadSessions table (upload-resume feature, slice
    // 5.1) without touching the existing tables — forward-only, same as every
    // earlier version. Rows are indexed by userEmail (resume is per-account)
    // and status ('active' vs 'interrupted').
    this.version(9).stores({
      files: "id, parentId, name, isFolder",
      syncState: "key",
      errorLogs: "id, ts",
      kv: "key",
      playlists: "id, userEmail",
      recentTracksV2: "[userEmail+id], createdAt, [userEmail+createdAt]",
      playCountsV2: "[userEmail+id], [userEmail+count]",
      folderVisitsV2: "[userEmail+id], [userEmail+count]",
      favoritesV2: "[userEmail+id], createdAt",
      uploadSessions: "id, userEmail, status",
    });

    // Version 10 fixes the same cross-user collision for `files` that v7
    // fixed for the per-user tables above: rows were keyed by RAW Drive id,
    // so two accounts' mirrors of the same file overwrote each other. Dexie
    // cannot change an existing table's primary key in place (UpgradeError),
    // so — same precedent as v7 — this version adds filesV2 with a compound
    // [userEmail+id] primary key and copies the old rows into it. The
    // standalone "id" index is kept ON PURPOSE even though id is part of the
    // compound PK: [userEmail+parentId] gives the listing its per-user folder
    // query.
    this.version(10)
      .stores({
        filesV2:
          "[userEmail+id], id, parentId, name, isFolder, [userEmail+parentId]",
      })
      .upgrade(async (tx) => {
        // Plan A1.3: every legacy row belongs to whichever account was active
        // at the first launch after the upgrade (accepted one-time assignment;
        // other accounts re-mirror on their next sync). The email read below
        // never throws — its internal try/catch returns "default" — which is
        // exactly the worker-realm safety net: proSync.worker opens
        // its own connection where localStorage does not exist, and a throw
        // here would abort the whole upgrade transaction.
        //
        // Deliberately NOT imported from utils/storageKeys: storageKeys →
        // errorLog → db forms an import cycle once db needs the owner email,
        // and under vitest's errorLog mock that cycle re-binds storageKeys'
        // captureError away from the mocked instance (broke apiClient.test
        // localStorage-failure assertions). Keep this read self-contained;
        // the key string and sentinel mirror storageKeys' USER_EMAIL_KEY /
        // DEFAULT_USER_EMAIL — update both together if they ever change.
        const owner = (() => {
          try {
            return (
              localStorage.getItem("drplay_current_user_email") || "default"
            );
          } catch {
            return "default";
          }
        })();
        const legacyRows = (await tx.table("files").toArray()) as DriveFile[];
        await tx.table("filesV2").bulkPut(
          legacyRows.map((row) => ({
            ...row,
            userEmail: owner,
          })),
        );
      });

    // Version 11 drops the uploadSessions table (added in v9 for the
    // upload-resume feature) — the file/folder upload mechanism has been
    // removed from the app. Deleting a table via `null` in a new version is
    // the Dexie-documented pattern (same as v8's raw-id table drops); old
    // rows are discarded, every other table is untouched.
    this.version(11).stores({
      uploadSessions: null,
    });

    // Version 12 drops the legacy raw-id `files` table: v10 copied every row
    // into filesV2 and rebound db.files to it (see constructor), so nothing
    // reads the old table any more. Keeping it would leave a stale full
    // duplicate of every account's mirror plus logout residue the per-account
    // wipe in fileRows never reaches. Deleting a table via `null` in a new
    // version is the Dexie-documented pattern (same as v8 and v11).
    this.version(12).stores({
      files: null,
    });

    // Version 13 adds the skip-segment table (intro/outro/sponsor markers).
    //
    // The three compound indexes each back exactly one read path, so no query
    // in this feature ever scans the table:
    // - [userEmail+trackId]  → "segments of THIS file for THIS account", the
    //   per-track read the player makes on every track load.
    // - [userEmail+folderId] → "segments attached to this folder", resolved
    //   once per ancestor level of the playing file's chain.
    // - [userEmail+updatedAt]→ the sync phase's incremental pull: it asks for
    //   rows changed since its last cursor instead of diffing every row.
    // The primary key stays the raw uuid `id` (not [userEmail+id]) because a
    // segment id is generated locally and is globally unique; keeping it
    // single-column is also what lets Drive sync address a row by id alone.
    this.version(13).stores({
      skipSegments:
        "id, [userEmail+trackId], [userEmail+folderId], [userEmail+updatedAt]",
    });

    // Version 14 adds the embedded-chapter cache.
    //
    // The primary key IS the validity token: `[userEmail+trackId+fileSize+
    // modifiedTime]`. There is no `valid` column and no invalidation sweep —
    // a re-encoded file simply has a different key, so the old row can never be
    // mistaken for the new one. That is why the two version fields are part of
    // the key instead of being compared after a read.
    //
    // `[userEmail+trackId]` exists so writing a fresh answer can DELETE the
    // superseded rows of the same file (a file edited five times would
    // otherwise leave five rows, four of them unreachable forever).
    //
    // `modifiedTime` is a string ("") rather than undefined on purpose: Dexie
    // cannot index an undefined key path, and an unindexed row is unreachable —
    // tracks whose Drive metadata has no modified time would then re-read the
    // file on every play.
    this.version(14).stores({
      chapters:
        "[userEmail+trackId+fileSize+modifiedTime], [userEmail+trackId], cachedAt",
    });

    // Version 15 adds uploadSessions back (P5b): the resumable-upload URI and
    // where we got to, so a restart can continue instead of re-uploading.
    //
    // v9 carried a table with this name, but it was keyed by the raw id and was
    // dropped at v11 when file uploads left the app — nothing to migrate from,
    // so this is a plain add (no `.upgrade()`, same as v13/v14).
    //
    // Keyed by account+id (the convention every other per-user table follows)
    // because upload ids are client-generated uuids: two accounts can hold the
    // same one, and an account-scoped resume must never read another account's
    // session URI. `status` is indexed so the "what can I resume?" read
    // ("uploading" or "paused") never scans the table.
    this.version(15).stores({
      uploadSessions: "[userEmail+uploadId], userEmail, status, updatedAt",
    });

    // Version 16 adds the per-account pinned-items table (Pin to Top).
    //
    // Keyed by [userEmail+id] like every other per-user collection so two
    // accounts pinning the same Drive id never overwrite each other. `updatedAt`
    // is indexed as the sync LWW clock. Plain add: no existing table is touched
    // and there is nothing to copy, so no `.upgrade()` (same as v13/v14/v15).
    this.version(16).stores({
      pins: "[userEmail+id], updatedAt",
    });

    // Version 17 adds the account-scoped Telegram channel index cache and scan
    // state (multi-source slice 2). Both use explicit accountId (Google email
    // or `telegram:<id>`) so switching accounts isolates cached channel data.
    // Plain add: no existing table touched, nothing to copy.
    this.version(17).stores({
      telegramTracks: "[accountId+peerId+messageId], [accountId+peerId]",
      telegramScans: "[accountId+peerId]",
    });

    // Version 18 adds Telegram forum topics + per-topic scan state and a
    // per-topic track index. Existing telegramTracks rows are preserved; the
    // added indexes do not change the primary key. Plain add otherwise (no
    // upgrade callback needed).
    this.version(18).stores({
      telegramTracks:
        "[accountId+peerId+messageId], [accountId+peerId], [accountId+peerId+topicId], accountId",
      telegramScans: "[accountId+peerId], accountId",
      telegramTopics:
        "[accountId+peerId+topicId], [accountId+peerId], accountId",
      telegramTopicScans: "[accountId+peerId+topicId], accountId",
    });

    // Bind the public table names to the new compound-key tables so app code
    // (history.ts / favorites.ts) keeps talking to db.recentTracks etc.
    this.files = this.filesV2;
    this.recentTracks = this.recentTracksV2;
    this.playCounts = this.playCountsV2;
    this.folderVisits = this.folderVisitsV2;
    this.favorites = this.favoritesV2;
  }
}

/**
 * The app-wide singleton database. Always import this instead of constructing
 * a second DriveDatabase — two instances would run schema upgrades twice and
 * hold competing connections to the same IndexedDB store.
 */
export const db = new DriveDatabase();
