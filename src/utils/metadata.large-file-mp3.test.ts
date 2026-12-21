import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { MetadataCacheRow } from "../db/db";
import { clearAllMetadataCache } from "./metadata";
import { HEAD_TAG_FETCH_BYTES } from "./metadata/constants";

import { captureError } from "./errorLog";
import { compressCoverVariants, FULL_MAX_SIZE } from "./coverCompress";
import { memoryStore, syncsafe32, id3Frame, makeJpeg, apicFrame, u32be, makeFetchMock } from "./metadata.testUtils";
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
describe("getTrackMetadata large-file head-only parse (Fix E)", () => {
  const fresh = () => import("./metadata");
  const LARGE_VIRTUAL_SIZE = 150 * 1024 * 1024;
  const HEAD_BYTES = 131_072;
  const FRAME_BYTES = 417;
  function rangeStart(range: string | null): number {
      const m = /bytes=(\d+)-/.exec(range ?? "");
      return m ? Number(m[1]) : -1;
    }
  const FRAME_BYTES_BY_BYTE2: Record<number, number> = {
      0x90: 417, // 128kbps
      0xa0: 522, // 160kbps
    };
  function buildMpegFrame(
      withXing: boolean,
      numFrames: number,
      byte2 = 0x90,
    ): number[] {
      const header = [0xff, 0xfb, byte2, 0x00];
      const sideInfo = new Array<number>(32).fill(0);
      const frameBytes = FRAME_BYTES_BY_BYTE2[byte2] ?? FRAME_BYTES;
      if (!withXing) {
        return [
          ...header,
          ...sideInfo,
          ...new Array<number>(frameBytes - 4 - 32).fill(0),
        ];
      }
      const xing = [
        ...Array.from("Xing", (c) => c.charCodeAt(0)),
        0x00,
        0x00,
        0x00,
        0x03, // flags: numFrames + streamSize present
        ...u32be(numFrames),
        // streamSize must be NONZERO: music-metadata only trusts a Xing
        // duration when `infoTag.streamSize` is truthy (MpegParser.js).
        ...u32be(numFrames * FRAME_BYTES),
      ];
      return [
        ...header,
        ...sideInfo,
        ...xing,
        ...new Array<number>(FRAME_BYTES - 4 - 32 - xing.length).fill(0),
      ];
    }
  function buildId3v2Tag(
      title: string,
      artist: string,
      album: string,
      image: Uint8Array,
    ): number[] {
      const frames = [
        ...id3Frame("TIT2", title),
        ...id3Frame("TPE1", artist),
        ...id3Frame("TALB", album),
        ...apicFrame(image),
      ];
      return [
        0x49,
        0x44,
        0x33,
        0x03,
        0x00,
        0x00,
        ...syncsafe32(frames.length),
        ...frames,
      ];
    }
  function buildLargeMp3(opts: {
      title: string;
      artist: string;
      album: string;
      image: Uint8Array;
      withXing: boolean;
      numFrames: number;
      vbr?: boolean;
    }): Uint8Array {
      const { title, artist, album, image, withXing, numFrames, vbr } = opts;
      const tag = buildId3v2Tag(title, artist, album, image);
      // vbr: frames 2-4 carry a different bitrate (0xA0 = 160kbps vs 128kbps)
      // so music-metadata never classifies the stream as CBR.
      const frame = buildMpegFrame(withXing, numFrames);
      const vbrFrame = buildMpegFrame(withXing, numFrames, 0xa0);
      const rest = vbr ? [vbrFrame, vbrFrame, vbrFrame] : [frame, frame, frame];
      const body = [...tag, ...frame, ...rest.flat()];
      const out = new Uint8Array(200 * 1024);
      out.set(body, 0);
      return out;
    }
  function buildLargeCbrMp3(opts: {
      title: string;
      artist: string;
      album: string;
      image: Uint8Array;
    }): { bytes: Uint8Array; tagEnd: number } {
      const { title, artist, album, image } = opts;
      const tag = buildId3v2Tag(title, artist, album, image);
      const frame = buildMpegFrame(false, 0);
      const body = [...tag, ...frame, ...frame, ...frame, ...frame];
      const bytes = new Uint8Array(200 * 1024);
      bytes.set(body, 0);
      return { bytes, tagEnd: tag.length };
    }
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
  beforeEach(() => {
      vi.mocked(compressCoverVariants).mockReset();
      mockCompress(new Uint8Array([1, 2, 3]), new Uint8Array([9, 8, 7]));
    });
  it("150MB MP3 with Xing+cover at the head: v:8 entry, cover, real duration, zero tail requests", async () => {
      const fixture = buildLargeMp3({
        title: "Big Xing Song",
        artist: "Big Xing Artist",
        album: "Big Xing Album",
        image: makeJpeg(),
        withXing: true,
        numFrames: 200_000,
      });
      const { calls } = makeFetchMock(fixture);
      const { getTrackMetadata } = await fresh();
  
      const r = await getTrackMetadata(
        "large-xing",
        "tok",
        LARGE_VIRTUAL_SIZE,
        "large.mp3",
      );
      expect(r.v).toBe(8);
      expect(r.title).toBe("Big Xing Song");
      expect(r.artist).toBe("Big Xing Artist");
      expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
      expect(r.durationEstimated).toBe(false);
      expect(r.duration).toBeCloseTo((200_000 * 1152) / 44100, 6);
      for (const call of calls) {
        expect(rangeStart(call.range)).toBeLessThan(HEAD_BYTES);
      }
    });
  it("150MB MP3 WITHOUT Xing (VBR): v:8 entry with duration 0 + estimated (no bogus size-derived seconds, no tail requests)", async () => {
      const fixture = buildLargeMp3({
        title: "No Xing Song",
        artist: "No Xing Artist",
        album: "No Xing Album",
        image: makeJpeg(),
        withXing: false,
        numFrames: 0,
        vbr: true,
      });
      const { calls } = makeFetchMock(fixture);
      const { getTrackMetadata } = await fresh();
  
      const r = await getTrackMetadata(
        "large-noxing",
        "tok",
        LARGE_VIRTUAL_SIZE,
        "large.mp3",
      );
      expect(r.v).toBe(8);
      expect(r.title).toBe("No Xing Song");
      expect(r.duration).toBe(0);
      expect(r.durationEstimated).toBe(true);
      // Head-only parse: at most the head prefetch (no tag-region / tail reads).
      expect(calls.length).toBeLessThanOrEqual(2);
      for (const call of calls) {
        expect(rangeStart(call.range)).toBeLessThan(HEAD_BYTES);
      }
    });
  it("150MB MP3 WITHOUT Xing (CBR): real duration derived from the real size, zero tail/scan requests", async () => {
      const fixture = buildLargeCbrMp3({
        title: "Big CBR Song",
        artist: "Big CBR Artist",
        album: "Big CBR Album",
        image: makeJpeg(),
      });
      const { calls } = makeFetchMock(fixture.bytes);
      const { getTrackMetadata } = await fresh();
  
      const r = await getTrackMetadata(
        "large-cbr",
        "tok",
        LARGE_VIRTUAL_SIZE,
        "large.mp3",
      );
      expect(r.v).toBe(8);
      expect(r.title).toBe("Big CBR Song");
      expect(r.durationEstimated).toBe(false);
      // music-metadata finalize: round((size - mpegOffset) / frameSize) * 1152 / 44100
      const expectedDuration =
        (Math.round((LARGE_VIRTUAL_SIZE - fixture.tagEnd) / FRAME_BYTES) * 1152) /
        44100;
      expect(r.duration).toBeCloseTo(expectedDuration, 6);
      expect(r.duration).toBeGreaterThan(1000);
      // Head prefetch + the re-read of the tag region on the real-size tokenizer
      // — never a tail/scan fetch (the parser quits at the 4th frame).
      expect(calls.length).toBeLessThanOrEqual(3);
      for (const call of calls) {
        expect(rangeStart(call.range)).toBeLessThan(HEAD_BYTES);
      }
    });
  it("150MB CBR MP3 WITHOUT an ID3v2 tag stays head-clamped (duration 0, no tail fetch)", async () => {
      // No ID3v2 tag: detectFormat cannot identify the file as mp3 AND
      // music-metadata's skipPostHeaders tail-read skip needs at least one
      // parsed tag (hasAny) — so a real-size grant would range-fetch the tail.
      const frame = buildMpegFrame(false, 0);
      const body = [...frame, ...frame, ...frame, ...frame];
      const fixture = new Uint8Array(200 * 1024);
      fixture.set(body, 0);
      const { calls } = makeFetchMock(fixture);
      const { getTrackMetadata } = await fresh();
  
      const r = await getTrackMetadata(
        "large-cbr-untagged",
        "tok",
        LARGE_VIRTUAL_SIZE,
        "large.mp3",
      );
      expect(r.v).toBe(8);
      expect(r.duration).toBe(0);
      expect(r.durationEstimated).toBe(true);
      for (const call of calls) {
        expect(rangeStart(call.range)).toBeLessThan(HEAD_BYTES);
      }
    });
  it("exactly-100MB CBR file (at the threshold, NOT large): full parse path, real duration", async () => {
      const fixture = buildLargeCbrMp3({
        title: "Boundary Song",
        artist: "Boundary Artist",
        album: "Boundary Album",
        image: makeJpeg(),
      });
      const { calls } = makeFetchMock(fixture.bytes, {
        virtualSize: 100 * 1024 * 1024,
      });
      const { getTrackMetadata } = await fresh();
  
      const r = await getTrackMetadata(
        "at-threshold",
        "tok",
        100 * 1024 * 1024,
        "large.mp3",
      );
      expect(r.v).toBe(8);
      expect(r.durationEstimated).toBe(false);
      expect(r.duration).toBeCloseTo(
        (Math.round((100 * 1024 * 1024 - fixture.tagEnd) / FRAME_BYTES) * 1152) /
          44100,
        6,
      );
      // SLICE 2 CONTRACT CHANGE: the blind 1.5MB head replaced the 128KB head +
      // byte-0 tag refetch. skipPostHeaders drops the ID3v1 tag-parse for
      // tagged files, but music-metadata's core scanAppendingHeaders
      // (ParserFactory, NOT gated by skipPostHeaders) still probes fileSize-128
      // + the APE footer — ONE request for the last 64KB chunk on any
      // non-clamped file (pre-existing behavior, unchanged by the slice; old
      // contract: head + tag refetch + this same probe = 3 requests).
      expect(calls).toHaveLength(2);
      expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
      expect(calls[1]?.range).toBe(
        `bytes=${String(100 * 1024 * 1024 - 65536)}-${String(100 * 1024 * 1024 - 1)}`,
      );
    });
  it("100MB+1 CBR file (just above the threshold): real size granted, no tail fetch", async () => {
      const fixture = buildLargeCbrMp3({
        title: "Just Large Song",
        artist: "Just Large Artist",
        album: "Just Large Album",
        image: makeJpeg(),
      });
      const { calls } = makeFetchMock(fixture.bytes);
      const { getTrackMetadata } = await fresh();
  
      const r = await getTrackMetadata(
        "just-large",
        "tok",
        100 * 1024 * 1024 + 1,
        "large.mp3",
      );
      expect(r.v).toBe(8);
      expect(r.durationEstimated).toBe(false);
      expect(r.duration).toBeCloseTo(
        (Math.round((100 * 1024 * 1024 + 1 - fixture.tagEnd) / FRAME_BYTES) *
          1152) /
          44100,
        6,
      );
      expect(calls.length).toBeLessThanOrEqual(3);
      for (const call of calls) {
        expect(rangeStart(call.range)).toBeLessThan(HEAD_BYTES);
      }
    });
});