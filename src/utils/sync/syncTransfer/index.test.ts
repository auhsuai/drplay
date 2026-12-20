// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The transfer module must never write the error log to IndexedDB in a test;
// the failure paths are asserted through this spy.
vi.mock("../../errorLog", () => ({ captureError: vi.fn() }));

// Both Tauri plugins are native IPC in production: the save dialog and the file
// write are the two things a jsdom test cannot perform, so they are the ONLY
// stubs. Everything else in `saveTextFile` (encoding, outcome mapping, logging)
// stays the real code.
const { saveMock, writeFileMock } = vi.hoisted(() => ({
  saveMock: vi.fn<(options: unknown) => Promise<string | null>>(),
  writeFileMock: vi.fn<(path: string, data: Uint8Array) => Promise<void>>(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: saveMock }));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeFile: writeFileMock }));

import type { Track } from "../../../types";
import { db } from "../../../db/db";
import {
  SETTINGS_EXPORT_KIND,
  SYNC_EXPORT_KIND,
  applySyncImport,
  buildSyncExport,
  parseImportFile,
  planSyncImport,
  saveTextFile,
} from "./index";
import type { ImportParseResult, ImportedFile } from "./index";
import { SYNCABLE_SETTING_KEYS } from "../syncSettings";
import {
  EPOCH_ISO,
  readDirtyFlags,
  readSettingsMeta,
  readSettingsSnapshot,
  writeSettingsMeta,
  writeSettingsSnapshot,
} from "../syncState";
import { captureError } from "../../errorLog";
import {
  ACCESS_TOKEN_KEY,
  LANGUAGE_KEY,
  REFRESH_TOKEN_KEY,
  REFRESH_TOKEN_NEWER_KEY,
  TOKEN_TIME_KEY,
  UPLOAD_CONFLICT_MODE_KEY,
  UPLOAD_STREAMS_KEY,
  USER_EMAIL_KEY,
} from "../../storageKeys";
import { LS_SIDEBAR_OPEN } from "../../sidebarState";
import { THEME_STORAGE_KEY } from "../../themeKeys";

const NOW_ISO = "2026-12-13T10:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const EMAIL = "a@example.com";
const DAY_MS = 24 * 60 * 60 * 1000;
/** The four real localStorage token keys (the 5th TOKEN_KEYS entry is a DB column). */
const TOKEN_STORAGE_KEYS = [
  ACCESS_TOKEN_KEY,
  REFRESH_TOKEN_KEY,
  TOKEN_TIME_KEY,
  REFRESH_TOKEN_NEWER_KEY,
];
/** Three real machine-only keys: device state, never a portable preference. */
const MACHINE_STORAGE_KEYS = [
  LS_SIDEBAR_OPEN,
  UPLOAD_STREAMS_KEY,
  UPLOAD_CONFLICT_MODE_KEY,
  USER_EMAIL_KEY,
];

const TRACK: Track = {
  id: "t1",
  title: "Song One",
  artist: "Artist A",
  streamUrl: "/drive-stream/t1",
  size: 1234,
};

function seedAll(keys: readonly string[], prefix: string): void {
  for (const key of keys) localStorage.setItem(key, `${prefix}:${key}`);
}

// ─── Helpers for the full-export/import path ────────────────────────────────

/** A JSON object as `parseImportFile` receives it (from `JSON.stringify`). */
type JsonObject = Record<string, unknown>;

function asRecord(value: unknown): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected a plain JSON object");
  }
  return value as JsonObject;
}

function mustFile(result: ImportParseResult): ImportedFile {
  if (!result.ok) throw new Error(`expected a parsed file: ${result.reason}`);
  return result.file;
}

/** A well-formed `sync-export` built by the production writer, then made mutable. */
async function validSyncFile(): Promise<JsonObject> {
  const doc = await buildSyncExport(NOW_ISO, EMAIL);
  return JSON.parse(JSON.stringify(doc)) as JsonObject;
}

/** A `sync-export` file with hand-written documents (already JSON-shaped). */
function importFileWith(documents: {
  settings: JsonObject;
  watch: JsonObject;
  collections: JsonObject;
}): ImportedFile {
  return mustFile(
    parseImportFile(
      JSON.stringify({
        app: "drplay",
        kind: SYNC_EXPORT_KIND,
        v: 1,
        exportedAt: NOW_ISO,
        documents: {
          settings: documents.settings,
          "history-watch": documents.watch,
          "history-collections": documents.collections,
        },
      }),
      NOW_ISO,
    ),
  );
}

function syncedTrack(id: string): JsonObject {
  return {
    id,
    title: `Song ${id}`,
    artist: "Artist",
    streamUrl: `/drive-stream/${id}`,
  };
}

function settingsEnvelope(settings: JsonObject): JsonObject {
  return { v: 1, updatedAt: NOW_ISO, settings };
}

