import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { CachedMetadata } from "./metadata";
import type { MetadataCacheRow } from "../db/db";
import {
  cacheTrackMetadata,
  clearAllMetadataCache,
  V_PLACEHOLDER,
} from "./metadata";
import { REAL_METADATA_VERSION } from "./metadata/constants";
import { metadataRowKey } from "./metadata/cacheKeys";
import { captureError } from "./errorLog";

import {
  memoryStore,
  makeRealEntry,
  putCacheRow,
  buildMp3Fixture,
  buildM4aFaststart,
  buildM4aNonFaststart,
  makeFetchMock,
  makeRangeIgnoredFetchMock,
} from "./metadata.testUtils";
const { filesUpdate, postCoverToCacheMock } = vi.hoisted(() => ({
  filesUpdate: vi.fn(() => 1),
  postCoverToCacheMock: vi.fn(() => Promise.resolve()),
}));
const tokenizerConstructions = vi.hoisted(
  () =>
    [] as Array<{
      budgetBytes: number | undefined;
      budgetUsedBytes: number | undefined;
    }>,
);
vi.mock("./coverStore", () => ({
  postCoverToCache: postCoverToCacheMock,
}));
vi.mock("../db/db", () => ({
  db: {
    metadataCache: {
      get: (key: string) => Promise.resolve(memoryStore.get(key)),
      put: (row: MetadataCacheRow) => {
        memoryStore.set(row.key, row);
        return Promise.resolve();
      },
      delete: (key: string) => {
        memoryStore.delete(key);
        return Promise.resolve();
      },
    },
    files: {
      update: filesUpdate,
    },
  },
}));
vi.mock("./errorLog", () => ({
  captureError: vi.fn(() => undefined),
}));
vi.mock("./coverCompress", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./coverCompress")>();
  return { ...actual, compressCoverVariants: vi.fn() };
});
vi.mock("./driveRangeTokenizer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./driveRangeTokenizer")>();
  return {
    ...actual,
    DriveRangeTokenizer: class extends actual.DriveRangeTokenizer {
      constructor(
        fileId: string,
        size: number,
        options?: {
          budgetBytes?: number;
          budgetUsedBytes?: number;
          abortSignal?: AbortSignal;
        },
      ) {
        super(fileId, size, options);
        tokenizerConstructions.push({
          budgetBytes: options?.budgetBytes,
          budgetUsedBytes: options?.budgetUsedBytes,
        });
      }
    },
  };
});
const { refreshAccessTokenOnceMock, waitForSwTokenPushMock } = vi.hoisted(
  () => ({
    refreshAccessTokenOnceMock: vi.fn<() => Promise<string | null>>(() =>
      Promise.resolve(null),
    ),
    waitForSwTokenPushMock: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  }),
);
vi.mock("./metadata/authRecovery", () => ({
  AUTH_TOKEN_PUSH_SETTLE_MS: 250,
  refreshAccessTokenOnce: refreshAccessTokenOnceMock,
  waitForSwTokenPush: waitForSwTokenPushMock,
}));
vi.mock("music-metadata", async (importOriginal) => {
  const actual = await importOriginal<typeof import("music-metadata")>();
  return { ...actual, parseFromTokenizer: vi.fn(actual.parseFromTokenizer) };
});
beforeEach(async () => {
  memoryStore.clear();
  filesUpdate.mockClear();
  tokenizerConstructions.length = 0;
  vi.mocked(captureError).mockClear();
  // Slice A1: default auth recovery = "no new token", so every test that does
  // not opt in keeps the historical 401 behavior (single attempt, no retry).
  refreshAccessTokenOnceMock.mockReset();
  refreshAccessTokenOnceMock.mockImplementation(() => Promise.resolve(null));
  waitForSwTokenPushMock.mockReset();
  waitForSwTokenPushMock.mockImplementation(() => Promise.resolve());
  clearAllMetadataCache();
  // Fix H: the Drive throttle breaker is module-level, and these tests share
  // ONE tokenizer module instance across describe blocks (fresh() is a cached
  // dynamic import) — failures from unrelated scenarios would otherwise
  // accumulate and trip the circuit mid-file (every later test would fail
  // fast into a v:9 placeholder). Importing here (not statically) resolves
  // the same registry instance the tests' fresh() imports use, even after
  // vi.resetModules() in the dedup describe.
  const { resetDriveCircuitBreakerForTests } =
    await import("./driveRangeTokenizer");
  resetDriveCircuitBreakerForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
});
describe("getTrackMetadata real metadata fetch", () => {
  const fresh = () => import("./metadata");
  it("cache-first: an IDB real entry is returned without any network call", async () => {
    putCacheRow(
      metadataRowKey("cached-id"),
      makeRealEntry({ title: "From Cache", size: 2048 }),
    );
    const { getTrackMetadata } = await fresh();
    const { mock } = makeFetchMock(buildMp3Fixture("X", "Y", "Z"));
    const r = await getTrackMetadata("cached-id", "tok", 2048, "cached.mp3");
    expect(r.title).toBe("From Cache");
    expect(r.v).toBe(8);
    expect(mock).not.toHaveBeenCalled();
  });
  it("cache-first: an in-memory entry is returned without any network call", async () => {
    const mod = await fresh();
    const { getTrackMetadata, cacheTrackMetadata: cacheMem } = mod;
    const { mock } = makeFetchMock(buildMp3Fixture("X", "Y", "Z"));
    cacheMem("mem-id", makeRealEntry({ title: "Mem Title" }));
    const r = await getTrackMetadata("mem-id", "tok", 2048, "mem.mp3");
    expect(r.title).toBe("Mem Title");
    expect(mock).not.toHaveBeenCalled();
  });
  it("successful MP3 parse returns a real v:8 entry and writes the IDB cache row", async () => {
    const fixture = buildMp3Fixture("Song Title", "Song Artist", "Song Album");
    makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("mp3-id", "tok", 2048, "song.mp3");
    expect(r.v).toBe(8);
    expect(r.title).toBe("Song Title");
    expect(r.artist).toBe("Song Artist");
    expect(r.album).toBe("Song Album");
    expect(r.durationEstimated).toBe(true);
    expect(r.pictureData).toBeNull();
    expect(r.pictureDataFull).toBeNull();
    const row = memoryStore.get(metadataRowKey("mp3-id"));
    expect(row).toBeDefined();
    const data = row?.entry as { version: number; data: CachedMetadata };
    expect(data.version).toBe(3);
    expect(data.data.v).toBe(8);
    expect(data.data.title).toBe("Song Title");
  });
  it("network failure falls back to a v:9 placeholder and logs a warning", async () => {
    makeFetchMock(new Uint8Array(0), { reject: true });
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("fail-id", "tok", 2048, "fail.mp3");
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.title).toBe("fail");
    expect(r.durationEstimated).toBe(true);
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", source: "metadata" }),
    );
  });
  // A 200 to a Range request means the server/proxy DROPPED the Range header.
  // The pipeline now answers that by buffering the file with ONE plain GET and
  // parsing it from memory; this mock returns a 200 with an EMPTY body, so the
  // full GET yields zero bytes and the parse is what fails (deterministic →
  // v:9 pinned placeholder with a warn), not the Range refusal.
  it("200 with an empty body (Range ignored, nothing to parse) falls back to a v:9 placeholder", async () => {
    const { mock } = makeFetchMock(new Uint8Array(0), { forceStatus: 200 });
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("no206-id", "tok", 2048, "no206.mp3");
    expect(r.v).toBe(V_PLACEHOLDER);
    // Head (Range, ignored) + full GET (no Range).
    expect(mock).toHaveBeenCalledTimes(2);
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn" }),
    );
  });
  it("unknown/garbage bytes fall back to a v:9 placeholder (parse failure)", async () => {
    makeFetchMock(new Uint8Array(512).fill(0xde));
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("garbage-id", "tok", 512, "garbage.mp3");
    expect(r.v).toBe(V_PLACEHOLDER);
  });
  it("m4a faststart (moov before mdat) is streamable and does not touch files", async () => {
    makeFetchMock(buildM4aFaststart());
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("m4a-fast-id", "tok", 1052, "fast.m4a");
    expect(r.v).toBe(8);
    expect(r.title).toBe("fast");
    expect(r.streamUnplayable).toBeUndefined();
    expect(filesUpdate).not.toHaveBeenCalled();
  });
  it("m4a non-faststart (mdat before moov, moov at tail) is marked streamUnplayable", async () => {
    makeFetchMock(buildM4aNonFaststart(200_000));
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("m4a-slow-id", "tok", 200_000, "slow.m4a");
    expect(r.v).toBe(8);
    expect(r.title).toBe("slow");
    expect(r.streamUnplayable).toBe(true);
    // D19: the flag lives ONLY in the cached entry — the pipeline no longer
    // writes a files row (no reader ever read files.metadata.streamUnplayable;
    // the pre-play gate reads the memory cache).
    expect(filesUpdate).not.toHaveBeenCalled();
    // The cached entry (memory + IDB row) must carry the flag so the player's
    // pre-play gate sees it without a second parse.
    const idbRow = memoryStore.get(metadataRowKey("m4a-slow-id"));
    const idbData = idbRow?.entry as
      { version: number; data: CachedMetadata } | undefined;
    expect(idbData?.data.v).toBe(8);
    expect(idbData?.data.streamUnplayable).toBe(true);
  });
  it(".aac file whose head is an MP4 container parses as m4a (magic bytes win, no ADTS short-circuit)", async () => {
    // AAC-in-MP4 mislabel: detectFormat is magic-bytes-only — the ftyp check
    // precedes the ADTS syncword check and the extension is only consulted
    // for .opus — so a .aac-named file with an MP4 head takes the NORMAL m4a
    // parse path. If detection ever forced ".aac" → the ADTS short-circuit,
    // this would return the v:9 placeholder instead of a parsed v:8 entry.
    makeFetchMock(buildM4aFaststart());
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("aac-in-mp4", "tok", 1052, "song.aac");
    expect(r.v).toBe(8);
    expect(r.title).toBe("song");
  });
  it("unknown size (0) returns a placeholder without any fetch", async () => {
    const { getTrackMetadata } = await fresh();
    const { mock } = makeFetchMock(new Uint8Array(0));
    const r = await getTrackMetadata("no-size-id", "tok", 0, "nosize.mp3");
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.title).toBe("nosize");
    expect(mock).not.toHaveBeenCalled();
    const r2 = await getTrackMetadata(
      "no-size-id2",
      "tok",
      undefined,
      "nosize2.mp3",
    );
    expect(r2.v).toBe(V_PLACEHOLDER);
    expect(mock).not.toHaveBeenCalled();
  });
  it("AAC (ADTS) returns a placeholder without fetching beyond the head", async () => {
    const head = new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0x00, 0x00, 0x00]);
    const { getTrackMetadata } = await fresh();
    const { mock } = makeFetchMock(head);
    const r = await getTrackMetadata("aac-id", "tok", 4096, "song.aac");
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(filesUpdate).not.toHaveBeenCalled();
  });
  it("AAC placeholder carries the known file size (regression: placeholder dropped size)", async () => {
    const head = new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0x00, 0x00, 0x00]);
    const { getTrackMetadata } = await fresh();
    makeFetchMock(head);
    const r = await getTrackMetadata("aac-size-id", "tok", 4096, "song.aac");
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.size).toBe(4096);
  });
  it("network-failure placeholder carries the known file size", async () => {
    makeFetchMock(new Uint8Array(0), { reject: true });
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("fail-size-id", "tok", 2048, "fail.mp3");
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.size).toBe(2048);
  });
  it("size-unknown placeholder carries NO size field (undefined, not 0)", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(new Uint8Array(0));
    const r = await getTrackMetadata("no-size-id3", "tok", 0, "nosize3.mp3");
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.size).toBeUndefined();
  });
  it("forceNetwork bypasses the memory cache and re-fetches", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3Fixture("Forced Title", "Forced Artist", "Forced Album"),
    );
    cacheTrackMetadata("force-id", makeRealEntry({ title: "Stale" }));
    const r = await getTrackMetadata(
      "force-id",
      "tok",
      2048,
      "force.mp3",
      undefined,
      true,
    );
    expect(r.title).toBe("Forced Title");
    expect(r.v).toBe(8);
  });
  it("MP3 without ID3v2 tags falls back to filename title and Unknown Artist", async () => {
    const noTags = new Uint8Array(2048);
    noTags.set([0xff, 0xfb, 0x90, 0x00, ...new Array<number>(413).fill(0)], 0);
    makeFetchMock(noTags);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("untagged-id", "tok", 2048, "My Song.mp3");
    expect(r.title).toBe("My Song");
    expect(r.artist).toBe("Unknown Artist");
    expect(r.v).toBe(8);
  });
});
describe("getTrackMetadata when the server ignores Range (200)", () => {
  const fresh = () => import("./metadata");
  it("small MP3: ONE full GET without Range, body of the ignored 200 canceled, parsed v:8", async () => {
    const fixture = buildMp3Fixture(
      "Ignored Title",
      "Ignored Artist",
      "Ignored Album",
    );
    const { mock, calls } = makeRangeIgnoredFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "range-ignored-id",
      "tok",
      2048,
      "ignored.mp3",
    );
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.title).toBe("Ignored Title");
    expect(r.artist).toBe("Ignored Artist");
    expect(r.outcome).toBe("success");
    // Exactly two requests: the head range (answered 200) + the full GET.
    expect(mock).toHaveBeenCalledTimes(2);
    expect(calls[0]?.range).toBe("bytes=0-2047");
    // The abandoned 200 body must be dropped, not left downloading.
    expect(calls[0]?.canceled).toBe(true);
    // The fallback GET sends NO Range header at all.
    expect(calls[1]?.range).toBeNull();
    expect(calls[1]?.url).toContain("/drive-stream/range-ignored-id");
  });
  it("m4a faststart: parsed whole from bytes, still streamable, no files.update", async () => {
    const fixture = buildM4aFaststart(200_000);
    const { mock } = makeRangeIgnoredFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "range-ignored-m4a",
      "tok",
      200_000,
      "ok.m4a",
    );
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.title).toBe("ok");
    expect(r.streamUnplayable).toBeUndefined();
    expect(filesUpdate).not.toHaveBeenCalled();
    expect(mock).toHaveBeenCalledTimes(2);
  });
  it("above the whole-file cap: v:9 unsupported but NOT pinned, cooldown gates the re-mount", async () => {
    const fixture = buildMp3Fixture("Big", "Big Artist", "Big Album");
    // The declared size is what decides: no full GET is even attempted.
    const size = 30 * 1024 * 1024;
    const { mock } = makeRangeIgnoredFetchMock(fixture);
    const { getTrackMetadata, metadataCache } = await fresh();
    const r = await getTrackMetadata(
      "range-ignored-big",
      "tok",
      size,
      "big.mp3",
    );
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.outcome).toBe("unsupported");
    expect(r.size).toBe(size);
    // ONE request only: the head range. No whole-file download was attempted.
    expect(mock).toHaveBeenCalledTimes(1);
    // NOT pinned: a server/proxy that starts honoring Range again must recover.
    expect(metadataCache.get("range-ignored-big")).toBeUndefined();
    // A cooldown was set, so a re-mount inside the window issues no request.
    const again = await getTrackMetadata(
      "range-ignored-big",
      "tok",
      size,
      "big.mp3",
    );
    expect(again.v).toBe(V_PLACEHOLDER);
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it("a normal 206 server keeps the single-request head fetch (no full GET)", async () => {
    const fixture = buildMp3Fixture(
      "Range Title",
      "Range Artist",
      "Range Album",
    );
    const { mock, calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("normal-range-id", "tok", 2048, "n.mp3");
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.title).toBe("Range Title");
    // Pinned guard against the fallback firing on a healthy server: the small
    // file is fully served by the head request, so there is no second GET.
    expect(mock).toHaveBeenCalledTimes(1);
    expect(calls.every((c) => c.range !== null)).toBe(true);
  });
});
describe("metadata fetch disabled (settings toggle OFF)", () => {
  const fresh = () => import("./metadata");
  const KEY = "drplay_metadata_fetch_enabled";
  // This file runs in the node env (no DOM Storage), but the settings module
  // reads the toggle through the REAL localStorage API — the stub is what the
  // guard actually reads.
  function stubLocalStorage(initial: Record<string, string> = {}) {
    const store = new Map<string, string>(Object.entries(initial));
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    });
    return store;
  }
  it("OFF: size>0 with no cached entry returns a placeholder — no fetch, no parse, no cache write", async () => {
    stubLocalStorage({ [KEY]: "false" });
    const fixture = buildMp3Fixture("Hidden", "Hidden", "Hidden");
    const { getTrackMetadata, metadataCache } = await fresh();
    const { mock } = makeFetchMock(fixture);
    const mm = await import("music-metadata");
    const parseSpy = vi.mocked(mm.parseFromTokenizer);
    parseSpy.mockClear();
    const r = await getTrackMetadata("off-id", "tok", 2048, "off.mp3");
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.title).toBe("off");
    expect(r.size).toBe(2048);
    // C18: OFF is its own outcome ("disabled"), NOT "unsupported" — the file is
    // parseable, the user just turned fetching off. Final, never provisional.
    expect(r.outcome).toBe("disabled");
    expect(r.provisional).toBe(false);
    expect(mock).not.toHaveBeenCalled();
    expect(parseSpy).not.toHaveBeenCalled();
    // No placeholder pinning: the mem cache stays empty so turning the toggle
    // back ON refetches instead of serving the OFF placeholder forever.
    expect(metadataCache.get("off-id")).toBeUndefined();
    expect(tokenizerConstructions).toHaveLength(0);
  });
  it("OFF: an already-cached IDB entry is still served (cache is not gated by the toggle)", async () => {
    stubLocalStorage({ [KEY]: "false" });
    putCacheRow(
      metadataRowKey("off-cached-id"),
      makeRealEntry({ title: "Cached While Off", size: 2048 }),
    );
    const { getTrackMetadata } = await fresh();
    const { mock } = makeFetchMock(buildMp3Fixture("X", "Y", "Z"));
    const r = await getTrackMetadata(
      "off-cached-id",
      "tok",
      2048,
      "cached.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Cached While Off");
    // The toggle gates only NEW fetches: a cached entry keeps its own outcome
    // (a legacy row here) and is never relabelled "disabled".
    expect(r.outcome).toBeUndefined();
    expect(mock).not.toHaveBeenCalled();
  });
  it("OFF then back ON: the next call fetches for real (no stale placeholder pin)", async () => {
    const store = stubLocalStorage({ [KEY]: "false" });
    const fixture = buildMp3Fixture(
      "Back On",
      "Back On Artist",
      "Back On Album",
    );
    const { getTrackMetadata, metadataCache } = await fresh();
    const { mock } = makeFetchMock(fixture);
    const off = await getTrackMetadata("toggle-id", "tok", 2048, "toggle.mp3");
    expect(off.v).toBe(V_PLACEHOLDER);
    expect(off.title).toBe("toggle");
    expect(off.outcome).toBe("disabled");
    expect(metadataCache.get("toggle-id")).toBeUndefined();
    expect(mock).not.toHaveBeenCalled();
    store.set(KEY, "true");
    const on = await getTrackMetadata("toggle-id", "tok", 2048, "toggle.mp3");
    expect(on.v).toBe(8);
    expect(on.title).toBe("Back On");
    expect(mock).toHaveBeenCalled();
  });
});
