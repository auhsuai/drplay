/**
 * Characterization guards for the branches of `syncDocs.ts` that the planned
 * split moves between modules (types / parse / merge). These tests only go
 * through the public exports so they stay valid after the file becomes a
 * directory entry.
 */

import { describe, expect, it } from "vitest";
import {
  mergeCollections,
  mergeSettings,
  mergeWatch,
  parseCollectionsDoc,
  parseSettingsDoc,
  parseSyncedTrack,
  parseWatchDoc,
} from "./syncDocs";
import type {
  FavoriteDocRow,
  HistoryCollectionsDoc,
  HistoryWatchDoc,
  PlaylistDocRow,
  PinDocRow,
  RecentTrackDocRow,
  SettingsDoc,
  SyncedTrack,
} from "./syncDocs";

const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-02-01T00:00:00.000Z";
const NOW_ISO = "2026-03-01T00:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function track(id = "t1", extra: Partial<SyncedTrack> = {}): SyncedTrack {
  return {
    id,
    title: `Title ${id}`,
    artist: "Artist",
    streamUrl: `/stream/${id}`,
    ...extra,
  };
}

function rawTrack(extra: Record<string, unknown> = {}) {
  return {
    id: "t1",
    title: "Song",
    artist: "Artist",
    streamUrl: "/stream/t1",
    ...extra,
  };
}

function settingsDoc(settings: SettingsDoc["settings"]): SettingsDoc {
  return { v: 1, updatedAt: T1, settings };
}

function watchDoc(
  rows: Partial<
    Pick<HistoryWatchDoc, "recentTracks" | "playCounts" | "folderVisits">
  > = {},
): HistoryWatchDoc {
  return {
    v: 1,
    updatedAt: T1,
    recentTracks: rows.recentTracks ?? [],
    playCounts: rows.playCounts ?? [],
    folderVisits: rows.folderVisits ?? [],
  };
}

function collectionsDoc(
  rows: Partial<
    Pick<HistoryCollectionsDoc, "favorites" | "playlists" | "pins">
  > = {},
): HistoryCollectionsDoc {
  return {
    v: 1,
    updatedAt: T1,
    favorites: rows.favorites ?? [],
    playlists: rows.playlists ?? [],
    pins: rows.pins ?? [],
  };
}

function favorite(
  id: string,
  updatedAt: number,
  extra: Partial<FavoriteDocRow> = {},
): FavoriteDocRow {
  return { id, updatedAt, createdAt: 1, track: track(id), ...extra };
}

function playlist(
  id: string,
  updatedAt: number,
  extra: Partial<PlaylistDocRow> = {},
): PlaylistDocRow {
  return {
    id,
    updatedAt,
    createdAt: 1,
    name: `Playlist ${id}`,
    tracks: [],
    ...extra,
  };
}

function recentRow(
  id: string,
  watchUpdatedAt: number,
  extra: Partial<RecentTrackDocRow> = {},
): RecentTrackDocRow {
  return {
    id,
    watchUpdatedAt,
    createdAt: watchUpdatedAt,
    track: track(id),
    ...extra,
  };
}

function pinRow(id: string, updatedAt: number): PinDocRow {
  return { id, updatedAt, createdAt: 1 };
}

describe("parseSyncedTrack characterization", () => {
  it("keeps every optional field and allows empty title/artist", () => {
    const raw = rawTrack({
      title: "",
      artist: "",
      size: 10,
      modifiedTime: T1,
      originalName: "song.mp3",
      resourceKey: "rk-1",
      parentId: "parent",
      parentName: "Album",
      source: "google",
      durationSecs: 180,
    });
    expect(parseSyncedTrack(raw)).toEqual(raw);
  });

  it.each<[string, unknown]>([
    ["non-object", null],
    ["title not a string", rawTrack({ title: 1 })],
    ["artist not a string", rawTrack({ artist: 1 })],
    ["source not a string", rawTrack({ source: 1 })],
    ["source unknown", rawTrack({ source: "bogus" })],
    ["size not a number", rawTrack({ size: "10" })],
    ["size negative", rawTrack({ size: -1 })],
    ["modifiedTime not a string", rawTrack({ modifiedTime: 1 })],
    ["originalName not a string", rawTrack({ originalName: 1 })],
    ["resourceKey not a string", rawTrack({ resourceKey: 1 })],
    ["parentId not a string", rawTrack({ parentId: 1 })],
    ["parentName not a string", rawTrack({ parentName: 1 })],
    ["durationSecs not a number", rawTrack({ durationSecs: "180" })],
    ["durationSecs negative", rawTrack({ durationSecs: -1 })],
  ])("rejects malformed track: %s", (_name, raw) => {
    expect(parseSyncedTrack(raw)).toBeNull();
  });
});

