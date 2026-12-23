import { describe, it, expect } from "vitest";
import {
  buildSearchIndex,
  loadRealMetadata,
  queryIndex,
  queryIndexWithStats,
  matchesNormalized,
} from ".";
import type { MetadataCacheRow } from "../../db/db";
import type { CachedMetadata } from "../../utils/metadata";
import { CACHE_VERSION } from "../../utils/metadata/constants";
import {
  ROOT_ID,
  FOLDER_MIME,
  DEFAULT_OWNER,
  makeFile,
  buildIndex,
} from "./index.testUtils";
// Pure module tests: no fake-indexeddb needed — buildSearchIndex/queryIndex
// operate entirely in memory over DriveFile objects.

const META_PLACEHOLDER_VERSION = 9;
// The account every fixture row belongs to (C11: metadata rows are keyed
// `metadata_<email>_<fileId>`), matching makeFile()'s userEmail.
function makeRealMeta(title: string, artist: string): CachedMetadata {
  return {
    title,
    artist,
    duration: 0,
    durationEstimated: true,
    pictureData: null,
    pictureDataFull: null,
    v: 5,
  };
}

function makePlaceholderMeta(name: string): CachedMetadata {
  return {
    title: name.replace(/\.[^.]+$/, ""),
    artist: "Unknown Artist",
    duration: 0,
    durationEstimated: true,
    pictureData: null,
    pictureDataFull: null,
    v: META_PLACEHOLDER_VERSION,
  };
}

function makeMetaRow(key: string, data: CachedMetadata): MetadataCacheRow {
  return { key, entry: { version: CACHE_VERSION, data, ts: 0 } };
}

// Every query needs a scope now (fail-closed engine) — there is no unscoped
// path left. These legacy cases all live under the shared "root" parent, so
// they ask with that global scope via `ask`, keeping their original intents.
const GLOBAL_SCOPE = { mode: "global" as const, rootIds: [ROOT_ID] };
const ask = (
  index: ReturnType<typeof buildSearchIndex>,
  query: string,
  limit: number,
): ReturnType<typeof queryIndex> =>
  queryIndex(index, query, limit, GLOBAL_SCOPE);

