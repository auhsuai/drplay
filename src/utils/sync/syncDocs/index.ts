/**
 * Sync document shapes, remote-payload validation and the pure merge rules for
 * the R2 sync feature (settings + watch history + collections).
 *
 * NOTHING here performs I/O: no `fetch`, no IndexedDB, no `localStorage`. The
 * HTTP side lives in `./syncClient`, and turning these return values into DB
 * writes / setting writes is the caller's job (slice 3+). That split is what
 * makes every rule below testable without a server or a database.
 *
 * ── Why an allowlist for tracks ─────────────────────────────────────────────
 * `Track` is persisted VERBATIM in `db.recentTracks`/`db.playCounts`, so it also
 * drags along fields that only ever meant something in the producing session:
 * `queueItemId`, `restoreTime`, `restoreDuration`, `folderGroupId`,
 * `folderGroupName`. They describe THIS machine's queue/player, so shipping them
 * would ask the other device to restore a queue entry it never had. They are
 * also pure payload weight: `docs/sync-measurement.md` §8 measured that just the
 * three Drive-row fields (`originalName`, `parentId`, `parentName`) are 23.1% of
 * the `recentTracks` bytes, which is why `toSyncedTrack` COPIES named fields
 * instead of spreading the object.
 *
 * ── Why no playlist cover image ─────────────────────────────────────────────
 * `PlaylistRow.coverImage` is a data URL: 15 covers measured 600.6 KB, i.e. 40 KB
 * per playlist (`docs/sync-measurement.md` §5). `PlaylistDocRow` therefore has no
 * `coverImage` field at all, and `parseCollectionsDoc` drops the key if a remote
 * document carries one. Covers need their own R2 object before they can sync.
 *
 * ── Merge rules (sources cited per rule) ────────────────────────────────────
 * Settings: last-write-wins PER KEY with `remote` winning a tie. That is the
 * VS Code settings-sync rule, and the same rule this repo already applies to
 * skip segments (`src/utils/skipSegments/sync.ts:14-24`). A tie therefore never
 * produces an echo push: the merged document is byte-identical in intent to what
 * the remote already holds.
 *
 * Watch/collections rows: last-write-wins per row `id`, tie → remote, and a
 * single negative/future timestamp is never treated as "expired" (the same clock
 * skew guard as `pruneTombstones` at `src/utils/skipSegments/sync.ts:195-208`).
 *
 * Tombstones: a delete leaves no live row, so removal travels as `deleted: true`
 * with the deleting side's `updatedAt` (skip-segments sync, `sync.ts:26-31`).
 * Pruning is therefore only allowed for a tombstone whose deletion the OTHER
 * device already has, which is exactly the rule that keeps a delete from being
 * resurrected by the next push.
 *
 * Nothing here throws: every input is validated first, and the merge functions
 * only ever see already-parsed documents.
 */

export {
  HISTORY_DOC_VERSION,
  SETTINGS_DOC_VERSION,
  TOMBSTONE_MAX_AGE_MS,
  emptyCollectionsDoc,
  emptySettingsDoc,
  emptyWatchDoc,
  parseSyncedTrack,
  toSyncedTrack,
} from "./types";
export type {
  FavoriteDocRow,
  FolderVisitDocRow,
  HistoryCollectionsDoc,
  HistoryWatchDoc,
  PinDocRow,
  PlayCountDocRow,
  PlaylistDocRow,
  RecentTrackDocRow,
  SettingEntry,
  SettingsDoc,
  SyncedTrack,
} from "./types";
export { parseCollectionsDoc, parseSettingsDoc, parseWatchDoc } from "./parse";
export type { DocParseStats } from "./parse";
export { mergeCollections, mergeSettings, mergeWatch } from "./merge";
export type {
  CollectionsMergeResult,
  SettingsMergeResult,
  WatchMergeResult,
} from "./merge";
