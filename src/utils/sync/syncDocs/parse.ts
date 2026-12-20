import {
  HISTORY_DOC_VERSION,
  SETTINGS_DOC_VERSION,
  parseSyncedTrack,
} from "./types";
import type {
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
import {
  isFiniteNumber,
  isNonEmptyString,
  isRecord,
  optionalBoolean,
  optionalFinite,
} from "./shape";

// ─── Remote payload parsing ─────────────────────────────────────────────────

/**
 * Reads the envelope (`v` + `updatedAt`) every document shares.
 *
 * A wrong/missing `v` is a FUTURE or foreign shape: it is reported once and
 * returned as `null` so the caller treats the document as EMPTY. Guessing a
 * shape half-parses intent into corruption, which is the rule this repo already
 * applies to the skip-segment document (`src/utils/skipSegments/sync.ts:297-306`).
 */
function readEnvelope(
  raw: unknown,
  name: string,
  expectedVersion: number,
  onWarn?: (message: string) => void,
): Record<string, unknown> | null {
  if (!isRecord(raw)) {
    onWarn?.(`remote-doc-malformed: ${name} is not an object`);
    return null;
  }
  if (raw["v"] !== expectedVersion) {
    onWarn?.(`remote-doc-version-unsupported: ${String(raw["v"])}`);
    return null;
  }
  return raw;
}

/**
 * The document-level `updatedAt`, purely informational for this module: every
 * merge overwrites it with the caller's `nowIso`. A missing/garbage value is
 * therefore reported but never fatal (rejecting the document over a field that
 * decides nothing would throw away usable rows).
 */
function readDocUpdatedAt(
  doc: Record<string, unknown>,
  name: string,
  onWarn?: (message: string) => void,
): string {
  const updatedAt = doc["updatedAt"];
  if (typeof updatedAt === "string") return updatedAt;
  onWarn?.(`remote-doc-malformed: ${name}.updatedAt is not a string`);
  return "";
}

/** One table of a document, or `null` when the field is not an array. */
function readTable(
  doc: Record<string, unknown>,
  name: string,
  onWarn?: (message: string) => void,
): unknown[] | null {
  const table = doc[name];
  if (!Array.isArray(table)) {
    onWarn?.(`remote-doc-malformed: ${name} is not an array`);
    return null;
  }
  // `Array.isArray` narrows an `unknown` to `any[]`; the elements are unknown.
  return table as unknown[];
}

/**
 * How many entries of each table a document lost to a bad shape, keyed by table
 * name (one implementation, shared by the cloud merge and the local file import).
 *
 * A cloud document can simply be re-downloaded, so the engine only needs the
 * aggregate warn. A picked FILE cannot: the user has to be told "12 rows were
 * unusable" instead of silently importing less than they expected. Counting
 * here — next to the only code that decides what is dropped — is what keeps the
 * two paths from drifting into two different definitions of "dropped".
 */
export type DocParseStats = Record<string, number>;

/**
 * Collect the rows of one table, dropping invalid ones.
 *
 * One aggregated warn per table: a single corrupt document would otherwise
 * flood the error log with one line per row.
 */
function collectRows<TRow>(
  table: readonly unknown[],
  tableName: string,
  parse: (raw: unknown) => TRow | null,
  onWarn?: (message: string) => void,
  stats?: DocParseStats,
): TRow[] {
  const rows: TRow[] = [];
  let dropped = 0;
  for (const entry of table) {
    const row = parse(entry);
    if (row === null) dropped++;
    else rows.push(row);
  }
  if (dropped > 0) {
    onWarn?.(
      `remote-doc-rows-dropped (table=${tableName}, count=${String(dropped)})`,
    );
  }
  recordDropped(stats, tableName, dropped);
  return rows;
}

/**
 * Accumulate one table's drop count into the caller's stats object.
 *
 * A clean table is left OUT instead of being recorded as `0`, so
 * `Object.keys(stats)` reads as "which tables actually lost something" — the
 * only question a caller ever asks of it.
 */
function recordDropped(
  stats: DocParseStats | undefined,
  tableName: string,
  dropped: number,
): void {
  if (stats === undefined || dropped === 0) return;
  stats[tableName] = (stats[tableName] ?? 0) + dropped;
}

function parseSettingEntry(raw: unknown): SettingEntry | null {
  if (!isRecord(raw)) return null;
  const updatedAt = raw["updatedAt"];
  if (typeof updatedAt !== "string") return null;
  // JSON cannot carry `undefined`, so a missing `value` means the authoring side
  // never decided anything: applying it locally would erase a real setting.
  if (raw["value"] === undefined) return null;
  return { value: raw["value"], updatedAt };
}

export function parseSettingsDoc(
  raw: unknown,
  onWarn?: (message: string) => void,
  stats?: DocParseStats,
): SettingsDoc | null {
  const doc = readEnvelope(raw, "settings", SETTINGS_DOC_VERSION, onWarn);
  if (doc === null) return null;

  const settingsRaw = doc["settings"];
  if (!isRecord(settingsRaw)) {
    onWarn?.("remote-doc-malformed: settings is not an object");
    return null;
  }

  const settings: Record<string, SettingEntry> = {};
  let dropped = 0;
  for (const [key, entry] of Object.entries(settingsRaw)) {
    const parsed = parseSettingEntry(entry);
    if (parsed === null) dropped++;
    else settings[key] = parsed;
  }
  if (dropped > 0) {
    onWarn?.(
      `remote-doc-rows-dropped (table=settings, count=${String(dropped)})`,
    );
  }
  recordDropped(stats, "settings", dropped);

  return {
    v: SETTINGS_DOC_VERSION,
    updatedAt: readDocUpdatedAt(doc, "settings", onWarn),
    settings,
  };
}

function parseRecentTrackRow(raw: unknown): RecentTrackDocRow | null {
  if (!isRecord(raw)) return null;
  const id = raw["id"];
  const watchUpdatedAt = raw["watchUpdatedAt"];
  const createdAt = raw["createdAt"];
  if (!isNonEmptyString(id)) return null;
  if (!isFiniteNumber(watchUpdatedAt) || watchUpdatedAt <= 0) return null;
  if (!isFiniteNumber(createdAt)) return null;
  const track = parseSyncedTrack(raw["track"]);
  if (track === null) return null;
  const watchPosition = optionalFinite(raw["watchPosition"]);
  const watchDuration = optionalFinite(raw["watchDuration"]);
  if (watchPosition === null || watchDuration === null) return null;

  return {
    id,
    watchUpdatedAt,
    createdAt,
    track,
    ...(watchPosition === undefined ? {} : { watchPosition }),
    ...(watchDuration === undefined ? {} : { watchDuration }),
  };
}

function parsePlayCountRow(raw: unknown): PlayCountDocRow | null {
  if (!isRecord(raw)) return null;
  const id = raw["id"];
  const count = raw["count"];
  if (!isNonEmptyString(id)) return null;
  if (!isFiniteNumber(count) || count < 0) return null;
  const track = parseSyncedTrack(raw["track"]);
  if (track === null) return null;
  return { id, count, track };
}

function parseFolderVisitRow(raw: unknown): FolderVisitDocRow | null {
  if (!isRecord(raw)) return null;
  const id = raw["id"];
  const name = raw["name"];
  const count = raw["count"];
  const lastVisited = raw["lastVisited"];
  if (!isNonEmptyString(id)) return null;
  if (typeof name !== "string") return null;
  if (!isFiniteNumber(count) || count < 0) return null;
  if (!isFiniteNumber(lastVisited) || lastVisited <= 0) return null;
  return { id, name, count, lastVisited };
}

export function parseWatchDoc(
  raw: unknown,
  onWarn?: (message: string) => void,
  stats?: DocParseStats,
): HistoryWatchDoc | null {
  const doc = readEnvelope(raw, "history-watch", HISTORY_DOC_VERSION, onWarn);
  if (doc === null) return null;

  const recentTracks = readTable(doc, "recentTracks", onWarn);
  const playCounts = readTable(doc, "playCounts", onWarn);
  const folderVisits = readTable(doc, "folderVisits", onWarn);
  // A table that is not an array at all is fatal, so nothing is counted: the
  // document never reaches the per-row stage.
  if (recentTracks === null || playCounts === null || folderVisits === null) {
    return null;
  }

  return {
    v: HISTORY_DOC_VERSION,
    updatedAt: readDocUpdatedAt(doc, "history-watch", onWarn),
    recentTracks: collectRows(
      recentTracks,
      "recentTracks",
      parseRecentTrackRow,
      onWarn,
      stats,
    ),
    playCounts: collectRows(
      playCounts,
      "playCounts",
      parsePlayCountRow,
      onWarn,
      stats,
    ),
    folderVisits: collectRows(
      folderVisits,
      "folderVisits",
      parseFolderVisitRow,
      onWarn,
      stats,
    ),
  };
}

function parseFavoriteRow(raw: unknown): FavoriteDocRow | null {
  if (!isRecord(raw)) return null;
  const id = raw["id"];
  const updatedAt = raw["updatedAt"];
  const createdAt = raw["createdAt"];
  if (!isNonEmptyString(id)) return null;
  if (!isFiniteNumber(updatedAt) || updatedAt <= 0) return null;
  if (!isFiniteNumber(createdAt)) return null;
  const deleted = optionalBoolean(raw["deleted"]);
  if (deleted === null) return null;
  const track = parseSyncedTrack(raw["track"]);
  if (track === null) return null;

  return {
    id,
    updatedAt,
    createdAt,
    track,
    ...(deleted === undefined ? {} : { deleted }),
  };
}

function parsePinRow(raw: unknown): PinDocRow | null {
  if (!isRecord(raw)) return null;
  const id = raw["id"];
  const updatedAt = raw["updatedAt"];
  const createdAt = raw["createdAt"];
  if (!isNonEmptyString(id)) return null;
  if (!isFiniteNumber(updatedAt) || updatedAt <= 0) return null;
  if (!isFiniteNumber(createdAt)) return null;
  const deleted = optionalBoolean(raw["deleted"]);
  if (deleted === null) return null;

  return {
    id,
    updatedAt,
    createdAt,
    ...(deleted === undefined ? {} : { deleted }),
  };
}

/** Tracks of a playlist: a broken entry is dropped, the playlist is kept. */
function parseTrackList(raw: unknown): SyncedTrack[] | null {
  if (!Array.isArray(raw)) return null;
  const tracks: SyncedTrack[] = [];
  for (const entry of raw) {
    const track = parseSyncedTrack(entry);
    if (track !== null) tracks.push(track);
  }
  return tracks;
}

function parsePlaylistRow(raw: unknown): PlaylistDocRow | null {
  if (!isRecord(raw)) return null;
  const id = raw["id"];
  const updatedAt = raw["updatedAt"];
  const createdAt = raw["createdAt"];
  const name = raw["name"];
  if (!isNonEmptyString(id)) return null;
  if (!isFiniteNumber(updatedAt) || updatedAt <= 0) return null;
  if (!isFiniteNumber(createdAt)) return null;
  if (typeof name !== "string") return null;
  const tracks = parseTrackList(raw["tracks"]);
  if (tracks === null) return null;
  const pinned = optionalBoolean(raw["pinned"]);
  const deleted = optionalBoolean(raw["deleted"]);
  if (pinned === null || deleted === null) return null;

  // `coverImage` (and any other unknown key) is never copied: the row is built
  // field by field, so a remote cover cannot sneak into the document.
  return {
    id,
    updatedAt,
    createdAt,
    name,
    tracks,
    ...(pinned === undefined ? {} : { pinned }),
    ...(deleted === undefined ? {} : { deleted }),
  };
}

export function parseCollectionsDoc(
  raw: unknown,
  onWarn?: (message: string) => void,
  stats?: DocParseStats,
): HistoryCollectionsDoc | null {
  const doc = readEnvelope(
    raw,
    "history-collections",
    HISTORY_DOC_VERSION,
    onWarn,
  );
  if (doc === null) return null;

  const favorites = readTable(doc, "favorites", onWarn);
  const playlists = readTable(doc, "playlists", onWarn);
  // Backward compatibility: documents written before Pin to Top have no `pins`
  // key at all. Absent means "no pins yet", never a corrupt document; a key
  // that IS present but is not an array stays fatal like the other tables.
  const pins = doc["pins"] === undefined ? [] : readTable(doc, "pins", onWarn);
  if (favorites === null || playlists === null || pins === null) return null;

  return {
    v: HISTORY_DOC_VERSION,
    updatedAt: readDocUpdatedAt(doc, "history-collections", onWarn),
    favorites: collectRows(
      favorites,
      "favorites",
      parseFavoriteRow,
      onWarn,
      stats,
    ),
    playlists: collectRows(
      playlists,
      "playlists",
      parsePlaylistRow,
      onWarn,
      stats,
    ),
    pins: collectRows(pins, "pins", parsePinRow, onWarn, stats),
  };
}
