import { describe, expect, it } from "vitest";
import {
  buildSearchIndex,
  loadRealMetadata,
  queryIndex,
  queryIndexWithStats,
} from ".";
import type { SearchQueryScope } from ".";
import type {
  MetadataCacheRow,
  PlayCountRow,
  RecentTrackRow,
  TelegramTrackRow,
} from "../../db/db";
import type { CachedMetadata } from "../../utils/metadata";
import { CACHE_VERSION } from "../../utils/metadata/constants";
import { DEFAULT_OWNER, FOLDER_MIME, makeFile } from "./index.testUtils";
import { telegramTopicFolderId } from "../../utils/telegramTrackMapping";

function makeMeta(over: Partial<CachedMetadata> = {}): CachedMetadata {
  return {
    title: "Meta Title",
    artist: "Meta Artist",
    duration: 200,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    v: 5,
    ...over,
  };
}

function metaRow(fileId: string, data: CachedMetadata): MetadataCacheRow {
  return {
    key: `metadata_${DEFAULT_OWNER}_${fileId}`,
    entry: { version: CACHE_VERSION, data, ts: 0 },
  };
}

function playRow(id: string, count: number): PlayCountRow {
  return { id, count, userEmail: DEFAULT_OWNER, track: {} as never };
}

function recentRow(id: string, createdAt: number): RecentTrackRow {
  return {
    id,
    userEmail: DEFAULT_OWNER,
    createdAt,
    track: {} as never,
  };
}

const GLOBAL_SCOPE: SearchQueryScope = {
  mode: "global",
  rootIds: ["root"],
  filterLanguage: "en",
};

