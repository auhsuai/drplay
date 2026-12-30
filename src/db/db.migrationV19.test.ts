import { DB_NAME } from "./dbTestUtils";
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DriveDatabase } from "./db";

const V18_STORES = {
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
};

class LegacyV18Database extends Dexie {
  constructor() {
    super(DB_NAME);
    this.version(18).stores(V18_STORES);
  }
}

describe("schema v19 migration (Telegram manifests)", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("adds telegramManifests without losing Telegram tracks or topics", async () => {
    const legacy = new LegacyV18Database();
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
    await legacy.table("telegramTopics").put({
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
    });
    legacy.close();

    const upgraded = new DriveDatabase();
    await upgraded.open();
    const tableNames = upgraded.tables.map((table) => table.name);
    expect(tableNames).toContain("telegramManifests");
    expect(upgraded.telegramManifests.schema.primKey.keyPath).toEqual([
      "accountId",
      "peerId",
      "messageId",
    ]);
    expect(await upgraded.telegramTracks.count()).toBe(1);
    expect(await upgraded.telegramTopics.count()).toBe(1);
    expect(await upgraded.telegramManifests.count()).toBe(0);
    upgraded.close();
  });
});
