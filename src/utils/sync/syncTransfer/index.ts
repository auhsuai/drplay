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

import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";

import { captureError } from "../../errorLog";
import {
  SETTINGS_DOC_VERSION,
  emptyCollectionsDoc,
  emptySettingsDoc,
  emptyWatchDoc,
  mergeCollections,
  mergeSettings,
  mergeWatch,
  parseCollectionsDoc,
  parseSettingsDoc,
  parseWatchDoc,
} from "../syncDocs";
import type {
  DocParseStats,
  HistoryCollectionsDoc,
  HistoryWatchDoc,
  SettingEntry,
  SettingsDoc,
} from "../syncDocs";
import {
  SYNCABLE_SETTING_KEYS,
  applySyncedSettings,
  buildLocalSettingsDoc,
  classifySettingValue,
} from "../syncSettings";
import {
  applyCollectionsMerge,
  applyWatchMerge,
  collectCollectionsDoc,
  collectWatchDoc,
} from "../syncRows";
import { markDirty } from "../syncState";

/** Error-log source; keeps every line of this feature greppable. */
const LOG_SOURCE = "sync/transfer";

/** Marker so a hand-edited file from another app is rejected by name. */
export const EXPORT_APP = "drplay" as const;
/**
 * The settings-only kind: what older builds wrote.
 *
 * Nothing WRITES it any more (the export carries all three documents), but the
 * import still accepts it — files already on disk must keep importing.
 */
export const SETTINGS_EXPORT_KIND = "settings-export" as const;
/** The full kind: the same three documents the sync client publishes. */
export const SYNC_EXPORT_KIND = "sync-export" as const;
/** Bump only for a BREAKING shape change: older builds must say "unsupported". */
export const EXPORT_VERSION = 1 as const;

/** Which of the two files a picked document is, once it has been validated. */
export type ImportKind = typeof SYNC_EXPORT_KIND | typeof SETTINGS_EXPORT_KIND;

/** The allowlist as a lookup. Derived, never re-typed: one source of truth. */
const SYNCABLE_KEY_SET: ReadonlySet<string> = new Set(SYNCABLE_SETTING_KEYS);

// ─── The full (three-document) file ─────────────────────────────────────────

/**
 * The complete backup: one document per sync part, each using the EXACT envelope
 * the sync client sends to the Worker (`{v, updatedAt, ...}`).
 *
 * Using the wire shape (instead of a bespoke file layout) is what lets the
 * import reuse the merge rules verbatim — and what makes a downloaded file
 * something a maintainer can compare against `docs/sync-measurement.md`.
 */
export interface SyncExportDoc {
  app: "drplay";
  kind: "sync-export";
  v: 1;
  /** ISO UTC timestamp of the export (informational; never used for merging). */
  exportedAt: string;
  documents: {
    settings: SettingsDoc;
    "history-watch": HistoryWatchDoc;
    "history-collections": HistoryCollectionsDoc;
  };
}

/** Why a picked file was refused. One value per structural check, in order. */
export type ImportRejection =
  | "invalid-json"
  | "not-an-object"
  | "wrong-app"
  | "wrong-kind"
  | "unsupported-version"
  | "bad-documents";

/**
 * What a picked file contributed, plus what it had to throw away.
 *
 * The counts are the whole point: a hand-edited or half-corrupt backup still
 * imports, but the user is told how much of it was unusable instead of silently
 * getting less than they backed up.
 */
export interface ImportedFile {
  kind: ImportKind;
  /** Only allowlisted keys, only values that key accepts, all stamps resolved. */
  settings: SettingsDoc;
  /** `null` for a legacy `settings-export` file. */
  watch: HistoryWatchDoc | null;
  collections: HistoryCollectionsDoc | null;
  dropped: {
    settingKeys: number;
    recentTracks: number;
    playCounts: number;
    folderVisits: number;
    favorites: number;
    playlists: number;
    pins: number;
  };
}

export type ImportParseResult =
  { ok: true; file: ImportedFile } | { ok: false; reason: ImportRejection };

/** Per-table outcome of an import. `removed` is a delete, not a write. */
export interface RowImportPlan {
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
  rejected: number;
}

export interface SettingsImportPlan {
  toApply: Record<string, { value: string }>;
  unchanged: number;
  rejected: number;
}