describe("searchEngine structured filters", () => {
  it("filters free-text results with a structured condition", () => {
    const index = buildSearchIndex(
      [
        makeFile("a", "Song alpha.mp3"),
        makeFile("b", "Song beta.flac"),
        makeFile("c", "Other beta.flac"),
      ],
      new Map(),
    );
    const hits = queryIndex(index, "song type:flac", 10, GLOBAL_SCOPE);
    expect(hits.map((h) => h.id)).toEqual(["b"]);
  });

  it("supports structured-only queries without free text", () => {
    const index = buildSearchIndex(
      [
        makeFile("a", "One.mp3"),
        makeFile("b", "Two.flac"),
        makeFile("fold", "Folder", {
          isFolder: true,
          mimeType: FOLDER_MIME,
        }),
      ],
      new Map(),
    );
    expect(
      queryIndex(index, "type:flac", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["b"]);
    expect(
      queryIndex(index, "type:folder", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["fold"]);
  });

  it("applies filters BEFORE sorting and limit capping", () => {
    const index = buildSearchIndex(
      [
        makeFile("m1", "Track 1.mp3"),
        makeFile("m2", "Track 2.mp3"),
        makeFile("f1", "Track 3.flac"),
        makeFile("f2", "Track 4.flac"),
        makeFile("f3", "Track 5.flac"),
      ],
      new Map(),
    );
    const res = queryIndexWithStats(index, "track type:flac", 2, GLOBAL_SCOPE);
    expect(res.hits).toHaveLength(2);
    expect(res.hits.every((h) => h.name.endsWith(".flac"))).toBe(true);
    expect(res.totalMatches).toBe(3);
    expect(res.truncated).toBe(true);
  });

  it("gates vi aliases on filterLanguage and ignores unknown conditions", () => {
    const index = buildSearchIndex(
      [makeFile("a", "Song.mp3"), makeFile("b", "Song.flac")],
      new Map(),
    );
    // In English the vi alias is an invalid condition: ignored, free text stays.
    expect(
      queryIndex(index, "song loai:flac", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["a", "b"]);
    expect(queryIndex(index, "loai:flac", 10, GLOBAL_SCOPE)).toEqual([]);
    expect(
      queryIndex(index, "loai:flac", 10, {
        ...GLOBAL_SCOPE,
        filterLanguage: "vi",
      }).map((h) => h.id),
    ).toEqual(["b"]);
    expect(
      queryIndex(index, "song loai:flac", 10, {
        ...GLOBAL_SCOPE,
        filterLanguage: "vi",
      }).map((h) => h.id),
    ).toEqual(["b"]);
  });

  it("keeps valid conditions and free text when one condition is invalid", () => {
    const index = buildSearchIndex(
      [makeFile("a", "Song.mp3"), makeFile("b", "Song.flac")],
      new Map(),
    );
    expect(
      queryIndex(index, "song type:flac size:abc", 10, GLOBAL_SCOPE).map(
        (h) => h.id,
      ),
    ).toEqual(["b"]);
    expect(
      queryIndex(index, "song size:abc", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["a", "b"]);
  });

  it("filters by metadata fields, quality and cover presence", () => {
    const meta = makeMeta({
      album: "Album One",
      artist: "Singer X",
      genre: "Rock",
      year: 2020,
      bitrate: 320000,
      bitDepth: 24,
      sampleRate: 96000,
      pictureData: new Uint8Array([1, 2, 3]),
      duration: 240,
    });
    const noCover = makeMeta({
      album: "Album Two",
      artist: "Other",
      duration: 100,
    });
    const index = buildSearchIndex(
      [makeFile("flac", "A.flac"), makeFile("mp3", "B.mp3")],
      loadRealMetadata(
        [metaRow("flac", meta), metaRow("mp3", noCover)],
        DEFAULT_OWNER,
      ),
    );
    expect(
      queryIndex(index, "artist:singer", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["flac"]);
    expect(
      queryIndex(index, "album:one", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["flac"]);
    expect(
      queryIndex(index, "genre:rock", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["flac"]);
    expect(
      queryIndex(index, "year:2020", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["flac"]);
    expect(
      queryIndex(index, "bitrate:>=320", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["flac"]);
    expect(
      queryIndex(index, "bitdepth:24", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["flac"]);
    expect(
      queryIndex(index, "samplerate:>=96000", 10, GLOBAL_SCOPE).map(
        (h) => h.id,
      ),
    ).toEqual(["flac"]);
    expect(
      queryIndex(index, "duration:>=200", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["flac"]);
    expect(
      queryIndex(index, "quality:lossless", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["flac"]);
    expect(
      queryIndex(index, "cover:yes", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["flac"]);
    expect(
      queryIndex(index, "cover:no", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["mp3"]);
  });

  it("filters enriched codec/resolution/subtitle/added fields on Drive and Telegram symmetrically", () => {
    const videoMeta = makeMeta({
      codec: "hevc",
      videoWidth: 1920,
      videoHeight: 1080,
      hasSubtitle: true,
    });
    const telegramMeta = makeMeta({
      codec: "flac",
      bitDepth: 24,
      sampleRate: 96000,
    });
    const telegramRows: TelegramTrackRow[] = [
      {
        accountId: DEFAULT_OWNER,
        peerId: "-200",
        messageId: 9,
        title: "TG Song",
        performer: "TG Artist",
        durationSecs: 60,
        fileName: "tg.flac",
        fileSize: 100,
        indexedAt: 1,
      },
    ];
    const index = buildSearchIndex(
      [
        makeFile("clip", "Clip.mkv", {
          createdTime: "2024-05-06T00:00:00.000Z",
          mimeType: "video/x-matroska",
        }),
        makeFile("plain", "Plain.mp3", {
          createdTime: "2024-05-07T00:00:00.000Z",
        }),
      ],
      loadRealMetadata(
        [metaRow("clip", videoMeta), metaRow("-200:9", telegramMeta)],
        DEFAULT_OWNER,
      ),
      telegramRows,
      { playCounts: [], recentTracks: [] },
    );
    const scope: SearchQueryScope = {
      mode: "global",
      rootIds: ["root", "telegram--200"],
      filterLanguage: "en",
      rootNames: { root: "My Drive", "telegram--200": "TG Root" },
      rootSources: { root: "google", "telegram--200": "telegram" },
    };
    expect(queryIndex(index, "codec:hevc", 10, scope).map((h) => h.id)).toEqual(
      ["clip"],
    );
    expect(
      queryIndex(index, "resolution:1080p", 10, scope).map((h) => h.id),
    ).toEqual(["clip"]);
    expect(
      queryIndex(index, "subtitle:true", 10, scope).map((h) => h.id),
    ).toEqual(["clip"]);
    expect(
      queryIndex(index, "added:2024-05-06", 10, scope).map((h) => h.id),
    ).toEqual(["clip"]);
    expect(queryIndex(index, "codec:flac", 10, scope).map((h) => h.id)).toEqual(
      ["-200:9"],
    );
    expect(
      queryIndex(index, "quality:hires", 10, scope).map((h) => h.id),
    ).toEqual(["-200:9"]);
    // Unknown remains selectable instead of silently dropped from results.
    expect(
      queryIndex(index, "subtitle:unknown", 10, scope)
        .map((h) => h.id)
        .sort(),
    ).toEqual(["-200:9", "plain"].sort());
  });

  it("leaves unavailable metadata unknown instead of defaulting to false", () => {
    const index = buildSearchIndex([makeFile("a", "A.mp3")], new Map());
    expect(
      queryIndex(index, "cover:unknown", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["a"]);
    expect(queryIndex(index, "cover:no", 10, GLOBAL_SCOPE)).toEqual([]);
    expect(queryIndex(index, "added:2024", 10, GLOBAL_SCOPE)).toEqual([]);
  });

  it("filters by play count, watched and recent from history data", () => {
    const now = Date.now();
    const index = buildSearchIndex(
      [makeFile("played", "Played.mp3"), makeFile("fresh", "Fresh.mp3")],
      new Map(),
      [],
      {
        playCounts: [playRow("played", 3)],
        recentTracks: [recentRow("played", now - 2 * 24 * 60 * 60 * 1000)],
      },
    );
    expect(
      queryIndex(index, "plays:>=2", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["played"]);
    expect(
      queryIndex(index, "plays:0", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["fresh"]);
    expect(
      queryIndex(index, "watched:yes", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["played"]);
    expect(
      queryIndex(index, "watched:no", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["fresh"]);
    expect(
      queryIndex(index, "recent:7", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["played"]);
  });

  it("matches modified dates and explicit unknown values symmetrically on Drive and Telegram", () => {
    const telegramRows: TelegramTrackRow[] = [
      {
        accountId: DEFAULT_OWNER,
        peerId: "-100",
        messageId: 1,
        title: "TG Unknown",
        performer: "",
        durationSecs: 60,
        fileName: "tg-unknown.flac",
        fileSize: 100,
        indexedAt: 1,
        modifiedTime: "2025-01-02T00:00:00.000Z",
      },
      {
        accountId: DEFAULT_OWNER,
        peerId: "-100",
        messageId: 2,
        title: "TG Known",
        performer: "TG Artist",
        durationSecs: 60,
        fileName: "tg-known.mp3",
        fileSize: 100,
        indexedAt: 1,
        modifiedTime: "2024-01-02T00:00:00.000Z",
      },
    ];
    const index = buildSearchIndex(
      [
        makeFile("drive", "Drive.mp3", {
          modifiedTime: "2025-01-02T00:00:00.000Z",
        }),
      ],
      loadRealMetadata(
        [
          metaRow(
            "drive",
            makeMeta({ artist: "Drive Artist", year: 2020, duration: 90 }),
          ),
        ],
        DEFAULT_OWNER,
      ),
      telegramRows,
      { playCounts: [], recentTracks: [] },
    );
    const scope: SearchQueryScope = {
      mode: "global",
      rootIds: ["root", "telegram--100"],
      filterLanguage: "en",
      rootNames: { root: "My Drive", "telegram--100": "TG Root" },
      rootSources: { root: "google", "telegram--100": "telegram" },
    };
    expect(
      queryIndex(index, "modified:2025-01-02", 10, scope)
        .map((hit) => hit.id)
        .sort(),
    ).toEqual(["-100:1", "drive"].sort());
    expect(
      queryIndex(index, "artist:unknown", 10, scope).map((hit) => hit.id),
    ).toEqual(["-100:1"]);
    expect(
      queryIndex(index, "year:unknown", 10, scope)
        .map((hit) => hit.id)
        .sort(),
    ).toEqual(["-100:1", "-100:2"].sort());
    expect(queryIndex(index, "watched:unknown", 10, scope)).toEqual([]);
    expect(queryIndex(index, "plays:0", 10, scope)).toHaveLength(3);
    expect(queryIndex(index, "watched:false", 10, scope)).toHaveLength(3);
  });

  it("treats a Telegram topic folder as the current folder for scope:folder", () => {
    const telegramRows: TelegramTrackRow[] = [
      {
        accountId: DEFAULT_OWNER,
        peerId: "-100",
        messageId: 1,
        title: "Topic one",
        performer: "Artist",
        durationSecs: 60,
        fileName: "one.flac",
        fileSize: 100,
        indexedAt: 1,
        topicId: 7,
      },
      {
        accountId: DEFAULT_OWNER,
        peerId: "-100",
        messageId: 2,
        title: "Topic two",
        performer: "Artist",
        durationSecs: 60,
        fileName: "two.mp3",
        fileSize: 100,
        indexedAt: 1,
        topicId: 8,
      },
    ];
    const index = buildSearchIndex([], new Map(), telegramRows, {
      playCounts: [],
      recentTracks: [],
    });
    const scope = {
      mode: "folder" as const,
      rootIds: ["telegram--100"],
      currentFolderId: telegramTopicFolderId("-100", 7),
      filterLanguage: "en" as const,
      rootNames: { "telegram--100": "TG Root" },
      rootSources: { "telegram--100": "telegram" as const },
    };
    expect(
      queryIndex(index, "scope:folder", 10, scope).map((hit) => hit.id),
    ).toEqual(["-100:1"]);
    expect(
      queryIndex(index, "scope:folder", 10, {
        ...scope,
        currentFolderId: telegramTopicFolderId("-100", 9),
      }),
    ).toEqual([]);
  });

  it("filters by root, scope and source via query context", () => {
    const index = buildSearchIndex(
      [
        makeFile("foldA", "Folder A", {
          isFolder: true,
          mimeType: FOLDER_MIME,
        }),
        makeFile("child", "Child.mp3", { parentId: "foldA" }),
        makeFile("root2file", "Other.mp3", { parentId: "root2" }),
      ],
      new Map(),
    );
    const scope: SearchQueryScope = {
      mode: "global",
      rootIds: ["root", "root2"],
      currentFolderId: "foldA",
      filterLanguage: "en",
      rootNames: { root: "Library", root2: "Shared Root" },
      rootSources: { root: "google", root2: "shared" },
    };
    expect(
      queryIndex(index, "root:Library", 10, scope).map((h) => h.id),
    ).toEqual(["foldA", "child"]);
    expect(queryIndex(index, "root:root2", 10, scope).map((h) => h.id)).toEqual(
      ["root2file"],
    );
    expect(
      queryIndex(index, "source:shared", 10, scope).map((h) => h.id),
    ).toEqual(["root2file"]);
    expect(
      queryIndex(index, "scope:folder", 10, scope).map((h) => h.id),
    ).toEqual(["child"]);
    expect(queryIndex(index, "scope:library", 10, scope)).toHaveLength(3);
  });

  it("supports negation, contain and missing conditions", () => {
    const index = buildSearchIndex(
      [makeFile("a", "Song live.mp3"), makeFile("b", "Song studio.flac")],
      new Map(),
    );
    expect(
      queryIndex(index, "song -type:mp3", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["b"]);
    expect(
      queryIndex(index, "contain:live", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["a"]);
    expect(
      queryIndex(index, "-contain:live", 10, GLOBAL_SCOPE).map((h) => h.id),
    ).toEqual(["b"]);
    expect(queryIndex(index, "missing:cover", 10, GLOBAL_SCOPE)).toHaveLength(
      2,
    );
    expect(queryIndex(index, "playtype:mp3", 10, GLOBAL_SCOPE)).toEqual([]);
  });
});
