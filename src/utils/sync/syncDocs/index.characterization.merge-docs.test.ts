import { describe, expect, it } from "vitest";
import { mergeCollections, mergeSettings, mergeWatch } from "./index";
import type { PlaylistDocRow, RecentTrackDocRow } from "./index";
import { T1, T2, NOW_ISO, NOW_MS, track, settingsDoc, watchDoc, collectionsDoc, favorite, playlist, recentRow, pinRow } from "./characterization.testUtils";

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
