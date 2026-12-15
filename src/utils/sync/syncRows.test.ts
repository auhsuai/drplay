// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../errorLog", () => ({ captureError: vi.fn() }));

import type { Track } from "../../types";
import { db } from "../../db/db";
import {
  TOMBSTONE_MAX_AGE_MS,
  parseCollectionsDoc,
  toSyncedTrack,
} from "./syncDocs";
import type { PlaylistDocRow } from "./syncDocs";
import {
  applyCollectionsMerge,
  applyWatchMerge,
  collectCollectionsDoc,
  collectWatchDoc,
  pruneLocalTombstones,
} from "./syncRows";

const EMAIL = "a@example.com";
const OTHER_EMAIL = "b@example.com";
const NOW_ISO = "2026-12-13T00:00:00.000Z";
const DAY_MS = 24 * 60 * 60 * 1000;

const TRACK: Track = {
  id: "t1",
  title: "Song One",
  artist: "Artist A",
  streamUrl: "/drive-stream/t1",
  size: 1234,
  parentId: "folder-1",
  parentName: "Music",
  queueItemId: "queue-1",
  restoreTime: 12,
  restoreDuration: 300,
  folderGroupId: "group-1",
  folderGroupName: "Group",
};

const TRACK2: Track = {
  id: "t2",
  title: "Song Two",
  artist: "Artist B",
  streamUrl: "/drive-stream/t2",
};

async function clearAll(): Promise<void> {
  await db.favorites.clear();
  await db.playlists.clear();
  await db.recentTracks.clear();
  await db.playCounts.clear();
  await db.folderVisits.clear();
  await db.pins.clear();
}

beforeEach(async () => {
  await clearAll();
  vi.clearAllMocks();
});

describe("collectCollectionsDoc", () => {
  it("drops coverImage and the session-only track fields", async () => {
    const cover = "data:image/jpeg;base64,AAAA";
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Mix",
      createdAt: 100,
      updatedAt: 200,
      coverImage: cover,
      pinned: true,
      tracks: [TRACK],
    });

    const doc = await collectCollectionsDoc(EMAIL, NOW_ISO);

    const row = doc.playlists[0];
    if (row === undefined) throw new Error("expected a playlist row");
    // 40 KB of data URL per cover (docs/sync-measurement.md §5) must never
    // travel in the document.
    expect(Object.keys(row)).not.toContain("coverImage");
    expect(JSON.stringify(doc)).not.toContain("base64");
    expect(row.name).toBe("Mix");
    expect(row.pinned).toBe(true);
    expect(row.updatedAt).toBe(200);

    const synced = row.tracks[0];
    if (synced === undefined) throw new Error("expected a synced track");
    // Allowlist only: queue/restore/group fields describe THIS machine.
    expect(synced).not.toHaveProperty("queueItemId");
    expect(synced).not.toHaveProperty("restoreTime");
    expect(synced).not.toHaveProperty("restoreDuration");
    expect(synced).not.toHaveProperty("folderGroupId");
    expect(synced).not.toHaveProperty("folderGroupName");
    expect(synced.parentId).toBe("folder-1");
    expect(synced.size).toBe(1234);
  });

  it("includes favorites with a stamped updatedAt and tombstone flag", async () => {
    await db.favorites.put({
      ...TRACK,
      userEmail: EMAIL,
      createdAt: 10,
      updatedAt: 20,
      deleted: true,
    });

    const doc = await collectCollectionsDoc(EMAIL, NOW_ISO);

    expect(doc.favorites).toHaveLength(1);
    expect(doc.favorites[0]?.updatedAt).toBe(20);
    expect(doc.favorites[0]?.deleted).toBe(true);
    // Favorites rows are flat Tracks, so the track is rebuilt field by field.
    expect(doc.favorites[0]?.track.id).toBe("t1");
    expect(doc.favorites[0]?.track).not.toHaveProperty("queueItemId");
  });

  it("includes only this account's pins with stamp fallbacks and tombstones", async () => {
    await db.pins.put({
      id: "pin1",
      userEmail: EMAIL,
      createdAt: 100,
      updatedAt: 200,
    });
    await db.pins.put({
      id: "pin2",
      userEmail: EMAIL,
      createdAt: 300,
      deleted: true,
    });
    await db.pins.put({
      id: "pin3",
      userEmail: EMAIL,
      createdAt: 400,
    });
    await db.pins.put({
      id: "pin1",
      userEmail: OTHER_EMAIL,
      createdAt: 500,
      updatedAt: 600,
    });

    const doc = await collectCollectionsDoc(EMAIL, NOW_ISO);

    expect(doc.pins).toHaveLength(3);
    expect(doc.pins.find((row) => row.id === "pin1")).toEqual({
      id: "pin1",
      updatedAt: 200,
      createdAt: 100,
    });
    expect(doc.pins.find((row) => row.id === "pin2")).toEqual({
      id: "pin2",
      updatedAt: 300,
      createdAt: 300,
      deleted: true,
    });
    expect(doc.pins.find((row) => row.id === "pin3")).toEqual({
      id: "pin3",
      updatedAt: 400,
      createdAt: 400,
    });

    // Round-trip: what collect writes parses back identically.
    const parsed = parseCollectionsDoc(JSON.parse(JSON.stringify(doc)));
    expect(parsed?.pins).toEqual(doc.pins);
  });

  it("keeps deleted absent for live pins and uses 0 when both stamps are missing", async () => {
    await db.pins.put({ id: "legacy", userEmail: EMAIL });

    const doc = await collectCollectionsDoc(EMAIL, NOW_ISO);

    const row = doc.pins.find((entry) => entry.id === "legacy");
    expect(row).toEqual({ id: "legacy", updatedAt: 0, createdAt: 0 });
    expect(row === undefined ? null : "deleted" in row).toBe(false);
  });
});