export interface WatchImportPlan {
  recentTracks: RowImportPlan;
  playCounts: RowImportPlan;
  folderVisits: RowImportPlan;
}

export interface CollectionsImportPlan {
  favorites: RowImportPlan;
  playlists: RowImportPlan;
  pins: RowImportPlan;
}

/** What the toast/confirm dialog shows, derived from the per-table plans. */
export interface ImportTotals {
  settings: number;
  /** Rows this import would add/update/remove in the two history documents. */
  watch: number;
  collections: number;
  unchanged: number;
  skipped: number;
}

/** What an import WOULD do, computed before anything is written. */
export interface SyncImportPlan {
  kind: ImportKind;
  file: ImportedFile;
  settings: SettingsImportPlan;
  watch: WatchImportPlan | null;
  collections: CollectionsImportPlan | null;
  totals: ImportTotals;
  isEmpty: boolean;
}

export interface ImportApplyResult {
  settings: number;
  watch: number;
  collections: number;
  skipped: number;
}

/** Table names used by BOTH the drop stats and the per-table plans. */
const DROP_TABLES = {
  settings: "settings",
  recentTracks: "recentTracks",
  playCounts: "playCounts",
  folderVisits: "folderVisits",
  favorites: "favorites",
  playlists: "playlists",
  pins: "pins",
} as const;

/** "No delete instructions", for the tables the watch merge never removes from. */
const NO_DELETES: ReadonlySet<string> = new Set();

/** Narrow an unknown JSON value to a plain object (arrays excluded on purpose). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Build the full export: what this machine would publish to the cloud, right now.
 *
 * Every piece comes from the sync path's own readers (`buildLocalSettingsDoc`,
 * `collectWatchDoc`, `collectCollectionsDoc`), so the file cannot contain
 * something a push would not: the settings allowlist, the track allowlist and
 * the "no `coverImage`" rule are all enforced where they already were, instead
 * of being re-implemented for the export.
 *
 * Never throws: the collectors already swallow their own failures, and the last
 * thing a click handler needs is a rejected promise over an empty database.
 */
export async function buildSyncExport(
  nowIso: string,
  email: string,
): Promise<SyncExportDoc> {
  try {
    // Sequential on purpose: three IndexedDB reads one after another cost a few
    // milliseconds and keep a failure attributable to one collector.
    const settings = buildLocalSettingsDoc(nowIso);
    const watch = await collectWatchDoc(email, nowIso);
    const collections = await collectCollectionsDoc(email, nowIso);
    return {
      app: EXPORT_APP,
      kind: SYNC_EXPORT_KIND,
      v: EXPORT_VERSION,
      exportedAt: nowIso,
      documents: {
        settings,
        "history-watch": watch,
        "history-collections": collections,
      },
    };
  } catch (error) {
    await captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `build-export-failed error=${errorKind(error)}`,
    });
    // An empty file is honest ("this machine published nothing"); a thrown
    // error would leave the user without any backup at all.
    return {
      app: EXPORT_APP,
      kind: SYNC_EXPORT_KIND,
      v: EXPORT_VERSION,
      exportedAt: nowIso,
      documents: {
        settings: emptySettingsDoc(nowIso),
        "history-watch": emptyWatchDoc(nowIso),
        "history-collections": emptyCollectionsDoc(nowIso),
      },
    };
  }
}

// ─── Import: validate the whole file, write nothing ─────────────────────────

function emptyDropped(): ImportedFile["dropped"] {
  return {
    settingKeys: 0,
    recentTracks: 0,
    playCounts: 0,
    folderVisits: 0,
    favorites: 0,
    playlists: 0,
    pins: 0,
  };
}

/**
 * Keep only the entries this app may write: an allowlisted key AND a value that
 * key accepts.
 *
 * ONE filter for both file kinds. The order is the security-relevant one: the
 * allowlist is checked BEFORE the value, so a token with a plausible-looking
 * value is refused as a key problem, never as a value problem.
 */
function filterImportableSettings(entries: Record<string, SettingEntry>): {
  settings: Record<string, SettingEntry>;
  dropped: number;
} {
  const settings: Record<string, SettingEntry> = {};
  let dropped = 0;
  for (const [key, entry] of Object.entries(entries)) {
    const value = entry.value;
    if (
      !SYNCABLE_KEY_SET.has(key) ||
      typeof value !== "string" ||
      classifySettingValue(key, value) === "invalid"
    ) {
      dropped += 1;
      continue;
    }
    settings[key] = { value, updatedAt: entry.updatedAt };
  }
  return { settings, dropped };
}

