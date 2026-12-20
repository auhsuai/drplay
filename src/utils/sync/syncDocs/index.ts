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

import type { Track } from "../../../types";

/** Shape version of the settings document. Bump when the entry shape changes. */
export const SETTINGS_DOC_VERSION = 1;

/** Shape version of both history documents. Bump when a row shape changes. */
export const HISTORY_DOC_VERSION = 1;

/**
 * How long a tombstone keeps being advertised, in ms.
 *
 * Deliberately the SAME rule (and value) as `TOMBSTONE_MAX_AGE_MS` in
 * `src/utils/skipSegments/sync.ts:66`: 30 days is far longer than any device
 * stays offline in practice, while keeping tombstones forever would grow the
 * document without bound. It is re-declared instead of imported so this module
 * stays free of the Drive/DB dependency graph that file pulls in.
 */
export const TOMBSTONE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// ─── Track allowlist ────────────────────────────────────────────────────────

/**
 * The ONLY track fields that cross the wire. See the header for what is
 * stripped and why.
 */
export type SyncedTrack = {
  id: string;
  title: string;
  artist: string;
  streamUrl: string;
  size?: number;
  modifiedTime?: string;
  originalName?: string;
  resourceKey?: string;
  parentId?: string;
  parentName?: string;
  source?: "google" | "telegram" | "shared";
  durationSecs?: number;
};

/**
 * Copy the portable fields of a `Track` into the wire shape.
 *
 * Copies rather than spreads: a new `Track` field must be opted in here, so a
 * heavy field added later cannot silently inflate every document.
 */
export function toSyncedTrack(track: Track): SyncedTrack {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    streamUrl: track.streamUrl,
    ...(track.size === undefined ? {} : { size: track.size }),
    ...(track.modifiedTime === undefined
      ? {}
      : { modifiedTime: track.modifiedTime }),
    ...(track.originalName === undefined
      ? {}
      : { originalName: track.originalName }),
    ...(track.resourceKey === undefined
      ? {}
      : { resourceKey: track.resourceKey }),
    ...(track.parentId === undefined ? {} : { parentId: track.parentId }),
    ...(track.parentName === undefined ? {} : { parentName: track.parentName }),
    ...(track.source === undefined ? {} : { source: track.source }),
    ...(track.durationSecs === undefined
      ? {}
      : { durationSecs: track.durationSecs }),
  };
}

/**
 * Validate an untrusted track object, or `null` when it is unusable.
 *
 * `title`/`artist` may be empty (Drive rows exist without tags) but must be
 * strings; `id` and `streamUrl` are the identity/transport, so they must be
 * non-empty. Unknown keys are ignored (they are rebuilt, never copied).
 */
export function parseSyncedTrack(raw: unknown): SyncedTrack | null {
  if (!isRecord(raw)) return null;
  const { id, title, artist, streamUrl } = raw;
  if (!isNonEmptyString(id)) return null;
  if (typeof title !== "string" || typeof artist !== "string") return null;
  const sourceRaw = optionalString(raw["source"]);
  if (sourceRaw === null) return null;
  if (
    sourceRaw !== undefined &&
    sourceRaw !== "google" &&
    sourceRaw !== "telegram" &&
    sourceRaw !== "shared"
  ) {
    return null;
  }
  // Telegram tracks stream through the proxy from their id; their persisted
  // streamUrl is legitimately empty. Every other source keeps the non-empty
  // streamUrl requirement.
  if (
    !isNonEmptyString(streamUrl) &&
    !(sourceRaw === "telegram" && typeof streamUrl === "string")
  ) {
    return null;
  }

  const size = optionalFinite(raw["size"]);
  const modifiedTime = optionalString(raw["modifiedTime"]);
  const originalName = optionalString(raw["originalName"]);
  const resourceKey = optionalString(raw["resourceKey"]);
  const parentId = optionalString(raw["parentId"]);
  const parentName = optionalString(raw["parentName"]);
  const durationSecs = optionalFinite(raw["durationSecs"]);
  if (
    size === null ||
    modifiedTime === null ||
    originalName === null ||
    resourceKey === null ||
    parentId === null ||
    parentName === null ||
    durationSecs === null
  ) {
    return null;
  }
  if (size !== undefined && size < 0) return null;
  if (durationSecs !== undefined && durationSecs < 0) return null;

  return {
    id,
    title,
    artist,
    streamUrl,
    ...(size === undefined ? {} : { size }),
    ...(modifiedTime === undefined ? {} : { modifiedTime }),
    ...(originalName === undefined ? {} : { originalName }),
    ...(resourceKey === undefined ? {} : { resourceKey }),
    ...(parentId === undefined ? {} : { parentId }),
    ...(parentName === undefined ? {} : { parentName }),
    ...(sourceRaw === undefined ? {} : { source: sourceRaw }),
    ...(durationSecs === undefined ? {} : { durationSecs }),
  };
}