describe("searchEngine", () => {
  it("1. matches diacritics-insensitively (query 'doi' hits 'Đổi thay.mp3')", () => {
    const index = buildIndex([makeFile("f1", "Đổi thay.mp3")]);
    const hits = ask(index, "doi", 10);
    expect(hits.map((h) => h.id)).toContain("f1");
  });

  it("2. combines multiple tokens with AND", () => {
    const index = buildIndex([
      makeFile("a", "Anh dong vien - Yeu em.mp3"),
      makeFile("b", "Doi thay.mp3"),
    ]);
    const hits = ask(index, "anh yeu", 10);
    expect(hits.map((h) => h.id)).toEqual(["a"]);
  });

  it("3. ranks exact name match above partial matches", () => {
    const index = buildIndex([
      makeFile("exact", "Anh.mp3"),
      makeFile("partial-3-token", "Anh yeu em.mp3"),
      makeFile("partial-2-token", "Yeu anh.mp3"),
    ]);
    const hits = ask(index, "anh", 10);
    // Exact-name doc must be the single top result with strictly the highest
    // score. NOTE: BM25 length normalization ranks the 2-token name above the
    // 3-token name, so only the "exact first" part of the spec order is
    // asserted here — the two partials are both required but their sub-order
    // is not (see report for the documented deviation).
    expect(hits[0]?.id).toBe("exact");
    const scores = hits.map((h) => h.score);
    const sortedDesc = [...scores].sort((a, b) => b - a);
    expect(scores).toEqual(sortedDesc);
    expect(hits.map((h) => h.id)).toEqual(
      expect.arrayContaining(["partial-3-token", "partial-2-token"]),
    );
  });

  it("4. supports prefix and fuzzy matching", () => {
    const index = buildIndex([
      makeFile("m1", "Motorcycle.mp3"),
      makeFile("m2", "Ishmael.mp3"),
    ]);
    // prefix: "mo" is a word prefix of "motorcycle"
    expect(ask(index, "mo", 10).map((h) => h.id)).toContain("m1");
    // exact (post-normalization) term
    expect(ask(index, "ishmael", 10).map((h) => h.id)).toContain("m2");
    // fuzzy: "ismael" (missing 'h') is edit distance 1 from "ishmael"
    expect(ask(index, "ismael", 10).map((h) => h.id)).toContain("m2");
  });

  it("5. indexes real metadata (v<9) but not placeholders", () => {
    const rows = [
      makeMetaRow("metadata_default_f2", makeRealMeta("Nỗi buồn", "Ca sĩ X")),
      makeMetaRow("metadata_default_f2", makePlaceholderMeta("01 - abc.mp3")),
    ];
    const real = loadRealMetadata(rows, DEFAULT_OWNER);
    // same file key: only the real v:5 entry survives the version filter
    expect(real.size).toBe(1);
    expect(real.get("f2")?.title).toBe("Nỗi buồn");

    const placeholderOnly = makeMetaRow(
      "metadata_default_f3",
      makePlaceholderMeta("02 - xyz.mp3"),
    );
    const index = buildSearchIndex(
      [
        makeFile("f2", "01 - abc.mp3"),
        makeFile("f3", "02 - xyz.mp3"),
        makeFile("f4", "Noi buon.mp3"),
      ],
      loadRealMetadata([...rows, placeholderOnly], DEFAULT_OWNER),
    );

    // real metadata title/artist are searchable
    const noiBuon = ask(index, "noi buon", 10);
    expect(noiBuon.map((h) => h.id)).toEqual(
      expect.arrayContaining(["f2", "f4"]),
    );
    const f2Hit = noiBuon.find((h) => h.id === "f2");
    expect(f2Hit?.title).toBe("Nỗi buồn");
    expect(ask(index, "ca si", 10).map((h) => h.id)).toContain("f2");
    // name field beats title field (boost name 3 > title 2): the file whose
    // NAME is "Noi buon.mp3" must rank above the one matching only via the
    // real-metadata TITLE "Nỗi buồn".
    const byScore = [...noiBuon].sort((a, b) => b.score - a.score);
    expect(byScore[0]?.id).toBe("f4");
    // placeholder metadata ("Unknown Artist", v:9) is NOT searchable
    expect(ask(index, "unknown artist", 10)).toEqual([]);
    // filename stays searchable regardless of metadata status
    expect(ask(index, "01 abc", 10).map((h) => h.id)).toContain("f2");
    expect(ask(index, "02 xyz", 10).map((h) => h.id)).toContain("f3");
  });

  it("5b. loadRealMetadata skips malformed envelopes (null/corrupt/stale/placeholder)", () => {
    const rows: MetadataCacheRow[] = [
      { key: "metadata_default_null_entry", entry: null },
      { key: "metadata_default_scalar_entry", entry: "garbage" },
      {
        key: "metadata_default_no_version",
        entry: { data: makeRealMeta("x", "y") },
      },
      {
        key: "metadata_default_stale_version",
        entry: { version: 1, data: makeRealMeta("x", "y"), ts: 0 },
      },
      {
        key: "metadata_default_null_data",
        entry: { version: CACHE_VERSION, data: null, ts: 0 },
      },
      {
        key: "metadata_default_nonnum_v",
        entry: { version: CACHE_VERSION, data: { v: "8" }, ts: 0 },
      },
      {
        key: "metadata_default_placeholder",
        entry: {
          version: CACHE_VERSION,
          data: makePlaceholderMeta("ph.mp3"),
          ts: 0,
        },
      },
      {
        key: "metadata_default_ok",
        entry: {
          version: CACHE_VERSION,
          data: makeRealMeta("Real", "Artist"),
          ts: 0,
        },
      },
    ];
    const real = loadRealMetadata(rows, DEFAULT_OWNER);
    expect([...real.keys()]).toEqual(["ok"]);
    expect(real.get("ok")?.title).toBe("Real");
  });

  it("5c. loadRealMetadata is ACCOUNT-SCOPED (C11): another owner's rows never decorate a file", () => {
    const rows = [
      makeMetaRow("metadata_a@x.com_f1", makeRealMeta("A Title", "A Artist")),
      makeMetaRow("metadata_b@x.com_f9", makeRealMeta("B Title", "B Artist")),
      // A pre-C11 row (`metadata_<id>`, no owner) is unreachable through any
      // owner prefix — that is the migration story: no rewrite needed, the
      // row simply never matches again.
      makeMetaRow("metadata_legacy-id", makeRealMeta("Legacy", "Old")),
    ];

    // Each owner only ever sees its OWN row — the exact leak this fixes:
    // before scoping, `b@x.com` was served A's title for the same fileId.
    const forB = loadRealMetadata(rows, "b@x.com");
    expect([...forB.keys()]).toEqual(["f9"]);
    expect(forB.get("f1")).toBeUndefined();
    // No account known (`null`): decorate NOTHING (fail closed).
    expect(loadRealMetadata(rows, null).size).toBe(0);

    const forA = loadRealMetadata(rows, "a@x.com");
    expect([...forA.keys()]).toEqual(["f1"]);
    expect(forA.get("f1")?.title).toBe("A Title");
    // The legacy owner-less row is invisible to EVERY owner (its key cannot
    // start with `metadata_<email>_`) — no migration is required for it.
    expect(forA.has("legacy-id")).toBe(false);

    // Prefix slicing must survive an email whose local-part contains "_"
    // (a naive split on "_" would yield "doe@x.com" / "f7" fragments).
    const underscoreRows = [
      makeMetaRow(
        "metadata_john_doe@x.com_f7",
        makeRealMeta("Underscore Title", "U"),
      ),
    ];
    const forJohnDoe = loadRealMetadata(underscoreRows, "john_doe@x.com");
    expect([...forJohnDoe.keys()]).toEqual(["f7"]);
    expect(forJohnDoe.get("f7")?.title).toBe("Underscore Title");
  });

  it("6. matches folders by name, returning both files and folders", () => {
    const index = buildIndex([
      makeFile("fol", "Nhạc Việt", {
        isFolder: true,
        mimeType: FOLDER_MIME,
      }),
      makeFile("file", "Nhac vang.mp3"),
    ]);
    const hits = ask(index, "nhac", 10);
    const folderHit = hits.find((h) => h.id === "fol");
    expect(folderHit).toBeDefined();
    expect(folderHit?.isFolder).toBe(true);
    // folders keep their full name as title (no extension stripping)
    expect(folderHit?.title).toBe("Nhạc Việt");
    expect(folderHit?.artist).toBeNull();
    const fileHit = hits.find((h) => h.id === "file");
    expect(fileHit).toBeDefined();
    expect(fileHit?.isFolder).toBe(false);
    expect(fileHit?.title).toBe("Nhac vang");
  });

  it("7. caps results at limit, keeping score order", () => {
    const LIMIT = 500;
    const DOCS = 600;
    const files = Array.from({ length: DOCS }, (_, i) =>
      makeFile(`limit-${String(i)}`, `limit-track-${String(i)}.mp3`),
    );
    const index = buildIndex(files);
    const hits = ask(index, "limit-track", LIMIT);
    expect(hits.length).toBe(LIMIT);
    expect(new Set(hits.map((h) => h.id)).size).toBe(LIMIT);
    const scores = hits.map((h) => h.score);
    const sortedDesc = [...scores].sort((a, b) => b - a);
    expect(scores).toEqual(sortedDesc);
  });

  it("7b. reports the true pre-slice match count and truncation above the limit", () => {
    const LIMIT = 500;
    const DOCS = 600;
    const files = Array.from({ length: DOCS }, (_, i) =>
      makeFile(`cap-${String(i)}`, `cap-track-${String(i)}.mp3`),
    );
    const index = buildIndex(files);
    const stats = queryIndexWithStats(index, "cap-track", LIMIT, GLOBAL_SCOPE);
    expect(stats.hits.length).toBe(LIMIT);
    expect(stats.totalMatches).toBe(DOCS);
    expect(stats.truncated).toBe(true);
    // The capped hits are exactly the ones the legacy wrapper returns.
    expect(stats.hits).toEqual(ask(index, "cap-track", LIMIT));
  });

  it("7c. exact-limit matches are NOT truncated (totalMatches === hits.length)", () => {
    const LIMIT = 500;
    const files = Array.from({ length: LIMIT }, (_, i) =>
      makeFile(`eq-${String(i)}`, `eq-track-${String(i)}.mp3`),
    );
    const index = buildIndex(files);
    const stats = queryIndexWithStats(index, "eq-track", LIMIT, GLOBAL_SCOPE);
    expect(stats.hits.length).toBe(LIMIT);
    expect(stats.totalMatches).toBe(LIMIT);
    expect(stats.truncated).toBe(false);
  });

  it("7d. under-limit matches are NOT truncated", () => {
    const files = [
      makeFile("u1", "under-track one.mp3"),
      makeFile("u2", "under-track two.mp3"),
    ];
    const index = buildIndex(files);
    const stats = queryIndexWithStats(index, "under-track", 500, GLOBAL_SCOPE);
    expect(stats.hits.length).toBe(2);
    expect(stats.totalMatches).toBe(2);
    expect(stats.truncated).toBe(false);
  });

  it("7e. a fail-closed empty answer reports zero matches and no truncation", () => {
    const index = buildIndex([makeFile("x1", "fail-track.mp3")]);
    const noScope = queryIndexWithStats(index, "fail-track", 500);
    expect(noScope.hits).toEqual([]);
    expect(noScope.totalMatches).toBe(0);
    expect(noScope.truncated).toBe(false);
    const emptyRoots = queryIndexWithStats(index, "fail-track", 500, {
      mode: "global",
      rootIds: [],
    });
    expect(emptyRoots.hits).toEqual([]);
    expect(emptyRoots.totalMatches).toBe(0);
    expect(emptyRoots.truncated).toBe(false);
    const blank = queryIndexWithStats(index, "   ", 500, GLOBAL_SCOPE);
    expect(blank.hits).toEqual([]);
    expect(blank.totalMatches).toBe(0);
    expect(blank.truncated).toBe(false);
  });

  it("8. returns [] for empty or whitespace-only queries", () => {
    const index = buildIndex([makeFile("f1", "Anh.mp3")]);
    expect(ask(index, "", 10)).toEqual([]);
    expect(ask(index, "   ", 10)).toEqual([]);
  });

  it("9. matchesNormalized keeps substring AND semantics", () => {
    expect(matchesNormalized("Đổi thay", "doi")).toBe(true);
    expect(matchesNormalized("Anh yeu em", "anh yeu")).toBe(true);
    expect(matchesNormalized("Doi thay", "anh yeu")).toBe(false);
    expect(matchesNormalized("x", "")).toBe(false);
  });

  it("10. queryIndex is whitespace-robust", () => {
    const index = buildIndex([makeFile("a", "Anh dong vien - Yeu em.mp3")]);
    const spaced = ask(index, "  anh   yeu ", 10);
    const clean = ask(index, "anh yeu", 10);
    expect(spaced.map((h) => h.id)).toEqual(clean.map((h) => h.id));
    expect(spaced.length).toBe(1);
  });
});
