/**
 * Local import planning and application: diff a validated import file against
 * this machine using the same merge rules as the sync engine, then apply it.
 */

import { captureError } from "../../errorLog";
import { mergeCollections, mergeSettings, mergeWatch } from "../syncDocs";
import type {
  HistoryCollectionsDoc,
  HistoryWatchDoc,
  SettingsDoc,
} from "../syncDocs";
import { applySyncedSettings, buildLocalSettingsDoc } from "../syncSettings";
import {
  applyCollectionsMerge,
  applyWatchMerge,
  collectCollectionsDoc,
  collectWatchDoc,
} from "../syncRows";
import { markDirty } from "../syncState";
import { LOG_SOURCE, errorKind } from "./types";
import type {
  CollectionsImportPlan,
  ImportApplyResult,
  ImportTotals,
  ImportedFile,
  RowImportPlan,
  SettingsImportPlan,
  SyncImportPlan,
  WatchImportPlan,
} from "./types";

/** "No delete instructions", for the tables the watch merge never removes from. */
const NO_DELETES: ReadonlySet<string> = new Set();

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
