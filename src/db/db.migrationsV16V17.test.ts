import { DB_NAME, LEGACY_ROWS } from "./dbTestUtils";
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DriveDatabase } from "./db";



// Schema v16 add: the per-account pinned-items table (Pin to Top). A v15
// database — the shape shipped right before this feature — must gain the store
// without an upgrade callback, keep every existing row, and key pins by
// [userEmail+id] so two accounts can pin the same Drive id independently.
describe("schema v16 migration", () => {
  const V15_STORES = {
    filesV2:
      "[userEmail+id], id, parentId, name, isFolder, [userEmail+parentId]",
    syncState: "key",
    errorLogs: "id, ts",
    kv: "key",
    playlists: "id, userEmail",
    recentTracksV2: "[userEmail+id], createdAt, [userEmail+createdAt]",
    playCountsV2: "[userEmail+id], [userEmail+count]",
    folderVisitsV2: "[userEmail+id], [userEmail+count]",
    favoritesV2: "[userEmail+id], createdAt",
    metadataCache: "key",
    skipSegments:
      "id, [userEmail+trackId], [userEmail+folderId], [userEmail+updatedAt]",
    chapters:
      "[userEmail+trackId+fileSize+modifiedTime], [userEmail+trackId], cachedAt",
    uploadSessions: "[userEmail+uploadId], userEmail, status, updatedAt",
  };

  class LegacyV15Database extends Dexie {
    constructor() {
      super(DB_NAME);
      this.version(15).stores(V15_STORES);
    }
  }

  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("adds pins without disturbing existing rows", async () => {
    const legacy = new LegacyV15Database();
    await legacy.open();
    await legacy
      .table("filesV2")
      .bulkPut(
        LEGACY_ROWS.map((row) => ({ ...row, userEmail: "a@example.com" })),
      );
    await legacy.table("kv").put({ key: "drplay_buffer_seconds", value: 42 });
    await legacy.table("favoritesV2").put({
      id: "fav-1",
      title: "Song",
      artist: "Artist",
      userEmail: "a@example.com",
      createdAt: 7,
      updatedAt: 8,
      deleted: true,
    });
    legacy.close();

    const upgraded = new DriveDatabase();
    await upgraded.open();
    const tableNames = upgraded.tables.map((t) => t.name);

    expect(tableNames).toContain("pins");
    expect(await upgraded.files.count()).toBe(LEGACY_ROWS.length);
    expect(await upgraded.kv.get("drplay_buffer_seconds")).toMatchObject({
      value: 42,
    });
    expect(
      await upgraded.favoritesV2.get(["a@example.com", "fav-1"]),
    ).toMatchObject({ deleted: true, updatedAt: 8 });
    expect(await upgraded.pins.count()).toBe(0);
    upgraded.close();
  });

  it("keys pins by account+id and indexes updatedAt", async () => {
    const upgraded = new DriveDatabase();
    await upgraded.open();
    expect(upgraded.pins.schema.primKey.keyPath).toEqual(["userEmail", "id"]);
    const indexKeyPaths = upgraded.pins.schema.indexes.map((index) =>
      Array.isArray(index.keyPath) ? index.keyPath.join("+") : index.keyPath,
    );
    expect(indexKeyPaths).toContain("updatedAt");

    await upgraded.pins.bulkPut([
      {
        id: "file-1",
        userEmail: "a@example.com",
        createdAt: 1,
        updatedAt: 10,
      },
      {
        id: "file-1",
        userEmail: "b@example.com",
        createdAt: 2,
        updatedAt: 20,
      },
    ]);

    expect(await upgraded.pins.count()).toBe(2);
    expect(await upgraded.pins.get(["b@example.com", "file-1"])).toMatchObject({
      updatedAt: 20,
    });
    const aPins = await upgraded.pins
      .where("userEmail")
      .equals("a@example.com")
      .toArray();
    expect(aPins.map((row) => row.id)).toEqual(["file-1"]);
    expect(await upgraded.pins.where("updatedAt").above(15).count()).toBe(1);
    upgraded.close();
  });
});