function watchEnvelope(rows: JsonObject): JsonObject {
  return {
    v: 1,
    updatedAt: NOW_ISO,
    recentTracks: [],
    playCounts: [],
    folderVisits: [],
    ...rows,
  };
}

function collectionsEnvelope(rows: JsonObject): JsonObject {
  return {
    v: 1,
    updatedAt: NOW_ISO,
    favorites: [],
    playlists: [],
    ...rows,
  };
}

/** A `recentTracks` document row (the envelope the sync client sends). */
function recentDocRow(id: string, watchUpdatedAt: number): JsonObject {
  return {
    id,
    watchUpdatedAt,
    createdAt: watchUpdatedAt,
    track: syncedTrack(id),
  };
}

function playCountDocRow(id: string, count: number): JsonObject {
  return { id, count, track: syncedTrack(id) };
}

function favoriteDocRow(
  id: string,
  updatedAt: number,
  extra: JsonObject = {},
): JsonObject {
  return {
    id,
    updatedAt,
    createdAt: 50,
    track: syncedTrack(id),
    ...extra,
  };
}

function playlistDocRow(
  id: string,
  updatedAt: number,
  extra: JsonObject = {},
): JsonObject {
  return {
    id,
    updatedAt,
    createdAt: 100,
    name: `Playlist ${id}`,
    tracks: [],
    ...extra,
  };
}

function pinDocRow(
  id: string,
  updatedAt: number,
  extra: JsonObject = {},
): JsonObject {
  return { id, updatedAt, createdAt: 50, ...extra };
}

async function seedRecent(id: string, watchUpdatedAt: number): Promise<void> {
  await db.recentTracks.put({
    id,
    userEmail: EMAIL,
    createdAt: watchUpdatedAt,
    track: { ...TRACK, id },
    watchUpdatedAt,
  });
}

async function seedFavorite(
  id: string,
  updatedAt: number,
  title: string,
): Promise<void> {
  await db.favorites.put({
    ...TRACK,
    id,
    title,
    userEmail: EMAIL,
    createdAt: 50,
    updatedAt,
  });
}

async function clearDb(): Promise<void> {
  await db.recentTracks.clear();
  await db.playCounts.clear();
  await db.folderVisits.clear();
  await db.favorites.clear();
  await db.playlists.clear();
  await db.pins.clear();
}

