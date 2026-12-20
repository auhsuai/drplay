/**
 * LOCAL export / import — the file-based sibling of the R2 sync.
 *
 * Why this exists: a device that cannot (or will not) reach the sync server
 * still needs a way to carry its state to another machine, and the "back up
 * before I reinstall" request has no answer at all today. A downloaded JSON file
 * is the smallest honest version of that: the user owns the bytes, no server is
 * involved, and nothing is uploaded.
 *
 * ## One file kind written, two accepted
 *
 * `sync-export` carries the same three documents the sync client sends to the
 * Worker (settings + watch history + collections), so "download" and "sync" are
 * two transports for one payload — it is the only thing this module WRITES.
 * `settings-export` is the older settings-only file: nothing produces it any
 * more, but the import still accepts it because files already on disk must keep
 * importing.
 *
 * Import NEVER merges by itself: it feeds the parsed documents to
 * `mergeSettings` / `mergeWatch` / `mergeCollections` (`./syncDocs`) and writes
 * through `applySyncedSettings` / `applyWatchMerge` / `applyCollectionsMerge`
 * (`./syncRows`). A second set of rules here would be a second definition of
 * "newer wins" — exactly the class of bug a sync feature cannot survive.
 *
 * ## The allowlist is the boundary, in BOTH directions
 *
 * The export side can only ever contain `SYNCABLE_SETTING_KEYS` (the same 14
 * keys the cloud path publishes, see `./syncSettings`), and the import side
 * re-checks that allowlist against the FILE — an exported file can be edited by
 * hand, so its contents are user input, not a trusted document. A key outside
 * the allowlist (a token, machine-only state, or anything invented) is counted
 * as rejected and never written.
 *
 * ## Three decisions worth knowing before changing anything here
 *
 * 1. A legacy `settings-export` file stamps its entries with `nowIso`. The old
 *    settings import always let the FILE win, and a backup taken from an older
 *    build must keep doing that; stamping "now" reproduces it through the very
 *    same LWW rule the cloud uses instead of a special case.
 * 2. One malformed document rejects the WHOLE `sync-export` file. Importing the
 *    parts a file happens to get right would apply half a backup to a machine
 *    whose user believes it succeeded.
 * 3. An import never prunes local tombstones, never writes the settings
 *    snapshot/meta and never writes an ETag: the imported state must read as
 *    "edited on this device", so the next cycle publishes it. Pruning belongs to
 *    a successful push (`applyCollectionsMerge` still prunes inside the merged
 *    document) and the snapshot/meta belong to the engine (see `./syncState`).
 *
 * ## Writing a file means ASKING for a path
 *
 * The export never lands in a folder the app picked for the user: the OS save
 * dialog (`saveTextFile`) is the ONLY write path, so the user always chooses the
 * folder and the file name, and cancelling writes nothing. See `saveTextFile`
 * for how that works without widening the fs scope.
 *
 * Nothing in this module throws: it runs from click handlers and reads
 * arbitrary user files.
 */

export { buildSyncExport, saveTextFile } from "./exportFile";
export { parseImportFile } from "./parseImport";
export { applySyncImport, planSyncImport } from "./planImport";
export {
  EXPORT_APP,
  EXPORT_VERSION,
  SETTINGS_EXPORT_KIND,
  SYNC_EXPORT_KIND,
} from "./types";
export type {
  CollectionsImportPlan,
  ImportApplyResult,
  ImportKind,
  ImportParseResult,
  ImportRejection,
  ImportTotals,
  ImportedFile,
  RowImportPlan,
  SaveFileOutcome,
  SaveTextFileOptions,
  SettingsImportPlan,
  SyncExportDoc,
  SyncImportPlan,
  WatchImportPlan,
} from "./types";