// ─── Document shapes ────────────────────────────────────────────────────────

/** One synced setting. `updatedAt` is an ISO-8601 UTC string. */
export interface SettingEntry {
  value: unknown;
  updatedAt: string;
}

export interface SettingsDoc {
  v: 1;
  updatedAt: string;
  settings: Record<string, SettingEntry>;
}

export interface RecentTrackDocRow {
  id: string;
  watchUpdatedAt: number;
  createdAt: number;
  watchPosition?: number;
  watchDuration?: number;
  track: SyncedTrack;
}

export interface PlayCountDocRow {
  id: string;
  count: number;
  track: SyncedTrack;
}

export interface FolderVisitDocRow {
  id: string;
  name: string;
  count: number;
  lastVisited: number;
}

export interface HistoryWatchDoc {
  v: 1;
  updatedAt: string;
  recentTracks: RecentTrackDocRow[];
  playCounts: PlayCountDocRow[];
  folderVisits: FolderVisitDocRow[];
}

export interface FavoriteDocRow {
  id: string;
  updatedAt: number;
  createdAt: number;
  deleted?: boolean;
  track: SyncedTrack;
}

/** A pinned item id; the item's metadata lives in `files`, so only the id travels. */
export interface PinDocRow {
  id: string;
  updatedAt: number;
  createdAt: number;
  deleted?: boolean;
}

/** No `coverImage` on purpose: see the header (40 KB of data URL per playlist). */
export interface PlaylistDocRow {
  id: string;
  updatedAt: number;
  createdAt: number;
  name: string;
  tracks: SyncedTrack[];
  pinned?: boolean;
  deleted?: boolean;
}

export interface HistoryCollectionsDoc {
  v: 1;
  updatedAt: string;
  favorites: FavoriteDocRow[];
  playlists: PlaylistDocRow[];
  pins: PinDocRow[];
}

export function emptySettingsDoc(nowIso: string): SettingsDoc {
  return { v: SETTINGS_DOC_VERSION, updatedAt: nowIso, settings: {} };
}

export function emptyWatchDoc(nowIso: string): HistoryWatchDoc {
  return {
    v: HISTORY_DOC_VERSION,
    updatedAt: nowIso,
    recentTracks: [],
    playCounts: [],
    folderVisits: [],
  };
}

export function emptyCollectionsDoc(nowIso: string): HistoryCollectionsDoc {
  return {
    v: HISTORY_DOC_VERSION,
    updatedAt: nowIso,
    favorites: [],
    playlists: [],
    pins: [],
  };
}

// ─── Shape primitives ───────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** A finite optional number, or `null` when it is present but not a number. */
function optionalFinite(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  return isFiniteNumber(value) ? value : null;
}

/** An optional string, or `null` when it is present but not a string. */
function optionalString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : null;
}

/** An optional boolean, or `null` when it is present but not a boolean. */
function optionalBoolean(value: unknown): boolean | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "boolean" ? value : null;
}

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

// ─── Merge helpers ──────────────────────────────────────────────────────────