describe("parseSettingsDoc characterization", () => {
  it("rejects non-object and unsupported-version documents with a warning", () => {
    const nonObjectWarns: string[] = [];
    expect(
      parseSettingsDoc(null, (message) => nonObjectWarns.push(message)),
    ).toBeNull();
    expect(nonObjectWarns).toEqual([
      "remote-doc-malformed: settings is not an object",
    ]);

    const versionWarns: string[] = [];
    expect(
      parseSettingsDoc({ v: 2, updatedAt: T1, settings: {} }, (message) =>
        versionWarns.push(message),
      ),
    ).toBeNull();
    expect(versionWarns).toEqual(["remote-doc-version-unsupported: 2"]);
  });

  it("rejects a non-object settings table and drops malformed entries", () => {
    const tableWarns: string[] = [];
    expect(
      parseSettingsDoc({ v: 1, updatedAt: T1, settings: [] }, (message) =>
        tableWarns.push(message),
      ),
    ).toBeNull();
    expect(tableWarns).toEqual([
      "remote-doc-malformed: settings is not an object",
    ]);

    const stats: Record<string, number> = {};
    const doc = parseSettingsDoc(
      {
        v: 1,
        updatedAt: T1,
        settings: {
          notRecord: null,
          noValue: { updatedAt: T1 },
          ok: { value: null, updatedAt: T1 },
        },
      },
      undefined,
      stats,
    );

    expect(doc).toEqual({
      v: 1,
      updatedAt: T1,
      settings: { ok: { value: null, updatedAt: T1 } },
    });
    expect(stats).toEqual({ settings: 2 });
  });
});

