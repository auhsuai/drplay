/**
 * Local import file validation: accepts `sync-export` and legacy
 * `settings-export` files, filtering settings through the sync allowlist.
 */

import {
  SETTINGS_DOC_VERSION,
  parseCollectionsDoc,
  parseSettingsDoc,
  parseWatchDoc,
} from "../syncDocs";
import type { DocParseStats, SettingEntry } from "../syncDocs";
import { SYNCABLE_SETTING_KEYS, classifySettingValue } from "../syncSettings";
import {
  EXPORT_APP,
  EXPORT_VERSION,
  SETTINGS_EXPORT_KIND,
  SYNC_EXPORT_KIND,
} from "./types";
import type { ImportParseResult, ImportedFile } from "./types";

/** The allowlist as a lookup. Derived, never re-typed: one source of truth. */
const SYNCABLE_KEY_SET: ReadonlySet<string> = new Set(SYNCABLE_SETTING_KEYS);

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

/** Narrow an unknown JSON value to a plain object (arrays excluded on purpose). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
