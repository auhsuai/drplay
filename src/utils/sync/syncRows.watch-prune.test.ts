// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { TOMBSTONE_MAX_AGE_MS, toSyncedTrack } from "./syncDocs";
import { applyWatchMerge, collectWatchDoc, pruneLocalTombstones } from "./syncRows";
import { EMAIL, OTHER_EMAIL, NOW_ISO, DAY_MS, TRACK, TRACK2, clearAll } from "./syncRows.testUtils";

vi.mock("../errorLog", () => ({ captureError: vi.fn() }));
beforeEach(async () => {
  await clearAll();
  vi.clearAllMocks();
});

describe("watch history", () => {
  it("collects recentTracks/playCounts/folderVisits with the watch stamp", async () => {
    await db.recentTracks.put({
      id: "t1",
      track: TRACK,
      userEmail: EMAIL,
      createdAt: 500,
      watchUpdatedAt: 600,
      watchPosition: 42,
      watchDuration: 300,
    });
    await db.recentTracks.put({
      id: "t9",
      track: TRACK2,
      userEmail: OTHER_EMAIL,
      createdAt: 500,
      watchUpdatedAt: 600,
    });
    await db.playCounts.put({
      id: "t1",
      track: TRACK,
      count: 7,
      userEmail: EMAIL,
    });
    await db.folderVisits.put({
      id: "f1",
      name: "Music",
      count: 3,
      lastVisited: 1234,
      userEmail: EMAIL,
    });

    const doc = await collectWatchDoc(EMAIL, NOW_ISO);

    expect(doc.recentTracks).toHaveLength(1);
    expect(doc.recentTracks[0]?.watchUpdatedAt).toBe(600);
    expect(doc.recentTracks[0]?.watchPosition).toBe(42);
    expect(doc.recentTracks[0]?.track).not.toHaveProperty("queueItemId");
    expect(doc.playCounts).toEqual([
      { id: "t1", count: 7, track: toSyncedTrack(TRACK) },
    ]);
    expect(doc.folderVisits).toEqual([
      { id: "f1", name: "Music", count: 3, lastVisited: 1234 },
    ]);
  });

  it("falls back to createdAt when a legacy row has no watch stamp", async () => {
    await db.recentTracks.put({
      id: "t1",
      track: TRACK,
      userEmail: EMAIL,
      createdAt: 500,
    });

    const doc = await collectWatchDoc(EMAIL, NOW_ISO);

    expect(doc.recentTracks[0]?.watchUpdatedAt).toBe(500);
  });

  it("writes merged rows under the requested email and leaves other accounts alone", async () => {
    await db.recentTracks.put({
      id: "t2",
      track: TRACK2,
      userEmail: OTHER_EMAIL,
      createdAt: 1,
      watchPosition: 9,
      watchDuration: 100,
    });

    await applyWatchMerge(
      {
        doc: {
          v: 1,
          updatedAt: NOW_ISO,
          recentTracks: [],
          playCounts: [],
          folderVisits: [],
        },
        recentTracksToWrite: [
          {
            id: "t1",
            watchUpdatedAt: 777,
            createdAt: 111,
            watchPosition: 42,
            watchDuration: 300,
            track: toSyncedTrack(TRACK),
          },
        ],
        playCountsToWrite: [
          { id: "t1", count: 5, track: toSyncedTrack(TRACK) },
        ],
        folderVisitsToWrite: [
          { id: "f1", name: "Music", count: 2, lastVisited: 999 },
        ],
      },
      EMAIL,
    );

    const row = await db.recentTracks.get([EMAIL, "t1"]);
    if (row === undefined) throw new Error("expected the watch row");
    expect(row.userEmail).toBe(EMAIL);
    expect(row.watchUpdatedAt).toBe(777);
    expect(row.watchPosition).toBe(42);
    expect(row.watchDuration).toBe(300);
    expect(row.createdAt).toBe(111);
    expect(row.track.title).toBe("Song One");
    expect(row.track).not.toHaveProperty("queueItemId");

    expect((await db.playCounts.get([EMAIL, "t1"]))?.count).toBe(5);
    expect((await db.folderVisits.get([EMAIL, "f1"]))?.lastVisited).toBe(999);
    // Another account's row must be untouched by a merge for EMAIL.
    expect(
      (await db.recentTracks.get([OTHER_EMAIL, "t2"]))?.watchPosition,
    ).toBe(9);
  });
});

