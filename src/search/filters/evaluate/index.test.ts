import { describe, expect, it } from "vitest";
import {
  compileFilter,
  evaluateCompiledFilter,
  evaluateFilter,
  evaluateFilterSet,
  matchesItem,
  parseFilter,
} from "..";
import type { FilterableItem, ParsedFilter } from "..";

const NOW = Date.UTC(2026, 0, 10, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

function makeItem(overrides: Partial<FilterableItem> = {}): FilterableItem {
  return {
    id: "item-1",
    name: "Doi thay.mp3",
    title: "Đổi thay",
    artist: "Son Tung",
    album: "Album One",
    extension: "mp3",
    mediaKind: "audio",
    source: "google",
    rootId: "root-1",
    rootName: "My Drive",
    inLibrary: true,
    inCurrentFolder: false,
    size: 50 * 1024 * 1024,
    modifiedAt: Date.UTC(2024, 4, 5, 10, 0, 0),
    addedAt: Date.UTC(2026, 0, 1, 0, 0, 0),
    durationSecs: 210,
    bitrate: 320,
    bitDepth: 16,
    sampleRate: 44100,
    codec: "mp3",
    watched: false,
    playCount: 5,
    lastPlayedAt: NOW - 3 * DAY,
    hasCover: false,
    hasLyrics: true,
    hasSubtitle: false,
    duplicateCount: 1,
    year: 2024,
    genre: "Pop",
    path: "music/doi-thay.mp3",
    ...overrides,
  };
}

function parse(input: string, language: "en" | "vi" = "en"): ParsedFilter {
  return parseFilter(input, { language });
}

function match(input: string, item: FilterableItem): boolean {
  return evaluateFilter(parse(input), item, { nowMs: NOW }).matched;
}

describe("free text and contain conditions", () => {
  it("matches normalized diacritic-insensitive substrings with AND", () => {
    expect(match("doi thay", makeItem())).toBe(true);
    expect(match("doi khong", makeItem())).toBe(false);
    expect(match('"doi thay"', makeItem({ name: "Đổi thay.mp3" }))).toBe(true);
    expect(
      match(
        '"doi thay"',
        makeItem({ name: "Thay doi.mp3", title: "Thay doi" }),
      ),
    ).toBe(false);
    expect(match("son tung", makeItem())).toBe(true);
    expect(match("genre:pop", makeItem())).toBe(true);
  });

  it("searches name, title, artist and album", () => {
    expect(
      match("album one", makeItem({ name: "x", title: "y", artist: "z" })),
    ).toBe(true);
    expect(match("son", makeItem({ name: "x", title: "y" }))).toBe(true);
    expect(
      match("son", makeItem({ name: "x", title: "y", artist: undefined })),
    ).toBe(false);
  });

  it("handles contain and not_contain across the searchable text", () => {
    expect(match('contain:"doi thay"', makeItem())).toBe(true);
    expect(match("contain:pop", makeItem())).toBe(false);
    expect(match("not_contain:pop", makeItem())).toBe(true);
    expect(match("-contain:pop", makeItem())).toBe(true);
    expect(match('not_contain:"doi thay"', makeItem())).toBe(false);
    expect(
      evaluateFilter(parse("chua:doi", "vi"), makeItem(), { nowMs: NOW })
        .matched,
    ).toBe(true);
  });

  it("treats items without any searchable text as unknown for text predicates", () => {
    const empty = makeItem({
      name: undefined,
      title: null,
      artist: null,
      album: undefined,
    });
    expect(match("son", empty)).toBe(false);
    expect(match("-contain:son", empty)).toBe(false);
  });
});

describe("text fields", () => {
  it("matches artist/album/genre/path by substring and root by exact id or name", () => {
    expect(match("artist:son", makeItem())).toBe(true);
    expect(match('artist:"son tung"', makeItem())).toBe(true);
    expect(match("artist:pop", makeItem())).toBe(false);
    expect(match("album:one", makeItem())).toBe(true);
    expect(match("genre:po", makeItem())).toBe(true);
    expect(match("path:music/doi", makeItem())).toBe(true);
    expect(match("root:root-1", makeItem())).toBe(true);
    expect(match('root:"my drive"', makeItem())).toBe(true);
    expect(match("root:other", makeItem())).toBe(false);
    expect(match("codec:mp3", makeItem())).toBe(true);
    expect(match("codec:mp", makeItem())).toBe(false);
  });

  it("distinguishes explicit unknown from a literal quoted unknown", () => {
    const missing = makeItem({ artist: undefined });
    expect(match("artist:unknown", missing)).toBe(true);
    expect(match('artist:"unknown"', missing)).toBe(false);
    expect(match("artist:unknown", makeItem())).toBe(false);
    expect(
      match('artist:"unknown"', makeItem({ artist: "Unknown Artist" })),
    ).toBe(true);
    expect(match("-artist:unknown", makeItem())).toBe(true);
    expect(match("-artist:unknown", missing)).toBe(false);
    expect(match("-artist:son", missing)).toBe(false);
    expect(match("artist:son", missing)).toBe(false);
  });
});

describe("numeric fields and 3-valued negation", () => {
  it("applies inclusive/exclusive comparisons, ranges and intersections", () => {
    expect(match("size:50mb", makeItem())).toBe(true);
    expect(match("size:10mb-100mb", makeItem())).toBe(true);
    expect(match("size:10mb-50mb", makeItem())).toBe(true);
    expect(match("size:10mb-49mb", makeItem())).toBe(false);
    expect(match("size:>50mb", makeItem())).toBe(false);
    expect(match("size:>=50mb", makeItem())).toBe(true);
    expect(match("size:>10mb <100mb", makeItem())).toBe(true);
    expect(match("size:<50mb", makeItem())).toBe(false);
    expect(match("size:<=50mb", makeItem())).toBe(true);
    expect(match("size:!=50mb", makeItem())).toBe(false);
    expect(match("size:!=10mb", makeItem())).toBe(true);
    expect(match("size:10mb|50mb", makeItem())).toBe(true);
    expect(match("size:10mb,20mb", makeItem())).toBe(false);
  });

  it("handles unknown values and negation with 3-valued logic", () => {
    const unknownSize = makeItem({ size: undefined });
    expect(match("size:unknown", unknownSize)).toBe(true);
    expect(match("size:unknown", makeItem())).toBe(false);
    expect(match("-size:unknown", makeItem())).toBe(true);
    expect(match("-size:unknown", unknownSize)).toBe(false);
    expect(match("size:>10mb", unknownSize)).toBe(false);
    expect(match("-size:>10mb", unknownSize)).toBe(false);
    expect(match("-size:>10mb", makeItem({ size: 5 * 1024 * 1024 }))).toBe(
      true,
    );
    expect(match("-size:>10mb", makeItem())).toBe(false);
  });

  it("keeps zero as a known value distinct from missing", () => {
    const zeroPlays = makeItem({ playCount: 0 });
    expect(match("plays:0", zeroPlays)).toBe(true);
    expect(match("plays:unknown", zeroPlays)).toBe(false);
    expect(match("-plays:>0", zeroPlays)).toBe(true);
    expect(match("plays:unknown", makeItem({ playCount: undefined }))).toBe(
      true,
    );
  });

  it("evaluates duration, bitrate, bitdepth, samplerate, year and plays", () => {
    expect(match("duration:3:30", makeItem())).toBe(true);
    expect(match("duration:>3:00", makeItem())).toBe(true);
    expect(match("duration:>=3:30", makeItem())).toBe(true);
    expect(match("duration:<3:30", makeItem())).toBe(false);
    expect(match("bitrate:>=320", makeItem())).toBe(true);
    expect(match("bitrate:>320", makeItem())).toBe(false);
    expect(match("bitdepth:24", makeItem())).toBe(false);
    expect(match("bitdepth:16", makeItem())).toBe(true);
    expect(match("samplerate:>=44.1khz", makeItem())).toBe(true);
    expect(match("year:2020-2026", makeItem())).toBe(true);
    expect(match("year:2025", makeItem())).toBe(false);
    expect(match("plays:>=5", makeItem())).toBe(true);
    expect(match("plays:5-10", makeItem())).toBe(true);
    expect(match("plays:>5", makeItem())).toBe(false);
  });

  it("returns errors but still applies valid conditions and omits contradictory ones", () => {
    const flac = makeItem({
      extension: "flac",
      bitDepth: 24,
      sampleRate: 96000,
      codec: "flac",
    });
    const result = evaluateFilter(
      parse("size:>100mb <10mb type:flac bad:x"),
      flac,
      { nowMs: NOW },
    );
    expect(result.errors.map((e) => e.code)).toEqual([
      "CONTRADICTION",
      "CONTRADICTION",
      "UNKNOWN_FIELD",
    ]);
    expect(result.appliedConditions.map((c) => c.canonical)).toEqual([
      "type:flac",
    ]);
    expect(result.matched).toBe(true);
    expect(
      evaluateFilter(parse("size:>100mb <10mb type:flac"), makeItem(), {
        nowMs: NOW,
      }).matched,
    ).toBe(false);
  });
});

describe("type, source, scope and root", () => {
  it("matches media kinds and extensions with OR", () => {
    expect(match("type:mp3", makeItem())).toBe(true);
    expect(match("type:.MP3", makeItem())).toBe(true);
    expect(match("type:audio", makeItem())).toBe(true);
    expect(match("type:flac", makeItem())).toBe(false);
    expect(match("type:flac|audio", makeItem())).toBe(true);
    expect(
      match("type:video", makeItem({ extension: "mkv", mediaKind: "video" })),
    ).toBe(true);
    expect(
      match("type:mkv", makeItem({ extension: "MKV", mediaKind: "audio" })),
    ).toBe(true);
    expect(match("type:folder", makeItem({ isFolder: true }))).toBe(true);
    expect(
      match("type:flac", makeItem({ isFolder: true, extension: "flac" })),
    ).toBe(false);
  });

  it("handles unknown type with explicit unknown and negation", () => {
    const unknown = makeItem({
      extension: undefined,
      mediaKind: undefined,
      isFolder: false,
    });
    expect(match("type:unknown", unknown)).toBe(true);
    expect(match("type:unknown", makeItem())).toBe(false);
    expect(match("type:audio", unknown)).toBe(false);
    expect(match("-type:audio", unknown)).toBe(false);
    expect(match("-type:flac", makeItem())).toBe(true);
  });

  it("maps google/drive sources together", () => {
    expect(match("source:drive", makeItem())).toBe(true);
    expect(match("source:google", makeItem())).toBe(true);
    expect(match("source:telegram", makeItem())).toBe(false);
    expect(match("source:telegram", makeItem({ source: "telegram" }))).toBe(
      true,
    );
    expect(match("source:unknown", makeItem({ source: undefined }))).toBe(true);
  });

  it("evaluates scope with known vs unknown membership", () => {
    expect(match("scope:library", makeItem())).toBe(true);
    expect(match("scope:folder", makeItem())).toBe(false);
    expect(match("scope:current", makeItem())).toBe(false);
    expect(match("scope:folder", makeItem({ inCurrentFolder: true }))).toBe(
      true,
    );
    const unknown = makeItem({
      inLibrary: undefined,
      inCurrentFolder: undefined,
    });
    expect(match("scope:unknown", unknown)).toBe(true);
    expect(match("scope:library", unknown)).toBe(false);
    expect(match("-scope:library", unknown)).toBe(false);
    const knownFalse = makeItem({ inLibrary: false, inCurrentFolder: false });
    expect(match("-scope:library", knownFalse)).toBe(true);
    expect(match("scope:unknown", knownFalse)).toBe(false);
  });
});

describe("dates", () => {
  it("matches a calendar day in all accepted formats (UTC)", () => {
    expect(match("modified:05/05/2024", makeItem())).toBe(true);
    expect(match("modified:2024/05/05", makeItem())).toBe(true);
    expect(match("modified:2024-05-05", makeItem())).toBe(true);
    expect(match("modified:06/05/2024", makeItem())).toBe(false);
  });

  it("matches per-component date ranges", () => {
    const item = makeItem({ modifiedAt: Date.UTC(2024, 4, 5) });
    expect(match("modified:01-09/03-07/2023-2025", item)).toBe(true);
    expect(
      match(
        "modified:01-09/03-07/2023-2025",
        makeItem({ modifiedAt: Date.UTC(2024, 4, 20) }),
      ),
    ).toBe(false);
    expect(
      match(
        "modified:01-09/03-07/2023-2025",
        makeItem({ modifiedAt: Date.UTC(2026, 4, 5) }),
      ),
    ).toBe(false);
    expect(
      match(
        "modified:01-09/03-07/2023-2025",
        makeItem({ modifiedAt: Date.UTC(2024, 7, 5) }),
      ),
    ).toBe(false);
    expect(
      match(
        "modified:01-30/12/2026",
        makeItem({ modifiedAt: Date.UTC(2026, 11, 30) }),
      ),
    ).toBe(true);
    expect(
      match(
        "modified:30/09-12/2026",
        makeItem({ modifiedAt: Date.UTC(2026, 10, 30) }),
      ),
    ).toBe(true);
    expect(
      match(
        "modified:2/9/2025-2026",
        makeItem({ modifiedAt: Date.UTC(2026, 8, 2) }),
      ),
    ).toBe(true);
    expect(
      match(
        "modified:2/9/2025-2026",
        makeItem({ modifiedAt: Date.UTC(2024, 8, 2) }),
      ),
    ).toBe(false);
  });

  it("only matches Feb 29 in leap years", () => {
    const leap = makeItem({ modifiedAt: Date.UTC(2024, 1, 29) });
    expect(match("modified:29/02/2024", leap)).toBe(true);
    expect(match("modified:29/02/2024-2025", leap)).toBe(true);
    expect(
      match(
        "modified:29/02/2024-2025",
        makeItem({ modifiedAt: Date.UTC(2025, 1, 28) }),
      ),
    ).toBe(false);
    expect(
      match(
        "modified:29/02/2024-2025",
        makeItem({ modifiedAt: Date.UTC(2028, 1, 29) }),
      ),
    ).toBe(false);
  });

  it("evaluates continuous after/before bounds inclusively", () => {
    const item = makeItem({ modifiedAt: Date.UTC(2024, 4, 5) });
    expect(match("after:2024-05-05 before:2024-05-06", item)).toBe(true);
    expect(match("after:2024-05-06", item)).toBe(false);
    expect(match("before:2024-05-04", item)).toBe(false);
    expect(match("modified:>2024-05-05", item)).toBe(false);
    expect(match("modified:>=2024-05-05", item)).toBe(true);
    expect(match("modified:<=2024-05-05", item)).toBe(true);
    expect(match("modified:<2024-05-05", item)).toBe(false);
    expect(match("modified:!=2024-05-05", item)).toBe(false);
    expect(match("modified:!=2024-05-06", item)).toBe(true);
  });

  it("evaluates added and field-qualified after/before", () => {
    expect(match("added:2026-01-01", makeItem())).toBe(true);
    expect(match("added:2026-01-02", makeItem())).toBe(false);
    expect(match("after:added:2026-01-01", makeItem())).toBe(true);
    expect(match("added:after:2026-01-01", makeItem())).toBe(true);
    expect(match("added:before:2026-01-01", makeItem())).toBe(true);
    expect(match("modified:after:2026-01-01", makeItem())).toBe(false);
  });

  it("excludes unknown dates from specific and negated predicates", () => {
    const unknown = makeItem({ modifiedAt: undefined });
    expect(match("modified:05/05/2024", unknown)).toBe(false);
    expect(match("-modified:05/05/2024", unknown)).toBe(false);
    expect(match("modified:unknown", unknown)).toBe(true);
    expect(match("modified:unknown", makeItem())).toBe(false);
    expect(match("-modified:unknown", makeItem())).toBe(true);
  });
});

describe("watched, recent, capabilities and duplicate", () => {
  it("evaluates watched and play counts", () => {
    expect(match("watched:true", makeItem())).toBe(false);
    expect(match("watched:false", makeItem())).toBe(true);
    expect(match("-watched:true", makeItem())).toBe(true);
    expect(match("watched:true", makeItem({ watched: true }))).toBe(true);
    expect(parse("danghe:co", "en").errors[0]?.code).toBe("UNKNOWN_FIELD");
    expect(
      evaluateFilter(parse("danghe:co", "vi"), makeItem({ watched: true }), {
        nowMs: NOW,
      }).matched,
    ).toBe(true);
    const unknown = makeItem({ watched: undefined });
    expect(match("watched:unknown", unknown)).toBe(true);
    expect(match("watched:true", unknown)).toBe(false);
    expect(match("-watched:true", unknown)).toBe(false);
  });

  it("evaluates recent day windows and recent dates", () => {
    expect(match("recent:7", makeItem())).toBe(true);
    expect(match("recent:3", makeItem())).toBe(true);
    expect(match("recent:2", makeItem())).toBe(false);
    expect(match("recent:1-7", makeItem())).toBe(true);
    expect(match("recent:>2", makeItem())).toBe(true);
    expect(match("recent:>=3", makeItem())).toBe(true);
    expect(match("recent:2026-01-07", makeItem())).toBe(true);
    expect(match("recent:2026-01-08", makeItem())).toBe(false);
    const unknown = makeItem({ lastPlayedAt: undefined });
    expect(match("recent:7", unknown)).toBe(false);
    expect(match("-recent:7", unknown)).toBe(false);
    expect(match("recent:unknown", unknown)).toBe(true);
  });

  it("evaluates cover/lyrics/subtitle and missing semantics", () => {
    expect(match("cover:true", makeItem())).toBe(false);
    expect(match("cover:false", makeItem())).toBe(true);
    expect(match("missing:cover", makeItem())).toBe(true);
    expect(match("-missing:cover", makeItem())).toBe(false);
    expect(match("cover:true", makeItem({ hasCover: true }))).toBe(true);
    expect(match("missing:cover", makeItem({ hasCover: true }))).toBe(false);
    const unknown = makeItem({ hasCover: undefined });
    expect(match("cover:false", unknown)).toBe(false);
    expect(match("cover:unknown", unknown)).toBe(true);
    expect(match("missing:cover", unknown)).toBe(true);
    expect(match("lyrics:true", makeItem())).toBe(true);
    expect(match("subtitle:true", makeItem())).toBe(false);
    expect(match("subtitle:false", makeItem())).toBe(true);
    expect(
      evaluateFilter(parse("missing:bia", "vi"), makeItem(), { nowMs: NOW })
        .matched,
    ).toBe(true);
  });

  it("evaluates duplicate flags from duplicateCount", () => {
    expect(match("duplicate:true", makeItem({ duplicateCount: 2 }))).toBe(true);
    expect(match("duplicate:true", makeItem({ duplicateCount: 1 }))).toBe(
      false,
    );
    expect(match("duplicate:false", makeItem({ duplicateCount: 0 }))).toBe(
      true,
    );
    const unknown = makeItem({ duplicateCount: undefined });
    expect(match("duplicate:true", unknown)).toBe(false);
    expect(match("-duplicate:true", unknown)).toBe(false);
    expect(match("duplicate:unknown", unknown)).toBe(true);
  });
});

describe("quality and resolution", () => {
  it("derives quality tags from extension, codec, bitrate and hi-res metadata", () => {
    const flac = makeItem({
      extension: "flac",
      codec: "flac",
      bitrate: 1000,
      bitDepth: 24,
      sampleRate: 96000,
    });
    expect(match("quality:flac", flac)).toBe(true);
    expect(match("quality:lossless", flac)).toBe(true);
    expect(match("quality:hires", flac)).toBe(true);
    expect(match("quality:lossy", flac)).toBe(false);
    expect(match("quality:1000k", flac)).toBe(true);
    const mp3 = makeItem();
    expect(match("quality:mp3", mp3)).toBe(true);
    expect(match("quality:lossy", mp3)).toBe(true);
    expect(match("quality:320k", mp3)).toBe(true);
    expect(match("quality:lossless", mp3)).toBe(false);
    expect(match("quality:hires", mp3)).toBe(false);
    const cdFlac = makeItem({
      extension: "flac",
      codec: "flac",
      bitrate: 900,
      bitDepth: 16,
      sampleRate: 44100,
    });
    expect(match("quality:lossless", cdFlac)).toBe(true);
    expect(match("quality:hires", cdFlac)).toBe(false);
  });

  it("treats missing audio metadata as unknown quality", () => {
    const unknown = makeItem({
      extension: undefined,
      codec: undefined,
      bitrate: undefined,
      bitDepth: undefined,
      sampleRate: undefined,
    });
    expect(match("quality:unknown", unknown)).toBe(true);
    expect(match("missing:quality", unknown)).toBe(true);
    expect(match("quality:flac", unknown)).toBe(false);
    expect(match("-quality:flac", unknown)).toBe(false);
    expect(match("missing:quality", makeItem())).toBe(false);
    expect(match("-quality:flac", makeItem())).toBe(true);
    expect(match("-missing:quality", makeItem())).toBe(true);
  });

  it("evaluates resolution by min height or exact dimensions", () => {
    const hd = makeItem({ videoWidth: 1920, videoHeight: 1080 });
    expect(match("resolution:1080p", hd)).toBe(true);
    expect(match("resolution:720p", hd)).toBe(true);
    expect(match("resolution:1440p", hd)).toBe(false);
    expect(match("resolution:4k", hd)).toBe(false);
    expect(match("resolution:1920x1080", hd)).toBe(true);
    expect(match("resolution:1280x720", hd)).toBe(false);
    const uhd = makeItem({ videoWidth: 3840, videoHeight: 2160 });
    expect(match("resolution:4k", uhd)).toBe(true);
    expect(match("resolution:1080p", uhd)).toBe(true);
    const unknown = makeItem({ videoWidth: undefined, videoHeight: undefined });
    expect(match("resolution:1080p", unknown)).toBe(false);
    expect(match("-resolution:1080p", unknown)).toBe(false);
    expect(match("resolution:unknown", unknown)).toBe(true);
  });
});

describe("compiled and set evaluation", () => {
  it("compiles once and matches consistently across items", () => {
    const parsed = parse("type:audio size:>=10mb");
    const compiled = compileFilter(parsed);
    const a = makeItem({ id: "a" });
    const b = makeItem({ id: "b", extension: "flac", size: 1 });
    const c = makeItem({ id: "c", size: 20 * 1024 * 1024 });
    expect(evaluateCompiledFilter(compiled, a, { nowMs: NOW }).matched).toBe(
      true,
    );
    expect(evaluateCompiledFilter(compiled, b, { nowMs: NOW }).matched).toBe(
      false,
    );
    expect(evaluateCompiledFilter(compiled, c, { nowMs: NOW }).matched).toBe(
      true,
    );
    const set = evaluateFilterSet(parsed, [a, b, c], { nowMs: NOW });
    expect(set.matched.map((item) => item.id)).toEqual(["a", "c"]);
    expect(set.errors).toEqual([]);
    expect(set.appliedConditions).toEqual(parsed.conditions);
    expect(matchesItem(parsed, a, { nowMs: NOW })).toBe(true);
  });

  it("empty filter matches everything with no errors", () => {
    const parsed = parse("   ");
    const item = makeItem();
    const result = evaluateFilter(parsed, item, { nowMs: NOW });
    expect(result.matched).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.appliedConditions).toEqual([]);
  });

  it("invalid conditions are non-fatal and still report spans", () => {
    const parsed = parse("type:flac bad:1");
    const flac = makeItem({ extension: "flac" });
    const set = evaluateFilterSet(parsed, [flac, makeItem()], { nowMs: NOW });
    expect(set.matched.map((item) => item.id)).toEqual(["item-1"]);
    expect(set.errors).toHaveLength(1);
    expect(set.errors[0]).toMatchObject({
      code: "UNKNOWN_FIELD",
      raw: "bad:1",
      start: 10,
      end: 13,
      replaceStart: 10,
      replaceEnd: 15,
      severity: "error",
    });
  });

  it("negation with LEAP: in vi, unknown remains excluded", () => {
    const parsed = parse("khong_chua:son", "vi");
    expect(evaluateFilter(parsed, makeItem(), { nowMs: NOW }).matched).toBe(
      false,
    );
    expect(
      evaluateFilter(parsed, makeItem({ artist: "Other" }), { nowMs: NOW })
        .matched,
    ).toBe(true);
  });
});
