import { describe, expect, it } from "vitest";
import { parseCollectionsDoc, parseSettingsDoc, parseSyncedTrack, parseWatchDoc } from "./index";
import { T1, track, rawTrack } from "./characterization.testUtils";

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