beforeEach(async () => {
  localStorage.clear();
  await clearDb();
  vi.clearAllMocks();
  // The two Tauri stubs start from "the user closed the dialog" (no write); each
  // test that needs another outcome overrides it with a `*Once`.
  saveMock.mockResolvedValue(null);
  writeFileMock.mockResolvedValue();
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("saveTextFile (OS save dialog is the only write path)", () => {
  const TEXT = '{"app":"drplay"}';
  const SUGGESTED = "drplay-sync-2026-12-13.json";
  const TITLE = "Save DrPlay export";
  /** A path OUTSIDE the capability's $DOWNLOAD/** write scope on purpose. */
  const PICKED_PATH = "/tmp/secret-backup.json";

  /** The bytes the module handed to `writeFile`, decoded back to text. */
  function writtenText(): string {
    const call = writeFileMock.mock.calls[0];
    const bytes = call?.[1] as Uint8Array;
    return new TextDecoder().decode(bytes);
  }

  it("5a. writes the encoded text to the picked path and reports 'saved'", async () => {
    saveMock.mockResolvedValueOnce(PICKED_PATH);

    const outcome = await saveTextFile({
      suggestedName: SUGGESTED,
      text: TEXT,
      title: TITLE,
    });

    expect(outcome).toBe("saved");
    expect(writeFileMock).toHaveBeenCalledTimes(1);
    const [path, bytes] = writeFileMock.mock.calls[0] as [string, Uint8Array];
    expect(path).toBe(PICKED_PATH);
    // Realm-agnostic (the jsdom realm's Uint8Array fails `instanceof` here).
    expect(ArrayBuffer.isView(bytes)).toBe(true);
    // Byte-for-byte: the file must hold exactly the JSON the caller built.
    expect(writtenText()).toBe(TEXT);
    expect(captureError).not.toHaveBeenCalled();
  });

  it("5b. a closed dialog is 'cancelled': nothing written, nothing logged", async () => {
    saveMock.mockResolvedValueOnce(null);

    const outcome = await saveTextFile({
      suggestedName: SUGGESTED,
      text: TEXT,
      title: TITLE,
    });

    expect(outcome).toBe("cancelled");
    expect(writeFileMock).not.toHaveBeenCalled();
    // Cancelling is a decision, not an error: the log must stay quiet.
    expect(captureError).not.toHaveBeenCalled();
  });

  it("5c. a failing dialog is 'failed': no write, one log line", async () => {
    saveMock.mockRejectedValueOnce(new Error("no display"));

    const outcome = await saveTextFile({
      suggestedName: SUGGESTED,
      text: TEXT,
      title: TITLE,
    });

    expect(outcome).toBe("failed");
    expect(writeFileMock).not.toHaveBeenCalled();
    expect(captureError).toHaveBeenCalledTimes(1);
  });

  it("5d. a failing write is 'failed' and the log never names the path", async () => {
    saveMock.mockResolvedValueOnce(PICKED_PATH);
    writeFileMock.mockRejectedValueOnce(new Error("permission denied"));

    const outcome = await saveTextFile({
      suggestedName: SUGGESTED,
      text: TEXT,
      title: TITLE,
    });

    expect(outcome).toBe("failed");
    expect(captureError).toHaveBeenCalledTimes(1);
    const logged = vi.mocked(captureError).mock.calls[0]?.[0];
    expect(logged?.level).toBe("error");
    // The chosen path is the user's business: only the error NAME may travel.
    expect(logged?.message).not.toContain(PICKED_PATH);
    expect(logged?.message).toContain("save-write-failed");
    expect(logged?.message).toContain("Error");
  });

  it("5e. the dialog is pre-filled and filtered to JSON", async () => {
    saveMock.mockResolvedValueOnce(PICKED_PATH);

    await saveTextFile({ suggestedName: SUGGESTED, text: TEXT, title: TITLE });

    const options = saveMock.mock.calls[0]?.[0] as {
      title: string;
      defaultPath: string;
      filters: { name: string; extensions: string[] }[];
    };
    expect(options.title).toBe(TITLE);
    expect(options.defaultPath).toBe(SUGGESTED);
    expect(options.filters).toEqual([{ name: "JSON", extensions: ["json"] }]);
  });
});

/** Copy of an object without one key (`delete` is banned on index signatures). */
function omitKey(source: JsonObject, key: string): JsonObject {
  const copy: JsonObject = {};
  for (const [entryKey, value] of Object.entries(source)) {
    if (entryKey === key) continue;
    copy[entryKey] = value;
  }
  return copy;
}

describe("buildSyncExport (three documents, nothing secret)", () => {
  it("1a. exports settings + both history documents and no token or cover", async () => {
    seedAll(SYNCABLE_SETTING_KEYS, "syncable");
    seedAll(TOKEN_STORAGE_KEYS, "token");
    seedAll(MACHINE_STORAGE_KEYS, "machine");
    await seedRecent("r1", 1000);
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Mix",
      createdAt: 100,
      updatedAt: 200,
      coverImage: "data:image/jpeg;base64,AAAA",
      tracks: [TRACK],
    });

    const doc = await buildSyncExport(NOW_ISO, EMAIL);

    expect(doc.app).toBe("drplay");
    expect(doc.kind).toBe(SYNC_EXPORT_KIND);
    expect(doc.v).toBe(1);
    expect(doc.exportedAt).toBe(NOW_ISO);
    // Exactly the three documents the sync client sends to the Worker.
    expect(Object.keys(doc.documents)).toEqual([
      "settings",
      "history-watch",
      "history-collections",
    ]);

    const settings = doc.documents.settings;
    expect(Object.keys(settings.settings).sort()).toEqual(
      [...SYNCABLE_SETTING_KEYS].sort(),
    );
    for (const entry of Object.values(settings.settings)) {
      expect(typeof entry.value).toBe("string");
      // Nothing has been published from this machine (no snapshot/meta) ⇒ the
      // "cloud wins" sentinel, exactly like the cloud document.
      expect(entry.updatedAt).toBe(EPOCH_ISO);
    }

    const watch = doc.documents["history-watch"];
    expect(watch.recentTracks).toHaveLength(1);
    expect(watch.recentTracks[0]?.watchUpdatedAt).toBe(1000);
    expect(doc.documents["history-collections"].playlists[0]?.name).toBe("Mix");

    const serialized = JSON.stringify(doc);
    expect(serialized).not.toContain("token:");
    expect(serialized).not.toContain("machine:");
    // 40 KB of data URL per cover (docs/sync-measurement.md §5) never travels.
    expect(serialized).not.toContain("coverImage");
    expect(serialized).not.toContain("base64");
  });

  it("1b. exports the account's pins inside the collections document", async () => {
    await db.pins.put({
      id: "pin-live",
      userEmail: EMAIL,
      createdAt: 10,
      updatedAt: 20,
    });
    await db.pins.put({
      id: "pin-tomb",
      userEmail: EMAIL,
      createdAt: 10,
      updatedAt: 30,
      deleted: true,
    });
    await db.pins.put({
      id: "pin-other",
      userEmail: "other@example.com",
      createdAt: 10,
      updatedAt: 40,
    });

    const doc = await buildSyncExport(NOW_ISO, EMAIL);

    const pins = doc.documents["history-collections"].pins;
    expect(pins).toEqual([
      { id: "pin-live", updatedAt: 20, createdAt: 10 },
      { id: "pin-tomb", updatedAt: 30, createdAt: 10, deleted: true },
    ]);
  });
});