/**
 * The legacy `settings-export`: raw strings, no stamps, no history.
 *
 * Stamping every entry with `nowIso` is what keeps the OLD import behaviour
 * ("the file wins") intact now that the write goes through the LWW merge: a
 * backup file is by definition older than the machine importing it, but the
 * user's intent is "restore this", so the file has to be the newer edit.
 */
function parseLegacyFile(
  raw: Record<string, unknown>,
  nowIso: string,
): ImportParseResult {
  const rawSettings = raw["settings"];
  if (!isPlainObject(rawSettings)) {
    return { ok: false, reason: "bad-documents" };
  }

  const candidates: Record<string, SettingEntry> = {};
  for (const [key, value] of Object.entries(rawSettings)) {
    candidates[key] = { value, updatedAt: nowIso };
  }
  const filtered = filterImportableSettings(candidates);

  return {
    ok: true,
    file: {
      kind: SETTINGS_EXPORT_KIND,
      settings: {
        v: SETTINGS_DOC_VERSION,
        updatedAt: nowIso,
        settings: filtered.settings,
      },
      watch: null,
      collections: null,
      dropped: { ...emptyDropped(), settingKeys: filtered.dropped },
    },
  };
}

/**
 * A full `sync-export`, validated document by document.
 *
 * One bad document rejects the WHOLE file (`bad-documents`). Half-importing a
 * damaged backup is the worst outcome available: the user is told "imported",
 * and the machine silently holds a mix of two states that no later merge can
 * tell apart. Rejecting costs a re-export; half-applying costs data.
 */
function parseSyncFile(
  raw: Record<string, unknown>,
  onWarn?: (message: string) => void,
): ImportParseResult {
  const documents = raw["documents"];
  if (!isPlainObject(documents)) {
    return { ok: false, reason: "bad-documents" };
  }

  const stats: DocParseStats = {};
  const settingsRaw = documents["settings"];
  const watchRaw = documents["history-watch"];
  const collectionsRaw = documents["history-collections"];
  if (
    settingsRaw === undefined ||
    watchRaw === undefined ||
    collectionsRaw === undefined
  ) {
    onWarn?.("import-file-malformed: one of the three documents is missing");
    return { ok: false, reason: "bad-documents" };
  }

  const settingsDoc = parseSettingsDoc(settingsRaw, onWarn, stats);
  const watchDoc = parseWatchDoc(watchRaw, onWarn, stats);
  const collectionsDoc = parseCollectionsDoc(collectionsRaw, onWarn, stats);
  if (settingsDoc === null || watchDoc === null || collectionsDoc === null) {
    return { ok: false, reason: "bad-documents" };
  }

  const filtered = filterImportableSettings(settingsDoc.settings);
  const dropped = emptyDropped();
  // Two different rejections, both real: entries the document parser could not
  // even read (stats) and entries it read but this app must not write.
  dropped.settingKeys = filtered.dropped + (stats[DROP_TABLES.settings] ?? 0);
  dropped.recentTracks = stats[DROP_TABLES.recentTracks] ?? 0;
  dropped.playCounts = stats[DROP_TABLES.playCounts] ?? 0;
  dropped.folderVisits = stats[DROP_TABLES.folderVisits] ?? 0;
  dropped.favorites = stats[DROP_TABLES.favorites] ?? 0;
  dropped.playlists = stats[DROP_TABLES.playlists] ?? 0;
  dropped.pins = stats[DROP_TABLES.pins] ?? 0;

  return {
    ok: true,
    file: {
      kind: SYNC_EXPORT_KIND,
      settings: {
        v: SETTINGS_DOC_VERSION,
        updatedAt: settingsDoc.updatedAt,
        settings: filtered.settings,
      },
      watch: watchDoc,
      // `parseCollectionsDoc` rebuilds every playlist field by field, so a
      // `coverImage` in the file is already gone and can never reach the DB.
      collections: collectionsDoc,
      dropped,
    },
  };
}

