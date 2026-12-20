import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "./db";
import { DriveDatabase } from "./db";
import { get as kvGet, set as kvSet } from "./kv";
import { DEFAULT_USER_EMAIL, USER_EMAIL_KEY } from "../utils/storageKeys";

describe("Dexie storage schema", () => {
  it("exposes typed tables and kv helper", async () => {
    await kvSet("drplay_buffer_seconds", 1400);
    expect(await kvGet("drplay_buffer_seconds")).toBe(1400);
    expect(db.playlists).toBeDefined();
    expect(db.recentTracks).toBeDefined();
    expect(db.metadataCache).toBeDefined();
    expect(db.telegramTracks).toBeDefined();
    expect(db.telegramScans).toBeDefined();
  });
});

// Migration tests for schema v10 (files per-user scoping): legacy DBs are
// built by opening throwaway Dexie instances that declare ONLY the old
// schema, seeding rows, closing, then opening the real DriveDatabase so the
// real upgrade chain (v9→v10 or v1→v10) runs against seeded data.

const DB_NAME = "DrPlayDriveDB";

// Legacy v9 shape: exactly the store map version(9) declares in db.ts.
class LegacyV9Database extends Dexie {
  constructor() {
    super(DB_NAME);
    this.version(9).stores({
      files: "id, parentId, name, isFolder",
      syncState: "key",
      errorLogs: "id, ts",
      kv: "key",
      playlists: "id, userEmail",
      recentTracksV2: "[userEmail+id], createdAt, [userEmail+createdAt]",
      playCountsV2: "[userEmail+id], [userEmail+count]",
      folderVisitsV2: "[userEmail+id], [userEmail+count]",
      favoritesV2: "[userEmail+id], createdAt",
      uploadSessions: "id, userEmail, status",
    });
  }
}

// Legacy v1 shape: the two tables as shipped in 480d43d.
class LegacyV1Database extends Dexie {
  constructor() {
    super(DB_NAME);
    this.version(1).stores({
      files: "id, parentId, name, isFolder",
      syncState: "key",
    });
  }
}

interface LegacyFileRow {
  id: string;
  name: string;
  mimeType: string;
  parentId: string;
  trashed: boolean;
  isFolder: boolean;
}

const LEGACY_ROWS: LegacyFileRow[] = [
  {
    id: "song1",
    name: "Đổi thay.mp3",
    mimeType: "audio/mpeg",
    parentId: "folderA",
    trashed: false,
    isFolder: false,
  },
  {
    id: "trashed1",
    name: "old.mp3",
    mimeType: "audio/mpeg",
    parentId: "folderA",
    trashed: true,
    isFolder: false,
  },
  {
    id: "pending-abc",
    name: "uploading.mp3",
    mimeType: "audio/mpeg",
    parentId: "root",
    trashed: false,
    isFolder: false,
  },
  {
    id: "folderB",
    name: "Albums",
    mimeType: "application/vnd.google-apps.folder",
    parentId: "root",
    trashed: false,
    isFolder: true,
  },
];

async function seedLegacyFiles(rows: LegacyFileRow[]): Promise<void> {
  const legacy = new LegacyV9Database();
  await legacy.open();
  await legacy.table("files").bulkPut(rows);
  await legacy.table("syncState").put({ key: "cursor", value: "tok-1" });
  legacy.close();
}

