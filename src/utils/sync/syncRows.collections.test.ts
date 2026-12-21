// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { parseCollectionsDoc, toSyncedTrack } from "./syncDocs";
import type { PlaylistDocRow } from "./syncDocs";
import { applyCollectionsMerge, collectCollectionsDoc } from "./syncRows";
import { EMAIL, OTHER_EMAIL, NOW_ISO, TRACK, TRACK2, clearAll } from "./syncRows.testUtils";

vi.mock("../errorLog", () => ({ captureError: vi.fn() }));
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
