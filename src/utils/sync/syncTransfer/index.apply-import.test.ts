// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../db/db";
import { applySyncImport, buildSyncExport, parseImportFile, planSyncImport } from "./index";
import { readDirtyFlags, readSettingsMeta, readSettingsSnapshot, writeSettingsSnapshot } from "../syncState";

import { THEME_STORAGE_KEY } from "../../themeKeys";
import { NOW_ISO, NOW_MS, EMAIL, DAY_MS, mustFile, importFileWith, settingsEnvelope, watchEnvelope, collectionsEnvelope, recentDocRow, playCountDocRow, favoriteDocRow, playlistDocRow, pinDocRow, seedRecent, seedFavorite, clearDb } from "./syncTransfer.testUtils";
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