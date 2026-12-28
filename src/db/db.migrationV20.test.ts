import { DB_NAME } from "./dbTestUtils";
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DriveDatabase } from "./db";

const V19_STORES = {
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
};

class LegacyV19Database extends Dexie {
  constructor() {
    super(DB_NAME);
    this.version(19).stores(V19_STORES);
  }
}

describe("schema v20 migration (HHPanda cache)", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("adds hhpanda tables without losing existing v19 data", async () => {
    const legacy = new LegacyV19Database();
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
    await legacy.table("telegramManifests").put({
      accountId: "telegram:1",
      peerId: "-1001",
      messageId: 77,
      topicId: null,
      fileName: "movie.mkv.drplay-manifest.json",
      status: "ok",
      totalSize: 10,
      parts: [],
      partMessageIds: [],
      indexedAt: 1,
    });
    await legacy.table("kv").put({ key: "k", value: "v" });
    legacy.close();

    const upgraded = new DriveDatabase();
    await upgraded.open();
    const tableNames = upgraded.tables.map((table) => table.name);
    expect(tableNames).toContain("hhpandaShows");
    expect(tableNames).toContain("hhpandaEpisodes");
    expect(tableNames).toContain("hhpandaSync");
    expect(upgraded.hhpandaShows.schema.primKey.keyPath).toEqual([
      "accountId",
      "slug",
    ]);
    expect(upgraded.hhpandaEpisodes.schema.primKey.keyPath).toEqual([
      "accountId",
      "showSlug",
      "ep",
      "sv",
    ]);
    expect(upgraded.hhpandaSync.schema.primKey.keyPath).toEqual([
      "accountId",
      "scope",
    ]);

    expect(await upgraded.filesV2.count()).toBe(1);
    expect(await upgraded.telegramTracks.count()).toBe(1);
    expect(await upgraded.telegramManifests.count()).toBe(1);
    expect(await upgraded.kv.get("k")).toEqual({ key: "k", value: "v" });
    expect(await upgraded.hhpandaShows.count()).toBe(0);
    expect(await upgraded.hhpandaEpisodes.count()).toBe(0);
    expect(await upgraded.hhpandaSync.count()).toBe(0);
    upgraded.close();
  });
});
