/**
 * Pure merge/parse rules of the R2 sync documents.
 *
 * Every case here is a rule the feature would silently corrupt data by getting
 * wrong: which side wins a tie, whether a tombstone still travels, and which
 * fields a track may carry across the wire.
 */

import { describe, expect, it } from "vitest";
import type { Track } from "../../types";
import {
  TOMBSTONE_MAX_AGE_MS,
  emptyCollectionsDoc,
  emptySettingsDoc,
  emptyWatchDoc,
  mergeCollections,
  mergeSettings,
  mergeWatch,
  parseCollectionsDoc,
  parseSettingsDoc,
  parseSyncedTrack,
  parseWatchDoc,
  toSyncedTrack,
} from "./syncDocs";
import type {
  DocParseStats,
  FavoriteDocRow,
  FolderVisitDocRow,
  HistoryCollectionsDoc,
  HistoryWatchDoc,
  PlayCountDocRow,
  PlaylistDocRow,
  RecentTrackDocRow,
  SettingEntry,
  SettingsDoc,
  SyncedTrack,
} from "./syncDocs";

const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-02-01T00:00:00.000Z";
const NOW_ISO = "2026-03-01T00:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

/** Fails loudly instead of leaving a `null` to flow into an assertion. */
function must<T>(value: T | null): T {
  if (value === null) throw new Error("expected a parsed document");
  return value;
}

function syncedTrack(id: string, title?: string, size?: number): SyncedTrack {
  const base: SyncedTrack = {
    id,
    title: title ?? `Title ${id}`,
    artist: "Artist",
    streamUrl: `/drive-stream/${id}`,
  };
  return size === undefined ? base : { ...base, size };
}

function settingsDoc(settings: Record<string, SettingEntry>): SettingsDoc {
  return { v: 1, updatedAt: T1, settings };
}

function watchDoc(rows: {
  recentTracks?: RecentTrackDocRow[];
  playCounts?: PlayCountDocRow[];
  folderVisits?: FolderVisitDocRow[];
}): HistoryWatchDoc {
  return {
    v: 1,
    updatedAt: T1,
    recentTracks: rows.recentTracks ?? [],
    playCounts: rows.playCounts ?? [],
    folderVisits: rows.folderVisits ?? [],
  };
}

function collectionsDoc(rows: {
  favorites?: FavoriteDocRow[];
  playlists?: PlaylistDocRow[];
}): HistoryCollectionsDoc {
  return {
    v: 1,
    updatedAt: T1,
    favorites: rows.favorites ?? [],
    playlists: rows.playlists ?? [],
  };
}

function recentRow(
  id: string,
  watchUpdatedAt: number,
  title?: string,
): RecentTrackDocRow {
  return {
    id,
    watchUpdatedAt,
    createdAt: watchUpdatedAt,
    track: syncedTrack(id, title),
  };
}

function playCountRow(id: string, count: number): PlayCountDocRow {
  return { id, count, track: syncedTrack(id) };
}

function folderVisitRow(
  id: string,
  count: number,
  lastVisited: number,
): FolderVisitDocRow {
  return { id, name: `Folder ${id}`, count, lastVisited };
}

function favoriteRow(
  id: string,
  updatedAt: number,
  extra: { deleted?: boolean } = {},
): FavoriteDocRow {
  const row: FavoriteDocRow = {
    id,
    updatedAt,
    createdAt: 1,
    track: syncedTrack(id),
  };
  return extra.deleted === true ? { ...row, deleted: true } : row;
}

function playlistRow(
  id: string,
  updatedAt: number,
  extra: { name?: string; deleted?: boolean } = {},
): PlaylistDocRow {
  const row: PlaylistDocRow = {
    id,
    updatedAt,
    createdAt: 1,
    name: extra.name ?? `Playlist ${id}`,
    tracks: [],
  };
  return extra.deleted === true ? { ...row, deleted: true } : row;
}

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
});

describe("parseCollectionsDoc", () => {
  it("never copies a playlist coverImage into the row", () => {
    const doc = must(
      parseCollectionsDoc({
        v: 1,
        updatedAt: T1,
        favorites: [],
        playlists: [
          {
            id: "p1",
            updatedAt: 100,
            createdAt: 50,
            name: "Mix",
            tracks: [],
            coverImage: "data:image/jpeg;base64,AAAA",
          },
        ],
      }),
    );

    const row = doc.playlists[0];
    expect(row).toBeDefined();
    if (row === undefined) throw new Error("expected one playlist");
    expect("coverImage" in row).toBe(false);
    expect(row.name).toBe("Mix");
  });

  it("drops a bad favourite row and reports one aggregated warn", () => {
    const warns: string[] = [];
    const doc = must(
      parseCollectionsDoc(
        {
          v: 1,
          updatedAt: T1,
          favorites: [
            { id: "f1", updatedAt: 10, createdAt: 1, track: syncedTrack("f1") },
            {
              id: "f2",
              updatedAt: "soon",
              createdAt: 1,
              track: syncedTrack("f2"),
            },
            { id: "f3", updatedAt: 10, createdAt: 1, track: syncedTrack("f3") },
          ],
          playlists: [],
        },
        (message) => warns.push(message),
      ),
    );

    expect(doc.favorites.map((row) => row.id)).toEqual(["f1", "f3"]);
    expect(warns).toEqual([
      "remote-doc-rows-dropped (table=favorites, count=1)",
    ]);
  });
});