describe("parseWatchDoc characterization", () => {
  it("rejects a non-object document", () => {
    const warns: string[] = [];
    expect(
      parseWatchDoc("not-an-object", (message) => warns.push(message)),
    ).toBeNull();
    expect(warns).toEqual([
      "remote-doc-malformed: history-watch is not an object",
    ]);
  });

  it("warns and falls back to an empty updatedAt when it is not a string", () => {
    const warns: string[] = [];
    const doc = parseWatchDoc(
      {
        v: 1,
        updatedAt: 42,
        recentTracks: [],
        playCounts: [],
        folderVisits: [],
      },
      (message) => warns.push(message),
    );
    expect(doc?.updatedAt).toBe("");
    expect(warns).toEqual([
      "remote-doc-malformed: history-watch.updatedAt is not a string",
    ]);
  });

  it.each(["recentTracks", "playCounts", "folderVisits"])(
    "rejects a document whose %s table is not an array",
    (table) => {
      const warns: string[] = [];
      const raw: Record<string, unknown> = {
        v: 1,
        updatedAt: T1,
        recentTracks: [],
        playCounts: [],
        folderVisits: [],
        [table]: {},
      };
      expect(parseWatchDoc(raw, (message) => warns.push(message))).toBeNull();
      expect(warns).toContain(`remote-doc-malformed: ${table} is not an array`);
    },
  );

  it("drops malformed rows from every table and keeps optional watch fields", () => {
    const warns: string[] = [];
    const doc = parseWatchDoc(
      {
        v: 1,
        updatedAt: T1,
        recentTracks: [
          null,
          { id: "", watchUpdatedAt: 5, createdAt: 2, track: track() },
          { id: "zero", watchUpdatedAt: 0, createdAt: 2, track: track() },
          {
            id: "soon",
            watchUpdatedAt: "soon",
            createdAt: 2,
            track: track(),
          },
          {
            id: "created",
            watchUpdatedAt: 5,
            createdAt: "never",
            track: track(),
          },
          {
            id: "badPosition",
            watchUpdatedAt: 5,
            createdAt: 2,
            watchPosition: "x",
            track: track(),
          },
          {
            id: "badDuration",
            watchUpdatedAt: 5,
            createdAt: 2,
            watchDuration: "x",
            track: track(),
          },
          {
            id: "good",
            watchUpdatedAt: 5,
            createdAt: 2,
            watchPosition: 1.5,
            watchDuration: 10,
            track: track("good"),
          },
        ],
        playCounts: [
          null,
          { id: "", count: 1, track: track() },
          { id: "negative", count: -1, track: track() },
          { id: "notNumber", count: "many", track: track() },
          { id: "noTrack", count: 1, track: null },
          { id: "good", count: 3, track: track("good") },
        ],
        folderVisits: [
          null,
          { id: "", name: "Folder", count: 1, lastVisited: 1 },
          { id: "badName", name: 5, count: 1, lastVisited: 1 },
          { id: "negative", name: "Folder", count: -1, lastVisited: 1 },
          { id: "zero", name: "Folder", count: 1, lastVisited: 0 },
          { id: "good", name: "Folder", count: 2, lastVisited: 10 },
        ],
      },
      (message) => warns.push(message),
    );

    expect(doc?.recentTracks).toEqual([
      {
        id: "good",
        watchUpdatedAt: 5,
        createdAt: 2,
        watchPosition: 1.5,
        watchDuration: 10,
        track: track("good"),
      },
    ]);
    expect(doc?.playCounts).toEqual([
      { id: "good", count: 3, track: track("good") },
    ]);
    expect(doc?.folderVisits).toEqual([
      { id: "good", name: "Folder", count: 2, lastVisited: 10 },
    ]);
    expect(warns).toHaveLength(3);
  });
});

describe("parseCollectionsDoc characterization", () => {
  it("rejects non-object and unsupported-version documents", () => {
    const warns: string[] = [];
    expect(
      parseCollectionsDoc(
        { v: 2, updatedAt: T1, favorites: [], playlists: [] },
        (message) => warns.push(message),
      ),
    ).toBeNull();
    expect(warns).toContain("remote-doc-version-unsupported: 2");
    expect(parseCollectionsDoc(42)).toBeNull();
  });

  it("rejects non-array favorites/playlists tables", () => {
    expect(
      parseCollectionsDoc({
        v: 1,
        updatedAt: T1,
        favorites: {},
        playlists: [],
      }),
    ).toBeNull();
    expect(
      parseCollectionsDoc({
        v: 1,
        updatedAt: T1,
        favorites: [],
        playlists: "not-an-array",
      }),
    ).toBeNull();
  });

  it("drops malformed favorite and playlist rows and keeps valid ones", () => {
    const stats: Record<string, number> = {};
    const doc = parseCollectionsDoc(
      {
        v: 1,
        updatedAt: T1,
        favorites: [
          null,
          { id: "", updatedAt: 1, createdAt: 1, track: track() },
          { id: "zero", updatedAt: 0, createdAt: 1, track: track() },
          {
            id: "created",
            updatedAt: 1,
            createdAt: "never",
            track: track(),
          },
          {
            id: "deleted",
            updatedAt: 1,
            createdAt: 1,
            deleted: "yes",
            track: track(),
          },
          {
            id: "track",
            updatedAt: 1,
            createdAt: 1,
            track: null,
          },
          {
            id: "good",
            updatedAt: 1,
            createdAt: 1,
            deleted: true,
            track: track("good"),
          },
        ],
        playlists: [
          null,
          { id: "", updatedAt: 1, createdAt: 1, name: "P", tracks: [] },
          { id: "zero", updatedAt: 0, createdAt: 1, name: "P", tracks: [] },
          {
            id: "created",
            updatedAt: 1,
            createdAt: "never",
            name: "P",
            tracks: [],
          },
          {
            id: "name",
            updatedAt: 1,
            createdAt: 1,
            name: 5,
            tracks: [],
          },
          {
            id: "tracks",
            updatedAt: 1,
            createdAt: 1,
            name: "P",
            tracks: {},
          },
          {
            id: "pinned",
            updatedAt: 1,
            createdAt: 1,
            name: "P",
            tracks: [],
            pinned: "yes",
          },
          {
            id: "deleted",
            updatedAt: 1,
            createdAt: 1,
            name: "P",
            tracks: [],
            deleted: "yes",
          },
          {
            id: "good",
            updatedAt: 1,
            createdAt: 1,
            name: "P",
            pinned: true,
            deleted: false,
            tracks: [track("a"), null, { id: "" }, track("b")],
          },
        ],
      },
      undefined,
      stats,
    );

    expect(doc?.favorites).toEqual([
      {
        id: "good",
        updatedAt: 1,
        createdAt: 1,
        deleted: true,
        track: track("good"),
      },
    ]);
    expect(doc?.playlists).toEqual([
      {
        id: "good",
        updatedAt: 1,
        createdAt: 1,
        name: "P",
        tracks: [track("a"), track("b")],
        pinned: true,
        deleted: false,
      },
    ]);
    expect(stats).toEqual({ favorites: 6, playlists: 8 });
  });
});