const ISO_WITH_ZONE = /(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Milliseconds for a settings `updatedAt`, or `-Infinity` when unusable.
 *
 * Restricted to strings with an EXPLICIT zone: MDN notes that a date-time form
 * without an offset is parsed as LOCAL time, so accepting one would make the
 * winner depend on the machine's timezone (a merge that is not deterministic).
 * Everything this app writes comes from `Date.prototype.toISOString`, which
 * always ends in `Z`.
 */
function parseIsoMs(value: unknown): number {
  if (typeof value !== "string" || !ISO_WITH_ZONE.test(value)) {
    return Number.NEGATIVE_INFINITY;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/** Structural equality for JSON-shaped setting values (key order insensitive). */
function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length && a.every((entry, i) => sameJsonValue(entry, b[i]))
    );
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => key in b && sameJsonValue(a[key], b[key]));
  }
  return false;
}

/**
 * Resolve one row that exists on both sides: the larger timestamp wins, a tie
 * goes to `remote` (so two devices that derived the same edit converge instead
 * of ping-ponging).
 *
 * `writeLocal` is true only when the winning row genuinely differs from the
 * local one, so a converged pair produces no DB write at all.
 */
function resolveRow<TRow>(
  localRow: TRow | undefined,
  remoteRow: TRow,
  stamp: (row: TRow) => number,
  same: (a: TRow, b: TRow) => boolean,
): { row: TRow; writeLocal: boolean } {
  if (localRow === undefined) return { row: remoteRow, writeLocal: true };
  const localMs = stamp(localRow);
  const remoteMs = stamp(remoteRow);
  if (remoteMs > localMs) {
    return { row: remoteRow, writeLocal: !same(localRow, remoteRow) };
  }
  if (remoteMs < localMs) return { row: localRow, writeLocal: false };
  const identical = same(localRow, remoteRow);
  return {
    row: identical ? localRow : remoteRow,
    writeLocal: !identical,
  };
}

/** Index by id; the first row wins so a duplicated id cannot flap. */
function indexById<TRow extends { id: string }>(
  rows: readonly TRow[],
): Map<string, TRow> {
  const byId = new Map<string, TRow>();
  for (const row of rows) {
    if (!byId.has(row.id)) byId.set(row.id, row);
  }
  return byId;
}

function sameSyncedTrack(a: SyncedTrack, b: SyncedTrack): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.streamUrl === b.streamUrl &&
    a.size === b.size &&
    a.modifiedTime === b.modifiedTime &&
    a.originalName === b.originalName &&
    a.resourceKey === b.resourceKey &&
    a.parentId === b.parentId &&
    a.parentName === b.parentName &&
    a.source === b.source &&
    a.durationSecs === b.durationSecs
  );
}

function sameRecentTrackRow(
  a: RecentTrackDocRow,
  b: RecentTrackDocRow,
): boolean {
  return (
    a.id === b.id &&
    a.watchUpdatedAt === b.watchUpdatedAt &&
    a.createdAt === b.createdAt &&
    a.watchPosition === b.watchPosition &&
    a.watchDuration === b.watchDuration &&
    sameSyncedTrack(a.track, b.track)
  );
}

function sameFavoriteRow(a: FavoriteDocRow, b: FavoriteDocRow): boolean {
  return (
    a.id === b.id &&
    a.updatedAt === b.updatedAt &&
    a.createdAt === b.createdAt &&
    a.deleted === b.deleted &&
    sameSyncedTrack(a.track, b.track)
  );
}

function samePinRow(a: PinDocRow, b: PinDocRow): boolean {
  return (
    a.id === b.id &&
    a.updatedAt === b.updatedAt &&
    a.createdAt === b.createdAt &&
    a.deleted === b.deleted
  );
}

