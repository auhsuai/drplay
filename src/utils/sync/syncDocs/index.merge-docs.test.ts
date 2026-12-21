import { describe, expect, it } from "vitest";
import { TOMBSTONE_MAX_AGE_MS, emptyCollectionsDoc, emptySettingsDoc, emptyWatchDoc, mergeCollections, mergeSettings, mergeWatch } from "./index";
import { T1, T2, NOW_ISO, NOW_MS, settingsDoc, watchDoc, collectionsDoc, pinRow, recentRow, playCountRow, folderVisitRow, favoriteRow, playlistRow } from "./syncDocs.testUtils";

describe("empty builders", () => {
  it("stamp the shape version and the caller timestamp", () => {
    expect(emptySettingsDoc(NOW_ISO)).toEqual({
      v: 1,
      updatedAt: NOW_ISO,
      settings: {},
    });
    expect(emptyWatchDoc(NOW_ISO)).toEqual({
      v: 1,
      updatedAt: NOW_ISO,
      recentTracks: [],
      playCounts: [],
      folderVisits: [],
    });
    expect(emptyCollectionsDoc(NOW_ISO)).toEqual({
      v: 1,
      updatedAt: NOW_ISO,
      favorites: [],
      playlists: [],
      pins: [],
    });
  });
});

describe("mergeSettings", () => {
  it("takes the remote value when it is newer and applies it locally", () => {
    const local = settingsDoc({ theme: { value: "light", updatedAt: T1 } });
    const remote = settingsDoc({ theme: { value: "dark", updatedAt: T2 } });

    const merged = mergeSettings(local, remote, NOW_ISO);

    expect(merged.doc.v).toBe(1);
    expect(merged.doc.updatedAt).toBe(NOW_ISO);
    expect(merged.doc.settings["theme"]).toEqual({
      value: "dark",
      updatedAt: T2,
    });
    expect(merged.keysToApplyLocally).toEqual(["theme"]);
  });

  it("keeps the local value when it is newer and applies nothing", () => {
    const local = settingsDoc({ theme: { value: "dark", updatedAt: T2 } });
    const remote = settingsDoc({ theme: { value: "light", updatedAt: T1 } });

    const merged = mergeSettings(local, remote, NOW_ISO);

    expect(merged.doc.settings["theme"]).toEqual({
      value: "dark",
      updatedAt: T2,
    });
    expect(merged.keysToApplyLocally).toEqual([]);
  });

  it("lets remote win a tie so a converged pair never echoes back", () => {
    const local = settingsDoc({ theme: { value: "light", updatedAt: T1 } });
    const remote = settingsDoc({ theme: { value: "dark", updatedAt: T1 } });

    const merged = mergeSettings(local, remote, NOW_ISO);

    expect(merged.doc.settings["theme"]).toEqual({
      value: "dark",
      updatedAt: T1,
    });
    // The merged document is what the remote already holds, so the write is a
    // no-op for the other device; local still has to adopt the remote value.
    expect(merged.keysToApplyLocally).toEqual(["theme"]);
  });

  it("does not apply a tie whose values are already identical", () => {
    const local = settingsDoc({
      watchBar: { value: { audio: true }, updatedAt: T1 },
    });
    const remote = settingsDoc({
      watchBar: { value: { audio: true }, updatedAt: T1 },
    });

    const merged = mergeSettings(local, remote, NOW_ISO);

    expect(merged.keysToApplyLocally).toEqual([]);
    expect(merged.doc.settings["watchBar"]?.value).toEqual({ audio: true });
  });

  it("adopts remote-only keys and keeps local-only keys", () => {
    const local = settingsDoc({ theme: { value: "light", updatedAt: T1 } });
    const remote = settingsDoc({
      theme: { value: "light", updatedAt: T1 },
      language: { value: "vi", updatedAt: T2 },
    });

    const merged = mergeSettings(local, remote, NOW_ISO);

    expect(merged.doc.settings["theme"]?.value).toBe("light");
    expect(merged.keysToApplyLocally).toEqual(["language"]);
    expect(merged.doc.settings["language"]?.value).toBe("vi");
  });

  it("treats an unparsable updatedAt as the oldest possible stamp", () => {
    const local = settingsDoc({
      theme: { value: "light", updatedAt: "garbage" },
    });
    const remote = settingsDoc({ theme: { value: "dark", updatedAt: T1 } });

    const merged = mergeSettings(local, remote, NOW_ISO);

    expect(merged.doc.settings["theme"]?.value).toBe("dark");
    expect(merged.keysToApplyLocally).toEqual(["theme"]);
  });
});

