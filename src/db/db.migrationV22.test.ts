import { DB_NAME } from "./dbTestUtils";
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DriveDatabase } from "./db";
import type { SportsFixtureRow } from "./types";

const V21_STORES = {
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
  stpShows: "[accountId+slug], accountId",
  stpEpisodes: "[accountId+showSlug+ep], [accountId+showSlug], accountId",
  stpSync: "[accountId+scope], accountId",
};

class LegacyV21Database extends Dexie {
  constructor() {
    super(DB_NAME);
    this.version(21).stores(V21_STORES);
  }
}

describe("schema v22 migration (Sports fixtures cache)", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("adds sports tables without losing v21 data and starts them empty", async () => {
    const legacy = new LegacyV21Database();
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
    await legacy.table("stpShows").put({
      accountId: "me@example.com",
      slug: "show-a",
      title: "Show A",
      updatedAt: 1,
    });
    await legacy.table("stpEpisodes").put({
      accountId: "me@example.com",
      showSlug: "show-a",
      ep: "1",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
      updatedAt: 1,
    });
    await legacy.table("stpSync").put({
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
    expect(tableNames).toContain("sportsFixtures");
    expect(tableNames).toContain("sportsSync");
    expect(upgraded.sportsFixtures.schema.primKey.keyPath).toEqual([
      "accountId",
      "id",
    ]);
    expect(upgraded.sportsSync.schema.primKey.keyPath).toEqual([
      "accountId",
      "scope",
    ]);
    const fixtureIndexes = upgraded.sportsFixtures.schema.indexes.map(
      (index) => index.keyPath,
    );
    expect(fixtureIndexes).toContain("accountId");
    expect(fixtureIndexes).toContain("kickoff");
    const syncIndexes = upgraded.sportsSync.schema.indexes.map(
      (index) => index.keyPath,
    );
    expect(syncIndexes).toContain("accountId");

    expect(await upgraded.filesV2.count()).toBe(1);
    expect(await upgraded.hhpandaShows.count()).toBe(1);
    expect(await upgraded.stpShows.count()).toBe(1);
    expect(await upgraded.stpEpisodes.count()).toBe(1);
    expect(await upgraded.stpSync.count()).toBe(1);
    expect(await upgraded.kv.get("k")).toEqual({ key: "k", value: "v" });
    expect(await upgraded.sportsFixtures.count()).toBe(0);
    expect(await upgraded.sportsSync.count()).toBe(0);

    const row: SportsFixtureRow = {
      accountId: "me@example.com",
      id: "abc123",
      kickoff: 1_800_000_000_000,
      leagueKey: "epl",
      leagueName: "Premier League",
      countryCode: "gb-eng",
      competitionType: "league",
      homeTeam: "Home",
      awayTeam: "Away",
      title: "Home vs Away",
      kickoffUtc: "2027-01-15T12:00:00Z",
      status: "upcoming",
      sources: ["espn"],
      updatedAt: 1,
    };
    await upgraded.sportsFixtures.put(row);
    await upgraded.sportsSync.put({
      accountId: "me@example.com",
      scope: "fixtures",
      lastSyncedAt: 5,
      cursor: null,
      updatedAt: 5,
    });
    expect(await upgraded.sportsFixtures.get(["me@example.com", "abc123"])).toEqual(
      row,
    );
    expect(
      await upgraded.sportsFixtures
        .where("accountId")
        .equals("me@example.com")
        .count(),
    ).toBe(1);
    expect(
      await upgraded.sportsFixtures
        .where("kickoff")
        .equals(1_800_000_000_000)
        .count(),
    ).toBe(1);
    upgraded.close();
  });
});