function samePlaylistRow(a: PlaylistDocRow, b: PlaylistDocRow): boolean {
  if (
    a.id !== b.id ||
    a.updatedAt !== b.updatedAt ||
    a.createdAt !== b.createdAt ||
    a.name !== b.name ||
    a.pinned !== b.pinned ||
    a.deleted !== b.deleted ||
    a.tracks.length !== b.tracks.length
  ) {
    return false;
  }
  return a.tracks.every((track, i) => {
    const other = b.tracks[i];
    return other !== undefined && sameSyncedTrack(track, other);
  });
}

/** `watchUpdatedAt`, falling back to `createdAt` when it is unusable. */
function recentTrackStamp(row: RecentTrackDocRow): number {
  return Number.isFinite(row.watchUpdatedAt)
    ? row.watchUpdatedAt
    : row.createdAt;
}

/**
 * Drop tombstones that are old enough AND already present on the remote side.
 *
 * Matching is by `id` + `deleted` (not by `updatedAt`): the point is "the other
 * device has seen this deletion", and its copy may carry a different timestamp.
 * A tombstone stamped in the FUTURE (clock skew) is never expired — a negative
 * age must not read as "old enough" (`src/utils/skipSegments/sync.ts:195-208`).
 */
function pruneExpiredTombstones<
  TRow extends { id: string; updatedAt: number; deleted?: boolean },
>(
  merged: Map<string, TRow>,
  remoteRows: ReadonlyMap<string, TRow>,
  nowMs: number,
): void {
  for (const [id, row] of merged) {
    if (row.deleted !== true) continue;
    const remoteRow = remoteRows.get(id);
    if (remoteRow === undefined || remoteRow.deleted !== true) continue;
    const age = nowMs - row.updatedAt;
    if (age < 0) continue;
    if (age <= TOMBSTONE_MAX_AGE_MS) continue;
    merged.delete(id);
  }
}

// ─── Merges ─────────────────────────────────────────────────────────────────

export interface SettingsMergeResult {
  doc: SettingsDoc;
  keysToApplyLocally: string[];
}

/**
 * Merge the remote settings document into the local one.
 *
 * Per key: the newer `updatedAt` wins, a tie goes to remote, a key only the
 * remote has is adopted (`keysToApplyLocally`), and a key only the local has is
 * kept so the next push publishes it.
 *
 * `keysToApplyLocally` lists every key whose REMOTE entry must become the local
 * one — including "remote newer but same value", because the local entry still
 * has to pick up the newer `updatedAt` (otherwise the next merge would compare
 * against a stale stamp).
 *
 * Values are copied by reference, not deep-cloned: a document is a snapshot the
 * caller owns, and cloning arbitrary JSON on every merge would cost more than it
 * buys. Callers must not mutate a merged document in place.
 */
export function mergeSettings(
  local: SettingsDoc,
  remote: SettingsDoc | null,
  nowIso: string,
): SettingsMergeResult {
  const settings: Record<string, SettingEntry> = {};
  const keysToApplyLocally: string[] = [];
  const localEntries = local.settings;
  const remoteEntries = remote?.settings ?? {};

  for (const [key, localEntry] of Object.entries(localEntries)) {
    const remoteEntry = remoteEntries[key];
    if (remoteEntry === undefined) {
      settings[key] = {
        value: localEntry.value,
        updatedAt: localEntry.updatedAt,
      };
      continue;
    }

    const localMs = parseIsoMs(localEntry.updatedAt);
    const remoteMs = parseIsoMs(remoteEntry.updatedAt);
    if (remoteMs > localMs) {
      settings[key] = {
        value: remoteEntry.value,
        updatedAt: remoteEntry.updatedAt,
      };
      keysToApplyLocally.push(key);
      continue;
    }
    if (remoteMs < localMs) {
      settings[key] = {
        value: localEntry.value,
        updatedAt: localEntry.updatedAt,
      };
      continue;
    }

    // Tie: remote wins, but an identical value is not re-applied locally (that
    // would be an echo of the same edit, not a change).
    settings[key] = {
      value: remoteEntry.value,
      updatedAt: remoteEntry.updatedAt,
    };
    if (!sameJsonValue(localEntry.value, remoteEntry.value)) {
      keysToApplyLocally.push(key);
    }
  }

  for (const [key, remoteEntry] of Object.entries(remoteEntries)) {
    if (key in localEntries) continue;
    settings[key] = {
      value: remoteEntry.value,
      updatedAt: remoteEntry.updatedAt,
    };
    keysToApplyLocally.push(key);
  }

  return {
    doc: { v: SETTINGS_DOC_VERSION, updatedAt: nowIso, settings },
    keysToApplyLocally,
  };
}