describe("parseImportFile (validate everything before anything is written)", () => {
  it("2a. rejects malformed JSON, non-objects, a foreign app, kind and version", async () => {
    const doc = await validSyncFile();

    expect(parseImportFile("{not json", NOW_ISO)).toEqual({
      ok: false,
      reason: "invalid-json",
    });
    expect(parseImportFile("[]", NOW_ISO)).toEqual({
      ok: false,
      reason: "not-an-object",
    });
    expect(parseImportFile("42", NOW_ISO)).toEqual({
      ok: false,
      reason: "not-an-object",
    });
    expect(
      parseImportFile(JSON.stringify({ ...doc, app: "someone-else" }), NOW_ISO),
    ).toEqual({ ok: false, reason: "wrong-app" });
    expect(
      parseImportFile(
        JSON.stringify({ ...doc, kind: "history-export" }),
        NOW_ISO,
      ),
    ).toEqual({ ok: false, reason: "wrong-kind" });
    expect(parseImportFile(JSON.stringify({ ...doc, v: 2 }), NOW_ISO)).toEqual({
      ok: false,
      reason: "unsupported-version",
    });
  });

  it("2b. rejects the WHOLE file when one document is missing or malformed", async () => {
    const missing = await validSyncFile();
    missing["documents"] = omitKey(
      asRecord(missing["documents"]),
      "history-collections",
    );
    expect(parseImportFile(JSON.stringify(missing), NOW_ISO)).toEqual({
      ok: false,
      reason: "bad-documents",
    });

    const versioned = await validSyncFile();
    asRecord(versioned["documents"])["history-watch"] = {
      v: 2,
      updatedAt: NOW_ISO,
      recentTracks: [],
      playCounts: [],
      folderVisits: [],
    };
    expect(parseImportFile(JSON.stringify(versioned), NOW_ISO)).toEqual({
      ok: false,
      reason: "bad-documents",
    });

    const notTable = await validSyncFile();
    asRecord(notTable["documents"])["history-collections"] = {
      v: 1,
      updatedAt: NOW_ISO,
      favorites: {},
      playlists: [],
    };
    expect(parseImportFile(JSON.stringify(notTable), NOW_ISO)).toEqual({
      ok: false,
      reason: "bad-documents",
    });

    const notDocuments = await validSyncFile();
    notDocuments["documents"] = [];
    expect(parseImportFile(JSON.stringify(notDocuments), NOW_ISO)).toEqual({
      ok: false,
      reason: "bad-documents",
    });
  });

  it("2c. drops the entries a file cannot supply and counts them per table", async () => {
    const doc = await validSyncFile();
    const documents = asRecord(doc["documents"]);
    documents["settings"] = settingsEnvelope({
      // Not an accepted value for the theme key.
      [THEME_STORAGE_KEY]: { value: "neon", updatedAt: NOW_ISO },
      // Outside the allowlist: a token must never be written.
      [ACCESS_TOKEN_KEY]: { value: "secret-token", updatedAt: NOW_ISO },
      [LANGUAGE_KEY]: { value: "vi", updatedAt: NOW_ISO },
      // No `updatedAt` ⇒ the document parser drops it before the allowlist.
      broken: { value: "x" },
    });
    documents["history-watch"] = watchEnvelope({
      recentTracks: [recentDocRow("r1", 1000), { id: "bad" }],
    });
    documents["history-collections"] = collectionsEnvelope({
      favorites: [favoriteDocRow("f1", 100)],
      playlists: [
        playlistDocRow("p1", 100, {
          coverImage: "data:image/png;base64,AAAA",
        }),
        { id: "p2", name: "no stamps" },
      ],
    });

    const file = mustFile(parseImportFile(JSON.stringify(doc), NOW_ISO));

    expect(file.kind).toBe(SYNC_EXPORT_KIND);
    expect(file.dropped).toEqual({
      settingKeys: 3,
      recentTracks: 1,
      playCounts: 0,
      folderVisits: 0,
      favorites: 0,
      playlists: 1,
      pins: 0,
    });
    expect(Object.keys(file.settings.settings)).toEqual([LANGUAGE_KEY]);
    expect(file.watch?.recentTracks.map((row) => row.id)).toEqual(["r1"]);
    // A cover is rebuilt field by field, so it cannot reach the DB later.
    expect(file.collections?.playlists[0]?.id).toBe("p1");
    expect(JSON.stringify(file.collections)).not.toContain("coverImage");
    expect(JSON.stringify(file.collections)).not.toContain("base64");
  });

  it("2c-bis. counts invalid pin rows as dropped without rejecting the file", async () => {
    const doc = await validSyncFile();
    const documents = asRecord(doc["documents"]);
    documents["history-collections"] = collectionsEnvelope({
      pins: [
        pinDocRow("p1", 100),
        { id: "p-bad", updatedAt: 0, createdAt: 1 },
        { id: "", updatedAt: 100, createdAt: 1 },
      ],
    });

    const file = mustFile(parseImportFile(JSON.stringify(doc), NOW_ISO));

    expect(file.dropped.pins).toBe(2);
    expect(file.collections?.pins.map((row) => row.id)).toEqual(["p1"]);
  });

  it("2c-ter. accepts an old export whose collections document has no pins key", async () => {
    const legacyDoc = await validSyncFile();
    const documents = asRecord(legacyDoc["documents"]);
    documents["history-collections"] = collectionsEnvelope({
      favorites: [favoriteDocRow("f1", 200)],
    });

    const file = mustFile(parseImportFile(JSON.stringify(legacyDoc), NOW_ISO));

    expect(file.collections?.pins).toEqual([]);
    expect(file.dropped.pins).toBe(0);
  });

  it("2d. never throws on garbage and writes nothing", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");

    for (const text of [
      "{not json",
      "null",
      "[]",
      "42",
      JSON.stringify({ app: "drplay", kind: "sync-export" }),
      JSON.stringify({ app: "drplay", kind: "sync-export", v: 1 }),
      JSON.stringify({
        app: "drplay",
        kind: "sync-export",
        v: 1,
        documents: { settings: null },
      }),
    ]) {
      expect(() => parseImportFile(text, NOW_ISO)).not.toThrow();
      expect(parseImportFile(text, NOW_ISO).ok).toBe(false);
    }

    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
  });
});

