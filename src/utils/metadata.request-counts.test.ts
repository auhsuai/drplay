import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { MetadataCacheRow } from "../db/db";
import { clearAllMetadataCache, LARGE_FILE_THRESHOLD, V_PLACEHOLDER, TAG_BUDGET_MAX } from "./metadata";
import { METADATA_NETWORK_COOLDOWN_MS, REAL_METADATA_VERSION, HEAD_TAG_FETCH_BYTES } from "./metadata/constants";
import { BUDGET_CAP, HEAD_BYTES, REQUEST_TIMEOUT_MS, TAIL_BYTES } from "./driveRangeTokenizer";
import swSource from "../../public/sw.js?raw";
import { captureError } from "./errorLog";
import { compressCoverVariants, FULL_MAX_SIZE } from "./coverCompress";
import { memoryStore, makeJpeg, buildHugeTagMp3, fourCC, buildM4aFaststart, makeFetchMock } from "./metadata.testUtils";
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
describe("getTrackMetadata request-count pins (baseline for the fetch-budget slices)", () => {
  const fresh = () => import("./metadata");
  function mockCompress(thumbBytes: Uint8Array, fullBytes: Uint8Array) {
    vi.mocked(compressCoverVariants).mockImplementation(
      (_data, _fmt, variants) =>
        Promise.resolve(
          variants.map((v) => ({
            ok: true as const,
            result: {
              data: v.maxSize >= FULL_MAX_SIZE ? fullBytes : thumbBytes,
              format: "image/jpeg",
              keptOriginal: false,
            },
          })),
        ),
    );
  }
  const RANGE_RE = /bytes=(\d+)-(\d+)/;
  function rangeStart(range: string | null): number {
    const m = RANGE_RE.exec(range ?? "");
    return m ? Number(m[1]) : -1;
  }
  function rangeEnd(range: string | null): number {
    const m = RANGE_RE.exec(range ?? "");
    return m ? Number(m[2]) : -1;
  }
  // Total payload bytes over the wire for a call list (each Range is inclusive).
  // Pinned alongside the request count so a slice that keeps the count but
  // widens a range (e.g. a bigger cover slack) still shows up as a diff.
  function fetchedBytes(calls: Array<{ range: string | null }>): number {
    return calls.reduce(
      (sum, c) => sum + (rangeEnd(c.range) - rangeStart(c.range) + 1),
      0,
    );
  }
  // WAV (RIFF/WAVE) with a PCM fmt chunk + a data chunk filling the rest of the
  // file. Little-endian fields (RIFF is LE; u32be above is only for MP4/ID3).
  function u16le(n: number): number[] {
    return [n & 0xff, (n >>> 8) & 0xff];
  }
  function u32le(n: number): number[] {
    return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
  }
  function buildWav(totalBytes: number): Uint8Array {
    const dataLen = totalBytes - 44;
    const out = new Uint8Array(totalBytes);
    out.set(fourCC("RIFF"), 0);
    out.set(u32le(totalBytes - 8), 4);
    out.set(fourCC("WAVE"), 8);
    out.set(fourCC("fmt "), 12);
    out.set(u32le(16), 16); // fmt chunk size
    out.set(u16le(1), 20); // PCM
    out.set(u16le(2), 22); // 2 channels
    out.set(u32le(44_100), 24); // sample rate
    out.set(u32le(176_400), 28); // byte rate (44100 * 2ch * 2 bytes)
    out.set(u16le(4), 32); // block align
    out.set(u16le(16), 34); // bits per sample
    out.set(fourCC("data"), 36);
    out.set(u32le(dataLen), 40);
    return out;
  }
  beforeEach(() => {
    vi.mocked(compressCoverVariants).mockReset();
    mockCompress(new Uint8Array([1, 2, 3]), new Uint8Array([9, 8, 7]));
  });
  it("MP3 with a 600KB ID3v2 tag in an 8MB file: 2 requests (head + EOF probe, no slack remainder)", async () => {
    // Tag body 600KB (well INSIDE the 1.5MB blind head — the tag itself needs
    // no second request), MP3 frames right after the tag, rest of the 8MB file
    // claimed via virtualSize (zeros, never materialized).
    const virtualSize = 8 * 1024 * 1024;
    const tagBodyBytes = 600 * 1024;
    const tagged = buildHugeTagMp3(tagBodyBytes, {
      title: "Pin Tag Song",
      artist: "Pin Tag Artist",
      album: "Pin Tag Album",
      image: makeJpeg(),
    });
    // buildHugeTagMp3 already appends ONE MPEG frame; add three more so the
    // parser reaches its frameCount===4 CBR quit path and derives the duration
    // from the size (exactly like the 4MB CBR case). With fewer frames the
    // parser can fall through to a sync scan of the 8MB zero region, which
    // would inflate the count for a reason unrelated to the prefetch logic
    // under pin.
    const frame = [0xff, 0xfb, 0x90, 0x00, ...new Array<number>(413).fill(0)];
    const body = new Uint8Array(tagged.length + frame.length * 3);
    body.set(tagged, 0);
    for (let i = 0; i < 3; i += 1) {
      body.set(frame, tagged.length + i * frame.length);
    }
    const { calls } = makeFetchMock(body, { virtualSize });
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "pin-req-mp3-tag600k",
      "tok",
      virtualSize,
      "pin-tag.mp3",
    );
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.title).toBe("Pin Tag Song");
    expect(calls).toHaveLength(2);
    // Request 1 — blind head: [0, 1.5MB) in ONE range request.
    expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
    // C12 CONTRACT CHANGE (was 3 requests): the remainder prefetch now ends at
    // the chunk boundary containing the last tag byte — alignUp(614410) =
    // 655360, still INSIDE the 1.5MB blind head — so it never fires.
    // COVER_SLACK_BYTES (1MB) only widens the raised-BUDGET threshold now; it
    // no longer pushes a pure-slack range request past the head (that request
    // used to run to 1662985).
    // Request 2 — scanAppendingHeaders EOF probe (music-metadata core, NOT
    // gated by skipPostHeaders): hasID3v1Header reads 3 bytes at size-128 and
    // the APEv2 footer read touches size-32, so the LAST 64KB chunk is fetched.
    expect(calls[1]?.range).toBe(
      `bytes=${String(virtualSize - 65_536)}-${String(virtualSize - 1)}`,
    );
    // Bytes on the wire: 1.5MB head + 64KB probe.
    expect(fetchedBytes(calls)).toBe(HEAD_TAG_FETCH_BYTES + 65_536);
  });
  it("MP3 with a ~1.9MB ID3v2 tag in an 8MB file: the remainder prefetch stops at the tag's chunk boundary (no 1MB cover slack)", async () => {
    // The tag now spills past the 1.5MB blind head, so the remainder prefetch
    // DOES fire — but it must end at the last tag byte (tagEnd - 1), not at
    // tagEnd + COVER_SLACK_BYTES (which used to widen it by another 1MB of
    // slack no parser reads).
    const virtualSize = 8 * 1024 * 1024;
    const tagBodyBytes = 1_900_000;
    const tagged = buildHugeTagMp3(tagBodyBytes, {
      title: "Pin Tag 1.9MB",
      artist: "Pin Tag Artist",
      album: "Pin Tag Album",
      image: makeJpeg(),
    });
    // Same 4-frame shape as the 600KB pin: the parser quits after frameCount
    // === 4 and derives the CBR duration from the size, so no audio sync scan
    // of the 8MB zero region inflates the count.
    const frame = [0xff, 0xfb, 0x90, 0x00, ...new Array<number>(413).fill(0)];
    const body = new Uint8Array(tagged.length + frame.length * 3);
    body.set(tagged, 0);
    for (let i = 0; i < 3; i += 1) {
      body.set(frame, tagged.length + i * frame.length);
    }
    const { calls } = makeFetchMock(body, { virtualSize });
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "pin-req-mp3-tag1.9m",
      "tok",
      virtualSize,
      "pin-tag-1.9m.mp3",
    );
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.title).toBe("Pin Tag 1.9MB");
    // Request 1 — blind head.
    expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
    // Request 2 — the tag remainder, ending at the 64KB CHUNK BOUNDARY that
    // contains the last tag byte (alignUp(1_900_010) = 1_900_544 = 29 x 64KB),
    // so prefetchRange seeds that chunk in FULL. C12: with the old
    // COVER_SLACK_BYTES threshold this ran to 1572864-2948585 (tagEnd + 1MB - 1);
    // stopping exactly at tagEnd-1 would leave chunk 28 half-covered
    // (uncacheable) and cost one more request.
    expect(calls[1]?.range).toBe(
      `bytes=${String(HEAD_TAG_FETCH_BYTES)}-${String(29 * 65_536 - 1)}`,
    );
    expect(rangeEnd(calls[1]?.range ?? null)).toBe(29 * 65_536 - 1);
    // Request 3 — scanAppendingHeaders EOF probe (ParserFactory runs it BEFORE
    // the format parse), the last 64KB chunk.
    expect(calls[2]?.range).toBe(
      `bytes=${String(virtualSize - 65_536)}-${String(virtualSize - 1)}`,
    );
    // Request 4 — the 4 MPEG frames (1_668B) start at tagEnd = 1_900_010 and
    // cross into chunk 29 (1_900_544+), which the tag prefetch does not cover:
    // one aligned chunk read (chunk 28 IS a cache hit now, that is the win).
    expect(calls).toHaveLength(4);
    expect(calls[3]?.range).toBe(
      `bytes=${String(29 * 65_536)}-${String(30 * 65_536 - 1)}`,
    );
    // 1.5MB head + (alignUp(tagEnd) - 1.5MB) tag remainder + 64KB probe + 64KB
    // audio chunk = 2_031_616 bytes.
    expect(fetchedBytes(calls)).toBe(
      HEAD_TAG_FETCH_BYTES + (29 * 65_536 - HEAD_TAG_FETCH_BYTES) + 2 * 65_536,
    );
  });
  it("m4a faststart 8MB (moov before mdat): 2 requests (head + EOF probe), no tail prewarm", async () => {
    const virtualSize = 8 * 1024 * 1024;
    const fixture = buildM4aFaststart(virtualSize);
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "pin-req-m4a-faststart-8m",
      "tok",
      fixture.length,
      "fast-8m.m4a",
    );
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.streamUnplayable).toBeUndefined();
    expect(filesUpdate).not.toHaveBeenCalled();
    expect(calls).toHaveLength(2);
    // Request 1 — blind head. It already covers ftyp + moov, so the box walk
    // sees moovBeforeMdat and the non-faststart tail prewarm (prefetchM4aTail
    // Range) does NOT fire: a faststart file never pays the 1MB tail request.
    expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
    // Request 2 — the same scanAppendingHeaders EOF probe as every format
    // (one last 64KB chunk), NOT a tail prewarm.
    expect(calls[1]?.range).toBe(
      `bytes=${String(virtualSize - 65_536)}-${String(virtualSize - 1)}`,
    );
    expect(fetchedBytes(calls)).toBe(HEAD_TAG_FETCH_BYTES + 65_536);
  });
  it("WAV 3MB (no format-specific prefetch branch): 2 requests (head + EOF probe)", async () => {
    const totalBytes = 3 * 1024 * 1024;
    const fixture = buildWav(totalBytes);
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "pin-req-wav-3m",
      "tok",
      fixture.length,
      "pin-3m.wav",
    );
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.title).toBe("pin-3m");
    // The WaveParser derives the duration from the data chunk header alone
    // (chunkSize / blockAlign / sampleRate) — no audio-region read.
    expect(r.durationEstimated).toBe(false);
    expect(r.duration).toBeCloseTo((totalBytes - 44) / 4 / 44_100, 6);
    expect(calls).toHaveLength(2);
    // Request 1 — blind head (fetchPipeline has no wav branch: nothing beyond
    // the head is prefetched, so the declaration-covered tag / picture /
    // tail logic never runs for a WAV).
    expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
    // Request 2 — scanAppendingHeaders EOF probe. The parser only ignore()s
    // past the data chunk (position-only, no fetch), so the probe is the ONLY
    // read outside the head.
    expect(calls[1]?.range).toBe(
      `bytes=${String(totalBytes - 65_536)}-${String(totalBytes - 1)}`,
    );
    expect(fetchedBytes(calls)).toBe(HEAD_TAG_FETCH_BYTES + 65_536);
  });
});
describe("frozen survival constants", () => {
  it("Fix E large-file threshold: 104857600 (100MB) — production timeouts clustered at 152-297MB, nothing below 101MB", () => {
    expect(LARGE_FILE_THRESHOLD).toBe(104_857_600);
  });
  it("tokenizer regions: HEAD_BYTES 131072 (128KB head), TAIL_BYTES 1048576 (1MB moov tail), BUDGET_CAP 20971520 (20MB default fetch budget)", () => {
    expect(HEAD_BYTES).toBe(131_072);
    expect(TAIL_BYTES).toBe(1_048_576);
    expect(BUDGET_CAP).toBe(20 * 1024 * 1024);
  });
  it("ID3v2 raised tag budget: TAG_BUDGET_MAX 33554432 (32MB hard cap above the 20MB default)", () => {
    expect(TAG_BUDGET_MAX).toBe(32 * 1024 * 1024);
  });
  it("cache-entry versions: V_PLACEHOLDER 9 and REAL_METADATA_VERSION 8 — searchEngine visibility (v<9) and persisted-IDB compat depend on the exact values", () => {
    expect(V_PLACEHOLDER).toBe(9);
    expect(REAL_METADATA_VERSION).toBe(8);
  });
  it("per-file network cooldown: METADATA_NETWORK_COOLDOWN_MS 60000 — outlasts Drive's 30±5s first-byte delay to stop the re-hang loop", () => {
    expect(METADATA_NETWORK_COOLDOWN_MS).toBe(60_000);
  });
  it("range-fetch timeout: REQUEST_TIMEOUT_MS 45000 — must exceed Drive's 30±5s first-byte latency with margin, else healthy slow fetches abort", () => {
    expect(REQUEST_TIMEOUT_MS).toBe(45_000);
  });
  it("sw.js total-size cache: TOTAL_SIZE_CACHE_LIMIT 1000 (was 100) — long sessions must not evict totals that closed-range 206 Content-Range synthesis depends on", () => {
    // public/sw.js cannot import TS; read the literal from the source text
    // (same ?raw pattern as swMime.test.ts) so the guard covers the SW copy.
    const m = /const TOTAL_SIZE_CACHE_LIMIT = (\d+);/.exec(swSource);
    expect(m?.[1]).toBe("1000");
  });
});