export interface WatchMergeResult {
  doc: HistoryWatchDoc;
  recentTracksToWrite: RecentTrackDocRow[];
  playCountsToWrite: PlayCountDocRow[];
  folderVisitsToWrite: FolderVisitDocRow[];
}

export function mergeWatch(
  local: HistoryWatchDoc,
  remote: HistoryWatchDoc | null,
  nowIso: string,
): WatchMergeResult {
  const recentTracks = new Map<string, RecentTrackDocRow>();
  const recentWrites = new Map<string, RecentTrackDocRow>();
  for (const row of local.recentTracks) {
    if (!recentTracks.has(row.id)) recentTracks.set(row.id, row);
  }
  for (const remoteRow of remote?.recentTracks ?? []) {
    const resolved = resolveRow(
      recentTracks.get(remoteRow.id),
      remoteRow,
      recentTrackStamp,
      sameRecentTrackRow,
    );
    recentTracks.set(remoteRow.id, resolved.row);
    if (resolved.writeLocal) recentWrites.set(remoteRow.id, resolved.row);
  }

  const playCounts = new Map<string, PlayCountDocRow>();
  const playCountWrites = new Map<string, PlayCountDocRow>();
  for (const row of local.playCounts) {
    if (!playCounts.has(row.id)) playCounts.set(row.id, row);
  }
  for (const remoteRow of remote?.playCounts ?? []) {
    const localRow = playCounts.get(remoteRow.id);
    if (localRow === undefined) {
      playCounts.set(remoteRow.id, remoteRow);
      playCountWrites.set(remoteRow.id, remoteRow);
      continue;
    }
    if (remoteRow.count > localRow.count) {
      // A play count is a monotonic fold across devices: the higher count wins
      // and the track it came with is the one written locally.
      playCounts.set(remoteRow.id, remoteRow);
      playCountWrites.set(remoteRow.id, remoteRow);
      continue;
    }
    if (remoteRow.count === localRow.count) {
      // Same count: the remote row is authoritative for the document, but there
      // is nothing new to write locally.
      playCounts.set(remoteRow.id, remoteRow);
    }
  }

  const folderVisits = new Map<string, FolderVisitDocRow>();
  const folderVisitWrites = new Map<string, FolderVisitDocRow>();
  for (const row of local.folderVisits) {
    if (!folderVisits.has(row.id)) folderVisits.set(row.id, row);
  }
  for (const remoteRow of remote?.folderVisits ?? []) {
    const localRow = folderVisits.get(remoteRow.id);
    if (localRow === undefined) {
      folderVisits.set(remoteRow.id, remoteRow);
      folderVisitWrites.set(remoteRow.id, remoteRow);
      continue;
    }
    const count = Math.max(localRow.count, remoteRow.count);
    if (remoteRow.lastVisited > localRow.lastVisited) {
      const merged: FolderVisitDocRow = { ...remoteRow, count };
      folderVisits.set(remoteRow.id, merged);
      folderVisitWrites.set(remoteRow.id, merged);
      continue;
    }
    // Local (or a tie, where remote owns the row) decides `lastVisited`; the
    // count still folds to the max in the document.
    const merged: FolderVisitDocRow = {
      ...(remoteRow.lastVisited === localRow.lastVisited
        ? remoteRow
        : localRow),
      count,
    };
    folderVisits.set(remoteRow.id, merged);
  }

  return {
    doc: {
      v: HISTORY_DOC_VERSION,
      updatedAt: nowIso,
      recentTracks: [...recentTracks.values()],
      playCounts: [...playCounts.values()],
      folderVisits: [...folderVisits.values()],
    },
    recentTracksToWrite: [...recentWrites.values()],
    playCountsToWrite: [...playCountWrites.values()],
    folderVisitsToWrite: [...folderVisitWrites.values()],
  };
}

