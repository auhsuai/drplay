import type { Table } from "dexie";
import Dexie from "dexie";
import {
  migrateLegacySourceSurface,
  repairLegacyFallbackIds,
  repairLegacySyntheticIds,
} from "./sourceSurfaceMigration";
import type {
  ChapterCacheRow,
  DriveFile,
  ErrorLogEntry,
  FavoriteTableRow,
  FolderVisitRow,
  HhpandaEpisodeRow,
  HhpandaShowRow,
  HhpandaSyncStateRow,
  KvRow,
  MetadataCacheRow,
  PinTableRow,
  PlayCountRow,
  PlaylistRow,
  RecentTrackRow,
  SkipSegmentRow,
  Source3EpisodeRow,
  Source3ServerRow,
  Source3ShowRow,
  Source3SyncStateRow,
  StpEpisodeRow,
  StpShowRow,
  StpSyncStateRow,
  SportsFixtureRow,
  SportsSyncStateRow,
  SyncState,
  TelegramManifestRow,
  TelegramScanRow,
  TelegramTopicRow,
  TelegramTopicScanRow,
  TelegramTrackRow,
  UploadSessionRow,
} from "./types";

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
  telegramManifests!: Table<TelegramManifestRow, [string, string, number]>; // (schema v19)
  hhpandaShows!: Table<HhpandaShowRow, [string, string]>; // (schema v20)
  hhpandaEpisodes!: Table<HhpandaEpisodeRow, [string, string, string, number]>; // (schema v20)
  hhpandaSync!: Table<HhpandaSyncStateRow, [string, string]>; // (schema v20)
  stpShows!: Table<StpShowRow, [string, string]>; // (schema v21)
  stpEpisodes!: Table<StpEpisodeRow, [string, string, string]>; // (schema v21)
  stpSync!: Table<StpSyncStateRow, [string, string]>; // (schema v21)
  source3Shows!: Table<Source3ShowRow, [string, string]>; // (schema v26)
  source3Servers!: Table<Source3ServerRow, [string, string, string]>; // (schema v26)
  source3Episodes!: Table<Source3EpisodeRow, [string, string, string, string]>; // (schema v26)
  source3Sync!: Table<Source3SyncStateRow, [string, string]>; // (schema v26)
  sportsFixtures!: Table<SportsFixtureRow, [string, string]>; // (schema v22)
  sportsSync!: Table<SportsSyncStateRow, [string, string]>; // (schema v22)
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

    // Version 19 adds the Telegram split-copy manifest cache (phase 3).
    // Plain add: existing Telegram track/scan/topic rows are untouched.
    this.version(19).stores({
      telegramManifests:
        "[accountId+peerId+messageId], [accountId+peerId], accountId",
    });

    // Version 20 adds the HHPanda virtual-root cache (shows, grouped episode
    // sources, refresh state). Plain add: no existing table is touched and
    // there is nothing to copy, so no `.upgrade()` (same as v13-v19).
    this.version(20).stores({
      hhpandaShows: "[accountId+slug], accountId",
      hhpandaEpisodes:
        "[accountId+showSlug+ep+sv], [accountId+showSlug], accountId",
      hhpandaSync: "[accountId+scope], accountId",
    });

    // Version 21 adds the SieuTamPhim virtual-root cache (shows, one row per
    // episode, refresh state). Plain add: no existing table is touched and
    // there is nothing to copy (same as v13-v20).
    this.version(21).stores({
      stpShows: "[accountId+slug], accountId",
      stpEpisodes: "[accountId+showSlug+ep], [accountId+showSlug], accountId",
      stpSync: "[accountId+scope], accountId",
    });

    // Version 22 adds the Sports fixtures cache + per-match health. Plain add:
    // no existing table is touched and there is nothing to copy (same as
    // v13-v21).
    this.version(22).stores({
      sportsFixtures: "[accountId+id], accountId, kickoff",
      sportsSync: "[accountId+scope], accountId",
    });

    // Version 23 moves raw source URLs/hrefs/slugs out of Dexie: legacy rows
    // are imported into the Rust source registry and rewritten to opaque IDs.
    // No new indexes/tables are needed, so the schema map is unchanged.
    this.version(23)
      .stores({})
      .upgrade(async (tx) => {
        await migrateLegacySourceSurface(tx);
      });

    // Version 24 repairs synthetic IDs that v23 could not reach (syncState
    // nav snapshots, localStorage queue, and any leftover visits/pins/queue
    // references). Already-opaque IDs are left untouched.
    this.version(24)
      .stores({})
      .upgrade(async (tx) => {
        await repairLegacySyntheticIds(tx);
      });

    // Version 25 handles v23 FNV fallback ids (vs2_<16hex>) that v24 treated
    // as already opaque. Marks affected rows/tracks unavailable and removes
    // them from nav snapshots without deleting user data.
    this.version(25)
      .stores({})
      .upgrade(async (tx) => {
        await repairLegacyFallbackIds(tx);
      });

    // Version 26 adds the Video source 3 cache (show/server/episode rows and
    // refresh state). Plain add: no existing table is touched and there is
    // nothing to copy.
    this.version(26).stores({
      source3Shows: "[accountId+slug], accountId",
      source3Servers:
        "[accountId+showSlug+serverKey], [accountId+showSlug], accountId",
      source3Episodes:
        "[accountId+showSlug+serverKey+epKey], [accountId+showSlug+serverKey], [accountId+showSlug], accountId",
      source3Sync: "[accountId+scope], accountId",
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