describe("schema v10 migration", () => {
  beforeEach(async () => {
    // Fresh database per case: no state leaks between migration flavors.
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Dexie.delete(DB_NAME);
  });

  // The node environment has NO global localStorage at all — the same realm
  // condition a real Web Worker runs under — so this case doubles as the
  // worker-realm safety proof: onupgradeneeded must not crash without
  // localStorage and must fall back to the sentinel owner.
  it("v9→v10 upgrades without localStorage: rows survive stamped with the default sentinel", async () => {
    expect(typeof localStorage).toBe("undefined");
    await seedLegacyFiles(LEGACY_ROWS);

    const upgraded = new DriveDatabase();
    const migrated = await upgraded.files.toArray();

    expect(migrated).toHaveLength(LEGACY_ROWS.length);
    for (const row of migrated) {
      expect(row.userEmail).toBe(DEFAULT_USER_EMAIL);
    }
    // Non-key payload survived the copy intact.
    expect(migrated.find((r) => r.id === "song1")?.parentId).toBe("folderA");
    expect(migrated.find((r) => r.id === "trashed1")?.trashed).toBe(true);
    // Other tables untouched by the v10 copy still read back.
    expect(await upgraded.syncState.get("cursor")).toMatchObject({
      value: "tok-1",
    });
    upgraded.close();
  });

  it("v9→v10 stamps rows with the ACTIVE account when localStorage holds one", async () => {
    vi.stubGlobal("localStorage", {
      getItem: (key: string) =>
        key === USER_EMAIL_KEY ? "active@example.com" : null,
    });
    await seedLegacyFiles(LEGACY_ROWS);

    const upgraded = new DriveDatabase();
    const migrated = await upgraded.files.toArray();
    for (const row of migrated) {
      expect(row.userEmail).toBe("active@example.com");
    }
    upgraded.close();
  });

  it("v9→v10 serves per-user and pending-id queries through the new indexes", async () => {
    vi.stubGlobal("localStorage", {
      getItem: (key: string) =>
        key === USER_EMAIL_KEY ? "active@example.com" : null,
    });
    await seedLegacyFiles(LEGACY_ROWS);

    const upgraded = new DriveDatabase();
    // Compound [userEmail+parentId] scopes folder listings to one account…
    const folderA = await upgraded.files
      .where("[userEmail+parentId]")
      .equals(["active@example.com", "folderA"])
      .toArray();
    expect(folderA.map((r) => r.id).sort()).toEqual(["song1", "trashed1"]);
    // …and another account sees nothing of them.
    expect(
      await upgraded.files
        .where("[userEmail+parentId]")
        .equals(["other@example.com", "folderA"])
        .count(),
    ).toBe(0);
    // Standalone "id" index survives the v10 migration.
    const pending = await upgraded.files
      .where("id")
      .startsWith("pending-")
      .toArray();
    expect(pending.map((r) => r.id)).toEqual(["pending-abc"]);
    upgraded.close();
  });

  it("v1→v10 chain upgrades a first-release database end to end", async () => {
    const legacyV1 = new LegacyV1Database();
    await legacyV1.open();
    await legacyV1.table("files").bulkPut(LEGACY_ROWS);
    legacyV1.close();

    const upgraded = new DriveDatabase();
    const migrated = await upgraded.files.toArray();
    expect(migrated).toHaveLength(LEGACY_ROWS.length);
    for (const row of migrated) {
      expect(row.userEmail).toBe(DEFAULT_USER_EMAIL);
    }
    expect(await upgraded.syncState.count()).toBe(0); // nothing seeded here
    upgraded.close();
  });
});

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

// Schema v12 drop: v10 copied the legacy `files` rows into filesV2 and rebound
// db.files to filesV2, so the raw-id table is dead weight — a full duplicate of
// every account's mirror that no wipe path (logout / root change) can reach.
// v12 removes it with the same Dexie-documented `null` drop as v8 and v11.
describe("schema v12 migration", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("drops the legacy raw-id `files` store after the v10 copy", async () => {
    await seedLegacyFiles(LEGACY_ROWS);

    const upgraded = new DriveDatabase();
    await upgraded.open();
    const tableNames = upgraded.tables.map((t) => t.name);
    const copiedCount = await upgraded.files.count();
    upgraded.close();

    expect(tableNames).not.toContain("files");
    // Dropping the legacy store must not lose the v10-copied rows.
    expect(copiedCount).toBe(LEGACY_ROWS.length);
  });
});

