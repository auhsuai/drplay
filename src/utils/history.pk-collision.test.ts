// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { db } from "../db/db";
import type { FolderVisitEntry } from "./history";
import { recordPlay, getRecentlyPlayed, getHeavyRotation, recordFolderVisit, getMostVisitedFolders } from "./history";
import { addFavorite, getFavorites, isFavorite, removeFavorite } from "./favorites";
import { TRACK, TRACK2, setUser } from "./testUtils";

describe("PK collision cross-user (regression)", () => {
  beforeEach(async () => {
    await db.recentTracks.clear();
    await db.playCounts.clear();
    await db.folderVisits.clear();
    await db.favorites.clear();
  });

  it("recentTracks: user B playing the same track does not erase user A history", async () => {
    setUser("a@x.com");
    await recordPlay(TRACK); // A plays t1
    setUser("b@x.com");
    await recordPlay(TRACK); // B plays the SAME track t1

    setUser("a@x.com");
    const aRecents = await getRecentlyPlayed();
    expect(aRecents.map((t) => t.id)).toEqual(["t1"]);

    const aRows = await db.recentTracks
      .where("userEmail")
      .equals("a@x.com")
      .toArray();
    const bRows = await db.recentTracks
      .where("userEmail")
      .equals("b@x.com")
      .toArray();
    expect(aRows).toHaveLength(1);
    expect(bRows).toHaveLength(1);
    expect(await db.recentTracks.count()).toBe(2);
  });

  it("playCounts: play counts of the same track stay independent per user (no merging)", async () => {
    setUser("a@x.com");
    for (let i = 0; i < 3; i++) await recordPlay(TRACK); // A plays t1 3 times
    setUser("b@x.com");
    for (let i = 0; i < 2; i++) await recordPlay(TRACK); // B plays t1 2 times

    const aRow = await db.playCounts
      .where("userEmail")
      .equals("a@x.com")
      .and((r) => r.id === "t1")
      .first();
    const bRow = await db.playCounts
      .where("userEmail")
      .equals("b@x.com")
      .and((r) => r.id === "t1")
      .first();
    expect(aRow?.count).toBe(3);
    expect(bRow?.count).toBe(2);
    expect(await db.playCounts.count()).toBe(2);

    setUser("a@x.com");
    const aHeavy = await getHeavyRotation();
    expect(aHeavy.map((t) => t.id)).toEqual(["t1"]);
    setUser("b@x.com");
    const bHeavy = await getHeavyRotation();
    expect(bHeavy.map((t) => t.id)).toEqual(["t1"]);
  });

  it("favorites: two users can favorite the same track independently (2 rows)", async () => {
    setUser("a@x.com");
    await addFavorite(TRACK);
    setUser("b@x.com");
    await addFavorite(TRACK);

    expect(await db.favorites.count()).toBe(2);
    const aRows = await db.favorites
      .where("userEmail")
      .equals("a@x.com")
      .toArray();
    const bRows = await db.favorites
      .where("userEmail")
      .equals("b@x.com")
      .toArray();
    expect(aRows).toHaveLength(1);
    expect(bRows).toHaveLength(1);

    setUser("a@x.com");
    expect(await isFavorite("t1")).toBe(true);
    expect((await getFavorites()).map((t) => t.id)).toEqual(["t1"]);
    setUser("b@x.com");
    expect(await isFavorite("t1")).toBe(true);
    expect((await getFavorites()).map((t) => t.id)).toEqual(["t1"]);
  });

  it("favorites: user B removing their favorite must not delete user A favorite", async () => {
    setUser("a@x.com");
    await addFavorite(TRACK);
    setUser("b@x.com");
    await addFavorite(TRACK);

    setUser("b@x.com");
    await removeFavorite("t1");

    expect(await db.favorites.count()).toBe(1);
    setUser("a@x.com");
    expect(await isFavorite("t1")).toBe(true);
    expect((await getFavorites()).map((t) => t.id)).toEqual(["t1"]);
    setUser("b@x.com");
    expect(await isFavorite("t1")).toBe(false);
  });

  it("folderVisits: visit counts of the same folder stay independent per user", async () => {
    setUser("a@x.com");
    for (let i = 0; i < 3; i++) await recordFolderVisit("f1", "Folder One");
    setUser("b@x.com");
    for (let i = 0; i < 2; i++) await recordFolderVisit("f1", "Folder One");

    const aRow = await db.folderVisits
      .where("userEmail")
      .equals("a@x.com")
      .and((r) => r.id === "f1")
      .first();
    const bRow = await db.folderVisits
      .where("userEmail")
      .equals("b@x.com")
      .and((r) => r.id === "f1")
      .first();
    expect(aRow?.count).toBe(3);
    expect(bRow?.count).toBe(2);
    expect(await db.folderVisits.count()).toBe(2);

    setUser("a@x.com");
    expect(
      (await getMostVisitedFolders()).find(
        (v: FolderVisitEntry) => v.id === "f1",
      )?.count,
    ).toBe(3);
    setUser("b@x.com");
    expect(
      (await getMostVisitedFolders()).find(
        (v: FolderVisitEntry) => v.id === "f1",
      )?.count,
    ).toBe(2);
  });

  it("variant: 3 users playing the same track keep 3 independent play-count rows", async () => {
    for (const user of ["a@x.com", "b@x.com", "c@x.com"]) {
      setUser(user);
      await recordPlay(TRACK);
    }
    setUser("a@x.com");
    await recordPlay(TRACK); // bump A's count to 2

    expect(await db.playCounts.count()).toBe(3);
    expect(
      (await db.playCounts.where("userEmail").equals("a@x.com").first())?.count,
    ).toBe(2);
    expect(
      (await db.playCounts.where("userEmail").equals("b@x.com").first())?.count,
    ).toBe(1);
    expect(
      (await db.playCounts.where("userEmail").equals("c@x.com").first())?.count,
    ).toBe(1);
    expect(
      (await db.recentTracks.where("userEmail").equals("a@x.com").toArray())
        .length,
    ).toBe(1);
  });

  it("variant: the same user playing 2 different tracks keeps both rows", async () => {
    setUser("a@x.com");
    await recordPlay(TRACK);
    await recordPlay(TRACK2);

    const rows = await db.recentTracks
      .where("userEmail")
      .equals("a@x.com")
      .toArray();
    expect(rows.map((r) => r.id).sort()).toEqual(["t1", "t2"]);
    expect(await db.recentTracks.count()).toBe(2);
    expect((await getRecentlyPlayed()).map((t) => t.id)).toEqual(["t2", "t1"]);
  });
});