describe("mergeSettings characterization", () => {
  it("keeps local keys when remote is null and keeps local-only keys", () => {
    const local = settingsDoc({
      theme: { value: "dark", updatedAt: T2 },
      onlyLocal: { value: 1, updatedAt: T1 },
    });
    const merged = mergeSettings(local, null, NOW_ISO);
    expect(merged.doc.settings).toEqual(local.settings);
    expect(merged.keysToApplyLocally).toEqual([]);
  });

  it("applies a remote-newer key even when the value is identical", () => {
    const merged = mergeSettings(
      settingsDoc({ theme: { value: "dark", updatedAt: T1 } }),
      settingsDoc({ theme: { value: "dark", updatedAt: T2 } }),
      NOW_ISO,
    );
    expect(merged.doc.settings["theme"]).toEqual({
      value: "dark",
      updatedAt: T2,
    });
    expect(merged.keysToApplyLocally).toEqual(["theme"]);
  });

  it("treats a zone-bearing but unparsable date as the oldest stamp", () => {
    const merged = mergeSettings(
      settingsDoc({
        theme: { value: "light", updatedAt: "not-a-dateZ" },
      }),
      settingsDoc({ theme: { value: "dark", updatedAt: T1 } }),
      NOW_ISO,
    );
    expect(merged.doc.settings["theme"]?.value).toBe("dark");
    expect(merged.keysToApplyLocally).toEqual(["theme"]);
  });

  const tieCases: Array<[string, unknown, unknown, boolean]> = [
    ["identical arrays", [1, { a: [2] }], [1, { a: [2] }], false],
    ["arrays of different length", [1, 2], [1], true],
    ["arrays differing at an element", [1], [2], true],
    ["objects with different key counts", { a: 1 }, { a: 1, b: 2 }, true],
    ["objects with different key names", { a: 1 }, { b: 1 }, true],
    [
      "objects differing in nested value",
      { a: { b: 1 } },
      { a: { b: 2 } },
      true,
    ],
    ["array versus object", [], {}, true],
  ];

  it.each(tieCases)(
    "tie value comparison: %s",
    (_name, localValue, remoteValue, applies) => {
      const merged = mergeSettings(
        settingsDoc({
          key: { value: localValue, updatedAt: T1 },
        }),
        settingsDoc({
          key: { value: remoteValue, updatedAt: T1 },
        }),
        NOW_ISO,
      );
      expect(merged.keysToApplyLocally).toEqual(applies ? ["key"] : []);
    },
  );
});

