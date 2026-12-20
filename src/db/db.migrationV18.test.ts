import { DB_NAME } from "./dbTestUtils";
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DriveDatabase } from "./db";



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
