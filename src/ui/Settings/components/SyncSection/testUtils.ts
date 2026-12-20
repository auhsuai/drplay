import { fireEvent, screen } from "@testing-library/react";
import en from "../../../../locales/en/translation.json";
import type { SyncResultKind } from "../../../../utils/sync/syncState";
import { db } from "../../../../db/db";

export const SYNC_ENABLED_KEY = "drplay_sync_enabled";
export const SYNC_MODE_KEY = "drplay_sync_mode";
export const CATEGORY_HISTORY_KEY = "drplay_sync_category_history";
export const CATEGORY_SETTINGS_KEY = "drplay_sync_category_settings";
export const CATEGORY_COLLECTIONS_KEY = "drplay_sync_category_collections";

/** Every switch in the section except the master one. */
export function categoryCheckboxes(): HTMLInputElement[] {
  return [
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: en.settings.sync_cat_settings,
    }),
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: en.settings.sync_cat_history,
    }),
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: en.settings.sync_cat_collections,
    }),
  ];
}

export function actionButtons(): HTMLButtonElement[] {
  return [
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.settings.sync_now,
    }),
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.settings.sync_upload,
    }),
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.settings.sync_download,
    }),
  ];
}

export const STATUS_CASES: readonly [SyncResultKind, string][] = [
  ["ok", en.settings.sync_status_ok],
  ["offline", en.settings.sync_status_offline],
  ["not-configured", en.settings.sync_status_not_configured],
  ["unauthorized", en.settings.sync_status_unauthorized],
  ["error", en.settings.sync_status_error],
  ["conflict", en.settings.sync_status_conflict],
];

/** The account whose rows the export/import rows read and write. */
export const UI_EMAIL = "ui@example.com";

/** Where the stubbed save dialog "put" the file (never a real write). */
export const SAVED_PATH = "C:\\Users\\tester\\Documents\\drplay-sync.json";

/** Export/import run against the REAL tables: start from an empty machine. */
export async function clearUserTables(): Promise<void> {
  await db.recentTracks.clear();
  await db.playCounts.clear();
  await db.folderVisits.clear();
  await db.favorites.clear();
  await db.playlists.clear();
  await db.pins.clear();
}

export const NOW_ISO = "2026-12-13T10:00:00.000Z";

/** A track in the wire shape (`SyncedTrack`), built field by field. */
export function syncedTrack(id: string): Record<string, unknown> {
  return {
    id,
    title: `Song ${id}`,
    artist: "Artist",
    streamUrl: `/drive-stream/${id}`,
  };
}

/** A full `sync-export` file, shaped exactly like `buildSyncExport` writes it. */
export function syncExportFile(documents: {
  settings: Record<string, { value: string; updatedAt: string }>;
  recentTracks?: readonly Record<string, unknown>[];
  favorites?: readonly Record<string, unknown>[];
  pins?: readonly Record<string, unknown>[];
}): File {
  const doc = {
    app: "drplay",
    kind: "sync-export",
    v: 1,
    exportedAt: NOW_ISO,
    documents: {
      settings: {
        v: 1,
        updatedAt: NOW_ISO,
        settings: documents.settings,
      },
      "history-watch": {
        v: 1,
        updatedAt: NOW_ISO,
        recentTracks: documents.recentTracks ?? [],
        playCounts: [],
        folderVisits: [],
      },
      "history-collections": {
        v: 1,
        updatedAt: NOW_ISO,
        favorites: documents.favorites ?? [],
        playlists: [],
        ...(documents.pins === undefined ? {} : { pins: documents.pins }),
      },
    },
  };
  return new File([JSON.stringify(doc, null, 2)], "drplay-sync.json", {
    type: "application/json",
  });
}

/** A file an older build wrote: raw strings, settings only. */
export function legacyFile(settings: Record<string, string>): File {
  const doc = {
    app: "drplay",
    kind: "settings-export",
    v: 1,
    exportedAt: NOW_ISO,
    settings,
  };
  return new File([JSON.stringify(doc, null, 2)], "drplay-settings.json", {
    type: "application/json",
  });
}

/** jsdom cannot open the native picker, so the change event is driven directly. */
export function pickFile(file: File): void {
  const input = screen.getByTestId<HTMLInputElement>("sync-import-input");
  Object.defineProperty(input, "files", {
    configurable: true,
    value: [file],
  });
  fireEvent.change(input);
}

/** The five numbers the confirm dialog promises, in `plan.totals` order. */
export function previewBody(counts: {
  settings: number;
  watch: number;
  collections: number;
  unchanged: number;
  skipped: number;
}): string {
  return en.settings.sync_import_preview_body
    .replace("{{settings}}", String(counts.settings))
    .replace("{{watch}}", String(counts.watch))
    .replace("{{collections}}", String(counts.collections))
    .replace("{{unchanged}}", String(counts.unchanged))
    .replace("{{skipped}}", String(counts.skipped));
}

export function exportDone(counts: {
  settings: number;
  watch: number;
  collections: number;
}): string {
  return en.settings.sync_export_done
    .replace("{{settings}}", String(counts.settings))
    .replace("{{watch}}", String(counts.watch))
    .replace("{{collections}}", String(counts.collections));
}

export function importDone(counts: {
  settings: number;
  watch: number;
  collections: number;
  skipped: number;
}): string {
  return en.settings.sync_import_done
    .replace("{{settings}}", String(counts.settings))
    .replace("{{watch}}", String(counts.watch))
    .replace("{{collections}}", String(counts.collections))
    .replace("{{skipped}}", String(counts.skipped));
}
