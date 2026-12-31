// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DB_NAME } from "./dbTestUtils";
import { DriveDatabase } from "./db";

class LegacyV25Database extends Dexie {
  constructor() {
    super(DB_NAME);
    this.version(25).stores({
      stpShows: "[accountId+slug], accountId",
      stpEpisodes: "[accountId+showSlug+ep], [accountId+showSlug], accountId",
      stpSync: "[accountId+scope], accountId",
      sportsFixtures: "[accountId+id], accountId, kickoff",
      sportsSync: "[accountId+scope], accountId",
    });
  }
}

const ACCOUNT = "me@example.com";
const SHOW_ID = "vs3_1234567890abcdef12345678";

beforeEach(async () => {
  await Dexie.delete(DB_NAME);
});

afterEach(async () => {
  await Dexie.delete(DB_NAME);
});

describe("schema v26 source3 stores", () => {
  it("migrates v25 to v26 by adding source3 stores without touching old rows", async () => {
    const legacy = new LegacyV25Database();
    await legacy.open();
    await legacy.table("stpShows").put({
      accountId: ACCOUNT,
      slug: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
      title: "Old STP",
      updatedAt: 1,
    });
    legacy.close();

    const upgraded = new DriveDatabase();
    await upgraded.open();
    const tableNames = upgraded.tables.map((table) => table.name);
    expect(tableNames).toContain("source3Shows");
    expect(tableNames).toContain("source3Servers");
    expect(tableNames).toContain("source3Episodes");
    expect(tableNames).toContain("source3Sync");
    expect(upgraded.source3Shows.schema.primKey.keyPath).toEqual([
      "accountId",
      "slug",
    ]);
    expect(upgraded.source3Servers.schema.primKey.keyPath).toEqual([
      "accountId",
      "showSlug",
      "serverKey",
    ]);
    expect(upgraded.source3Episodes.schema.primKey.keyPath).toEqual([
      "accountId",
      "showSlug",
      "serverKey",
      "epKey",
    ]);
    expect(await upgraded.source3Shows.count()).toBe(0);
    expect(await upgraded.source3Servers.count()).toBe(0);
    expect(await upgraded.source3Episodes.count()).toBe(0);
    expect(await upgraded.stpShows.get([ACCOUNT, "vs2_aaaaaaaaaaaaaaaaaaaaaaaa"])).toMatchObject({
      title: "Old STP",
    });

    await upgraded.source3Shows.put({
      accountId: ACCOUNT,
      slug: SHOW_ID,
      title: "Dragon Ball",
      updatedAt: 1,
    });
    expect(await upgraded.source3Shows.get([ACCOUNT, SHOW_ID])).toMatchObject({
      title: "Dragon Ball",
    });
    upgraded.close();
  });
});