// Schema v17 add: the account-scoped Telegram channel index cache and scan
// state. A v16 database — the shape shipped right before this feature — must
// gain both stores without an upgrade callback, keep every existing row, and
// key both stores by accountId so two accounts never share channel data.
describe("schema v17 migration", () => {
  const V16_STORES = {
    filesV2:
      "[userEmail+id], id, parentId, name, isFolder, [userEmail+parentId]",
    syncState: "key",
    errorLogs: "id, ts",
    kv: "key",
    playlists: "id, userEmail",
    recentTracksV2: "[userEmail+id], createdAt, [userEmail+createdAt]",
    playCountsV2: "[userEmail+id], [userEmail+count]",
    folderVisitsV2: "[userEmail+id], [userEmail+count]",
    favoritesV2: "[userEmail+id], createdAt",
    metadataCache: "key",
    skipSegments:
      "id, [userEmail+trackId], [userEmail+folderId], [userEmail+updatedAt]",
    chapters:
      "[userEmail+trackId+fileSize+modifiedTime], [userEmail+trackId], cachedAt",
    uploadSessions: "[userEmail+uploadId], userEmail, status, updatedAt",
    pins: "[userEmail+id], updatedAt",
  };

  class LegacyV16Database extends Dexie {
    constructor() {
      super(DB_NAME);
      this.version(16).stores(V16_STORES);
    }
  }

  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("adds telegramTracks + telegramScans without disturbing existing rows", async () => {
    const legacy = new LegacyV16Database();
    await legacy.open();
    await legacy
      .table("filesV2")
      .bulkPut(
        LEGACY_ROWS.map((row) => ({ ...row, userEmail: "a@example.com" })),
      );
    await legacy.table("kv").put({ key: "drplay_buffer_seconds", value: 42 });
    await legacy.table("pins").put({
      id: "file-1",
      userEmail: "a@example.com",
      updatedAt: 10,
    });
    legacy.close();

    const upgraded = new DriveDatabase();
    await upgraded.open();
    const tableNames = upgraded.tables.map((t) => t.name);

    expect(tableNames).toContain("telegramTracks");
    expect(tableNames).toContain("telegramScans");
    expect(await upgraded.files.count()).toBe(LEGACY_ROWS.length);
    expect(await upgraded.kv.get("drplay_buffer_seconds")).toMatchObject({
      value: 42,
    });
    expect(await upgraded.pins.get(["a@example.com", "file-1"])).toMatchObject({
      updatedAt: 10,
    });
    expect(await upgraded.telegramTracks.count()).toBe(0);
    expect(await upgraded.telegramScans.count()).toBe(0);
    upgraded.close();
  });

  it("keys telegram rows by account+peer+message and scopes scans by account+peer", async () => {
    const upgraded = new DriveDatabase();
    await upgraded.open();
    expect(upgraded.telegramTracks.schema.primKey.keyPath).toEqual([
      "accountId",
      "peerId",
      "messageId",
    ]);
    expect(upgraded.telegramScans.schema.primKey.keyPath).toEqual([
      "accountId",
      "peerId",
    ]);
    const trackIndexes = upgraded.telegramTracks.schema.indexes.map((index) =>
      Array.isArray(index.keyPath) ? index.keyPath.join("+") : index.keyPath,
    );
    expect(trackIndexes).toContain("accountId+peerId");

    const row = {
      peerId: "-1001",
      messageId: 1,
      title: "Song",
      performer: "Artist",
      durationSecs: 10,
      fileName: "song.mp3",
      fileSize: 100,
      indexedAt: 1,
    };
    await upgraded.telegramTracks.bulkPut([
      { ...row, accountId: "telegram:1" },
      { ...row, accountId: "telegram:2" },
    ]);
    expect(await upgraded.telegramTracks.count()).toBe(2);
    expect(
      await upgraded.telegramTracks
        .where("[accountId+peerId]")
        .equals(["telegram:1", "-1001"])
        .count(),
    ).toBe(1);
    expect(
      await upgraded.telegramTracks.get(["telegram:2", "-1001", 1]),
    ).toMatchObject({ accountId: "telegram:2" });
    upgraded.close();
  });
});
