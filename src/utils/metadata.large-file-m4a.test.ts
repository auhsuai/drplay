import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { MetadataCacheRow } from "../db/db";
import { clearAllMetadataCache } from "./metadata";
import { REAL_METADATA_VERSION, HEAD_TAG_FETCH_BYTES } from "./metadata/constants";

import { captureError } from "./errorLog";
import { compressCoverVariants, FULL_MAX_SIZE } from "./coverCompress";
import { memoryStore, syncsafe32, id3Frame, makeJpeg, apicFrame, u32be, fourCC, mp4Box, makeFetchMock } from "./metadata.testUtils";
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
  it("90MB file (below threshold) keeps the full parse path — Xing duration, blind head + EOF probe", async () => {
      const fixture = buildLargeMp3({
        title: "Mid Song",
        artist: "Mid Artist",
        album: "Mid Album",
        image: makeJpeg(),
        withXing: true,
        numFrames: 1_000,
      });
      const { calls } = makeFetchMock(fixture);
      const { getTrackMetadata } = await fresh();
  
      const r = await getTrackMetadata(
        "below-threshold",
        "tok",
        90 * 1024 * 1024,
        "mid.mp3",
      );
      expect(r.v).toBe(8);
      expect(r.duration).toBeCloseTo((1_000 * 1152) / 44100, 6);
      // SLICE 2 CONTRACT CHANGE: the blind 1.5MB head replaced the 128KB head +
      // byte-0 tag refetch (3 requests → 2). The remaining tail request is the
      // pre-existing scanAppendingHeaders EOF probe (music-metadata core, NOT
      // gated by skipPostHeaders): exactly ONE last-64KB chunk, no ID3v1
      // tag-parse and no chunk-scan of the body (old contract asserted that a
      // tail read fires; it still does — but it is now only the probe).
      expect(calls).toHaveLength(2);
      expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
      expect(calls[1]?.range).toBe(
        `bytes=${String(90 * 1024 * 1024 - 65536)}-${String(90 * 1024 * 1024 - 1)}`,
      );
    });
  it("4MB MP3 VBR without Xing: duration 0 + estimated, only head + EOF-probe requests (no audio scan)", async () => {
      // Virtual 4MB file, only the head materialized: any duration scan past
      // the 1.5MB blind head shows up as ~39 extra 64KB chunk requests.
      const virtualSize = 4 * 1024 * 1024;
      const fixture = buildLargeMp3({
        title: "Small VBR Song",
        artist: "Small VBR Artist",
        album: "Small VBR Album",
        image: makeJpeg(),
        withXing: false,
        numFrames: 0,
        vbr: true,
      });
      const { calls } = makeFetchMock(fixture, { virtualSize });
      const { getTrackMetadata } = await fresh();
  
      const r = await getTrackMetadata(
        "small-vbr-noxing",
        "tok",
        virtualSize,
        "vbr.mp3",
      );
      expect(r.v).toBe(8);
      expect(r.title).toBe("Small VBR Song");
      // No Xing tag and no CBR proof — the only honest duration is "unknown":
      // 0 + estimated (the old duration:true scanned the whole file for it).
      expect(r.duration).toBe(0);
      expect(r.durationEstimated).toBe(true);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
      expect(calls[1]?.range).toBe(
        `bytes=${String(virtualSize - 65536)}-${String(virtualSize - 1)}`,
      );
    });
  it("4MB MP3 with Xing: exact Xing duration, only head + EOF-probe requests (slice-2 pattern)", async () => {
      const virtualSize = 4 * 1024 * 1024;
      const fixture = buildLargeMp3({
        title: "Small Xing Song",
        artist: "Small Xing Artist",
        album: "Small Xing Album",
        image: makeJpeg(),
        withXing: true,
        numFrames: 1_000,
      });
      const { calls } = makeFetchMock(fixture, { virtualSize });
      const { getTrackMetadata } = await fresh();
  
      const r = await getTrackMetadata(
        "small-xing",
        "tok",
        virtualSize,
        "xing.mp3",
      );
      expect(r.v).toBe(8);
      expect(r.durationEstimated).toBe(false);
      expect(r.duration).toBeCloseTo((1_000 * 1152) / 44100, 6);
      // The parser quits at frame 4 (duration already set by the Xing tag):
      // re-enabling a stream scan here would blow past 2 requests.
      expect(calls).toHaveLength(2);
      expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
      expect(calls[1]?.range).toBe(
        `bytes=${String(virtualSize - 65536)}-${String(virtualSize - 1)}`,
      );
    });
  it("4MB CBR MP3 (small, no Xing): exact size-derived duration, only head + EOF-probe requests", async () => {
      const virtualSize = 4 * 1024 * 1024;
      const fixture = buildLargeCbrMp3({
        title: "Small CBR Song",
        artist: "Small CBR Artist",
        album: "Small CBR Album",
        image: makeJpeg(),
      });
      const { calls } = makeFetchMock(fixture.bytes, { virtualSize });
      const { getTrackMetadata } = await fresh();
  
      const r = await getTrackMetadata(
        "small-cbr",
        "tok",
        virtualSize,
        "cbr.mp3",
      );
      expect(r.v).toBe(8);
      expect(r.durationEstimated).toBe(false);
      // finalize() derives CBR duration from the (non-clamped) tokenizer size.
      const expectedDuration =
        (Math.round((virtualSize - fixture.tagEnd) / FRAME_BYTES) * 1152) / 44100;
      expect(r.duration).toBeCloseTo(expectedDuration, 6);
      expect(r.duration).toBeGreaterThan(0);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
      expect(calls[1]?.range).toBe(
        `bytes=${String(virtualSize - 65536)}-${String(virtualSize - 1)}`,
      );
    });
  it("LARGE m4a (150MB) with moov at the tail: clamped head-only fetch, no tail request, no streamUnplayable marking", async () => {
      // head = ftyp + an mdat box whose declared length spans the rest of the
      // virtual 150MB file (the moov sits at the tail — outside the clamped
      // head and never materialized in the fixture, mirroring buildSparseMp3:
      // the tail is claimed via virtualSize and reads past the head would come
      // back zero-filled, so any tail fetch would show up as a 2nd+ request).
      const ftyp = mp4Box("ftyp", [
        ...fourCC("isom"),
        0x00,
        0x00,
        0x02,
        0x00,
        ...fourCC("isom"),
      ]);
      const head = new Uint8Array(HEAD_BYTES);
      head.set(ftyp, 0);
      const mdatLength = LARGE_VIRTUAL_SIZE - ftyp.length;
      head.set([...u32be(mdatLength), ...fourCC("mdat")], ftyp.length);
      const { calls } = makeFetchMock(head, { virtualSize: LARGE_VIRTUAL_SIZE });
      const { getTrackMetadata } = await fresh();
  
      const r = await getTrackMetadata(
        "large-m4a-moov-tail",
        "tok",
        LARGE_VIRTUAL_SIZE,
        "Big Song.m4a",
      );
      // CHARACTERIZATION (actual behavior): the clamped parse does NOT fail —
      // music-metadata's MP4Parser treats the clamped EOF as end-of-atoms
      // (peekToken catch → break), resolves with empty metadata, and the
      // pipeline caches a v:8 entry carrying the stripped filename with
      // duration 0 / estimated. The Fix E comment in fetchPipeline.ts ("fails
      // its parse (placeholder)") is inaccurate on the v:9 part — changing
      // this to a placeholder would be a deliberate prod decision.
      expect(r.v).toBe(REAL_METADATA_VERSION);
      expect(r.title).toBe("Big Song");
      // The bogus clamped-size duration must never surface.
      expect(r.duration).toBe(0);
      expect(r.durationEstimated).toBe(true);
      expect(r.streamUnplayable).toBeUndefined();
      // Fix E skip: the non-faststart scan never runs for large files — no
      // files row write with streamUnplayable, and no 1MB tail fetch either.
      expect(filesUpdate).not.toHaveBeenCalled();
      // The clamped head prefetch is the ONLY request: no tag-region, no tail.
      expect(calls).toHaveLength(1);
      expect(calls[0]?.range).toBe("bytes=0-131071");
    });
});