describe("legacy settings-export still behaves exactly as before", () => {
  it("3a. parses, plans and applies a raw-string file even against a real local stamp", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    // A REAL stamp from an earlier cloud cycle: the legacy path must still win
    // (it stamps the imported entries with `nowIso`, i.e. "just edited here").
    writeSettingsMeta({ [THEME_STORAGE_KEY]: "2026-12-01T00:00:00.000Z" });

    const legacy = {
      app: "drplay",
      kind: SETTINGS_EXPORT_KIND,
      v: 1,
      exportedAt: NOW_ISO,
      settings: {
        [THEME_STORAGE_KEY]: "light",
        [ACCESS_TOKEN_KEY]: "secret-token",
      },
    };

    const file = mustFile(parseImportFile(JSON.stringify(legacy), NOW_ISO));

    expect(file.kind).toBe(SETTINGS_EXPORT_KIND);
    expect(file.watch).toBeNull();
    expect(file.collections).toBeNull();
    expect(file.dropped.settingKeys).toBe(1);
    expect(file.settings.settings[THEME_STORAGE_KEY]).toEqual({
      value: "light",
      updatedAt: NOW_ISO,
    });

    const plan = await planSyncImport(file, EMAIL, NOW_ISO);
    expect(plan.settings.toApply).toEqual({
      [THEME_STORAGE_KEY]: { value: "light" },
    });
    expect(plan.watch).toBeNull();
    expect(plan.collections).toBeNull();
    expect(plan.totals).toEqual({
      settings: 1,
      watch: 0,
      collections: 0,
      unchanged: 0,
      skipped: 1,
    });
    expect(plan.isEmpty).toBe(false);

    const result = await applySyncImport(plan, EMAIL);
    expect(result).toEqual({
      settings: 1,
      watch: 0,
      collections: 0,
      skipped: 1,
    });
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull();
    expect(readDirtyFlags().settings).toBe(true);
  });
});

