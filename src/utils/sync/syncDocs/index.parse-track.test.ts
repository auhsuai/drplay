import { describe, expect, it } from "vitest";
import type { Track } from "../../../types";
import {
  parseCollectionsDoc,
  parseSettingsDoc,
  parseSyncedTrack,
  parseWatchDoc,
  toSyncedTrack,
} from "./index";
import type { DocParseStats } from "./index";
import {
  T1,
  must,
  syncedTrack,
  recentRow,
  folderVisitRow,
  favoriteRow,
  playlistRow,
} from "./syncDocs.testUtils";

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

  it("treats an old document without pins as an empty pins table", () => {
    const warns: string[] = [];
    const doc = must(
      parseCollectionsDoc(
        {
          v: 1,
          updatedAt: T1,
          favorites: [],
          playlists: [],
        },
        (message) => warns.push(message),
      ),
    );

    expect(doc.pins).toEqual([]);
    expect(warns).toEqual([]);
  });

  it("parses pins and keeps only known fields", () => {
    const doc = must(
      parseCollectionsDoc({
        v: 1,
        updatedAt: T1,
        favorites: [],
        playlists: [],
        pins: [
          { id: "pin1", updatedAt: 100, createdAt: 50 },
          {
            id: "pin2",
            updatedAt: 200,
            createdAt: 40,
            deleted: true,
            extra: "ignored",
          },
        ],
      }),
    );

    expect(doc.pins).toEqual([
      { id: "pin1", updatedAt: 100, createdAt: 50 },
      { id: "pin2", updatedAt: 200, createdAt: 40, deleted: true },
    ]);
    expect(Object.keys(doc.pins[1] ?? {})).not.toContain("extra");
  });

  it("drops invalid pin rows, counts them in stats and warns once", () => {
    const warns: string[] = [];
    const stats: DocParseStats = {};
    const doc = must(
      parseCollectionsDoc(
        {
          v: 1,
          updatedAt: T1,
          favorites: [],
          playlists: [],
          pins: [
            { id: "ok", updatedAt: 10, createdAt: 1 },
            { id: "", updatedAt: 10, createdAt: 1 },
            { id: "bad-updated", updatedAt: 0, createdAt: 1 },
            { id: "bad-updated-type", updatedAt: "soon", createdAt: 1 },
            { id: "bad-created", updatedAt: 10, createdAt: "never" },
            { id: "bad-deleted", updatedAt: 10, createdAt: 1, deleted: "yes" },
            null,
          ],
        },
        (message) => warns.push(message),
        stats,
      ),
    );

    expect(doc.pins.map((row) => row.id)).toEqual(["ok"]);
    expect(stats).toEqual({ pins: 6 });
    expect(warns).toEqual(["remote-doc-rows-dropped (table=pins, count=6)"]);
  });

  it("rejects the whole document when pins is present but not an array", () => {
    const warns: string[] = [];
    const doc = parseCollectionsDoc(
      {
        v: 1,
        updatedAt: T1,
        favorites: [],
        playlists: [],
        pins: {},
      },
      (message) => warns.push(message),
    );

    expect(doc).toBeNull();
    expect(warns).toContain("remote-doc-malformed: pins is not an array");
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

  it("keeps Drive recentTracks/playCounts rows with an empty persisted streamUrl without warning", () => {
    const warns: string[] = [];
    const driveTrack = {
      id: "d1",
      title: "Drive Song",
      artist: "",
      streamUrl: "",
      source: "google" as const,
    };
    const doc = must(
      parseWatchDoc(
        {
          v: 1,
          updatedAt: T1,
          recentTracks: [
            {
              id: "d1",
              watchUpdatedAt: 200,
              createdAt: 100,
              track: driveTrack,
            },
          ],
          playCounts: [{ id: "d1", count: 7, track: driveTrack }],
          folderVisits: [],
        },
        (message) => warns.push(message),
      ),
    );

    expect(warns).toEqual([]);
    expect(doc.recentTracks).toHaveLength(1);
    expect(doc.recentTracks[0]?.track).toEqual(driveTrack);
    expect(doc.playCounts).toHaveLength(1);
    expect(doc.playCounts[0]?.track).toEqual(driveTrack);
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

  it("keeps resourceKey across the wire only when present", () => {
    const withKey = toSyncedTrack({
      id: "t1",
      title: "Song",
      artist: "Artist",
      streamUrl: "/drive-stream/t1?resourceKey=rk-1",
      resourceKey: "rk-1",
    });
    expect(withKey.resourceKey).toBe("rk-1");
    expect(parseSyncedTrack(withKey)).toEqual(withKey);

    const withoutKey = toSyncedTrack({
      id: "t1",
      title: "Song",
      artist: "Artist",
      streamUrl: "/drive-stream/t1",
    });
    expect("resourceKey" in withoutKey).toBe(false);
    expect(parseSyncedTrack(withoutKey)).toEqual(withoutKey);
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

describe("mixed-source track sync allowlist", () => {
  it("preserves Telegram source and duration across toSyncedTrack/parseSyncedTrack with an empty streamUrl", () => {
    const tg: Track = {
      id: "-1001:7",
      title: "TG Song",
      artist: "TG Artist",
      streamUrl: "",
      source: "telegram",
      originalName: "tg.flac",
      durationSecs: 180,
      size: 2048,
    };
    const synced = toSyncedTrack(tg);
    expect(synced).toMatchObject({
      id: "-1001:7",
      source: "telegram",
      durationSecs: 180,
      streamUrl: "",
      originalName: "tg.flac",
    });
    expect(parseSyncedTrack(synced)).toEqual(synced);
  });

  it("preserves shared source and accepts empty persisted streamUrl for Drive tracks while rejecting unknown source", () => {
    const shared: Track = {
      id: "shared-1",
      title: "Shared",
      artist: "",
      streamUrl: "/drive-stream/shared-1",
      source: "shared",
      resourceKey: "rk-shared",
    };
    const synced = toSyncedTrack(shared);
    expect(synced.source).toBe("shared");
    expect(parseSyncedTrack(synced)).toEqual(synced);

    // Listing/search mappers persist Drive tracks with streamUrl "" (the URL is
    // derived from the id at playback), so the wire parser must keep them.
    const googleEmpty: Track = {
      id: "drive-1",
      title: "Drive",
      artist: "",
      streamUrl: "",
      source: "google",
    };
    expect(parseSyncedTrack(toSyncedTrack(googleEmpty))).toEqual(
      toSyncedTrack(googleEmpty),
    );
    const sharedEmpty: Track = {
      ...googleEmpty,
      id: "shared-2",
      source: "shared",
    };
    expect(parseSyncedTrack(toSyncedTrack(sharedEmpty))).toEqual(
      toSyncedTrack(sharedEmpty),
    );
    const legacyEmpty: Track = {
      id: "old-2",
      title: "Legacy",
      artist: "",
      streamUrl: "",
    };
    expect(parseSyncedTrack(toSyncedTrack(legacyEmpty))).toEqual(
      toSyncedTrack(legacyEmpty),
    );
    expect(
      parseSyncedTrack({
        id: "x",
        title: "X",
        artist: "",
        streamUrl: 5,
      }),
    ).toBeNull();
    expect(
      parseSyncedTrack({
        id: "-1001:7",
        title: "X",
        artist: "",
        streamUrl: "",
        source: "bogus",
      }),
    ).toBeNull();
  });

  it("keeps old tracks without source valid and merged as Google tracks", () => {
    const legacy = {
      id: "old-1",
      title: "Old",
      artist: "Artist",
      streamUrl: "/drive-stream/old-1",
    };
    expect(parseSyncedTrack(legacy)).toEqual(legacy);
    expect(parseSyncedTrack(toSyncedTrack({ ...legacy }))).toEqual(legacy);
  });
});