/**
 * Validate a picked file completely, before a single byte is written.
 *
 * Order is the order the checks can fail in, and every failure is a NAMED
 * reason the UI can explain. Nothing here reads this machine's state (the diff
 * is `planSyncImport`'s job) and nothing here writes anything.
 */
export function parseImportFile(
  text: string,
  nowIso: string,
  onWarn?: (message: string) => void,
): ImportParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not log-worthy: the user picked the wrong file, and nothing was written.
    return { ok: false, reason: "invalid-json" };
  }

  if (!isPlainObject(parsed)) return { ok: false, reason: "not-an-object" };
  if (parsed.app !== EXPORT_APP) return { ok: false, reason: "wrong-app" };
  const kind = parsed.kind;
  if (kind !== SYNC_EXPORT_KIND && kind !== SETTINGS_EXPORT_KIND) {
    return { ok: false, reason: "wrong-kind" };
  }
  if (parsed.v !== EXPORT_VERSION) {
    return { ok: false, reason: "unsupported-version" };
  }

  return kind === SETTINGS_EXPORT_KIND
    ? parseLegacyFile(parsed, nowIso)
    : parseSyncFile(parsed, onWarn);
}

/**
 * Error NAME only, for the paths that handle user files and DB rows.
 *
 * A message from IndexedDB/DOM can quote a key path or a row payload, so the
 * import/export paths log the class of failure and nothing else.
 */
