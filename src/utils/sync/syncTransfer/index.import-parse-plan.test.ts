// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../db/db";
import { SYNC_EXPORT_KIND, applySyncImport, buildSyncExport, parseImportFile, planSyncImport } from "./index";
import type { ImportedFile } from "./index";
import { readDirtyFlags, writeSettingsMeta } from "../syncState";

import { ACCESS_TOKEN_KEY, LANGUAGE_KEY } from "../../storageKeys";
import { THEME_STORAGE_KEY } from "../../themeKeys";
import { NOW_ISO, NOW_MS, EMAIL, DAY_MS, TRACK, asRecord, mustFile, validSyncFile, importFileWith, settingsEnvelope, watchEnvelope, collectionsEnvelope, recentDocRow, playCountDocRow, favoriteDocRow, playlistDocRow, pinDocRow, seedRecent, seedFavorite, clearDb, omitKey } from "./syncTransfer.testUtils";
vi.mock("../../errorLog", () => ({ captureError: vi.fn() }));
const { saveMock, writeFileMock } = vi.hoisted(() => ({
  saveMock: vi.fn<(options: unknown) => Promise<string | null>>(),
  writeFileMock: vi.fn<(path: string, data: Uint8Array) => Promise<void>>(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: saveMock }));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeFile: writeFileMock }));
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