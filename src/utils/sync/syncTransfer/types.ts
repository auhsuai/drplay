/**
 * Shared contracts and constants for the local export/import transfer.
 */

import type {
  HistoryCollectionsDoc,
  HistoryWatchDoc,
  SettingsDoc,
} from "../syncDocs";

/** Error-log source; keeps every line of this feature greppable. */
export const LOG_SOURCE = "sync/transfer";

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

export type SaveFileOutcome = "saved" | "cancelled" | "failed";

export interface SaveTextFileOptions {
  /** Name pre-filled in the dialog; the user may rename or change folder. */
  suggestedName: string;
  text: string;
  /** Localized dialog title (the caller owns i18n). */
  title: string;
}

/**
 * Error NAME only, for the paths that handle user files and DB rows.
 *
 * A message from IndexedDB/DOM can quote a key path or a row payload, so the
 * import/export paths log the class of failure and nothing else.
 */
export function errorKind(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}