describe("planSyncImport (real counts, zero writes)", () => {
  /** A file that changes one thing in every table, next to a seeded machine. */
  async function mixedFile(): Promise<ImportedFile> {
    const doc = await validSyncFile();
    const documents = asRecord(doc["documents"]);
    documents["settings"] = settingsEnvelope({
      // Same value as local ⇒ nothing to write.
      [THEME_STORAGE_KEY]: { value: "dark", updatedAt: NOW_ISO },
      [LANGUAGE_KEY]: { value: "vi", updatedAt: NOW_ISO },
    });
    documents["history-watch"] = watchEnvelope({
      recentTracks: [recentDocRow("r1", 2000), recentDocRow("r2", 3000)],
      playCounts: [playCountDocRow("c1", 5), playCountDocRow("c2", 2)],
      folderVisits: [{ id: "v1", name: "Music", count: 3, lastVisited: 1000 }],
    });
    documents["history-collections"] = collectionsEnvelope({
      favorites: [
        favoriteDocRow("f1", 200),
        favoriteDocRow("f2", 200),
        favoriteDocRow("f3", 300, { deleted: true }),
      ],
      playlists: [playlistDocRow("p1", 400, { name: "File Mix" })],
    });
    return mustFile(parseImportFile(JSON.stringify(doc), NOW_ISO));
  }

  async function seedMachine(): Promise<void> {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    localStorage.setItem(LANGUAGE_KEY, "en");
    await seedRecent("r1", 1000);
    await db.playCounts.put({
      id: "c1",
      userEmail: EMAIL,
      count: 1,
      track: { ...TRACK, id: "c1" },
    });
    await seedFavorite("f1", 100, "Local f1");
    await seedFavorite("f3", 100, "Local f3");
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Local Mix",
      createdAt: 100,
      updatedAt: 500,
      tracks: [],
    });
  }

  it("4a. classifies every table and writes absolutely nothing", async () => {
    await seedMachine();
    const file = await mixedFile();

    const plan = await planSyncImport(file, EMAIL, NOW_ISO);

    expect(plan.settings).toEqual({
      toApply: { [LANGUAGE_KEY]: { value: "vi" } },
      unchanged: 1,
      rejected: 0,
    });
    expect(plan.watch).toEqual({
      recentTracks: {
        added: 1,
        updated: 1,
        unchanged: 0,
        removed: 0,
        rejected: 0,
      },
      playCounts: {
        added: 1,
        updated: 1,
        unchanged: 0,
        removed: 0,
        rejected: 0,
      },
      folderVisits: {
        added: 1,
        updated: 0,
        unchanged: 0,
        removed: 0,
        rejected: 0,
      },
    });
    expect(plan.collections).toEqual({
      favorites: {
        added: 1,
        updated: 1,
        unchanged: 0,
        removed: 1,
        rejected: 0,
      },
      playlists: {
        added: 0,
        updated: 0,
        // The local playlist is newer (500 > 400), so the file contributes it
        // to nothing.
        unchanged: 1,
        removed: 0,
        rejected: 0,
      },
      pins: {
        added: 0,
        updated: 0,
        unchanged: 0,
        removed: 0,
        rejected: 0,
      },
    });
    expect(plan.totals).toEqual({
      settings: 1,
      watch: 5,
      collections: 3,
      unchanged: 2,
      skipped: 0,
    });
    expect(plan.isEmpty).toBe(false);

    // Nothing was written: neither storage nor the DB.
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(localStorage.getItem(LANGUAGE_KEY)).toBe("en");
    expect(readDirtyFlags()).toEqual({
      settings: false,
      history: false,
      collections: false,
    });
    expect((await db.recentTracks.get([EMAIL, "r1"]))?.watchUpdatedAt).toBe(
      1000,
    );
    expect(await db.recentTracks.get([EMAIL, "r2"])).toBeUndefined();
    expect((await db.playCounts.get([EMAIL, "c1"]))?.count).toBe(1);
    expect(await db.favorites.get([EMAIL, "f2"])).toBeUndefined();
    expect((await db.favorites.get([EMAIL, "f3"]))?.deleted).toBeUndefined();
    expect((await db.playlists.get("p1"))?.name).toBe("Local Mix");
  });

  it("4b. reports an empty plan when the file is exactly this machine's state", async () => {
    await seedMachine();
    await db.favorites.clear();
    await seedFavorite("f1", 100, "Local f1");
    await db.playCounts.clear();

    const exported = await buildSyncExport(NOW_ISO, EMAIL);
    const file = mustFile(parseImportFile(JSON.stringify(exported), NOW_ISO));

    const plan = await planSyncImport(file, EMAIL, NOW_ISO);

    expect(plan.isEmpty).toBe(true);
    expect(plan.totals).toEqual({
      settings: 0,
      watch: 0,
      collections: 0,
      // Two settings + one recent track + one favourite + one playlist.
      unchanged: 5,
      skipped: 0,
    });
  });
});