describe("mergeWatch characterization", () => {
  it("keeps local rows when remote is null", () => {
    const local = watchDoc({
      recentTracks: [recentRow("a", 100)],
      playCounts: [{ id: "p", count: 2, track: track("p") }],
      folderVisits: [{ id: "f", name: "Folder", count: 1, lastVisited: 100 }],
    });
    const merged = mergeWatch(local, null, NOW_ISO);
    expect(merged.doc.recentTracks).toEqual(local.recentTracks);
    expect(merged.doc.playCounts).toEqual(local.playCounts);
    expect(merged.doc.folderVisits).toEqual(local.folderVisits);
    expect(merged.recentTracksToWrite).toEqual([]);
    expect(merged.playCountsToWrite).toEqual([]);
    expect(merged.folderVisitsToWrite).toEqual([]);
  });

  it("adopts remote-only rows in every table", () => {
    const merged = mergeWatch(
      watchDoc(),
      watchDoc({
        recentTracks: [recentRow("r", 100)],
        playCounts: [{ id: "p", count: 2, track: track("p") }],
        folderVisits: [{ id: "f", name: "Folder", count: 1, lastVisited: 100 }],
      }),
      NOW_ISO,
    );
    expect(merged.doc.recentTracks.map((row) => row.id)).toEqual(["r"]);
    expect(merged.recentTracksToWrite.map((row) => row.id)).toEqual(["r"]);
    expect(merged.playCountsToWrite.map((row) => row.id)).toEqual(["p"]);
    expect(merged.folderVisitsToWrite.map((row) => row.id)).toEqual(["f"]);
  });

  it("takes the remote row on an equal play count without writing locally", () => {
    const merged = mergeWatch(
      watchDoc({
        playCounts: [
          {
            id: "p",
            count: 5,
            track: track("p", { title: "Local" }),
          },
        ],
      }),
      watchDoc({
        playCounts: [
          {
            id: "p",
            count: 5,
            track: track("p", { title: "Remote" }),
          },
        ],
      }),
      NOW_ISO,
    );
    expect(merged.doc.playCounts[0]?.track.title).toBe("Remote");
    expect(merged.playCountsToWrite).toEqual([]);
  });

  it("lets remote own a tied folder visit but still folds the max count", () => {
    const merged = mergeWatch(
      watchDoc({
        folderVisits: [{ id: "f", name: "Local", count: 5, lastVisited: 100 }],
      }),
      watchDoc({
        folderVisits: [{ id: "f", name: "Remote", count: 2, lastVisited: 100 }],
      }),
      NOW_ISO,
    );
    expect(merged.doc.folderVisits[0]).toEqual({
      id: "f",
      name: "Remote",
      count: 5,
      lastVisited: 100,
    });
    expect(merged.folderVisitsToWrite).toEqual([]);
  });

  it("falls back to createdAt when watchUpdatedAt is not finite", () => {
    const local: RecentTrackDocRow = {
      id: "r",
      watchUpdatedAt: Number.NaN,
      createdAt: 100,
      track: track("r", { title: "Local" }),
    };
    const remote: RecentTrackDocRow = {
      id: "r",
      watchUpdatedAt: Number.NaN,
      createdAt: 200,
      track: track("r", { title: "Remote" }),
    };
    const merged = mergeWatch(
      watchDoc({ recentTracks: [local] }),
      watchDoc({ recentTracks: [remote] }),
      NOW_ISO,
    );
    expect(merged.doc.recentTracks[0]?.track.title).toBe("Remote");
    expect(merged.recentTracksToWrite.map((row) => row.id)).toEqual(["r"]);
  });
});