function errorKind(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

// ─── Import: the diff (still no writes) ─────────────────────────────────────

function emptyRowPlan(): RowImportPlan {
  return { added: 0, updated: 0, unchanged: 0, removed: 0, rejected: 0 };
}

function idsOf(rows: readonly { id: string }[]): ReadonlySet<string> {
  return new Set(rows.map((row) => row.id));
}

/** Ids of the local rows a delete instruction could still act on. */
function liveIdsOf(
  rows: readonly { id: string; deleted?: boolean }[],
): ReadonlySet<string> {
  return new Set(
    rows.filter((row) => row.deleted !== true).map((row) => row.id),
  );
}

/**
 * Classify every row of ONE table of the file by what the merge decided.
 *
 * Counting rules, never subtraction: `added`/`updated` come from the write set
 * the merge produced and `removed` from its delete set, everything else is
 * `unchanged`. Deriving the totals by subtraction would quietly count a row the
 * merge discarded as a write.
 */
function planTable(
  fileRows: readonly { id: string }[],
  localIds: ReadonlySet<string>,
  localLiveIds: ReadonlySet<string>,
  writeIds: ReadonlySet<string>,
  deleteIds: ReadonlySet<string>,
  rejected: number,
): RowImportPlan {
  const plan = emptyRowPlan();
  const seen: Set<string> = new Set();
  for (const row of fileRows) {
    // A duplicated id is ONE entry: the merge indexed the table by id too.
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (writeIds.has(row.id)) {
      if (localIds.has(row.id)) plan.updated += 1;
      else plan.added += 1;
      continue;
    }
    // A tombstone only counts as a removal when a LIVE local row is going away.
    if (deleteIds.has(row.id) && localLiveIds.has(row.id)) {
      plan.removed += 1;
      continue;
    }
    plan.unchanged += 1;
  }
  plan.rejected = rejected;
  return plan;
}

interface SettingsWrites {
  /** Keys whose value must actually be written, already allowlist-checked. */
  entries: Record<string, { value: string }>;
  /** File keys that needed no write: identical, or the local copy is newer. */
  unchanged: number;
}

/**
 * The settings keys an import must write, computed by `mergeSettings`.
 *
 * `mergeSettings` lists every key whose REMOTE entry won — including "newer but
 * identical", because the document still has to adopt the newer stamp. Storage
 * only needs the keys whose VALUE differs, so this narrows that list and keeps
 * the two counts apart: `entries` (written) vs `unchanged` (adopted, no write).
 */
function planSettingsWrites(
  file: SettingsDoc,
  local: SettingsDoc,
  nowIso: string,
): SettingsWrites {
  const merged = mergeSettings(local, file, nowIso);
  const entries: Record<string, { value: string }> = {};
  const adopted: Set<string> = new Set();
  let unchanged = 0;

  for (const key of merged.keysToApplyLocally) {
    adopted.add(key);
    const entry = merged.doc.settings[key];
    if (entry === undefined) continue;
    const value = entry.value;
    // Only the file introduces keys here and `parseImportFile` kept strings
    // only, so a non-string can only be a local value: nothing to write.
    if (typeof value !== "string") continue;
    if (local.settings[key]?.value === value) {
      unchanged += 1;
      continue;
    }
    entries[key] = { value };
  }

  // File keys the merge did NOT adopt: the local copy is newer, so the file
  // contributes nothing and the value stays as it is.
  for (const key of Object.keys(file.settings)) {
    if (adopted.has(key)) continue;
    unchanged += 1;
  }

  return { entries, unchanged };
}

function planWatchFile(
  local: HistoryWatchDoc,
  file: HistoryWatchDoc,
  nowIso: string,
  dropped: ImportedFile["dropped"],
): WatchImportPlan {
  const merged = mergeWatch(local, file, nowIso);
  const localIds = idsOf(local.recentTracks);
  const localCountIds = idsOf(local.playCounts);
  const localVisitIds = idsOf(local.folderVisits);
  return {
    recentTracks: planTable(
      file.recentTracks,
      localIds,
      localIds,
      idsOf(merged.recentTracksToWrite),
      // The watch merge never deletes: history has no tombstone.
      NO_DELETES,
      dropped.recentTracks,
    ),
    playCounts: planTable(
      file.playCounts,
      localCountIds,
      localCountIds,
      idsOf(merged.playCountsToWrite),
      NO_DELETES,
      dropped.playCounts,
    ),
    folderVisits: planTable(
      file.folderVisits,
      localVisitIds,
      localVisitIds,
      idsOf(merged.folderVisitsToWrite),
      NO_DELETES,
      dropped.folderVisits,
    ),
  };
}

function planCollectionsFile(
  local: HistoryCollectionsDoc,
  file: HistoryCollectionsDoc,
  nowMs: number,
  nowIso: string,
  dropped: ImportedFile["dropped"],
): CollectionsImportPlan {
  const merged = mergeCollections(local, file, nowMs, nowIso);
  return {
    favorites: planTable(
      file.favorites,
      idsOf(local.favorites),
      liveIdsOf(local.favorites),
      idsOf(merged.favoritesToWrite),
      new Set(merged.favoritesToDelete),
      dropped.favorites,
    ),
    playlists: planTable(
      file.playlists,
      idsOf(local.playlists),
      liveIdsOf(local.playlists),
      idsOf(merged.playlistsToWrite),
      new Set(merged.playlistsToDelete),
      dropped.playlists,
    ),
    pins: planTable(
      file.pins,
      idsOf(local.pins),
      liveIdsOf(local.pins),
      idsOf(merged.pinsToWrite),
      new Set(merged.pinsToDelete),
      dropped.pins,
    ),
  };
}

/** Rows an import would actually change (a delete is a change too). */
function writeCount(plan: RowImportPlan): number {
  return plan.added + plan.updated + plan.removed;
}

function tallyTotals(
  settings: SettingsImportPlan,
  watch: WatchImportPlan | null,
  collections: CollectionsImportPlan | null,
  dropped: ImportedFile["dropped"],
): ImportTotals {
  const watchPlans =
    watch === null
      ? []
      : [watch.recentTracks, watch.playCounts, watch.folderVisits];
  const collectionPlans =
    collections === null
      ? []
      : [collections.favorites, collections.playlists, collections.pins];

  let watchWrites = 0;
  for (const plan of watchPlans) watchWrites += writeCount(plan);
  let collectionWrites = 0;
  for (const plan of collectionPlans) collectionWrites += writeCount(plan);

  let unchangedRows = 0;
  let rejectedRows = 0;
  for (const plan of [...watchPlans, ...collectionPlans]) {
    unchangedRows += plan.unchanged;
    rejectedRows += plan.rejected;
  }

  return {
    settings: Object.keys(settings.toApply).length,
    watch: watchWrites,
    collections: collectionWrites,
    unchanged: settings.unchanged + unchangedRows,
    skipped: dropped.settingKeys + rejectedRows,
  };
}

/**
 * The epoch-ms a collections merge compares ages against.
 *
 * Derived from the caller's `nowIso`, with a wall-clock fallback: `NaN` ages
 * would read as "expired" for EVERY tombstone (`NaN < 0` and `NaN <= max` are
 * both false) and prune rows the other device has never seen.
 */
function resolveNowMs(nowIso: string): number {
  const ms = Date.parse(nowIso);
  return Number.isFinite(ms) ? ms : Date.now();
}

/** A plan that writes nothing, used when the diff itself could not be computed. */
function emptyImportPlan(file: ImportedFile): SyncImportPlan {
  return {
    kind: file.kind,
    file,
    settings: { toApply: {}, unchanged: 0, rejected: 0 },
    watch:
      file.watch === null
        ? null
        : {
            recentTracks: emptyRowPlan(),
            playCounts: emptyRowPlan(),
            folderVisits: emptyRowPlan(),
          },
    collections:
      file.collections === null
        ? null
        : {
            favorites: emptyRowPlan(),
            playlists: emptyRowPlan(),
            pins: emptyRowPlan(),
          },
    totals: { settings: 0, watch: 0, collections: 0, unchanged: 0, skipped: 0 },
    isEmpty: true,
  };
}

/**
 * Decide what an imported file would change on THIS machine, writing nothing.
 *
 * Read-only by construction: the collectors only SELECT, the merges are pure,
 * and no `apply*`, `markDirty` or storage write is reachable from here — that is
 * what lets the confirm dialog promise "nothing has happened yet".
 */
export async function planSyncImport(
  file: ImportedFile,
  email: string,
  nowIso: string,
): Promise<SyncImportPlan> {
  try {
    const localSettings = buildLocalSettingsDoc(nowIso);
    // Only the documents the FILE actually carries are read: a legacy
    // settings file has no history to compare against, and a full DB scan per
    // import is not free. The plan's output is identical either way.
    const watch =
      file.watch === null
        ? null
        : planWatchFile(
            await collectWatchDoc(email, nowIso),
            file.watch,
            nowIso,
            file.dropped,
          );
    const collections =
      file.collections === null
        ? null
        : planCollectionsFile(
            await collectCollectionsDoc(email, nowIso),
            file.collections,
            resolveNowMs(nowIso),
            nowIso,
            file.dropped,
          );

    const settingsWrites = planSettingsWrites(
      file.settings,
      localSettings,
      nowIso,
    );
    const settings: SettingsImportPlan = {
      toApply: settingsWrites.entries,
      unchanged: settingsWrites.unchanged,
      rejected: file.dropped.settingKeys,
    };

    const totals = tallyTotals(settings, watch, collections, file.dropped);
    return {
      kind: file.kind,
      file,
      settings,
      watch,
      collections,
      totals,
      isEmpty: totals.settings + totals.watch + totals.collections === 0,
    };
  } catch (error) {
    // A plan the UI can still render (every count 0) is the only safe answer:
    // throwing here would leave the dialog without an object to show.
    await captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `plan-import-failed error=${errorKind(error)}`,
    });
    return emptyImportPlan(file);
  }
}

