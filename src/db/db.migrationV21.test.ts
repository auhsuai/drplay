import { DB_NAME } from "./dbTestUtils";
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DriveDatabase } from "./db";

const V20_STORES = {
  filesV2: "[userEmail+id], id, parentId, name, isFolder, [userEmail+parentId]",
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
  telegramTracks:
    "[accountId+peerId+messageId], [accountId+peerId], [accountId+peerId+topicId], accountId",
  telegramScans: "[accountId+peerId], accountId",
  telegramTopics: "[accountId+peerId+topicId], [accountId+peerId], accountId",
  telegramTopicScans: "[accountId+peerId+topicId], accountId",
  telegramManifests:
    "[accountId+peerId+messageId], [accountId+peerId], accountId",
  hhpandaShows: "[accountId+slug], accountId",
  hhpandaEpisodes:
    "[accountId+showSlug+ep+sv], [accountId+showSlug], accountId",
  hhpandaSync: "[accountId+scope], accountId",
};

class LegacyV20Database extends Dexie {
  constructor() {
    super(DB_NAME);
    this.version(20).stores(V20_STORES);
  }
}

describe("schema v21 migration (SieuTamPhim cache)", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("adds stp tables without losing v20 hhpanda or other data", async () => {
    const legacy = new LegacyV20Database();
    await legacy.open();
    await legacy.table("filesV2").put({
      id: "drive-file-1",
      name: "song.mp3",
      mimeType: "audio/mpeg",
      parentId: "root",
      trashed: false,
      isFolder: false,
      userEmail: "me@example.com",
    });
    await legacy.table("hhpandaShows").put({
      accountId: "me@example.com",
      slug: "tien-nghich",
      title: "Tiên Nghịch",
      url: "https://hhpanda.st/tien-nghich",
      updatedAt: 1,
    });
    await legacy.table("hhpandaEpisodes").put({
      accountId: "me@example.com",
      showSlug: "tien-nghich",
      ep: "tap-1",
      sv: 1,
      postId: "59",
      href: "https://hhpanda.st/a",
      updatedAt: 1,
    });
    await legacy.table("hhpandaSync").put({
      accountId: "me@example.com",
      scope: "shows",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });
    await legacy.table("kv").put({ key: "k", value: "v" });
    legacy.close();

    const upgraded = new DriveDatabase();
    await upgraded.open();
    const tableNames = upgraded.tables.map((table) => table.name);
    expect(tableNames).toContain("stpShows");
    expect(tableNames).toContain("stpEpisodes");
    expect(tableNames).toContain("stpSync");
    expect(upgraded.stpShows.schema.primKey.keyPath).toEqual([
      "accountId",
      "slug",
    ]);
    expect(upgraded.stpEpisodes.schema.primKey.keyPath).toEqual([
      "accountId",
      "showSlug",
      "ep",
    ]);
    expect(upgraded.stpSync.schema.primKey.keyPath).toEqual([
      "accountId",
      "scope",
    ]);

    expect(await upgraded.filesV2.count()).toBe(1);
    expect(await upgraded.hhpandaShows.count()).toBe(1);
    expect(await upgraded.hhpandaEpisodes.count()).toBe(1);
    expect(await upgraded.hhpandaSync.count()).toBe(1);
    expect(await upgraded.kv.get("k")).toEqual({ key: "k", value: "v" });
    expect(await upgraded.stpShows.count()).toBe(0);
    expect(await upgraded.stpEpisodes.count()).toBe(0);
    expect(await upgraded.stpSync.count()).toBe(0);
    upgraded.close();
  });
});