describe("applyCollectionsMerge", () => {
  it("keeps the LOCAL cover image when the remote row replaces the playlist", async () => {
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Local name",
      createdAt: 100,
      updatedAt: 100,
      coverImage: "data:image/jpeg;base64,KEEP",
      tracks: [],
    });
    const remoteRow: PlaylistDocRow = {
      id: "p1",
      updatedAt: 900,
      createdAt: 100,
      name: "Remote name",
      tracks: [toSyncedTrack(TRACK2)],
    };

    await applyCollectionsMerge(
      {
        doc: {
          v: 1,
          updatedAt: NOW_ISO,
          favorites: [],
          playlists: [],
          pins: [],
        },
        favoritesToWrite: [],
        favoritesToDelete: [],
        playlistsToWrite: [remoteRow],
        playlistsToDelete: [],
        pinsToWrite: [],
        pinsToDelete: [],
      },
      EMAIL,
    );

    const row = await db.playlists.get("p1");
    if (row === undefined) throw new Error("expected the playlist row");
    // The payload carries no cover: a blind put would ERASE this machine's art.
    expect(row.coverImage).toBe("data:image/jpeg;base64,KEEP");
    expect(row.name).toBe("Remote name");
    expect(row.tracks.map((t) => t.id)).toEqual(["t2"]);
    expect(row.updatedAt).toBe(900);
    expect(row.userEmail).toBe(EMAIL);
  });

  it("writes favorites flat and deletes idempotently", async () => {
    const merged = {
      doc: {
        v: 1 as const,
        updatedAt: NOW_ISO,
        favorites: [],
        playlists: [],
        pins: [],
      },
      favoritesToWrite: [
        {
          id: "t1",
          updatedAt: 50,
          createdAt: 40,
          track: toSyncedTrack(TRACK),
        },
      ],
      favoritesToDelete: [],
      playlistsToWrite: [],
      playlistsToDelete: [],
      pinsToWrite: [],
      pinsToDelete: [],
    };
    await applyCollectionsMerge(merged, EMAIL);

    const row = await db.favorites.get([EMAIL, "t1"]);
    if (row === undefined) throw new Error("expected the favorite row");
    expect(row.userEmail).toBe(EMAIL);
    expect(row.updatedAt).toBe(50);
    expect(row.createdAt).toBe(40);
    expect(row.title).toBe("Song One");
    expect(row).not.toHaveProperty("deleted");

    await applyCollectionsMerge(
      { ...merged, favoritesToWrite: [], favoritesToDelete: ["t1"] },
      EMAIL,
    );
    expect(await db.favorites.get([EMAIL, "t1"])).toBeUndefined();
    // Idempotent: a second delete must not throw or resurrect anything.
    await expect(
      applyCollectionsMerge(
        { ...merged, favoritesToWrite: [], favoritesToDelete: ["t1"] },
        EMAIL,
      ),
    ).resolves.toBeUndefined();
  });

  it("deletes playlists twice without throwing and never touches another account", async () => {
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Mine",
      createdAt: 1,
      tracks: [],
    });
    await db.playlists.put({
      id: "p2",
      userEmail: OTHER_EMAIL,
      name: "Theirs",
      createdAt: 1,
      tracks: [],
    });
    const merged = {
      doc: {
        v: 1 as const,
        updatedAt: NOW_ISO,
        favorites: [],
        playlists: [],
        pins: [],
      },
      favoritesToWrite: [],
      favoritesToDelete: [],
      playlistsToWrite: [],
      playlistsToDelete: ["p1", "p2"],
      pinsToWrite: [],
      pinsToDelete: [],
    };

    await applyCollectionsMerge(merged, EMAIL);

    expect(await db.playlists.get("p1")).toBeUndefined();
    // A delete instruction must never reach across accounts.
    expect((await db.playlists.get("p2"))?.userEmail).toBe(OTHER_EMAIL);

    await expect(applyCollectionsMerge(merged, EMAIL)).resolves.toBeUndefined();
  });

  it("writes pins under the requested account and deletes tombstones only for that account", async () => {
    await db.pins.put({
      id: "pin-other",
      userEmail: OTHER_EMAIL,
      createdAt: 1,
      updatedAt: 2,
    });
    await db.pins.put({
      id: "pin-del",
      userEmail: EMAIL,
      createdAt: 1,
      updatedAt: 2,
    });
    await db.pins.put({
      id: "pin-del",
      userEmail: OTHER_EMAIL,
      createdAt: 1,
      updatedAt: 2,
    });
    const merged = {
      doc: {
        v: 1 as const,
        updatedAt: NOW_ISO,
        favorites: [],
        playlists: [],
        pins: [],
      },
      favoritesToWrite: [],
      favoritesToDelete: [],
      playlistsToWrite: [],
      playlistsToDelete: [],
      pinsToWrite: [
        { id: "pin-new", updatedAt: 300, createdAt: 200 },
        { id: "pin-gone", updatedAt: 400, createdAt: 100, deleted: true },
      ],
      pinsToDelete: ["pin-del"],
    };

    await applyCollectionsMerge(merged, EMAIL);

    expect(await db.pins.get([EMAIL, "pin-new"])).toEqual({
      id: "pin-new",
      userEmail: EMAIL,
      createdAt: 200,
      updatedAt: 300,
    });
    expect(await db.pins.get([EMAIL, "pin-gone"])).toEqual({
      id: "pin-gone",
      userEmail: EMAIL,
      createdAt: 100,
      updatedAt: 400,
      deleted: true,
    });
    expect(await db.pins.get([EMAIL, "pin-del"])).toBeUndefined();
    // Another account's row with the same id is untouched.
    expect(await db.pins.get([OTHER_EMAIL, "pin-del"])).toBeDefined();
    expect(await db.pins.get([OTHER_EMAIL, "pin-other"])).toBeDefined();

    // Delete is idempotent.
    await expect(
      applyCollectionsMerge(
        { ...merged, pinsToWrite: [], pinsToDelete: ["pin-del"] },
        EMAIL,
      ),
    ).resolves.toBeUndefined();
  });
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