describe("mergeWatch", () => {
  it("keeps the row with the newer watchUpdatedAt", () => {
    const local = watchDoc({ recentTracks: [recentRow("a", 100, "Local")] });
    const remote = watchDoc({ recentTracks: [recentRow("a", 200, "Remote")] });

    const merged = mergeWatch(local, remote, NOW_ISO);

    expect(merged.doc.recentTracks).toHaveLength(1);
    expect(merged.doc.recentTracks[0]?.track.title).toBe("Remote");
    expect(merged.recentTracksToWrite.map((row) => row.id)).toEqual(["a"]);
  });

  it("lets remote win a tie and writes it locally only when it differs", () => {
    const tiedDifferent = mergeWatch(
      watchDoc({ recentTracks: [recentRow("a", 200, "Local")] }),
      watchDoc({ recentTracks: [recentRow("a", 200, "Remote")] }),
      NOW_ISO,
    );
    expect(tiedDifferent.doc.recentTracks[0]?.track.title).toBe("Remote");
    expect(tiedDifferent.recentTracksToWrite.map((row) => row.id)).toEqual([
      "a",
    ]);

    const tiedSame = mergeWatch(
      watchDoc({ recentTracks: [recentRow("a", 200)] }),
      watchDoc({ recentTracks: [recentRow("a", 200)] }),
      NOW_ISO,
    );
    expect(tiedSame.recentTracksToWrite).toEqual([]);
  });

  it("takes the max play count and writes the remote track that owns it", () => {
    const remoteHigher = mergeWatch(
      watchDoc({ playCounts: [playCountRow("a", 5)] }),
      watchDoc({ playCounts: [playCountRow("a", 9)] }),
      NOW_ISO,
    );
    expect(remoteHigher.doc.playCounts[0]?.count).toBe(9);
    expect(remoteHigher.playCountsToWrite.map((row) => row.count)).toEqual([9]);

    const localHigher = mergeWatch(
      watchDoc({ playCounts: [playCountRow("a", 9)] }),
      watchDoc({ playCounts: [playCountRow("a", 5)] }),
      NOW_ISO,
    );
    expect(localHigher.doc.playCounts[0]?.count).toBe(9);
    expect(localHigher.playCountsToWrite).toEqual([]);
  });

  it("decides a folder visit by lastVisited and its count by max", () => {
    const remoteNewer = mergeWatch(
      watchDoc({ folderVisits: [folderVisitRow("f", 2, 100)] }),
      watchDoc({ folderVisits: [folderVisitRow("f", 5, 200)] }),
      NOW_ISO,
    );
    expect(remoteNewer.doc.folderVisits[0]).toEqual({
      id: "f",
      name: "Folder f",
      count: 5,
      lastVisited: 200,
    });
    expect(remoteNewer.folderVisitsToWrite).toHaveLength(1);

    const localNewer = mergeWatch(
      watchDoc({ folderVisits: [folderVisitRow("f", 2, 200)] }),
      watchDoc({ folderVisits: [folderVisitRow("f", 5, 100)] }),
      NOW_ISO,
    );
    expect(localNewer.doc.folderVisits[0]?.count).toBe(5);
    expect(localNewer.doc.folderVisits[0]?.lastVisited).toBe(200);
    expect(localNewer.folderVisitsToWrite).toEqual([]);
  });
});