describe("parseWatchDoc", () => {
  it("rejects an unsupported document version instead of guessing", () => {
    const warns: string[] = [];
    const doc = parseWatchDoc(
      {
        v: 2,
        updatedAt: T1,
        recentTracks: [],
        playCounts: [],
        folderVisits: [],
      },
      (message) => warns.push(message),
    );

    expect(doc).toBeNull();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("remote-doc-version-unsupported: 2");
  });

  it("keeps the good rows and reports one aggregated warn per table", () => {
    const warns: string[] = [];
    const doc = must(
      parseWatchDoc(
        {
          v: 1,
          updatedAt: T1,
          recentTracks: [
            recentRow("a", 100),
            { id: "b", watchUpdatedAt: 5, createdAt: 5, track: null },
            recentRow("c", 300),
          ],
          playCounts: [],
          folderVisits: [],
        },
        (message) => warns.push(message),
      ),
    );

    expect(doc.recentTracks.map((row) => row.id)).toEqual(["a", "c"]);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toBe(
      "remote-doc-rows-dropped (table=recentTracks, count=1)",
    );
  });
});

describe("parse*Doc drop stats", () => {
  it("counts the rows each table dropped, per table", () => {
    const stats: DocParseStats = {};
    const doc = must(
      parseWatchDoc(
        {
          v: 1,
          updatedAt: T1,
          recentTracks: [
            recentRow("a", 100),
            { id: "b", watchUpdatedAt: 5, createdAt: 5, track: null },
            { id: "c", watchUpdatedAt: "soon", createdAt: 5 },
          ],
          playCounts: [{ id: "p1", count: -1, track: syncedTrack("p1") }],
          folderVisits: [folderVisitRow("v1", 2, 100)],
        },
        undefined,
        stats,
      ),
    );

    expect(doc.recentTracks.map((row) => row.id)).toEqual(["a"]);
    // `folderVisits` dropped nothing, so it is absent instead of a zero entry.
    expect(stats).toEqual({ recentTracks: 2, playCounts: 1 });
  });

  it("counts a dropped settings entry", () => {
    const stats: DocParseStats = {};
    const doc = must(
      parseSettingsDoc(
        {
          v: 1,
          updatedAt: T1,
          settings: {
            good: { value: "x", updatedAt: T1 },
            bad: { value: "y" },
          },
        },
        undefined,
        stats,
      ),
    );

    expect(Object.keys(doc.settings)).toEqual(["good"]);
    expect(stats).toEqual({ settings: 1 });
  });

  it("counts a dropped favourite and leaves the clean table out", () => {
    const stats: DocParseStats = {};
    must(
      parseCollectionsDoc(
        {
          v: 1,
          updatedAt: T1,
          favorites: [
            favoriteRow("f1", 10),
            { id: "f2", updatedAt: "soon", createdAt: 1 },
          ],
          playlists: [playlistRow("p1", 10)],
        },
        undefined,
        stats,
      ),
    );

    expect(stats).toEqual({ favorites: 1 });
  });

  it("records nothing when the whole document is unusable (fatal, not per-row)", () => {
    const stats: DocParseStats = {};

    expect(
      parseWatchDoc(
        {
          v: 1,
          updatedAt: T1,
          recentTracks: "not-an-array",
          playCounts: [],
          folderVisits: [],
        },
        undefined,
        stats,
      ),
    ).toBeNull();
    expect(stats).toEqual({});
  });

  it("still parses through the two-argument form (stats stays optional)", () => {
    const doc = must(
      parseWatchDoc({
        v: 1,
        updatedAt: T1,
        recentTracks: [
          recentRow("a", 100),
          { id: "b", watchUpdatedAt: 5, createdAt: 5, track: null },
        ],
        playCounts: [],
        folderVisits: [],
      }),
    );

    expect(doc.recentTracks.map((row) => row.id)).toEqual(["a"]);
  });
});

describe("toSyncedTrack", () => {
  it("strips every queue/session field from the payload", () => {
    const track: Track = {
      id: "t1",
      title: "Song",
      artist: "Artist",
      streamUrl: "/drive-stream/t1",
      size: 10,
      modifiedTime: T1,
      originalName: "song.mp3",
      parentId: "parent",
      parentName: "Album",
      queueItemId: "queue-1",
      restoreTime: 12,
      restoreDuration: 200,
      folderGroupId: "folder-1",
      folderGroupName: "Whole album",
    };

    const synced = toSyncedTrack(track);

    expect(synced).toEqual({
      id: "t1",
      title: "Song",
      artist: "Artist",
      streamUrl: "/drive-stream/t1",
      size: 10,
      modifiedTime: T1,
      originalName: "song.mp3",
      parentId: "parent",
      parentName: "Album",
    });
    for (const dropped of [
      "queueItemId",
      "restoreTime",
      "restoreDuration",
      "folderGroupId",
      "folderGroupName",
    ]) {
      expect(dropped in synced).toBe(false);
    }
  });

  it("round-trips through parseSyncedTrack and rejects a row without id", () => {
    const synced = toSyncedTrack({
      id: "t1",
      title: "Song",
      artist: "Artist",
      streamUrl: "/drive-stream/t1",
    });

    expect(parseSyncedTrack(synced)).toEqual(synced);
    expect(parseSyncedTrack({ ...synced, id: "" })).toBeNull();
    expect(parseSyncedTrack({ ...synced, streamUrl: 5 })).toBeNull();
    expect(parseSyncedTrack(null)).toBeNull();
  });
});