describe("mergeCollections characterization", () => {
  it("keeps local rows when remote is null", () => {
    const local = collectionsDoc({
      favorites: [favorite("f", 100)],
      playlists: [playlist("p", 100)],
      pins: [pinRow("pin", 100)],
    });
    const merged = mergeCollections(local, null, NOW_MS, NOW_ISO);
    expect(merged.doc.favorites).toEqual(local.favorites);
    expect(merged.doc.playlists).toEqual(local.playlists);
    expect(merged.doc.pins).toEqual(local.pins);
    expect(merged.favoritesToWrite).toEqual([]);
    expect(merged.favoritesToDelete).toEqual([]);
    expect(merged.playlistsToWrite).toEqual([]);
    expect(merged.playlistsToDelete).toEqual([]);
    expect(merged.pinsToWrite).toEqual([]);
    expect(merged.pinsToDelete).toEqual([]);
  });

  it("writes a newer remote favorite and deletes on a newer remote favorite tombstone", () => {
    const live = mergeCollections(
      collectionsDoc({ favorites: [favorite("f", 100)] }),
      collectionsDoc({
        favorites: [
          favorite("f", 200, {
            track: track("f", { title: "Remote" }),
          }),
        ],
      }),
      NOW_MS,
      NOW_ISO,
    );
    expect(live.doc.favorites[0]?.track.title).toBe("Remote");
    expect(live.favoritesToWrite.map((row) => row.id)).toEqual(["f"]);
    expect(live.favoritesToDelete).toEqual([]);

    const tombstone = mergeCollections(
      collectionsDoc({ favorites: [favorite("f", 100)] }),
      collectionsDoc({
        favorites: [favorite("f", 200, { deleted: true })],
      }),
      NOW_MS,
      NOW_ISO,
    );
    expect(tombstone.favoritesToDelete).toEqual(["f"]);
    expect(tombstone.favoritesToWrite).toEqual([]);
  });

  it("settles a favorite tie field by field and writes nothing when identical", () => {
    const recent = NOW_MS - 1000;
    const local = favorite("f", recent);
    const identical = mergeCollections(
      collectionsDoc({ favorites: [local] }),
      collectionsDoc({ favorites: [favorite("f", recent)] }),
      NOW_MS,
      NOW_ISO,
    );
    expect(identical.favoritesToWrite).toEqual([]);
    expect(identical.favoritesToDelete).toEqual([]);
    expect(identical.doc.favorites).toEqual([local]);

    const different = mergeCollections(
      collectionsDoc({ favorites: [local] }),
      collectionsDoc({
        favorites: [
          favorite("f", recent, {
            createdAt: 2,
            deleted: true,
            track: track("f", { title: "Remote" }),
          }),
        ],
      }),
      NOW_MS,
      NOW_ISO,
    );
    expect(different.favoritesToDelete).toEqual(["f"]);
    expect(different.doc.favorites[0]).toEqual(
      favorite("f", recent, {
        createdAt: 2,
        deleted: true,
        track: track("f", { title: "Remote" }),
      }),
    );
  });

  const base = playlist("p", NOW_MS - 1000, { tracks: [track("a")] });
  const playlistTieCases: Array<[string, PlaylistDocRow, PlaylistDocRow]> = [
    ["createdAt", base, { ...base, createdAt: 2 }],
    ["name", base, { ...base, name: "Remote" }],
    ["pinned", base, { ...base, pinned: true }],
    ["deleted", base, { ...base, deleted: true }],
    ["tracks length", base, { ...base, tracks: [track("a"), track("b")] }],
    [
      "track element",
      base,
      { ...base, tracks: [track("a", { title: "Remote" })] },
    ],
  ];

  it.each(playlistTieCases)(
    "settles a playlist tie differing in %s with remote winning",
    (_name, localRow, remoteRow) => {
      const merged = mergeCollections(
        collectionsDoc({ playlists: [localRow] }),
        collectionsDoc({ playlists: [remoteRow] }),
        NOW_MS,
        NOW_ISO,
      );
      expect(merged.doc.playlists).toEqual([remoteRow]);
      if (remoteRow.deleted === true) {
        expect(merged.playlistsToDelete).toEqual(["p"]);
        expect(merged.playlistsToWrite).toEqual([]);
      } else {
        expect(merged.playlistsToWrite).toEqual([remoteRow]);
        expect(merged.playlistsToDelete).toEqual([]);
      }
    },
  );

  it("writes nothing for an identical playlist tie", () => {
    const merged = mergeCollections(
      collectionsDoc({ playlists: [base] }),
      collectionsDoc({
        playlists: [playlist("p", NOW_MS - 1000, { tracks: [track("a")] })],
      }),
      NOW_MS,
      NOW_ISO,
    );
    expect(merged.playlistsToWrite).toEqual([]);
    expect(merged.playlistsToDelete).toEqual([]);
    expect(merged.doc.playlists).toEqual([base]);
  });
});