describe("merge laws are the sync laws (no second implementation)", () => {
  it("5a. settings: the file wins a TIE, a newer local stamp keeps the local value", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    // Identical stamp ⇒ the tie rule ("remote wins") decides, as in the cloud.
    writeSettingsMeta({ [THEME_STORAGE_KEY]: NOW_ISO });
    const file = importFileWith({
      settings: settingsEnvelope({
        [THEME_STORAGE_KEY]: { value: "light", updatedAt: NOW_ISO },
      }),
      watch: watchEnvelope({}),
      collections: collectionsEnvelope({}),
    });

    const tie = await planSyncImport(file, EMAIL, NOW_ISO);
    expect(tie.settings.toApply).toEqual({
      [THEME_STORAGE_KEY]: { value: "light" },
    });

    // A local stamp NEWER than the file keeps what this machine already has.
    writeSettingsMeta({ [THEME_STORAGE_KEY]: "2027-01-01T00:00:00.000Z" });
    const older = await planSyncImport(file, EMAIL, NOW_ISO);
    expect(older.settings.toApply).toEqual({});
    expect(older.settings.unchanged).toBe(1);

    await applySyncImport(older, EMAIL);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
  });

  it("5b. watch: the newer local row survives and a lower play count never wins", async () => {
    await seedRecent("r1", 5000);
    await db.playCounts.put({
      id: "c1",
      userEmail: EMAIL,
      count: 9,
      track: { ...TRACK, id: "c1" },
    });
    const file = importFileWith({
      settings: settingsEnvelope({}),
      watch: watchEnvelope({
        recentTracks: [recentDocRow("r1", 1000)],
        playCounts: [playCountDocRow("c1", 3)],
      }),
      collections: collectionsEnvelope({}),
    });

    const plan = await planSyncImport(file, EMAIL, NOW_ISO);
    expect(plan.watch?.recentTracks.unchanged).toBe(1);
    expect(plan.watch?.playCounts.unchanged).toBe(1);
    expect(plan.totals.watch).toBe(0);

    await applySyncImport(plan, EMAIL);
    expect((await db.recentTracks.get([EMAIL, "r1"]))?.watchUpdatedAt).toBe(
      5000,
    );
    expect((await db.playCounts.get([EMAIL, "c1"]))?.count).toBe(9);
    expect(readDirtyFlags().history).toBe(false);
  });

  it("5c. a file tombstone removes the live local row", async () => {
    await seedFavorite("f1", 100, "Local f1");
    const file = importFileWith({
      settings: settingsEnvelope({}),
      watch: watchEnvelope({}),
      collections: collectionsEnvelope({
        favorites: [favoriteDocRow("f1", 200, { deleted: true })],
      }),
    });

    const plan = await planSyncImport(file, EMAIL, NOW_ISO);
    expect(plan.collections?.favorites.removed).toBe(1);
    expect(plan.totals.collections).toBe(1);

    await applySyncImport(plan, EMAIL);
    expect(await db.favorites.get([EMAIL, "f1"])).toBeUndefined();
    expect(readDirtyFlags().collections).toBe(true);
  });

  it("5d. a tombstone both sides already carry is pruned, after the local row goes", async () => {
    const oldLocal = NOW_MS - 40 * DAY_MS;
    const oldRemote = NOW_MS - 35 * DAY_MS;
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Playlist p1",
      createdAt: 100,
      updatedAt: oldLocal,
      tracks: [],
      deleted: true,
    });
    const file = importFileWith({
      settings: settingsEnvelope({}),
      watch: watchEnvelope({}),
      collections: collectionsEnvelope({
        playlists: [playlistDocRow("p1", oldRemote, { deleted: true })],
      }),
    });

    const plan = await planSyncImport(file, EMAIL, NOW_ISO);
    // The local row is ALREADY a tombstone, so nothing visible is removed: the
    // plan counts "a live row goes away", and this is bookkeeping.
    expect(plan.collections?.playlists.removed).toBe(0);
    expect(plan.collections?.playlists.unchanged).toBe(1);

    await applySyncImport(plan, EMAIL);
    // The delete instruction survives the prune, so the local row still goes.
    expect(await db.playlists.get("p1")).toBeUndefined();
    // And nothing re-publishes the tombstone: an export taken afterwards has no
    // trace of it (the merged-document prune itself is `mergeCollections`' rule,
    // covered by syncDocs.test.ts).
    const exported = await buildSyncExport(NOW_ISO, EMAIL);
    expect(exported.documents["history-collections"].playlists).toHaveLength(0);
  });
});

