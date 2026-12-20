import { DB_NAME, LEGACY_ROWS } from "./dbTestUtils";
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DriveDatabase } from "./db";



// Schema v13 add: the skip-segment table. A v12 database (the shape shipped
// right before the feature) must gain the store without anyone touching it in
// an upgrade, and the compound indexes must actually be usable — otherwise
// every per-track resolve silently degrades to a table scan.
describe("schema v13 migration", () => {
  const V12_STORES = {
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
  };

  class LegacyV12Database extends Dexie {
    constructor() {
      super(DB_NAME);
      this.version(12).stores(V12_STORES);
    }
  }

  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("adds skipSegments without disturbing existing rows", async () => {
    const legacy = new LegacyV12Database();
    await legacy.open();
    await legacy
      .table("filesV2")
      .bulkPut(
        LEGACY_ROWS.map((row) => ({ ...row, userEmail: "a@example.com" })),
      );
    await legacy.table("kv").put({ key: "drplay_buffer_seconds", value: 42 });
    legacy.close();

    const upgraded = new DriveDatabase();
    await upgraded.open();
    const tableNames = upgraded.tables.map((t) => t.name);

    expect(tableNames).toContain("skipSegments");
    expect(await upgraded.files.count()).toBe(LEGACY_ROWS.length);
    expect(await upgraded.kv.get("drplay_buffer_seconds")).toMatchObject({
      value: 42,
    });
    expect(await upgraded.skipSegments.count()).toBe(0);
    upgraded.close();
  });

  it("serves per-track, per-folder and per-user-uptime queries via its indexes", async () => {
    const upgraded = new DriveDatabase();
    await upgraded.open();
    const base = {
      category: "intro",
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    };
    await upgraded.skipSegments.bulkPut([
      {
        ...base,
        id: "s1",
        userEmail: "a@example.com",
        scopeKind: "file",
        trackId: "track-1",
        start: 0,
        end: 10,
      },
      {
        ...base,
        id: "s2",
        userEmail: "a@example.com",
        scopeKind: "folder",
        folderId: "folder-1",
        start: 20,
        end: 30,
        updatedAt: 5,
      },
      {
        ...base,
        id: "s3",
        userEmail: "b@example.com",
        scopeKind: "file",
        trackId: "track-1",
        start: 40,
        end: 50,
      },
    ]);

    const byTrack = await upgraded.skipSegments
      .where("[userEmail+trackId]")
      .equals(["a@example.com", "track-1"])
      .toArray();
    expect(byTrack.map((row) => row.id)).toEqual(["s1"]);

    const byFolder = await upgraded.skipSegments
      .where("[userEmail+folderId]")
      .equals(["a@example.com", "folder-1"])
      .toArray();
    expect(byFolder.map((row) => row.id)).toEqual(["s2"]);

    // The incremental-pull index covers the account's whole row set, so a sync
    // cursor can filter on updatedAt without a table scan. Infinity as the
    // upper bound is the documented way to express "no limit".
    const all = await upgraded.skipSegments
      .where("[userEmail+updatedAt]")
      .between(["a@example.com", -Infinity], ["a@example.com", Infinity])
      .toArray();
    expect(all.map((row) => row.id).sort()).toEqual(["s1", "s2"]);
    upgraded.close();
  });
});

// Schema v15 add: the resumable-upload session table (P5b). A v14 database —
// the shape shipped right before this feature — must gain the store without
// anyone touching it in an upgrade, and the compound key must really be
// [userEmail+uploadId] so two accounts can hold the same upload id (client-side
// uuids are not guaranteed unique across accounts, and an account-scoped resume
// must never see another account's session URI).
describe("schema v15 migration", () => {
  const V14_STORES = {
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
  };

  class LegacyV14Database extends Dexie {
    constructor() {
      super(DB_NAME);
      this.version(14).stores(V14_STORES);
    }
  }

  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("adds uploadSessions without disturbing existing rows", async () => {
    const legacy = new LegacyV14Database();
    await legacy.open();
    await legacy
      .table("filesV2")
      .bulkPut(
        LEGACY_ROWS.map((row) => ({ ...row, userEmail: "a@example.com" })),
      );
    await legacy.table("kv").put({ key: "drplay_buffer_seconds", value: 42 });
    legacy.close();

    const upgraded = new DriveDatabase();
    await upgraded.open();
    const tableNames = upgraded.tables.map((t) => t.name);

    expect(tableNames).toContain("uploadSessions");
    expect(await upgraded.files.count()).toBe(LEGACY_ROWS.length);
    expect(await upgraded.kv.get("drplay_buffer_seconds")).toMatchObject({
      value: 42,
    });
    expect(await upgraded.uploadSessions.count()).toBe(0);
    upgraded.close();
  });

  it("keys a session by account+uploadId and indexes status", async () => {
    const upgraded = new DriveDatabase();
    await upgraded.open();
    expect(upgraded.uploadSessions.schema.primKey.keyPath).toEqual([
      "userEmail",
      "uploadId",
    ]);

    const session = {
      filePath: "C:\\music\\a.mp3",
      parentId: "folder-1",
      fileName: "a.mp3",
      mimeType: "audio/mpeg",
      totalSize: 2048,
      chunkSize: 8,
      sessionUri: "https://upload.example/session/SECRET-1",
      uploadedBytes: 512,
      status: "uploading" as const,
      updatedAt: 1,
    };
    // Same upload id, two accounts: both rows must exist side by side.
    await upgraded.uploadSessions.bulkPut([
      { ...session, uploadId: "up-1", userEmail: "a@example.com" },
      { ...session, uploadId: "up-1", userEmail: "b@example.com" },
    ]);

    expect(await upgraded.uploadSessions.count()).toBe(2);
    expect(
      await upgraded.uploadSessions.where("status").equals("uploading").count(),
    ).toBe(2);
    expect(
      await upgraded.uploadSessions.get(["b@example.com", "up-1"]),
    ).toMatchObject({ fileName: "a.mp3" });
    upgraded.close();
  });
});