/**
 * Write the plan, merging AGAIN against the state this machine has right now.
 *
 * The plan may be minutes old (the user had to confirm), other parts of the app
 * keep writing, and a merge computed from a stale local document would overwrite
 * what happened in between. Re-merging costs one read and removes that whole
 * class of lost update; the counts reported afterwards are the ones actually
 * written, not the ones previewed.
 *
 * Deliberately NOT done here:
 * - `pruneLocalTombstones`: a local tombstone may only expire once the CLOUD has
 *   the deletion (see `./syncRows` and the engine's `afterPush`); an import is
 *   not a push. `mergeCollections` still prunes inside the merged document.
 * - `writeSettingsSnapshot` / `writeSettingsMeta` / `writeEtag`: those record
 *   "this machine has already published X". Writing them for imported values
 *   would tell the next cycle there is nothing to push, so the import would
 *   never reach the cloud (the setting would be stamped `EPOCH_ISO` locally and
 *   the cloud would win). Leaving them alone makes the import read exactly like
 *   a local edit — which is what it is.
 */
export async function applySyncImport(
  plan: SyncImportPlan,
  email: string,
): Promise<ImportApplyResult> {
  // One clock for the whole apply, so the three merges cannot straddle two.
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let settingsCount = 0;
  let watchCount = 0;
  let collectionsCount = 0;

  try {
    const localSettings = buildLocalSettingsDoc(nowIso);
    const applied = applySyncedSettings(
      planSettingsWrites(plan.file.settings, localSettings, nowIso).entries,
    );
    settingsCount = applied.applied.length + applied.deferred.length;
    // Dirty = "the next auto-sync cycle publishes this". Only for parts that
    // actually changed, so an import that changes nothing leaves the schedule
    // quiet. This does NOT push: the engine owns that.
    if (settingsCount > 0) markDirty("settings");

    if (plan.file.watch !== null) {
      const merged = mergeWatch(
        await collectWatchDoc(email, nowIso),
        plan.file.watch,
        nowIso,
      );
      await applyWatchMerge(merged, email);
      watchCount =
        merged.recentTracksToWrite.length +
        merged.playCountsToWrite.length +
        merged.folderVisitsToWrite.length;
      if (watchCount > 0) markDirty("history");
    }

    if (plan.file.collections !== null) {
      const merged = mergeCollections(
        await collectCollectionsDoc(email, nowIso),
        plan.file.collections,
        nowMs,
        nowIso,
      );
      await applyCollectionsMerge(merged, email);
      collectionsCount =
        merged.favoritesToWrite.length +
        merged.favoritesToDelete.length +
        merged.playlistsToWrite.length +
        merged.playlistsToDelete.length +
        merged.pinsToWrite.length +
        merged.pinsToDelete.length;
      if (collectionsCount > 0) markDirty("collections");
    }
  } catch (error) {
    // The step-level functions already log and swallow, so this is the last
    // resort. The counts returned are the ones already written: reporting 0 for
    // work that DID happen would hide a delete the user now has to re-sync.
    await captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `apply-import-failed error=${errorKind(error)}`,
    });
  }

  return {
    settings: settingsCount,
    watch: watchCount,
    collections: collectionsCount,
    skipped: plan.totals.skipped,
  };
}