describe("applySyncImport (shared write path, conditional dirty flags)", () => {
  it("6a. writes settings + rows, marks the changed parts and prunes nothing locally", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    // The engine's bookkeeping as of now: snapshot "dark", no stamps yet.
    writeSettingsSnapshot({ [THEME_STORAGE_KEY]: "dark" });
    // An expired local tombstone: pruning belongs to a SUCCESSFUL PUSH, so the
    // import must leave it alone.
    await db.playlists.put({
      id: "p-old",
      userEmail: EMAIL,
      name: "Old",
      createdAt: 100,
      updatedAt: NOW_MS - 40 * DAY_MS,
      tracks: [],
      deleted: true,
    });

    const file = importFileWith({
      settings: settingsEnvelope({
        [THEME_STORAGE_KEY]: { value: "light", updatedAt: NOW_ISO },
      }),
      watch: watchEnvelope({
        recentTracks: [recentDocRow("r-new", 3000)],
        playCounts: [playCountDocRow("c-new", 4)],
      }),
      collections: collectionsEnvelope({
        favorites: [favoriteDocRow("f-new", 200)],
        playlists: [playlistDocRow("p-new", 300)],
      }),
    });
    const plan = await planSyncImport(file, EMAIL, NOW_ISO);

    const result = await applySyncImport(plan, EMAIL);

    expect(result).toEqual({
      settings: 1,
      watch: 2,
      collections: 2,
      skipped: 0,
    });
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect((await db.recentTracks.get([EMAIL, "r-new"]))?.watchUpdatedAt).toBe(
      3000,
    );
    expect((await db.playCounts.get([EMAIL, "c-new"]))?.count).toBe(4);
    expect((await db.favorites.get([EMAIL, "f-new"]))?.title).toBe(
      "Song f-new",
    );
    expect((await db.playlists.get("p-new"))?.name).toBe("Playlist p-new");
    expect(readDirtyFlags()).toEqual({
      settings: true,
      history: true,
      collections: true,
    });

    // Importing must NOT create tombstones, and the old one is still there.
    expect((await db.playlists.get("p-new"))?.deleted).toBeUndefined();
    expect((await db.favorites.get([EMAIL, "f-new"]))?.deleted).toBeUndefined();
    expect((await db.playlists.get("p-old"))?.deleted).toBe(true);

    // Snapshot/meta are the engine's "already published" record: writing them
    // here would stamp the imported value as synced and the push would skip it.
    expect(readSettingsSnapshot()).toEqual({ [THEME_STORAGE_KEY]: "dark" });
    expect(readSettingsMeta()).toEqual({});
  });

  it("6b. a file that changes nothing marks no part dirty", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    await seedRecent("r1", 1000);
    await seedFavorite("f1", 100, "Local f1");

    const exported = await buildSyncExport(NOW_ISO, EMAIL);
    const plan = await planSyncImport(
      mustFile(parseImportFile(JSON.stringify(exported), NOW_ISO)),
      EMAIL,
      NOW_ISO,
    );

    const result = await applySyncImport(plan, EMAIL);

    expect(result).toEqual({
      settings: 0,
      watch: 0,
      collections: 0,
      skipped: 0,
    });
    expect(readDirtyFlags()).toEqual({
      settings: false,
      history: false,
      collections: false,
    });
  });

  it("5e. pins follow LWW, tombstones remove live rows and an old file lacking pins keeps local pins", async () => {
    await db.pins.put({
      id: "p1",
      userEmail: EMAIL,
      createdAt: 10,
      updatedAt: 100,
    });
    await db.pins.put({
      id: "p2",
      userEmail: EMAIL,
      createdAt: 10,
      updatedAt: 1000,
    });
    await db.pins.put({
      id: "p3",
      userEmail: EMAIL,
      createdAt: 10,
      updatedAt: 100,
    });
    const file = importFileWith({
      settings: settingsEnvelope({}),
      watch: watchEnvelope({}),
      collections: collectionsEnvelope({
        pins: [
          pinDocRow("p1", 200),
          pinDocRow("p2", 500),
          pinDocRow("p3", 200, { deleted: true }),
          pinDocRow("p4", 300),
          { id: "bad", updatedAt: "soon", createdAt: 1 },
        ],
      }),
    });

    const plan = await planSyncImport(file, EMAIL, NOW_ISO);

    expect(plan.collections?.pins).toEqual({
      added: 1,
      updated: 1,
      unchanged: 1,
      removed: 1,
      rejected: 1,
    });
    expect(plan.totals.collections).toBe(3);
    expect(plan.totals.skipped).toBe(1);
    // Nothing written yet.
    expect((await db.pins.get([EMAIL, "p1"]))?.updatedAt).toBe(100);
    expect(await db.pins.get([EMAIL, "p4"])).toBeUndefined();

    const result = await applySyncImport(plan, EMAIL);
    expect(result.collections).toBe(3);
    expect(readDirtyFlags().collections).toBe(true);
    expect((await db.pins.get([EMAIL, "p1"]))?.updatedAt).toBe(200);
    expect((await db.pins.get([EMAIL, "p2"]))?.updatedAt).toBe(1000);
    expect(await db.pins.get([EMAIL, "p3"])).toBeUndefined();
    expect((await db.pins.get([EMAIL, "p4"]))?.updatedAt).toBe(300);

    // An old export (collections doc without `pins`) must not delete local pins.
    await clearDb();
    await db.pins.put({
      id: "keep-me",
      userEmail: EMAIL,
      createdAt: 10,
      updatedAt: 100,
    });
    const oldFile = importFileWith({
      settings: settingsEnvelope({}),
      watch: watchEnvelope({}),
      collections: collectionsEnvelope({}),
    });
    const oldPlan = await planSyncImport(oldFile, EMAIL, NOW_ISO);
    expect(oldPlan.collections?.pins).toEqual({
      added: 0,
      updated: 0,
      unchanged: 0,
      removed: 0,
      rejected: 0,
    });
    expect(oldPlan.totals.collections).toBe(0);
    await applySyncImport(oldPlan, EMAIL);
    expect((await db.pins.get([EMAIL, "keep-me"]))?.updatedAt).toBe(100);
  });

  it("6c. marks ONLY the part that actually changed", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    const file = importFileWith({
      settings: settingsEnvelope({
        // Same value as local: adopted for the document, nothing written.
        [THEME_STORAGE_KEY]: { value: "dark", updatedAt: NOW_ISO },
      }),
      watch: watchEnvelope({ recentTracks: [recentDocRow("r1", 3000)] }),
      collections: collectionsEnvelope({}),
    });
    const plan = await planSyncImport(file, EMAIL, NOW_ISO);

    const result = await applySyncImport(plan, EMAIL);

    expect(result).toEqual({
      settings: 0,
      watch: 1,
      collections: 0,
      skipped: 0,
    });
    expect(readDirtyFlags()).toEqual({
      settings: false,
      history: true,
      collections: false,
    });
  });
});