// Schema v18 add: Telegram forum topics + per-topic scan state. A v17 database
// must gain both stores plus the topic index on telegramTracks without losing
// existing track/scan rows.
describe("schema v18 migration (Telegram forum topics)", () => {
  const V17_STORES = {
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
    telegramTracks: "[accountId+peerId+messageId], [accountId+peerId]",
    telegramScans: "[accountId+peerId]",
  };

  class LegacyV17Database extends Dexie {
    constructor() {
      super(DB_NAME);
      this.version(17).stores(V17_STORES);
    }
  }

  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("adds telegramTopics + telegramTopicScans and preserves existing Telegram rows", async () => {
    const legacy = new LegacyV17Database();
    await legacy.open();
    await legacy.table("telegramTracks").put({
      accountId: "telegram:1",
      peerId: "-1001",
      messageId: 7,
      title: "Song",
      performer: "Artist",
      durationSecs: 10,
      fileName: "song.mp3",
      fileSize: 100,
      indexedAt: 1,
    });
    await legacy.table("telegramScans").put({
      accountId: "telegram:1",
      peerId: "-1001",
      initialComplete: true,
      highestMessageId: 7,
      nextOffsetId: null,
      updatedAt: 1,
    });
    legacy.close();

    const upgraded = new DriveDatabase();
    await upgraded.open();
    const tableNames = upgraded.tables.map((t) => t.name);

    expect(tableNames).toContain("telegramTopics");
    expect(tableNames).toContain("telegramTopicScans");
    expect(await upgraded.telegramTracks.count()).toBe(1);
    expect(await upgraded.telegramScans.count()).toBe(1);
    expect(await upgraded.telegramTopics.count()).toBe(0);
    expect(await upgraded.telegramTopicScans.count()).toBe(0);

    const trackIndexes = upgraded.telegramTracks.schema.indexes.map((index) =>
      Array.isArray(index.keyPath) ? index.keyPath.join("+") : index.keyPath,
    );
    expect(trackIndexes).toContain("accountId+peerId+topicId");
    expect(upgraded.telegramTopics.schema.primKey.keyPath).toEqual([
      "accountId",
      "peerId",
      "topicId",
    ]);
    expect(upgraded.telegramTopicScans.schema.primKey.keyPath).toEqual([
      "accountId",
      "peerId",
      "topicId",
    ]);
    upgraded.close();
  });

  it("scopes topic metadata and per-topic scan state by account+peer+topic", async () => {
    const upgraded = new DriveDatabase();
    await upgraded.open();
    await upgraded.telegramTopics.bulkPut([
      {
        accountId: "telegram:1",
        peerId: "-1001",
        topicId: 1,
        title: "General",
        iconColor: null,
        iconEmojiId: null,
        closed: false,
        hidden: false,
        deleted: false,
        updatedAt: 1,
      },
      {
        accountId: "telegram:2",
        peerId: "-1001",
        topicId: 1,
        title: "Other account",
        iconColor: null,
        iconEmojiId: null,
        closed: false,
        hidden: false,
        deleted: false,
        updatedAt: 1,
      },
    ]);
    await upgraded.telegramTopicScans.bulkPut([
      {
        accountId: "telegram:1",
        peerId: "-1001",
        topicId: 1,
        initialComplete: false,
        highestMessageId: 10,
        nextOffsetId: 10,
        updatedAt: 1,
      },
      {
        accountId: "telegram:1",
        peerId: "-1001",
        topicId: 2,
        initialComplete: true,
        highestMessageId: 20,
        nextOffsetId: null,
        updatedAt: 1,
      },
    ]);
    expect(
      await upgraded.telegramTopics
        .where("[accountId+peerId]")
        .equals(["telegram:1", "-1001"])
        .count(),
    ).toBe(1);
    expect(
      await upgraded.telegramTopicScans.get(["telegram:1", "-1001", 2]),
    ).toMatchObject({ highestMessageId: 20, initialComplete: true });
    expect(
      await upgraded.telegramTopicScans.get(["telegram:1", "-1001", 1]),
    ).toMatchObject({ highestMessageId: 10, initialComplete: false });
    upgraded.close();
  });
});