/**
 * What a save attempt produced. Three states, because the UI must tell
 * "the user closed the dialog" apart from "the write failed".
 */
export type SaveFileOutcome = "saved" | "cancelled" | "failed";

export interface SaveTextFileOptions {
  /** Name pre-filled in the dialog; the user may rename or change folder. */
  suggestedName: string;
  text: string;
  /** Localized dialog title (the caller owns i18n). */
  title: string;
}

/**
 * Save text to the path the user picks in the OS save dialog.
 *
 * ## Why this is the ONLY write path
 *
 * A downloaded file must never be thrown into a folder the app chose for the
 * user (a browser-style "Downloads" drop). The export therefore always opens the
 * OS save dialog first: the user owns the folder, owns the file name, and can
 * rename or relocate the file before a single byte is written.
 *
 * ## Why no extra scope is needed
 *
 * The picked path is not inside the capability's `$DOWNLOAD/**` write scope, and
 * it does not have to be: the dialog plugin's `save` command registers the
 * chosen file in the runtime fs scope (`window.try_fs_scope().allow_file(path)`
 * in tauri-plugin-dialog's `src/commands.rs`, the `save` command), so the
 * follow-up `writeFile` is allowed by the plain `fs:allow-write-file` permission
 * this app already grants. Widening the static scope would let the app overwrite
 * files the user never chose.
 *
 * ## Cancelling is a DECISION, not an error
 *
 * `save` answering `null` means the user closed the dialog. That is reported as
 * `"cancelled"` with no log and no write — the caller must stay silent about it.
 * Only a dialog failure or a failed write is `"failed"`, and the error log gets
 * the error NAME only: the path is the user's business (a folder name can be a
 * name), and the file content never goes near a log.
 *
 * Never rejects: this runs from a click handler, so every branch is a value.
 */
export async function saveTextFile(
  options: SaveTextFileOptions,
): Promise<SaveFileOutcome> {
  let path: string | null;
  try {
    path = await save({
      title: options.title,
      defaultPath: options.suggestedName,
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
  } catch (error) {
    await captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `save-dialog-failed error=${errorKind(error)}`,
    });
    return "failed";
  }

  // Closed by the user: nothing was written, nothing is wrong.
  if (path === null) return "cancelled";

  try {
    // `writeFile` takes bytes, so the JSON text is encoded here rather than in
    // the caller: one place owns "what the file actually contains".
    await writeFile(path, new TextEncoder().encode(options.text));
  } catch (error) {
    await captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `save-write-failed error=${errorKind(error)}`,
    });
    return "failed";
  }

  return "saved";
}