describe("pruneLocalTombstones", () => {
  const now = Date.parse(NOW_ISO);

  async function seedTombstones(): Promise<void> {
    const base = { title: "t", artist: "a", streamUrl: "s" };
    // Expired (31 days) → must go.
    await db.favorites.put({
      ...base,
      id: "old-fav",
      userEmail: EMAIL,
      createdAt: 1,
      updatedAt: now - 31 * DAY_MS,
      deleted: true,
    });
    // Fresh (1 day) → must stay.
    await db.favorites.put({
      ...base,
      id: "fresh-fav",
      userEmail: EMAIL,
      createdAt: 1,
      updatedAt: now - DAY_MS,
      deleted: true,
    });
    // Future stamp (clock skew) → must stay (age < 0 is never "old").
    await db.favorites.put({
      ...base,
      id: "future-fav",
      userEmail: EMAIL,
      createdAt: 1,
      updatedAt: now + DAY_MS,
      deleted: true,
    });
    // Live row, ancient stamp → must stay.
    await db.favorites.put({
      ...base,
      id: "live-fav",
      userEmail: EMAIL,
      createdAt: 1,
      updatedAt: now - 400 * DAY_MS,
    });
    // Another account's expired tombstone → must stay.
    await db.favorites.put({
      ...base,
      id: "other-fav",
      userEmail: OTHER_EMAIL,
      createdAt: 1,
      updatedAt: now - 31 * DAY_MS,
      deleted: true,
    });

    await db.playlists.put({
      id: "old-pl",
      userEmail: EMAIL,
      name: "Old",
      createdAt: 1,
      updatedAt: now - 31 * DAY_MS,
      tracks: [],
      deleted: true,
    });
    await db.playlists.put({
      id: "fresh-pl",
      userEmail: EMAIL,
      name: "Fresh",
      createdAt: 1,
      updatedAt: now - DAY_MS,
      tracks: [],
      deleted: true,
    });
    await db.playlists.put({
      id: "live-pl",
      userEmail: EMAIL,
      name: "Live",
      createdAt: 1,
      updatedAt: now - 400 * DAY_MS,
      tracks: [],
    });

    await db.pins.put({
      id: "old-pin",
      userEmail: EMAIL,
      createdAt: 1,
      updatedAt: now - 31 * DAY_MS,
      deleted: true,
    });
    await db.pins.put({
      id: "fresh-pin",
      userEmail: EMAIL,
      createdAt: 1,
      updatedAt: now - DAY_MS,
      deleted: true,
    });
    await db.pins.put({
      id: "future-pin",
      userEmail: EMAIL,
      createdAt: 1,
      updatedAt: now + DAY_MS,
      deleted: true,
    });
    await db.pins.put({
      id: "live-pin",
      userEmail: EMAIL,
      createdAt: 1,
      updatedAt: now - 400 * DAY_MS,
    });
    await db.pins.put({
      id: "other-pin",
      userEmail: OTHER_EMAIL,
      createdAt: 1,
      updatedAt: now - 31 * DAY_MS,
      deleted: true,
    });
  }

  it("deletes only tombstones older than TOMBSTONE_MAX_AGE_MS", async () => {
    expect(TOMBSTONE_MAX_AGE_MS).toBe(30 * DAY_MS);
    await seedTombstones();

    await pruneLocalTombstones(EMAIL, now);

    expect(await db.favorites.get([EMAIL, "old-fav"])).toBeUndefined();
    expect(await db.favorites.get([EMAIL, "fresh-fav"])).toBeDefined();
    expect(await db.favorites.get([EMAIL, "future-fav"])).toBeDefined();
    expect(await db.favorites.get([EMAIL, "live-fav"])).toBeDefined();
    expect(await db.favorites.get([OTHER_EMAIL, "other-fav"])).toBeDefined();

    expect(await db.playlists.get("old-pl")).toBeUndefined();
    expect(await db.playlists.get("fresh-pl")).toBeDefined();
    expect(await db.playlists.get("live-pl")).toBeDefined();

    expect(await db.pins.get([EMAIL, "old-pin"])).toBeUndefined();
    expect(await db.pins.get([EMAIL, "fresh-pin"])).toBeDefined();
    expect(await db.pins.get([EMAIL, "future-pin"])).toBeDefined();
    expect(await db.pins.get([EMAIL, "live-pin"])).toBeDefined();
    expect(await db.pins.get([OTHER_EMAIL, "other-pin"])).toBeDefined();
  });

  it("a tombstone exactly at the age limit survives (strict > comparison)", async () => {
    await db.favorites.put({
      id: "edge-fav",
      title: "t",
      artist: "a",
      streamUrl: "s",
      userEmail: EMAIL,
      createdAt: 1,
      updatedAt: now - TOMBSTONE_MAX_AGE_MS,
      deleted: true,
    });
    await db.pins.put({
      id: "edge-pin",
      userEmail: EMAIL,
      createdAt: 1,
      updatedAt: now - TOMBSTONE_MAX_AGE_MS,
      deleted: true,
    });

    await pruneLocalTombstones(EMAIL, now);

    expect(await db.favorites.get([EMAIL, "edge-fav"])).toBeDefined();
    expect(await db.pins.get([EMAIL, "edge-pin"])).toBeDefined();
  });
});