export interface CollectionsMergeResult {
  doc: HistoryCollectionsDoc;
  favoritesToWrite: FavoriteDocRow[];
  favoritesToDelete: string[];
  playlistsToWrite: PlaylistDocRow[];
  playlistsToDelete: string[];
  pinsToWrite: PinDocRow[];
  pinsToDelete: string[];
}

export function mergeCollections(
  local: HistoryCollectionsDoc,
  remote: HistoryCollectionsDoc | null,
  nowMs: number,
  nowIso: string,
): CollectionsMergeResult {
  const remoteFavorites = indexById(remote?.favorites ?? []);
  const remotePlaylists = indexById(remote?.playlists ?? []);
  const remotePins = indexById(remote?.pins ?? []);

  const favorites = indexById(local.favorites);
  const favoriteWrites = new Map<string, FavoriteDocRow>();
  const favoriteDeletes: string[] = [];
  for (const remoteRow of remoteFavorites.values()) {
    const localRow = favorites.get(remoteRow.id);
    const resolved = resolveRow(
      localRow,
      remoteRow,
      (row) => row.updatedAt,
      sameFavoriteRow,
    );
    favorites.set(remoteRow.id, resolved.row);
    if (!resolved.writeLocal) continue;
    if (resolved.row.deleted === true) favoriteDeletes.push(remoteRow.id);
    else favoriteWrites.set(remoteRow.id, resolved.row);
  }

  const playlists = indexById(local.playlists);
  const playlistWrites = new Map<string, PlaylistDocRow>();
  const playlistDeletes: string[] = [];
  for (const remoteRow of remotePlaylists.values()) {
    const localRow = playlists.get(remoteRow.id);
    const resolved = resolveRow(
      localRow,
      remoteRow,
      (row) => row.updatedAt,
      samePlaylistRow,
    );
    playlists.set(remoteRow.id, resolved.row);
    if (!resolved.writeLocal) continue;
    if (resolved.row.deleted === true) playlistDeletes.push(remoteRow.id);
    else playlistWrites.set(remoteRow.id, resolved.row);
  }

  const pins = indexById(local.pins);
  const pinWrites = new Map<string, PinDocRow>();
  const pinDeletes: string[] = [];
  for (const remoteRow of remotePins.values()) {
    const localRow = pins.get(remoteRow.id);
    const resolved = resolveRow(
      localRow,
      remoteRow,
      (row) => row.updatedAt,
      samePinRow,
    );
    pins.set(remoteRow.id, resolved.row);
    if (!resolved.writeLocal) continue;
    if (resolved.row.deleted === true) pinDeletes.push(remoteRow.id);
    else pinWrites.set(remoteRow.id, resolved.row);
  }

  // Pruning happens on the merged document only: the local delete instructions
  // above must survive, because the local row still has to go away.
  pruneExpiredTombstones(favorites, remoteFavorites, nowMs);
  pruneExpiredTombstones(playlists, remotePlaylists, nowMs);
  pruneExpiredTombstones(pins, remotePins, nowMs);

  return {
    doc: {
      v: HISTORY_DOC_VERSION,
      updatedAt: nowIso,
      favorites: [...favorites.values()],
      playlists: [...playlists.values()],
      pins: [...pins.values()],
    },
    favoritesToWrite: [...favoriteWrites.values()],
    favoritesToDelete: favoriteDeletes,
    playlistsToWrite: [...playlistWrites.values()],
    playlistsToDelete: playlistDeletes,
    pinsToWrite: [...pinWrites.values()],
    pinsToDelete: pinDeletes,
  };
}