describe("mergeCollections", () => {
  it("keeps a newer local playlist and writes a newer remote one", () => {
    const localWins = mergeCollections(
      collectionsDoc({ playlists: [playlistRow("p1", 200, { name: "Mine" })] }),
      collectionsDoc({
        playlists: [playlistRow("p1", 100, { name: "Theirs" })],
      }),
      NOW_MS,
      NOW_ISO,
    );
    expect(localWins.doc.playlists[0]?.name).toBe("Mine");
    expect(localWins.playlistsToWrite).toEqual([]);

    const remoteWins = mergeCollections(
      collectionsDoc({ playlists: [playlistRow("p1", 100, { name: "Mine" })] }),
      collectionsDoc({
        playlists: [playlistRow("p1", 200, { name: "Theirs" })],
      }),
      NOW_MS,
      NOW_ISO,
    );
    expect(remoteWins.doc.playlists[0]?.name).toBe("Theirs");
    expect(remoteWins.playlistsToWrite.map((row) => row.id)).toEqual(["p1"]);
  });

  it("propagates a remote tombstone and keeps a newer local one", () => {
    const remoteDeleted = mergeCollections(
      collectionsDoc({
        playlists: [playlistRow("p1", NOW_MS - 2000)],
      }),
      collectionsDoc({
        playlists: [playlistRow("p1", NOW_MS - 1000, { deleted: true })],
      }),
      NOW_MS,
      NOW_ISO,
    );
    expect(remoteDeleted.doc.playlists[0]?.deleted).toBe(true);
    expect(remoteDeleted.playlistsToDelete).toEqual(["p1"]);

    const localDeleted = mergeCollections(
      collectionsDoc({
        playlists: [playlistRow("p1", NOW_MS - 1000, { deleted: true })],
      }),
      collectionsDoc({
        playlists: [playlistRow("p1", NOW_MS - 2000)],
      }),
      NOW_MS,
      NOW_ISO,
    );
    expect(localDeleted.doc.playlists[0]?.deleted).toBe(true);
    expect(localDeleted.playlistsToDelete).toEqual([]);
  });

  it("prunes an expired tombstone the remote already carries", () => {
    const old = NOW_MS - TOMBSTONE_MAX_AGE_MS - 24 * 60 * 60 * 1000;

    const merged = mergeCollections(
      collectionsDoc({
        favorites: [favoriteRow("f1", old, { deleted: true })],
      }),
      collectionsDoc({
        favorites: [favoriteRow("f1", old - 1000, { deleted: true })],
      }),
      NOW_MS,
      NOW_ISO,
    );

    expect(merged.doc.favorites).toEqual([]);
  });

  it("keeps an expired tombstone the remote has never seen", () => {
    const old = NOW_MS - TOMBSTONE_MAX_AGE_MS - 24 * 60 * 60 * 1000;

    const merged = mergeCollections(
      collectionsDoc({
        favorites: [favoriteRow("f1", old, { deleted: true })],
      }),
      collectionsDoc({}),
      NOW_MS,
      NOW_ISO,
    );

    expect(merged.doc.favorites).toHaveLength(1);
    expect(merged.doc.favorites[0]?.deleted).toBe(true);
  });

  it("never prunes a tombstone stamped in the future", () => {
    const future = NOW_MS + 24 * 60 * 60 * 1000;

    const merged = mergeCollections(
      collectionsDoc({
        favorites: [favoriteRow("f1", future, { deleted: true })],
      }),
      collectionsDoc({
        favorites: [
          favoriteRow("f1", NOW_MS - TOMBSTONE_MAX_AGE_MS * 2, {
            deleted: true,
          }),
        ],
      }),
      NOW_MS,
      NOW_ISO,
    );

    expect(merged.doc.favorites).toHaveLength(1);
  });

  it("merges pins by LWW, tie to remote and no write when identical", () => {
    const localWins = mergeCollections(
      collectionsDoc({ pins: [pinRow("pin1", 200)] }),
      collectionsDoc({ pins: [pinRow("pin1", 100)] }),
      NOW_MS,
      NOW_ISO,
    );
    expect(localWins.doc.pins).toEqual([pinRow("pin1", 200)]);
    expect(localWins.pinsToWrite).toEqual([]);
    expect(localWins.pinsToDelete).toEqual([]);

    const remoteWins = mergeCollections(
      collectionsDoc({ pins: [pinRow("pin1", 100)] }),
      collectionsDoc({ pins: [pinRow("pin1", 200)] }),
      NOW_MS,
      NOW_ISO,
    );
    expect(remoteWins.doc.pins).toEqual([pinRow("pin1", 200)]);
    expect(remoteWins.pinsToWrite).toEqual([pinRow("pin1", 200)]);

    // Tie: remote wins, but only when it differs from local.
    const tiedDifferent = mergeCollections(
      collectionsDoc({ pins: [pinRow("pin1", 200, { deleted: true })] }),
      collectionsDoc({ pins: [pinRow("pin1", 200)] }),
      NOW_MS,
      NOW_ISO,
    );
    expect(tiedDifferent.doc.pins).toEqual([pinRow("pin1", 200)]);
    expect(tiedDifferent.pinsToWrite).toEqual([pinRow("pin1", 200)]);

    const tiedSame = mergeCollections(
      collectionsDoc({ pins: [pinRow("pin1", 200)] }),
      collectionsDoc({ pins: [pinRow("pin1", 200)] }),
      NOW_MS,
      NOW_ISO,
    );
    expect(tiedSame.doc.pins).toEqual([pinRow("pin1", 200)]);
    expect(tiedSame.pinsToWrite).toEqual([]);
  });

  it("propagates a pin tombstone and keeps a newer local one", () => {
    const remoteDeleted = mergeCollections(
      collectionsDoc({ pins: [pinRow("pin1", NOW_MS - 2000)] }),
      collectionsDoc({
        pins: [pinRow("pin1", NOW_MS - 1000, { deleted: true })],
      }),
      NOW_MS,
      NOW_ISO,
    );
    expect(remoteDeleted.doc.pins[0]?.deleted).toBe(true);
    expect(remoteDeleted.pinsToDelete).toEqual(["pin1"]);
    expect(remoteDeleted.pinsToWrite).toEqual([]);

    const localDeleted = mergeCollections(
      collectionsDoc({
        pins: [pinRow("pin1", NOW_MS - 1000, { deleted: true })],
      }),
      collectionsDoc({ pins: [pinRow("pin1", NOW_MS - 2000)] }),
      NOW_MS,
      NOW_ISO,
    );
    expect(localDeleted.doc.pins[0]?.deleted).toBe(true);
    expect(localDeleted.pinsToDelete).toEqual([]);
  });

  it("prunes an expired pin tombstone only when both sides carry it", () => {
    const old = NOW_MS - TOMBSTONE_MAX_AGE_MS - 24 * 60 * 60 * 1000;

    const merged = mergeCollections(
      collectionsDoc({ pins: [pinRow("pin1", old, { deleted: true })] }),
      collectionsDoc({
        pins: [pinRow("pin1", old - 1000, { deleted: true })],
      }),
      NOW_MS,
      NOW_ISO,
    );
    expect(merged.doc.pins).toEqual([]);

    const unseen = mergeCollections(
      collectionsDoc({ pins: [pinRow("pin1", old, { deleted: true })] }),
      collectionsDoc({}),
      NOW_MS,
      NOW_ISO,
    );
    expect(unseen.doc.pins).toHaveLength(1);
    expect(unseen.pinsToDelete).toEqual([]);

    const future = NOW_MS + 24 * 60 * 60 * 1000;
    const futureMerged = mergeCollections(
      collectionsDoc({ pins: [pinRow("pin1", future, { deleted: true })] }),
      collectionsDoc({
        pins: [
          pinRow("pin1", NOW_MS - TOMBSTONE_MAX_AGE_MS * 2, {
            deleted: true,
          }),
        ],
      }),
      NOW_MS,
      NOW_ISO,
    );
    expect(futureMerged.doc.pins).toHaveLength(1);
  });
});
