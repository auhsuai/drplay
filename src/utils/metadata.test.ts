import { expect, test, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { CachedMetadata } from "./metadata";
import type { MetadataCacheRow } from "../db/db";

const { filesUpdate, postCoverToCacheMock } = vi.hoisted(() => ({
  filesUpdate: vi.fn(() => 1),
  postCoverToCacheMock: vi.fn(() => Promise.resolve()),
}));

// Records every DriveRangeTokenizer construction (with its budgetBytes) so the
// ID3v2 budget tests can assert how many tokenizers a parse used and whether a
// raised budget was applied. budgetUsedBytes (C13) records how much of the
// ONE-per-op allowance a later tokenizer inherited from the earlier one.
const tokenizerConstructions = vi.hoisted(
  () =>
    [] as Array<{
      budgetBytes: number | undefined;
      budgetUsedBytes: number | undefined;
    }>,
);

const memoryStore = new Map<string, MetadataCacheRow>();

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

// Slice A1: auth recovery is a separate module precisely so the pipeline can
// be tested against a token refresh it controls. Default = "no new token", so
// every pre-existing test keeps the historical no-retry behavior; the 401
// tests below override it per case.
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

import {
  metadataCache,
  cacheTrackMetadata,
  clearAllMetadataCache,
  LARGE_FILE_THRESHOLD,
  V_PLACEHOLDER,
  TAG_BUDGET_MAX,
  FULL_PERSIST_MAX_BYTES,
} from "./metadata";
import {
  METADATA_AUTH_COOLDOWN_MS,
  METADATA_CACHE_TTL_MS,
  METADATA_NETWORK_COOLDOWN_MS,
  REAL_METADATA_VERSION,
  INFLIGHT_TIMEOUT,
  HEAD_TAG_FETCH_BYTES,
} from "./metadata/constants";
import { metadataRowKey, metadataRowKeyFor } from "./metadata/cacheKeys";
import { USER_EMAIL_KEY } from "./storageKeys";
import {
  BUDGET_CAP,
  HEAD_BYTES,
  OP_DEADLINE_MS,
  REQUEST_TIMEOUT_MS,
  TAIL_BYTES,
} from "./driveRangeTokenizer";
import swSource from "../../public/sw.js?raw";
import { captureError } from "./errorLog";
import {
  compressCoverVariants,
  CoverEncodeError,
  InvalidImageError,
  FULL_MAX_SIZE,
} from "./coverCompress";

function makeEntry(): CachedMetadata {
  return {
    title: "t",
    artist: "a",
    duration: 1,
    durationEstimated: false,
    pictureData: new Uint8Array([1, 2, 3]),
    pictureDataFull: new Uint8Array([9, 9, 9, 9]),
    v: 9,
  };
}

function makeRealEntry(
  overrides: Partial<CachedMetadata> = {},
): CachedMetadata {
  return {
    title: "Real Title",
    artist: "Real Artist",
    album: "Real Album",
    duration: 60,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    v: 8,
    ...overrides,
  };
}

function putCacheRow(
  key: string,
  data: CachedMetadata,
  version = 2,
  ts: number = Date.now(),
) {
  memoryStore.set(key, { key, entry: { version, data, ts } });
}

// Account-scoped row key for the CURRENT account: node has no localStorage, so
// getCurrentUserEmail() resolves to DEFAULT_USER_EMAIL ("default").

// ---- ID3v2.3 fixture (minimal MP3: ID3v2 tag + one valid MPEG frame + padding)
function syncsafe32(n: number): number[] {
  return [(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f];
}

function id3Frame(id: string, text: string): number[] {
  const body = [0x00, ...Array.from(text, (c) => c.charCodeAt(0))];
  return [
    ...Array.from(id, (c) => c.charCodeAt(0)),
    (body.length >>> 24) & 0xff,
    (body.length >>> 16) & 0xff,
    (body.length >>> 8) & 0xff,
    body.length & 0xff,
    0x00,
    0x00,
    ...body,
  ];
}

function buildMp3Fixture(
  title: string,
  artist: string,
  album: string,
): Uint8Array {
  const frames = [
    ...id3Frame("TIT2", title),
    ...id3Frame("TPE1", artist),
    ...id3Frame("TALB", album),
  ];
  const tag = [
    0x49,
    0x44,
    0x33, // 'ID3'
    0x03,
    0x00, // version 2.3
    0x00, // flags
    ...syncsafe32(frames.length),
    ...frames,
  ];
  // one valid MPEG1 Layer III frame (128kbps 44.1kHz): header + 413 zero bytes
  const mpegFrame = [0xff, 0xfb, 0x90, 0x00, ...new Array<number>(413).fill(0)];
  const out = new Uint8Array(2048);
  out.set(tag, 0);
  out.set(mpegFrame, tag.length);
  return out;
}

// ---- ID3v2.3 fixture with an embedded APIC picture (JPEG bytes)
function makeJpeg(length = 11): Uint8Array {
  const img = new Uint8Array(length);
  img[0] = 0xff;
  img[1] = 0xd8;
  img[length - 2] = 0xff;
  img[length - 1] = 0xd9;
  return img;
}

function apicFrame(imageBytes: Uint8Array): number[] {
  const mime = Array.from("image/jpeg", (c) => c.charCodeAt(0));
  const body = [0x00, ...mime, 0x00, 0x03, 0x00, ...Array.from(imageBytes)];
  return [
    ...Array.from("APIC", (c) => c.charCodeAt(0)),
    (body.length >>> 24) & 0xff,
    (body.length >>> 16) & 0xff,
    (body.length >>> 8) & 0xff,
    body.length & 0xff,
    0x00,
    0x00,
    ...body,
  ];
}

function buildMp3WithPicture(
  title: string,
  artist: string,
  album: string,
  imageBytes: Uint8Array,
): Uint8Array {
  const frames = [
    ...id3Frame("TIT2", title),
    ...id3Frame("TPE1", artist),
    ...id3Frame("TALB", album),
    ...apicFrame(imageBytes),
  ];
  const tag = [
    0x49,
    0x44,
    0x33,
    0x03,
    0x00,
    0x00,
    ...syncsafe32(frames.length),
    ...frames,
  ];
  const mpegFrame = [0xff, 0xfb, 0x90, 0x00, ...new Array<number>(413).fill(0)];
  const out = new Uint8Array(tag.length + mpegFrame.length);
  out.set(tag, 0);
  out.set(mpegFrame, tag.length);
  return out;
}

// MP3 whose ID3v2 tag body spans tagBodyLen bytes: small text/APIC frames up
// front plus ONE giant PRIV frame filling the rest. A zero-padded body would
// make music-metadata iterate ~tagBodyLen/10 zero frame headers (slow); the
// single PRIV frame keeps the parse O(frames) while still forcing the parser
// to read the whole declared tag body (one readToken) — the exact scenario
// that blows the 20MB tokenizer budget.
function buildHugeTagMp3(
  tagBodyLen: number,
  opts: { title: string; artist: string; album: string; image: Uint8Array },
): Uint8Array {
  const { title, artist, album, image } = opts;
  const textFrames = [
    ...id3Frame("TIT2", title),
    ...id3Frame("TPE1", artist),
    ...id3Frame("TALB", album),
    ...apicFrame(image),
  ];
  const privBodyLen = tagBodyLen - textFrames.length - 10; // minus the PRIV frame header
  const privFrame = [
    ...Array.from("PRIV", (c) => c.charCodeAt(0)),
    (privBodyLen >>> 24) & 0xff,
    (privBodyLen >>> 16) & 0xff,
    (privBodyLen >>> 8) & 0xff,
    privBodyLen & 0xff,
    0x00,
    0x00,
    ...Array.from("DrPlay", (c) => c.charCodeAt(0)),
    0x00,
    ...new Array<number>(Math.max(0, privBodyLen - 7)).fill(0xaa),
  ];
  const tag = [
    0x49,
    0x44,
    0x33, // 'ID3'
    0x03,
    0x00, // version 2.3
    0x00, // flags
    ...syncsafe32(tagBodyLen),
    ...textFrames,
    ...privFrame,
  ];
  const mpegFrame = [0xff, 0xfb, 0x90, 0x00, ...new Array<number>(413).fill(0)];
  const out = new Uint8Array(tag.length + mpegFrame.length);
  out.set(tag, 0);
  out.set(mpegFrame, tag.length);
  return out;
}

// MP3 whose ID3v2 header declares a tag body larger than the file itself
// (declaredTagBody), with the rest of the file zero-filled — used to exercise
// the TAG_BUDGET_MAX cap without materializing the declared tag size.
function buildSparseMp3(
  declaredTagBody: number,
  fileBytes: number,
): Uint8Array {
  const header = [
    0x49,
    0x44,
    0x33,
    0x03,
    0x00,
    0x00,
    ...syncsafe32(declaredTagBody),
  ];
  const out = new Uint8Array(fileBytes);
  out.set(header, 0);
  return out;
}

// ---- FLAC fixture: STREAMINFO + VORBIS_COMMENT + optional huge PICTURE block.
// VORBIS_COMMENT precedes PICTURE so text is parsed before the (potentially
// budget-blowing) cover read -- this is the format where the budget retry can
// genuinely salvage the text entry.
function u32be(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function u64be(n: bigint): number[] {
  const out: number[] = [];
  for (let shift = 56; shift >= 0; shift -= 8) {
    out.push(Number((n >> BigInt(shift)) & 0xffn));
  }
  return out;
}

function flacStreamInfo(): number[] {
  const sampleRate = 44100;
  const channels = 2;
  const bps = 16;
  const totalSamples = 441000;
  const packed =
    (BigInt(sampleRate) << 44n) |
    (BigInt(channels - 1) << 41n) |
    (BigInt(bps - 1) << 36n) |
    BigInt(totalSamples);
  // 2 (min blocksize) + 2 (max blocksize) + 3 (min framesize) + 3 (max framesize)
  // + 8 (sample rate/channels/bps/total samples) + 16 (md5) = 34 bytes
  return [
    4096,
    4096,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    ...u64be(packed),
    ...new Array<number>(16).fill(0x11),
  ];
}

function flacBlockHeader(last: boolean, type: number, len: number): number[] {
  return [
    (last ? 0x80 : 0) | type,
    (len >>> 16) & 0xff,
    (len >>> 8) & 0xff,
    len & 0xff,
  ];
}

function u32le(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

function vorbisComment(title: string, artist: string): number[] {
  // Vorbis comments are little-endian (VorbisDecoder reads UINT32_LE).
  const vendor = "DrPlay";
  const vendorPart = [
    ...u32le(vendor.length),
    ...Array.from(vendor, (c) => c.charCodeAt(0)),
  ];
  const comments = [`TITLE=${title}`, `ARTIST=${artist}`];
  const parts = comments.flatMap((c) => [
    ...u32le(c.length),
    ...Array.from(c, (ch) => ch.charCodeAt(0)),
  ]);
  return [...vendorPart, ...u32le(comments.length), ...parts];
}

function buildFlacWithPicture(
  title: string,
  artist: string,
  pictures: Uint8Array[],
): Uint8Array {
  const si = flacStreamInfo();
  const comment = vorbisComment(title, artist);
  const headerBytes = [
    ...Array.from("fLaC", (c) => c.charCodeAt(0)),
    ...flacBlockHeader(false, 0, si.length),
    ...si,
    ...flacBlockHeader(false, 4, comment.length),
    ...comment,
  ];
  let total = headerBytes.length;
  const picHeaders: number[][] = [];
  for (const imageBytes of pictures) {
    const picHeader = [
      ...u32be(3), // picture type: Cover (front)
      ...u32be(10), // mime length
      ...Array.from("image/jpeg", (c) => c.charCodeAt(0)),
      ...u32be(0), // description length
      ...u32be(2000),
      ...u32be(2000),
      ...u32be(24),
      ...u32be(0), // width, height, depth, colors
      ...u32be(imageBytes.length),
    ];
    picHeaders.push(picHeader);
    // block header (4) + picture payload (fixed 42 bytes) + raw image bytes
    total += 4 + picHeader.length + imageBytes.length;
  }
  if (pictures.length === 0) {
    total += flacBlockHeader(true, 7, 0).length;
  }
  const out = new Uint8Array(total);
  out.set(headerBytes, 0);
  let offset = headerBytes.length;
  for (let i = 0; i < pictures.length; i++) {
    const imageBytes = pictures[i];
    if (!imageBytes) continue;
    const picHeader = picHeaders[i] ?? [];
    const last = i === pictures.length - 1;
    // FLAC block length is 3 bytes (max 16MB per block) -- callers must keep
    // each picture block under that cap.
    out.set(
      flacBlockHeader(last, 6, picHeader.length + imageBytes.length),
      offset,
    );
    offset += 4;
    out.set(picHeader, offset);
    offset += picHeader.length;
    out.set(imageBytes, offset);
    offset += imageBytes.length;
  }
  if (pictures.length === 0) {
    out.set(flacBlockHeader(true, 7, 0), offset);
  }
  return out;
}

// FLAC fixture WITHOUT a VORBIS_COMMENT block: STREAMINFO + the given PICTURE
// blocks only. C15 needs a file that carries no title/artist at all, so the
// only thing that can distinguish "partial" (cover lost to the budget) from
// "no_metadata" is the salvage flag itself.
function buildFlacWithoutComment(pictures: Uint8Array[]): Uint8Array {
  const si = flacStreamInfo();
  const headerBytes = [
    ...Array.from("fLaC", (c) => c.charCodeAt(0)),
    ...flacBlockHeader(false, 0, si.length),
    ...si,
  ];
  let total = headerBytes.length;
  const picHeaders: number[][] = [];
  for (const imageBytes of pictures) {
    const picHeader = [
      ...u32be(3), // picture type: Cover (front)
      ...u32be(10), // mime length
      ...Array.from("image/jpeg", (c) => c.charCodeAt(0)),
      ...u32be(0), // description length
      ...u32be(2000),
      ...u32be(2000),
      ...u32be(24),
      ...u32be(0), // width, height, depth, colors
      ...u32be(imageBytes.length),
    ];
    picHeaders.push(picHeader);
    total += 4 + picHeader.length + imageBytes.length;
  }
  if (pictures.length === 0) {
    total += flacBlockHeader(true, 7, 0).length;
  }
  const out = new Uint8Array(total);
  out.set(headerBytes, 0);
  let offset = headerBytes.length;
  for (let i = 0; i < pictures.length; i++) {
    const imageBytes = pictures[i];
    if (!imageBytes) continue;
    const picHeader = picHeaders[i] ?? [];
    const last = i === pictures.length - 1;
    out.set(
      flacBlockHeader(last, 6, picHeader.length + imageBytes.length),
      offset,
    );
    offset += 4;
    out.set(picHeader, offset);
    offset += picHeader.length;
    out.set(imageBytes, offset);
    offset += imageBytes.length;
  }
  if (pictures.length === 0) {
    out.set(flacBlockHeader(true, 7, 0), offset);
  }
  return out;
}

function fourCC(s: string): number[] {
  return Array.from(s, (c) => c.charCodeAt(0));
}

function mp4Box(type: string, payload: number[]): number[] {
  return [...u32be(8 + payload.length), ...fourCC(type), ...payload];
}

function mvhdPayload(): number[] {
  return [
    0x00,
    0x00,
    0x00,
    0x00, // version + flags
    0x00,
    0x00,
    0x00,
    0x00, // creation time
    0x00,
    0x00,
    0x00,
    0x00, // modification time
    ...u32be(60_000), // time scale
    ...u32be(400_000), // duration -> 400000/60000 = 6.666s
    ...new Array<number>(80).fill(0), // MvhdAtom v0 needs a 100-byte payload
  ];
}

function buildM4aFaststart(totalSize = 1052): Uint8Array {
  const ftyp = mp4Box("ftyp", [
    ...fourCC("isom"),
    0x00,
    0x00,
    0x02,
    0x00,
    ...fourCC("isom"),
  ]); // 8 + 12 = 20
  const moov = mp4Box("moov", mp4Box("mvhd", mvhdPayload())); // 8 + 108 = 116
  const mdatPayload = totalSize - ftyp.length - moov.length - 8;
  const mdat = mp4Box(
    "mdat",
    new Array<number>(Math.max(0, mdatPayload)).fill(0),
  );
  const out = new Uint8Array(ftyp.length + moov.length + mdat.length);
  out.set(ftyp, 0);
  out.set(moov, ftyp.length);
  out.set(mdat, ftyp.length + moov.length);
  return out;
}

// head: ftyp + huge mdat (extends past HEAD_BYTES); tail: moov box at the very end
function buildM4aNonFaststart(totalSize = 200_000): Uint8Array {
  const ftyp = mp4Box("ftyp", [
    ...fourCC("isom"),
    0x00,
    0x00,
    0x02,
    0x00,
    ...fourCC("isom"),
  ]); // 8 + 12 = 20
  const moov = mp4Box("moov", mp4Box("mvhd", mvhdPayload())); // 8 + 108 = 116
  const mdat = mp4Box(
    "mdat",
    new Array<number>(
      Math.max(0, totalSize - ftyp.length - moov.length - 4 - 8),
    ).fill(0),
  );
  const out = new Uint8Array(ftyp.length + mdat.length + moov.length + 4);
  out.set(ftyp, 0);
  out.set(mdat, ftyp.length);
  out.set(moov, ftyp.length + mdat.length);
  return out;
}

function urlName(url: RequestInfo | URL): string {
  if (typeof url === "string") return url;
  if (url instanceof URL) return url.href;
  return "(Request)";
}

function makeFetchMock(
  fileBytes: Uint8Array,
  opts: { forceStatus?: number; reject?: boolean; virtualSize?: number } = {},
) {
  const calls: Array<{ url: string; range: string | null }> = [];
  const mock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const range = headers.get("Range");
    calls.push({ url: urlName(url), range });
    if (opts.reject) throw new TypeError("Failed to fetch");
    if (opts.forceStatus !== undefined) {
      return {
        status: opts.forceStatus,
        ok: opts.forceStatus >= 200 && opts.forceStatus < 300,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      };
    }
    const m = /bytes=(\d+)-(\d+)/.exec(range ?? "");
    if (!m) throw new Error(`missing Range header: ${String(range)}`);
    const start = Number(m[1]);
    // virtualSize: the fixture only materializes the head but claims a larger
    // file; ranges beyond the fixture serve zero-filled bytes (like a real
    // Drive file whose body was never materialized in the test).
    const end = Math.min(
      Number(m[2]),
      (opts.virtualSize ?? fileBytes.length) - 1,
    );
    const sliceLen = Math.max(0, end - start + 1);
    const slice = new Uint8Array(sliceLen);
    const available = Math.max(0, fileBytes.length - start);
    const copyLen = Math.min(sliceLen, available);
    if (copyLen > 0) {
      slice.set(fileBytes.subarray(start, start + copyLen), 0);
    }
    return {
      status: 206,
      ok: true,
      // Copy only the requested slice -- slice.buffer would hand back the WHOLE
      // underlying ArrayBuffer (fine for small fixtures, fatal for the >20MB
      // budget fixture where the tokenizer must fetch chunk by chunk).
      arrayBuffer: () => Promise.resolve(slice.slice(0).buffer),
    };
  });
  vi.stubGlobal("fetch", mock);
  return { mock, calls };
}

// A server/proxy that IGNORES the Range header: every request — with or without
// a Range header — answers 200 carrying the WHOLE fixture. This is what
// /drive-stream/ does when a proxy strips Range, and it is why the pipeline must
// not treat a 200 as "this file is unsupported".
// Records `canceled` per call so a test can prove the fetcher DROPS the
// unconsumed 200 body (otherwise the whole file downloads twice: once in the
// background of the abandoned head response, once in the explicit full GET).
function makeRangeIgnoredFetchMock(fileBytes: Uint8Array) {
  const calls: Array<{ url: string; range: string | null; canceled: boolean }> =
    [];
  const mock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    const range = new Headers(init?.headers).get("Range");
    const record = { url: urlName(url), range, canceled: false };
    calls.push(record);
    return Promise.resolve({
      status: 200,
      ok: true,
      body: {
        cancel: () => {
          record.canceled = true;
          return Promise.resolve();
        },
      },
      // Every 200 response carries the full file; only the non-Range request's
      // body is actually read.
      arrayBuffer: () => Promise.resolve(fileBytes.slice().buffer),
    });
  });
  vi.stubGlobal("fetch", mock);
  return { mock, calls };
}

// Total payload bytes over the wire for a call list (each Range is inclusive).
// C13 uses it to prove that ONE metadata op (head tokenizer + raised-budget /
// cover-salvage tokenizer) never spends more than TAG_BUDGET_MAX in total.
function totalFetchedBytes(calls: Array<{ range: string | null }>): number {
  const re = /bytes=(\d+)-(\d+)/;
  return calls.reduce((sum, c) => {
    const m = re.exec(c.range ?? "");
    if (!m) return sum;
    return sum + (Number(m[2]) - Number(m[1]) + 1);
  }, 0);
}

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

test("cacheTrackMetadata does not persist pictureDataFull in RAM", () => {
  cacheTrackMetadata("fid1", makeEntry());
  expect(metadataCache.get("fid1")?.pictureDataFull).toBeNull();
  expect(metadataCache.get("fid1")?.pictureData).toBeDefined();
});

test("cacheTrackMetadata still returns full entry for immediate callers (cover repair)", () => {
  const ret = cacheTrackMetadata("fid2", makeEntry());
  expect(ret.pictureDataFull).not.toBeNull();
});

test("clearAllMetadataCache empties the in-memory cache", () => {
  cacheTrackMetadata("fid3", makeEntry());
  clearAllMetadataCache();
  expect(metadataCache.size).toBe(0);
});

describe("getTrackMetadata dedup + real fetch", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("deduplicates concurrent requests for the same fileId and fetches once", async () => {
    const fixture = buildMp3Fixture(
      "Dedup Title",
      "Dedup Artist",
      "Dedup Album",
    );
    const { mock, calls } = makeFetchMock(fixture);

    const { getTrackMetadata } = await import("./metadata");

    const p1 = getTrackMetadata(
      "dedup-test-id",
      "test-token",
      2048,
      "test.mp3",
    );
    const p2 = getTrackMetadata(
      "dedup-test-id",
      "test-token",
      2048,
      "test.mp3",
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(calls[0]?.url).toContain("/drive-stream/dedup-test-id");
    expect(r1.v).toBe(8);
    expect(r1.title).toBe("Dedup Title");
    expect(r1.artist).toBe("Dedup Artist");
    expect(r1.album).toBe("Dedup Album");
  });
});

describe("getTrackMetadata inflight window (slow pipeline keeps the dedup entry)", () => {
  const fresh = () => import("./metadata");

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // A fetch that stays PENDING until release() — mirrors Drive's slow
  // first-byte window (getTrackMetadataImpl worst case: 45s timeout x2 tries
  // + backoff + semaphore, well past INFLIGHT_TIMEOUT=30s). The internal
  // AbortSignal.timeout(45s) uses Node timers that fake timers cannot fire,
  // so the pipeline stays pending exactly until release() is called.
  function makeGatedFetch(fixture: Uint8Array) {
    let releaseGate!: () => void;
    const gate = new Promise<{
      status: number;
      ok: boolean;
      arrayBuffer: () => Promise<ArrayBuffer>;
    }>((resolveGate) => {
      releaseGate = () => {
        resolveGate({
          status: 206,
          ok: true,
          arrayBuffer: () => Promise.resolve(fixture.slice().buffer),
        });
      };
    });
    const fetchMock = vi.fn(() => gate);
    vi.stubGlobal("fetch", fetchMock);
    return {
      fetchMock,
      release: () => {
        releaseGate();
      },
    };
  }

  it("a caller arriving after INFLIGHT_TIMEOUT joins the still-pending pipeline instead of spawning a second one", async () => {
    vi.useFakeTimers();
    const fixture = buildMp3Fixture("Slow Title", "Slow Artist", "Slow Album");
    const { fetchMock, release } = makeGatedFetch(fixture);
    const { getTrackMetadata } = await fresh();

    const p1 = getTrackMetadata(
      "inflight-slow",
      "tok",
      fixture.length,
      "slow.mp3",
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Past INFLIGHT_TIMEOUT the first pipeline is STILL pending (fetch gated).
    await vi.advanceTimersByTimeAsync(INFLIGHT_TIMEOUT + 1_000);

    // Second caller must JOIN p1. On the old code the cleanup timer deleted
    // the inflight entry here and this call spawned a second parallel
    // pipeline (a second range request for the same fileId).
    const p2 = getTrackMetadata(
      "inflight-slow",
      "tok",
      fixture.length,
      "slow.mp3",
    );

    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r1.title).toBe("Slow Title");
    expect(r2.title).toBe("Slow Title");
  });

  it("settling before INFLIGHT_TIMEOUT cleans the entry as before and never warns", async () => {
    vi.useFakeTimers();
    const fixture = buildMp3Fixture(
      "Quick Title",
      "Quick Artist",
      "Quick Album",
    );
    const { fetchMock, release } = makeGatedFetch(fixture);
    const { getTrackMetadata } = await fresh();

    const p1 = getTrackMetadata(
      "inflight-quick",
      "tok",
      fixture.length,
      "quick.mp3",
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    release();
    const r1 = await p1;
    expect(r1.v).toBe(8);

    // Settle already removed the entry: a caller after INFLIGHT_TIMEOUT is
    // served from the memory cache, not by re-joining or re-fetching.
    await vi.advanceTimersByTimeAsync(INFLIGHT_TIMEOUT + 1_000);
    const r2 = await getTrackMetadata(
      "inflight-quick",
      "tok",
      fixture.length,
      "quick.mp3",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r2.v).toBe(8);
    expect(r2.title).toBe("Quick Title");

    const inflightWarns = vi
      .mocked(captureError)
      .mock.calls.filter(([args]) =>
        args.message.includes("inflight-still-pending"),
      );
    expect(inflightWarns).toHaveLength(0);
  });

  it("pending past INFLIGHT_TIMEOUT logs exactly ONE watchdog warn and the entry stays joinable", async () => {
    vi.useFakeTimers();
    const fixture = buildMp3Fixture("Warn Title", "Warn Artist", "Warn Album");
    const { fetchMock, release } = makeGatedFetch(fixture);
    const { getTrackMetadata } = await fresh();

    const p1 = getTrackMetadata(
      "inflight-warn",
      "tok",
      fixture.length,
      "warn.mp3",
    );
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(INFLIGHT_TIMEOUT + 1_000);

    const warnCalls = vi
      .mocked(captureError)
      .mock.calls.filter(
        ([args]) =>
          args.level === "warn" &&
          args.message.includes("inflight-still-pending"),
      );
    expect(warnCalls).toHaveLength(1);

    // Entry kept alive: a late caller still joins the same pipeline.
    const late = getTrackMetadata(
      "inflight-warn",
      "tok",
      fixture.length,
      "warn.mp3",
    );
    release();
    await Promise.all([p1, late]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("getTrackMetadata inflight abort isolation (B09-1)", () => {
  const fresh = () => import("./metadata");

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  // Range fetch that serves the whole fixture once released and rejects with
  // an AbortError the moment the signal it was handed aborts — the exact
  // contract of a real fetch. The single head request covers the whole small
  // MP3 fixture, so one gated request is enough for the parse.
  function makeAbortAwareFetch(fixture: Uint8Array) {
    let releaseGate!: () => void;
    const gate = new Promise<{
      status: number;
      ok: boolean;
      arrayBuffer: () => Promise<ArrayBuffer>;
    }>((resolveGate) => {
      releaseGate = () => {
        resolveGate({
          status: 206,
          ok: true,
          arrayBuffer: () => Promise.resolve(fixture.slice().buffer),
        });
      };
    });
    let aborted = 0;
    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      return new Promise((resolve, reject) => {
        const abort = () => {
          aborted += 1;
          reject(new DOMException("This operation was aborted", "AbortError"));
        };
        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener("abort", abort, { once: true });
        gate.then(resolve, reject);
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    return {
      fetchMock,
      release: () => {
        releaseGate();
      },
      abortedCount: () => aborted,
    };
  }

  it("creator abort leaves the shared pipeline running: the joiner still receives the REAL entry", async () => {
    const fixture = buildMp3Fixture("Join Title", "Join Artist", "Join Album");
    const { fetchMock, release } = makeAbortAwareFetch(fixture);
    const { getTrackMetadata } = await fresh();

    const controller = new AbortController();
    const creator = getTrackMetadata(
      "dedup-abort-join",
      "tok",
      fixture.length,
      "join.mp3",
      controller.signal,
    );
    // Swallow-side handler attached NOW so the abort rejection is never
    // unhandled while the awaits below run; `creator` itself still rejects.
    void creator.catch(() => undefined);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // A second consumer (TrackInfo/NowPlaying/SongCard) mounts while the first
    // pipeline is still in flight, then the first consumer unmounts (abort).
    const joiner = getTrackMetadata(
      "dedup-abort-join",
      "tok",
      fixture.length,
      "join.mp3",
    );
    controller.abort();
    // The creator's refcount drop lands in a microtask — let it land before
    // releasing the gate so the joiner's ref is the only one left.
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();

    const joined = await joiner;
    expect(joined.v).toBe(REAL_METADATA_VERSION);
    expect(joined.title).toBe("Join Title");
    expect(joined.artist).toBe("Join Artist");
    await expect(creator).rejects.toMatchObject({ name: "AbortError" });
  });

  it("last-caller abort aborts the shared work and caches no placeholder", async () => {
    const fixture = buildMp3Fixture("Last Title", "Last Artist", "Last Album");
    const { fetchMock, abortedCount } = makeAbortAwareFetch(fixture);
    const { getTrackMetadata, metadataCache: memCache } = await fresh();

    const controller = new AbortController();
    const p = getTrackMetadata(
      "dedup-last-abort",
      "tok",
      fixture.length,
      "last.mp3",
      controller.signal,
    );
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    controller.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // No caller is left: the shared work must have been aborted...
    expect(abortedCount()).toBeGreaterThan(0);
    // ...and the abort placeholder must not have been cached anywhere.
    expect(memCache.has("dedup-last-abort")).toBe(false);
    expect(memoryStore.has(metadataRowKey("dedup-last-abort"))).toBe(false);
  });

  it("does not write the cache when the consumer aborts before the pipeline finishes (B09-5)", async () => {
    const fixture = buildMp3WithPicture(
      "Late Song",
      "Late Artist",
      "Late Album",
      makeJpeg(),
    );
    makeFetchMock(fixture);
    // Gate the cover stage: all network work is done and the pipeline is
    // suspended BEFORE cacheTrackMetadata — the exact window where a logout
    // wipe bumps the generation and a late write would resurrect a row.
    let releaseCovers!: () => void;
    const coversGate = new Promise<void>((resolve) => {
      releaseCovers = resolve;
    });
    vi.mocked(compressCoverVariants).mockImplementation(
      async (_data, _fmt, variants) => {
        await coversGate;
        return variants.map((v) => ({
          ok: true as const,
          result: {
            data:
              v.maxSize >= FULL_MAX_SIZE
                ? new Uint8Array([9, 8, 7])
                : new Uint8Array([1, 2, 3]),
            format: "image/jpeg",
            keptOriginal: false,
          },
        }));
      },
    );

    const { getTrackMetadata, metadataCache: memCache } = await fresh();
    const controller = new AbortController();
    const p = getTrackMetadata(
      "pic-late-abort",
      "tok",
      2048,
      "pic.mp3",
      controller.signal,
    );
    // Swallow-side handler attached NOW so the abort rejection is never
    // unhandled while the awaits below run; `p` itself still rejects.
    void p.catch(() => undefined);
    await vi.waitFor(() => {
      expect(vi.mocked(compressCoverVariants)).toHaveBeenCalledTimes(1);
    });

    controller.abort();
    // Let the abort land (refcount drop + shared-work abort) before the cover
    // gate opens; the aborting caller is dropped either way.
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseCovers();
    await p.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(memCache.has("pic-late-abort")).toBe(false);
    expect(memoryStore.has(metadataRowKey("pic-late-abort"))).toBe(false);
  });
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
    expect(data.version).toBe(2);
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

// ---- Server/proxy ignores the Range header (answers 200 instead of 206).
//
// Before B6 a 200 response was classified as "unsupported" and PINNED a v:9
// placeholder for the session. For a file inside the whole-file cap the bytes
// are still deliverable: ONE plain GET is buffered and parsed from memory, so
// the outcome stays "success". Above the cap the label stays "unsupported" (the
// server refused to honor Range) but the result must NOT be pinned — the server
// config can change, and a pinned placeholder would survive it.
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

// ---- Settings toggle: metadata fetch disabled
//
// The guard sits in getTrackMetadataImpl AFTER the mem/IDB cache read and
// BEFORE any tokenizer/network work, so cached entries keep serving while the
// toggle is OFF — only NEW network fetches stop.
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

describe("Phase A: a video file never enters the AUDIO metadata path", () => {
  const fresh = () => import("./metadata");

  // music-metadata is an AUDIO tag parser. Forcing a container through it
  // yields no usable artist/title for a movie and costs a head range fetch
  // per mounted card (SongCard/NowPlaying/TrackInfo all mount). A video row
  // must therefore be served straight from its filename: no fetch, no
  // tokenizer, no garbage metadata, no crash.
  it(".mkv is served a filename-titled placeholder with zero network work", async () => {
    const tokenizersBefore = tokenizerConstructions.length;
    const { mock } = makeFetchMock(new Uint8Array(512).fill(0xde));
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "video-mkv",
      "tok",
      2048,
      "Big Buck Bunny.mkv",
    );
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.title).toBe("Big Buck Bunny");
    expect(r.artist).toBe("Unknown Artist");
    expect(r.duration).toBe(0);
    expect(r.durationEstimated).toBe(true);
    expect(r.size).toBe(2048);
    expect(r.pictureData).toBeNull();
    expect(r.pictureDataFull).toBeNull();
    expect(mock).not.toHaveBeenCalled();
    expect(tokenizerConstructions.length).toBe(tokenizersBefore);
    expect(vi.mocked(captureError)).not.toHaveBeenCalled();
  });

  it(".mp4 (and the Drive-preserved uppercase form) take the same path", async () => {
    const { mock } = makeFetchMock(new Uint8Array(512).fill(0xde));
    const { getTrackMetadata } = await fresh();

    for (const name of ["Clip.mp4", "Clip.MP4", "Clip.mkv"]) {
      const r = await getTrackMetadata(`video-${name}`, "tok", 2048, name);
      expect(r.v, name).toBe(V_PLACEHOLDER);
      expect(r.title, name).toBe("Clip");
      expect(r.artist, name).toBe("Unknown Artist");
    }
    expect(mock).not.toHaveBeenCalled();
  });

  it("regression: audio still goes through the real parse", async () => {
    makeFetchMock(buildMp3Fixture("Song Title", "Song Artist", "Song Album"));
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata("audio-ok", "tok", 2048, "song.mp3");
    expect(r.v).toBe(8);
    expect(r.title).toBe("Song Title");
    expect(r.artist).toBe("Song Artist");
  });
});

describe("getTrackMetadata head fetch + transient network failures", () => {
  const fresh = () => import("./metadata");

  beforeEach(() => {
    vi.mocked(compressCoverVariants).mockReset();
    vi.mocked(compressCoverVariants).mockImplementation(
      (_data, _fmt, variants) =>
        Promise.resolve(
          variants.map((v) => ({
            ok: true as const,
            result: {
              data:
                v.maxSize >= FULL_MAX_SIZE
                  ? new Uint8Array([9, 8, 7])
                  : new Uint8Array([1, 2, 3]),
              format: "image/jpeg",
              keptOriginal: false,
            },
          })),
        ),
    );
  });

  it("fetches the whole sub-1.5MB file in a single blind head request (140KB tag)", async () => {
    // SLICE 2 CONTRACT CHANGE: the blind head fetch (1.5MB, clamped to the
    // file size) covers the ENTIRE file — one request, no byte-0 tag
    // refetch. (Old contract: 128KB head + a byte-0 tag-region refetch = 2
    // requests for this same fixture.)
    const fixture = buildHugeTagMp3(140 * 1024, {
      title: "Head Song",
      artist: "Head Artist",
      album: "Head Album",
      image: makeJpeg(),
    });
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "head-1",
      "tok",
      fixture.length,
      "head.mp3",
    );
    expect(r.v).toBe(8);
    expect(calls[0]?.range).toBe(`bytes=0-${String(fixture.length - 1)}`);
    expect(calls).toHaveLength(1);
  });

  it("recovers from a transient timeout on the head request and parses", async () => {
    const fixture = buildMp3Fixture(
      "Retry Title",
      "Retry Artist",
      "Retry Album",
    );
    const mock = vi
      .fn()
      .mockRejectedValueOnce(
        new DOMException("The operation timed out", "TimeoutError"),
      )
      .mockImplementation((_url: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const range = headers.get("Range");
        const m = /bytes=(\d+)-(\d+)/.exec(range ?? "");
        if (!m) throw new Error(`missing Range header: ${String(range)}`);
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), fixture.length - 1);
        const slice = fixture.subarray(start, end + 1);
        return {
          status: 206,
          ok: true,
          arrayBuffer: () => Promise.resolve(slice.slice(0).buffer),
        };
      });
    vi.stubGlobal("fetch", mock);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata("retry-1", "tok", 2048, "retry.mp3");
    expect(r.v).toBe(8);
    expect(r.title).toBe("Retry Title");
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("does not lock the placeholder after a transient network failure (forceNetwork retry succeeds)", async () => {
    const { getTrackMetadata } = await fresh();
    // First call: network failure -> placeholder is returned (v:9) but must
    // NOT be pinned into the memory cache (it also starts the 60s per-file
    // cooldown, so a plain re-mount would stay a placeholder by design).
    makeFetchMock(new Uint8Array(0), { reject: true });
    const r1 = await getTrackMetadata("net-fail", "tok", 2048, "nf.mp3");
    expect(r1.v).toBe(V_PLACEHOLDER);

    // Second call: the manual retry (forceNetwork, e.g. the RefreshCw button)
    // bypasses the cooldown -> the fetch MUST run again and return real
    // metadata, not the stuck placeholder.
    const fixture = buildMp3Fixture(
      "Recovered",
      "Recovered Artist",
      "Recovered Album",
    );
    const { mock } = makeFetchMock(fixture);
    const r2 = await getTrackMetadata(
      "net-fail",
      "tok",
      2048,
      "nf.mp3",
      undefined,
      true,
    );
    expect(r2.v).toBe(8);
    expect(r2.title).toBe("Recovered");
    expect(mock).toHaveBeenCalled();
  });
});

describe("getTrackMetadata per-file network cooldown", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("re-mount inside the cooldown returns the placeholder without a new fetch", async () => {
    const { getTrackMetadata } = await import("./metadata");
    // First call: network failure -> placeholder, ONE fetch attempt.
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    const r1 = await getTrackMetadata("cd-a", "tok", 2048, "cd.mp3");
    expect(r1.v).toBe(V_PLACEHOLDER);
    const callsAfterFail = calls.length;
    expect(callsAfterFail).toBeGreaterThan(0);

    // Re-mount (scroll/filter re-render) inside the 60s cooldown: no new
    // fetch (call count unchanged), placeholder returned, nothing cached.
    const r2 = await getTrackMetadata("cd-a", "tok", 2048, "cd.mp3");
    expect(calls.length).toBe(callsAfterFail);
    expect(r2.v).toBe(V_PLACEHOLDER);
  });

  it("forceNetwork bypasses the cooldown and re-fetches", async () => {
    const { getTrackMetadata } = await import("./metadata");
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    await getTrackMetadata("cd-b", "tok", 2048, "cd.mp3");
    const callsAfterFail = calls.length;

    // Manual retry (RefreshCw) bypasses the cooldown -> fetch runs again.
    const r = await getTrackMetadata(
      "cd-b",
      "tok",
      2048,
      "cd.mp3",
      undefined,
      true,
    );
    expect(calls.length).toBeGreaterThan(callsAfterFail);
    expect(r.v).toBe(V_PLACEHOLDER);
  });

  it("a failing fileId does not put other fileIds into cooldown", async () => {
    const { getTrackMetadata } = await import("./metadata");
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    await getTrackMetadata("cd-c", "tok", 2048, "cd.mp3");
    const callsAfterFirst = calls.length;

    // A DIFFERENT fileId is unaffected by cd-c's cooldown -> fetch runs.
    const rOther = await getTrackMetadata("cd-d", "tok", 2048, "cd.mp3");
    expect(calls.length).toBeGreaterThan(callsAfterFirst);
    expect(rOther.v).toBe(V_PLACEHOLDER);
    const callsAfterSecond = calls.length;

    // cd-c is still inside ITS OWN cooldown -> still no new fetch.
    await getTrackMetadata("cd-c", "tok", 2048, "cd.mp3");
    expect(calls.length).toBe(callsAfterSecond);
  });

  it("after the cooldown expires the natural re-fetch runs and can succeed", async () => {
    vi.useFakeTimers();
    const { getTrackMetadata } = await import("./metadata");
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    await getTrackMetadata("cd-e", "tok", 2048, "cd.mp3");
    expect(calls.length).toBeGreaterThan(0);

    // Cooldown (60s) expires.
    await vi.advanceTimersByTimeAsync(METADATA_NETWORK_COOLDOWN_MS + 1);

    // Drive recovered: the natural re-fetch runs and parses real metadata —
    // proving the failure placeholder was never pinned into the cache.
    const fixture = buildMp3Fixture("Back Song", "Back Artist", "Back Album");
    const { calls: okCalls } = makeFetchMock(fixture);
    const r = await getTrackMetadata("cd-e", "tok", 2048, "cd.mp3");
    expect(okCalls.length).toBeGreaterThan(0);
    expect(r.v).toBe(8);
    expect(r.title).toBe("Back Song");
  });

  it("caller abort mid-fetch does NOT pin the cooldown (immediate re-mount re-fetches)", async () => {
    const { getTrackMetadata } = await import("./metadata");
    // A fetch that stays pending until the caller signal aborts (card
    // unmounted by a scroll) — then rejects with AbortError exactly like a
    // real browser fetch would through the merged timeout signal.
    let abortedFetchCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        abortedFetchCalls += 1;
        const signal = init?.signal;
        return new Promise<never>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(
              new DOMException("This operation was aborted", "AbortError"),
            );
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              reject(
                new DOMException("This operation was aborted", "AbortError"),
              );
            },
            { once: true },
          );
        });
      }),
    );

    const controller = new AbortController();
    const r1Promise = getTrackMetadata(
      "cd-abort",
      "tok",
      2048,
      "cd.mp3",
      controller.signal,
    );
    // Abort only once the head request is actually in flight.
    await vi.waitFor(() => {
      expect(abortedFetchCalls).toBeGreaterThan(0);
    });
    controller.abort();
    // B09-1: the aborting caller escapes immediately via raceWithAbortSignal
    // instead of waiting for the shared work's placeholder.
    await expect(r1Promise).rejects.toMatchObject({ name: "AbortError" });

    // Immediate re-mount with a FRESH controller (every real re-mount creates
    // its own AbortController — see useTrackMetadata): Drive is healthy, so
    // the fetch MUST run again and parse real metadata — an abort must never
    // have pinned the 60s cooldown or cached the placeholder.
    const fixture = buildMp3Fixture(
      "Abort Recovery",
      "Recover Artist",
      "Recover Album",
    );
    const { calls: okCalls } = makeFetchMock(fixture);
    const r2 = await getTrackMetadata(
      "cd-abort",
      "tok",
      2048,
      "cd.mp3",
      new AbortController().signal,
    );
    expect(okCalls.length).toBeGreaterThan(0);
    expect(r2.v).toBe(8);
    expect(r2.title).toBe("Abort Recovery");
  });

  it("a deliberate abort logs NO metadata-fetch-failed noise (B09-3)", async () => {
    const { getTrackMetadata } = await import("./metadata");
    // A fetch that stays pending until the caller signal aborts (scroll
    // unmount) — then rejects with AbortError exactly like a real browser
    // fetch would through the merged timeout signal.
    let fetchCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls += 1;
        const signal = init?.signal;
        return new Promise<never>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(
              new DOMException("This operation was aborted", "AbortError"),
            );
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              reject(
                new DOMException("This operation was aborted", "AbortError"),
              );
            },
            { once: true },
          );
        });
      }),
    );

    const controller = new AbortController();
    const p = getTrackMetadata(
      "cd-abort-silent",
      "tok",
      2048,
      "cd.mp3",
      controller.signal,
    );
    await vi.waitFor(() => {
      expect(fetchCalls).toBeGreaterThan(0);
    });
    controller.abort();
    // The aborting caller is dropped either way — the observable under test
    // is the error log below (deliberate aborts are not failures).
    await p.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const fetchFailedLogs = vi
      .mocked(captureError)
      .mock.calls.filter(([args]) =>
        args.message.includes("metadata-fetch-failed"),
      );
    expect(fetchFailedLogs).toHaveLength(0);
  });

  it("a REAL network failure still pins the cooldown (no immediate re-fetch)", async () => {
    const { getTrackMetadata } = await import("./metadata");
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    const r1 = await getTrackMetadata(
      "cd-real-net",
      "tok",
      2048,
      "cd.mp3",
      new AbortController().signal,
    );
    expect(r1.v).toBe(V_PLACEHOLDER);
    const callsAfterFail = calls.length;
    expect(callsAfterFail).toBeGreaterThan(0);

    // Immediate re-mount with a live (non-aborted) signal while Drive is
    // genuinely failing: the 60s cooldown MUST hold — no new fetch.
    const r2 = await getTrackMetadata(
      "cd-real-net",
      "tok",
      2048,
      "cd.mp3",
      new AbortController().signal,
    );
    expect(calls.length).toBe(callsAfterFail);
    expect(r2.v).toBe(V_PLACEHOLDER);
  });

  it("clearAllMetadataCache also drops the per-file network cooldown", async () => {
    const { getTrackMetadata, clearAllMetadataCache } =
      await import("./metadata");
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    // First mount: real network failure pins the 60s per-file cooldown.
    const r1 = await getTrackMetadata("cd-clear", "tok", 2048, "cd.mp3");
    expect(r1.v).toBe(V_PLACEHOLDER);
    const callsAfterFail = calls.length;
    expect(callsAfterFail).toBeGreaterThan(0);

    // Re-mount inside the cooldown is blocked by design (sanity guard).
    await getTrackMetadata("cd-clear", "tok", 2048, "cd.mp3");
    expect(calls.length).toBe(callsAfterFail);

    // Clearing the whole metadata cache must restore a CLEAN state — the
    // cooldown map included — so the next mount re-fetches immediately.
    clearAllMetadataCache();
    await getTrackMetadata("cd-clear", "tok", 2048, "cd.mp3");
    expect(calls.length).toBeGreaterThan(callsAfterFail);
  });

  it("setNetworkCooldown sweeps expired entries on write (a never-re-read fileId cannot leak forever)", async () => {
    vi.useFakeTimers();
    const { getTrackMetadata } = await import("./metadata");
    const { networkCooldownUntil } = await import("./metadata/cooldown");
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });

    // First file fails once and is NEVER re-read afterwards, so the lazy
    // prune on read never runs for it.
    await getTrackMetadata("sweep-old", "tok", 2048, "sweep.mp3");
    expect(networkCooldownUntil.has("sweep-old")).toBe(true);

    // Its cooldown expires while the file stays unread.
    await vi.advanceTimersByTimeAsync(METADATA_NETWORK_COOLDOWN_MS + 1);

    // A later failure for a DIFFERENT file must sweep the expired entry.
    await getTrackMetadata("sweep-new", "tok", 2048, "sweep.mp3");
    expect(networkCooldownUntil.has("sweep-old")).toBe(false);
    expect(networkCooldownUntil.has("sweep-new")).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
  });
});

// ---- Phase A4: cooldown policy ---------------------------------------------
describe("getTrackMetadata cooldown policy (Phase A4)", () => {
  const fresh = () => import("./metadata");
  const cooldowns = () => import("./metadata/cooldown");

  it("circuit_open does NOT create a per-file cooldown (global gate only)", async () => {
    const { getTrackMetadata, metadataCache } = await fresh();
    const { networkCooldownUntil } = await cooldowns();
    const { resetDriveCircuitBreakerForTests, recordDriveFailure } =
      await import("./driveRangeTokenizer");
    resetDriveCircuitBreakerForTests();
    // Trip the global circuit with three logical throttle failures.
    for (let i = 0; i < 3; i += 1) recordDriveFailure("throttle");

    const { calls } = makeFetchMock(buildMp3Fixture("X", "Y", "Z"));
    const r1 = await getTrackMetadata("co-circuit", "tok", 2048, "c.mp3");
    expect(r1.v).toBe(V_PLACEHOLDER);
    expect(r1.outcome).toBe("circuit_open");
    expect(r1.provisional).toBe(true);
    expect(calls).toHaveLength(0); // rejected without touching the network
    // The global gate is the ONLY punishment: no per-file cooldown.
    expect(networkCooldownUntil.has("co-circuit")).toBe(false);
    // Nothing pinned: an immediate re-mount still tries (and is rejected).
    expect(metadataCache.get("co-circuit")).toBeUndefined();
    resetDriveCircuitBreakerForTests();
  });

  it("a transient network failure still pins the per-file cooldown", async () => {
    const { getTrackMetadata } = await fresh();
    const { networkCooldownUntil } = await cooldowns();
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    await getTrackMetadata("co-transient", "tok", 2048, "t.mp3");
    expect(networkCooldownUntil.has("co-transient")).toBe(true);
    const before = calls.length;
    await getTrackMetadata("co-transient", "tok", 2048, "t.mp3");
    expect(calls.length).toBe(before); // served the placeholder, no fetch
  });

  it("a successful fetch CLEARS an existing cooldown for that file", async () => {
    const { getTrackMetadata } = await fresh();
    const { networkCooldownUntil, setNetworkCooldown } = await cooldowns();
    setNetworkCooldown("co-cleared", Date.now() + METADATA_NETWORK_COOLDOWN_MS);
    const { calls } = makeFetchMock(
      buildMp3Fixture("Clear Title", "Clear Artist", "Clear Album"),
    );
    // forceNetwork bypasses the cooldown and succeeds → the cooldown is removed.
    const r = await getTrackMetadata(
      "co-cleared",
      "tok",
      2048,
      "clear.mp3",
      undefined,
      true,
    );
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(calls.length).toBeGreaterThan(0);
    expect(networkCooldownUntil.has("co-cleared")).toBe(false);
  });

  it("unsupported/parse failures pin the placeholder and never enter a retry loop", async () => {
    const { getTrackMetadata, metadataCache } = await fresh();
    const { calls } = makeFetchMock(new Uint8Array(512).fill(0xde));
    const r = await getTrackMetadata("co-garbage", "tok", 512, "g.mp3");
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.outcome).toBe("unsupported");
    // Deterministic: pinned in memory, so a re-mount serves it with no fetch.
    expect(metadataCache.get("co-garbage")?.v).toBe(V_PLACEHOLDER);
    const before = calls.length;
    const r2 = await getTrackMetadata("co-garbage", "tok", 512, "g.mp3");
    expect(r2.v).toBe(V_PLACEHOLDER);
    expect(calls.length).toBe(before);
  });

  it("the cooldown expires and the file becomes retryable afterwards", async () => {
    vi.useFakeTimers();
    const { getTrackMetadata } = await fresh();
    const { networkCooldownUntil } = await cooldowns();
    makeFetchMock(new Uint8Array(0), { reject: true });
    await getTrackMetadata("co-expire", "tok", 2048, "e.mp3");
    expect(networkCooldownUntil.has("co-expire")).toBe(true);
    await vi.advanceTimersByTimeAsync(METADATA_NETWORK_COOLDOWN_MS + 1);
    const fixture = buildMp3Fixture("Back Title", "Back Artist", "Back Album");
    const { calls } = makeFetchMock(fixture);
    const r = await getTrackMetadata("co-expire", "tok", 2048, "e.mp3");
    expect(calls.length).toBeGreaterThan(0);
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.title).toBe("Back Title");
    vi.useRealTimers();
  });

  it("metadata placeholders carry an explicit outcome + provisional flag", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(new Uint8Array(0), { reject: true });
    const r = await getTrackMetadata("co-signal", "tok", 2048, "s.mp3");
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.outcome).toBe("transient_failure");
    expect(r.provisional).toBe(true);
  });

  it("a real parsed entry is NEVER provisional", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(buildMp3Fixture("Real T", "Real A", "Real L"));
    const r = await getTrackMetadata("co-real", "tok", 2048, "r.mp3");
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.outcome).toBe("success");
    expect(r.provisional).toBeUndefined();
  });

  it("one file's timeout does NOT block unrelated files (no global lock)", async () => {
    const { getTrackMetadata } = await fresh();
    // File A times out (2 attempts) — one logical transient failure.
    makeFetchMock(new Uint8Array(0), { reject: true });
    const rA = await getTrackMetadata("co-slow-a", "tok", 2048, "a.mp3");
    expect(rA.v).toBe(V_PLACEHOLDER);
    expect(rA.outcome).toBe("transient_failure");

    // File B is served by a healthy Drive: it must fetch and parse normally.
    const fixture = buildMp3Fixture("Healthy B", "Healthy Artist", "Healthy");
    const { calls: bCalls } = makeFetchMock(fixture);
    const rB = await getTrackMetadata("co-slow-b", "tok", 2048, "b.mp3");
    expect(bCalls.length).toBeGreaterThan(0);
    expect(rB.v).toBe(REAL_METADATA_VERSION);
    expect(rB.title).toBe("Healthy B");
    // The breaker is still closed: nothing global happened.
    const { isDriveCircuitOpen } = await import("./driveRangeTokenizer");
    expect(isDriveCircuitOpen()).toBe(false);
  });

  it("the cooldown is keyed by fileId only (a different size/name is still blocked)", async () => {
    const { getTrackMetadata } = await fresh();
    const { networkCooldownUntil } = await cooldowns();
    makeFetchMock(new Uint8Array(0), { reject: true });
    await getTrackMetadata("co-key", "tok", 2048, "k.mp3");
    expect(networkCooldownUntil.has("co-key")).toBe(true);
    const { calls } = makeFetchMock(buildMp3Fixture("X", "Y", "Z"));
    // Same id, DIFFERENT size+name: still inside the cooldown (deliberate).
    const r = await getTrackMetadata("co-key", "tok", 4096, "other-name.mp3");
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(calls).toHaveLength(0);
  });
});

// ---- Slice A1: a 401 from /drive-stream/ is an AUTH blip, not a pin --------
describe("getTrackMetadata auth recovery (Slice A1)", () => {
  const fresh = () => import("./metadata");
  const cooldowns = () => import("./metadata/cooldown");

  // A fetch stub that answers 401 to the first `failures` requests and then
  // serves `fixture` bytes like the real Drive range endpoint.
  function installAuthBlipFetch(fixture: Uint8Array, failures: number) {
    const calls: Array<{ range: string | null }> = [];
    const mock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("Range");
      calls.push({ range });
      if (calls.length <= failures) {
        return Promise.resolve({
          status: 401,
          ok: false,
          headers: new Headers(),
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
          json: () => Promise.resolve(undefined),
          clone: () => ({ json: () => Promise.resolve(undefined) }),
        });
      }
      const m = /bytes=(\d+)-(\d+)/.exec(range ?? "");
      if (!m) throw new Error(`missing Range header: ${String(range)}`);
      const start = Number(m[1]);
      const end = Math.min(Number(m[2]), fixture.length - 1);
      const slice = fixture.subarray(start, end + 1);
      return Promise.resolve({
        status: 206,
        ok: true,
        headers: new Headers(),
        arrayBuffer: () => Promise.resolve(slice.slice(0).buffer),
      });
    });
    vi.stubGlobal("fetch", mock);
    return { mock, calls };
  }

  it("a 401 is TRANSIENT: it is cooldown-gated (never pinned) and the next window parses for real", async () => {
    vi.useFakeTimers();
    try {
      const { getTrackMetadata, metadataCache } = await fresh();
      const { networkCooldownUntil } = await cooldowns();
      const { calls } = installAuthBlipFetch(
        new Uint8Array(0),
        Number.MAX_SAFE_INTEGER,
      );

      const r1 = await getTrackMetadata("auth-401", "tok", 2048, "a.mp3");
      expect(r1.v).toBe(V_PLACEHOLDER);
      expect(r1.outcome).toBe("transient_failure");
      // NEVER pinned into the memory cache (that is what killed the track's
      // title/cover for the whole session before this slice).
      expect(metadataCache.get("auth-401")).toBeUndefined();
      // One upstream GET: no refresh produced a new token, so no retry.
      expect(calls).toHaveLength(1);
      expect(networkCooldownUntil.has("auth-401")).toBe(true);

      // Re-mount inside the SHORT auth cooldown: placeholder, zero network.
      const r2 = await getTrackMetadata("auth-401", "tok", 2048, "a.mp3");
      expect(calls).toHaveLength(1);
      expect(r2.v).toBe(V_PLACEHOLDER);

      // The auth cooldown (15s) expires: the natural re-fetch runs and the
      // recovered token yields real metadata — the blip did not cost the file
      // its metadata for the session.
      await vi.advanceTimersByTimeAsync(METADATA_AUTH_COOLDOWN_MS + 1);
      const fixture = buildMp3Fixture("Auth Back", "Auth Artist", "Auth Album");
      const { calls: okCalls } = installAuthBlipFetch(fixture, 0);
      const r3 = await getTrackMetadata("auth-401", "tok", 2048, "a.mp3");
      expect(okCalls.length).toBeGreaterThan(0);
      expect(r3.v).toBe(REAL_METADATA_VERSION);
      expect(r3.title).toBe("Auth Back");
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries the range ONCE when the refresh returns a DIFFERENT token (blip recovered inside one op)", async () => {
    const { getTrackMetadata } = await fresh();
    refreshAccessTokenOnceMock.mockResolvedValue("fresh-token");
    const fixture = buildMp3Fixture(
      "Fresh Title",
      "Fresh Artist",
      "Fresh Album",
    );
    // First request 401, then real bytes: the page retry must land.
    const { mock } = installAuthBlipFetch(fixture, 1);

    const r = await getTrackMetadata(
      "auth-fresh",
      "tok",
      fixture.length,
      "fresh.mp3",
    );
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.title).toBe("Fresh Title");
    expect(mock).toHaveBeenCalledTimes(2);
    expect(refreshAccessTokenOnceMock).toHaveBeenCalledTimes(1);
    expect(waitForSwTokenPushMock).toHaveBeenCalledTimes(1);
    // A recovered 401 is NOT a failure: no 'unsupported' outcome in the log.
    const messages = vi
      .mocked(captureError)
      .mock.calls.map(([arg]) => arg.message);
    expect(messages.some((m) => m.includes("unsupported"))).toBe(false);
  });

  it("does NOT retry when the refreshed token equals the one already in play (no doubled retry with the SW)", async () => {
    const { getTrackMetadata, metadataCache } = await fresh();
    // getValidToken(true) returns the SAME token the caller passed: the SW
    // already waited up to 10s and retried this exact token, so a page retry
    // would only double the upstream GETs.
    refreshAccessTokenOnceMock.mockResolvedValue("tok");
    const { calls } = installAuthBlipFetch(
      new Uint8Array(0),
      Number.MAX_SAFE_INTEGER,
    );

    const r = await getTrackMetadata("auth-same", "tok", 2048, "same.mp3");
    expect(calls).toHaveLength(1);
    expect(refreshAccessTokenOnceMock).toHaveBeenCalledTimes(1);
    expect(waitForSwTokenPushMock).not.toHaveBeenCalled();
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.outcome).toBe("transient_failure");
    expect(metadataCache.get("auth-same")).toBeUndefined();
  });

  it("a rejected refresh falls back to the transient 401 path (no retry, no pin)", async () => {
    const { getTrackMetadata, metadataCache } = await fresh();
    refreshAccessTokenOnceMock.mockRejectedValue(new Error("refresh blew up"));
    const { calls } = installAuthBlipFetch(
      new Uint8Array(0),
      Number.MAX_SAFE_INTEGER,
    );

    const r = await getTrackMetadata("auth-throw", "tok", 2048, "throw.mp3");
    expect(calls).toHaveLength(1);
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.outcome).toBe("transient_failure");
    expect(metadataCache.get("auth-throw")).toBeUndefined();
  });
});

// ---- Phase B4 / F17: bounded upstream attempts per logical range op --------
describe("one logical metadata range op has a BOUNDED upstream attempt count", () => {
  const fresh = () => import("./metadata");

  it("a throttled metadata range issues at most 3 upstream GETs (page retry only, SW does not multiply)", async () => {
    const fixture = buildMp3Fixture("T", "A", "L");
    let headCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        const range = new Headers(init?.headers).get("Range");
        if (range?.startsWith("bytes=0-")) headCalls += 1;
        return Promise.resolve({
          status: 429,
          ok: false,
          headers: new Headers(),
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
          json: () => Promise.resolve(undefined),
          clone: () => ({ json: () => Promise.resolve(undefined) }),
        });
      }),
    );
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "attempt-bound",
      "tok",
      fixture.length,
      "b.mp3",
    );
    expect(r.v).toBe(V_PLACEHOLDER);
    // ONE logical head range op = initial + MAX_RETRIES(2) = 3. The SW side
    // does not retry metadata-purpose requests, so there is no 3x multiplier.
    expect(headCalls).toBe(3);
    expect(headCalls).toBeLessThanOrEqual(3);
  });
});

describe("A4: ONE op deadline covers the semaphore queue wait", () => {
  const fresh = () => import("./metadata");

  // The fake clock MUST be dropped here: this file's global afterEach only
  // unstubs globals, so a leaked fake clock would freeze Date.now()/
  // performance.now() for every later describe.
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a stalled range op ends as transient_failure with a cooldown instead of parking on the queue", async () => {
    vi.useFakeTimers();
    const fixture = buildMp3Fixture("T", "A", "L");
    // Answers only when the request signal aborts: models an op parked behind a
    // 25-40 fetch mount queue, where the old contract started its 45s timeout
    // only AFTER a slot was granted (i.e. never, until the queue drained).
    const mock = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(
                new DOMException("The operation was aborted", "AbortError"),
              );
            },
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", mock);
    const mod = await fresh();

    let settled = false;
    const pending = mod
      .getTrackMetadata("op-deadline", "tok", fixture.length, "dl.mp3")
      .then((r) => {
        settled = true;
        return r;
      });
    await vi.advanceTimersByTimeAsync(OP_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const r1 = await pending;
    // A deadline is TRANSIENT, never a deterministic pin: the placeholder stays
    // retryable (an "unsupported" outcome would be pinned for the session).
    expect(r1.v).toBe(V_PLACEHOLDER);
    expect(r1.outcome).toBe("transient_failure");
    expect(mod.metadataCache.has("op-deadline")).toBe(false);
    // The per-file network cooldown is in effect: a re-mount inside the window
    // issues ZERO new range requests.
    const fetchesAfterDeadline = mock.mock.calls.length;
    expect(fetchesAfterDeadline).toBeGreaterThan(0);
    const r2 = await mod.getTrackMetadata(
      "op-deadline",
      "tok",
      fixture.length,
      "dl.mp3",
    );
    expect(r2.outcome).toBe("transient_failure");
    expect(mock.mock.calls.length).toBe(fetchesAfterDeadline);
  });
});

describe("cover extraction + full picture LRU", () => {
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

  beforeEach(() => {
    vi.mocked(compressCoverVariants).mockReset();
    mockCompress(new Uint8Array([1, 2, 3]), new Uint8Array([9, 8, 7]));
  });

  it("stores the compressed thumb + format and persists a small JPEG full variant to IDB", async () => {
    const mod = await fresh();
    const { getTrackMetadata, metadataCache: memCache } = mod;
    makeFetchMock(
      buildMp3WithPicture("Pic Song", "Pic Artist", "Pic Album", makeJpeg()),
    );

    const r = await getTrackMetadata("pic-a", "tok", 2048, "pic.mp3");
    expect(r.v).toBe(8);
    expect(r.title).toBe("Pic Song");
    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    expect(r.pictureFormat).toBe("image/jpeg");
    expect(r.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));

    const row = memoryStore.get(metadataRowKey("pic-a"));
    const stored = row?.entry as { data: CachedMetadata } | undefined;
    expect(stored?.data.pictureData?.byteLength ?? 0).toBeGreaterThan(0);
    // JPEG full ≤ FULL_PERSIST_MAX_BYTES → persisted for post-restart sharpness.
    expect(stored?.data.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    // The memory cache never holds full bytes (the LRU is the single owner).
    expect(memCache.get("pic-a")?.pictureDataFull).toBeNull();
  });

  it("serves the full picture from the in-memory LRU after parse", async () => {
    const mod = await fresh();
    const { getTrackMetadata, getFullPictureData } = mod;
    makeFetchMock(
      buildMp3WithPicture("Pic Song", "Pic Artist", "Pic Album", makeJpeg()),
    );

    await getTrackMetadata("pic-b", "tok", 2048, "pic.mp3");
    expect(getFullPictureData("pic-b")).toEqual(new Uint8Array([9, 8, 7]));
    expect(getFullPictureData("missing-id")).toBeNull();
  });

  it("cache-first mem hit: pictureData from memory, pictureDataFull merged from LRU, no new fetch", async () => {
    const mod = await fresh();
    const { getTrackMetadata, getFullPictureData } = mod;
    const { mock, calls } = makeFetchMock(
      buildMp3WithPicture("Pic Song", "Pic Artist", "Pic Album", makeJpeg()),
    );

    await getTrackMetadata("pic-c", "tok", 2048, "pic.mp3");
    const fetchCountAfterParse = calls.length;

    const second = await getTrackMetadata("pic-c", "tok", 2048, "pic.mp3");
    expect(mock).toHaveBeenCalledTimes(fetchCountAfterParse);
    expect(second.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    expect(second.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    expect(getFullPictureData("pic-c")).toEqual(new Uint8Array([9, 8, 7]));
  });

  it("keeps a full variant larger than FULL_PERSIST_MAX_BYTES out of IDB (LRU still serves it)", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture(
        "Big Full",
        "Big Full Artist",
        "Big Full Album",
        makeJpeg(),
      ),
    );
    vi.mocked(compressCoverVariants).mockImplementation(
      (_data, _fmt, variants) =>
        Promise.resolve(
          variants.map((v) => ({
            ok: true as const,
            result: {
              data:
                v.maxSize >= FULL_MAX_SIZE
                  ? new Uint8Array(FULL_PERSIST_MAX_BYTES + 1)
                  : new Uint8Array([1, 2, 3]),
              format: "image/jpeg",
              keptOriginal: false,
            },
          })),
        ),
    );

    const r = await getTrackMetadata("pic-bigfull", "tok", 2048, "pic.mp3");
    const row = memoryStore.get(metadataRowKey("pic-bigfull"));
    const stored = row?.entry as { data: CachedMetadata } | undefined;
    // Memory still serves the full bytes this session...
    expect(r.pictureDataFull?.byteLength).toBe(FULL_PERSIST_MAX_BYTES + 1);
    // ...but IDB refuses to persist the oversized variant.
    expect(stored?.data.pictureDataFull).toBeNull();
    expect(stored?.data.pictureDataFull?.byteLength).toBeUndefined();
  });

  it("keeps a non-JPEG full variant out of IDB (PNG original kept, memory LRU unaffected)", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture("PNG Pic", "PNG Artist", "PNG Album", makeJpeg()),
    );
    vi.mocked(compressCoverVariants).mockImplementation(
      (_data, _fmt, variants) =>
        Promise.resolve(
          variants.map((v) => ({
            ok: true as const,
            result: {
              data:
                v.maxSize >= FULL_MAX_SIZE
                  ? new Uint8Array([9, 8, 7])
                  : new Uint8Array([1, 2, 3]),
              format: "image/png",
              keptOriginal: true,
            },
          })),
        ),
    );

    const r = await getTrackMetadata("pic-png", "tok", 2048, "pic.mp3");
    const row = memoryStore.get(metadataRowKey("pic-png"));
    const stored = row?.entry as { data: CachedMetadata } | undefined;
    expect(r.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    expect(stored?.data.pictureFormat).toBe("image/png");
    expect(stored?.data.pictureDataFull).toBeNull();
  });

  it("keeps a mixed-format full variant (JPEG thumb, PNG full) out of IDB", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture(
        "Mixed Full",
        "Mixed Full Artist",
        "Mixed Full Album",
        makeJpeg(),
      ),
    );
    vi.mocked(compressCoverVariants).mockResolvedValue([
      {
        ok: true as const,
        result: {
          data: new Uint8Array([1, 2, 3]),
          format: "image/jpeg",
          keptOriginal: false,
        },
      },
      {
        ok: true as const,
        result: {
          data: new Uint8Array([9, 8, 7]),
          format: "image/png",
          keptOriginal: true,
        },
      },
    ]);

    const r = await getTrackMetadata("pic-mixed-full", "tok", 2048, "pic.mp3");
    const row = memoryStore.get(metadataRowKey("pic-mixed-full"));
    const stored = row?.entry as { data: CachedMetadata } | undefined;
    // The persist gate must judge the FULL format, not the thumb's JPEG: PNG
    // bytes violate the JPEG-only persist contract and stay out of IDB (a row
    // whose thumb happens to be JPEG must not smuggle them in).
    expect(stored?.data.pictureDataFull).toBeNull();
    // The full bytes stay available in memory + the LRU, with their own
    // format recorded for the consumer blob MIME.
    expect(r.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    expect(r.pictureFullFormat).toBe("image/png");
  });

  it("IDB hit with a persisted full variant seeds the memory LRU and returns the merged full", async () => {
    const fullBytes = new Uint8Array([7, 6, 5, 4]);
    putCacheRow(
      metadataRowKey("pic-idb-seed"),
      makeRealEntry({
        pictureData: new Uint8Array([1, 2, 3]),
        pictureDataFull: fullBytes,
        pictureFormat: "image/jpeg",
        size: 2048,
      }),
    );
    const mod = await fresh();
    const {
      getTrackMetadata,
      getFullPictureData,
      metadataCache: memCache,
    } = mod;
    const { mock } = makeFetchMock(buildMp3Fixture("X", "Y", "Z"));

    const r = await getTrackMetadata("pic-idb-seed", "tok", 2048, "pic.mp3");
    expect(mock).not.toHaveBeenCalled();
    // Full bytes are re-attached via the seeded LRU, so restart is sharp.
    expect(r.pictureDataFull).toEqual(fullBytes);
    expect(getFullPictureData("pic-idb-seed")).toEqual(fullBytes);
    // The mem entry itself stays full-free (LRU is the single owner).
    expect(memCache.get("pic-idb-seed")?.pictureDataFull).toBeNull();
  });

  it("a corrupt IDB full-picture value rejects the whole row (miss, no LRU poisoning)", async () => {
    putCacheRow(
      metadataRowKey("pic-idb-corrupt"),
      makeRealEntry({
        pictureData: new Uint8Array([1, 2, 3]),
        pictureFormat: "image/jpeg",
        size: 2048,
        // Truthy but not bytes — a row written by a broken or foreign build.
        // isCacheEntry rejects it: consuming it would poison the LRU byte
        // budget (NaN) and never fall back to the thumb.
        pictureDataFull: { byteLength: "nope" } as unknown as Uint8Array,
      }),
    );
    const mod = await fresh();
    const { getTrackMetadata, getFullPictureData } = mod;
    const { mock } = makeFetchMock(buildMp3Fixture("X", "Y", "Z"));

    const r = await getTrackMetadata("pic-idb-corrupt", "tok", 2048, "pic.mp3");
    // The malformed row is a MISS: the pipeline refetches from the network,
    // and the garbage reaches neither the entry nor the LRU.
    expect(mock).toHaveBeenCalled();
    expect(r.pictureDataFull).toBeNull();
    expect(getFullPictureData("pic-idb-corrupt")).toBeNull();
  });

  it("an empty IDB full-picture array rejects the whole row (miss, no 0-byte cover)", async () => {
    putCacheRow(
      metadataRowKey("pic-idb-empty"),
      makeRealEntry({
        pictureData: new Uint8Array([1, 2, 3]),
        pictureFormat: "image/jpeg",
        size: 2048,
        pictureDataFull: new Uint8Array(0),
      }),
    );
    const mod = await fresh();
    const { getTrackMetadata, getFullPictureData } = mod;
    const { mock } = makeFetchMock(buildMp3Fixture("X", "Y", "Z"));

    const r = await getTrackMetadata("pic-idb-empty", "tok", 2048, "pic.mp3");
    // A 0-byte full variant would render an empty blob (still non-null, so
    // the UI would NOT fall back to the thumb) — the row is rejected instead.
    expect(mock).toHaveBeenCalled();
    expect(r.pictureDataFull).toBeNull();
    expect(getFullPictureData("pic-idb-empty")).toBeNull();
  });

  it("skips a picture larger than COVER_MAX_BYTES with a warning but keeps the v:8 text entry", async () => {
    const mm = await import("music-metadata");
    const parseSpy = mm.parseFromTokenizer as unknown as {
      mockImplementationOnce: (fn: () => Promise<unknown>) => void;
    };
    parseSpy.mockImplementationOnce(() =>
      Promise.resolve({
        common: {
          title: "Huge Title",
          artist: "Huge Artist",
          album: "Huge Album",
          picture: [
            { data: new Uint8Array(51 * 1024 * 1024), format: "image/jpeg" },
          ],
        },
        format: { duration: 60 },
      }),
    );
    const { getTrackMetadata } = await fresh();
    makeFetchMock(buildMp3Fixture("X", "Y", "Z"));

    const r = await getTrackMetadata("pic-d", "tok", 2048, "pic.mp3");
    expect(r.v).toBe(8);
    expect(r.title).toBe("Huge Title");
    expect(r.pictureData).toBeNull();
    expect(r.pictureDataFull).toBeNull();
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "info",
        message: expect.stringContaining(
          "cover-degraded-too-large",
        ) as unknown as string,
      }),
    );
    expect(compressCoverVariants).not.toHaveBeenCalled();
  });

  it("skips a truncated picture with a warning but keeps the v:8 text entry", async () => {
    const { getTrackMetadata } = await fresh();
    const truncated = makeJpeg();
    truncated[truncated.length - 2] = 0x00;
    makeFetchMock(
      buildMp3WithPicture(
        "Trunc Song",
        "Trunc Artist",
        "Trunc Album",
        truncated,
      ),
    );

    const r = await getTrackMetadata("pic-e", "tok", 2048, "pic.mp3");
    expect(r.v).toBe(8);
    expect(r.title).toBe("Trunc Song");
    expect(r.pictureData).toBeNull();
    expect(r.pictureDataFull).toBeNull();
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "info",
        message: expect.stringContaining(
          "cover-degraded-truncated",
        ) as unknown as string,
      }),
    );
    expect(compressCoverVariants).not.toHaveBeenCalled();
  });

  it("decode failure keeps the v:8 text entry and drops both variants (shared decode)", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture("Fail Song", "Fail Artist", "Fail Album", makeJpeg()),
    );
    // One shared decode feeds both variants — a decode rejection now drops
    // the thumb AND the full (previously each variant decoded separately, so
    // the full could survive a thumb decode failure).
    vi.mocked(compressCoverVariants).mockRejectedValueOnce(
      new InvalidImageError("decode boom"),
    );

    const r = await getTrackMetadata("pic-f", "tok", 2048, "pic.mp3");
    expect(r.v).toBe(8);
    expect(r.title).toBe("Fail Song");
    expect(r.pictureData).toBeNull();
    expect(r.pictureDataFull).toBeNull();
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        kind: "InvalidImageError",
        message: expect.stringContaining(
          "cover-compress-failed",
        ) as unknown as string,
      }),
    );
    // Exactly ONE cover-compress-failed log (was: two per-variant decode logs).
    const coverLogs = vi
      .mocked(captureError)
      .mock.calls.filter(([args]) =>
        args.message.includes("cover-compress-failed"),
      );
    expect(coverLogs).toHaveLength(1);
  });

  it("salvages the v:8 text entry when the cover read blows the range budget", async () => {
    const { getTrackMetadata } = await fresh();
    // Two valid <16MB FLAC picture blocks whose combined reads (24MB) exceed
    // the 20MB tokenizer budget mid-way through the second block.
    const fixture = buildFlacWithPicture("Budget FLAC", "Budget Artist", [
      makeJpeg(12 * 1024 * 1024),
      makeJpeg(12 * 1024 * 1024),
    ]);
    makeFetchMock(fixture);

    const r = await getTrackMetadata(
      "pic-g",
      "tok",
      fixture.length,
      "pic.flac",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Budget FLAC");
    expect(r.artist).toBe("Budget Artist");
    expect(r.pictureData).toBeNull();
    expect(r.pictureDataFull).toBeNull();
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "info",
        message: expect.stringContaining(
          "cover-degraded-budget",
        ) as unknown as string,
      }),
    );
    expect(compressCoverVariants).not.toHaveBeenCalled();
  });

  it("gives the skipCovers retry tokenizer the raised 32MB budget", async () => {
    const { getTrackMetadata } = await fresh();
    // Same trigger as the salvage test: two 12MB picture blocks whose
    // combined reads blow the 20MB default budget mid-way through the second
    // block, forcing the skipCovers retry on a fresh tokenizer.
    const fixture = buildFlacWithPicture("Retry Budget FLAC", "Retry Artist", [
      makeJpeg(12 * 1024 * 1024),
      makeJpeg(12 * 1024 * 1024),
    ]);
    const { calls } = makeFetchMock(fixture);

    const r = await getTrackMetadata(
      "pic-g2",
      "tok",
      fixture.length,
      "pic.flac",
    );
    expect(r.v).toBe(8);
    // The retry must NOT run on the 20MB default: with ID3v2-carrying files
    // skipCovers still reads the whole tag up-front, so a 20-32MB tag would
    // blow the retry a second time and fall to the placeholder. The retry
    // gets the raised TAG_BUDGET_MAX instead.
    expect(tokenizerConstructions).toHaveLength(2);
    expect(tokenizerConstructions[0]?.budgetBytes).toBeUndefined();
    expect(tokenizerConstructions[1]?.budgetBytes).toBe(TAG_BUDGET_MAX);
    // C13: the salvage tokenizer INHERITS the bytes the first tokenizer already
    // spent, so it cannot start over with a fresh 32MB and let ONE op push
    // 20 + 32 = 52MB through the network (that is what thrashed the 8MB chunk
    // LRU). The whole op stays under TAG_BUDGET_MAX.
    expect(tokenizerConstructions[0]?.budgetUsedBytes).toBeUndefined();
    expect(tokenizerConstructions[1]?.budgetUsedBytes).toBeGreaterThan(0);
    expect(tokenizerConstructions[1]?.budgetUsedBytes).toBeLessThanOrEqual(
      BUDGET_CAP,
    );
    expect(totalFetchedBytes(calls)).toBeLessThanOrEqual(TAG_BUDGET_MAX);
    // C14: the m4a tail scan is skipped once the cover read degraded — on a
    // tokenizer whose budget is already exhausted it could only fail and emit
    // a noisy `m4a-tail-scan-failed` warn. (Partial pin: this fixture is a
    // FLAC, so the m4a branch never runs; the tokenizer reassignment itself is
    // proven indirectly by the inherited budgetUsedBytes above.)
    const tailScanLogs = vi
      .mocked(captureError)
      .mock.calls.filter(([args]) => args.message.includes("m4a-tail-scan"));
    expect(tailScanLogs).toHaveLength(0);
  });

  it("C15: a FLAC with no tags whose cover blows the budget reports 'partial', not 'no_metadata'", async () => {
    const { getTrackMetadata } = await fresh();
    // STREAMINFO + two 12MB PICTURE blocks, NO VORBIS_COMMENT: the salvage
    // retry recovers no title/artist at all, so before C15 the outcome fell
    // through to "no_metadata" and the lost cover signal disappeared.
    const fixture = buildFlacWithoutComment([
      makeJpeg(12 * 1024 * 1024),
      makeJpeg(12 * 1024 * 1024),
    ]);
    makeFetchMock(fixture);

    const r = await getTrackMetadata(
      "pic-c15",
      "tok",
      fixture.length,
      "c15.flac",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("c15");
    expect(r.pictureData).toBeNull();
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "info",
        message: expect.stringContaining(
          "cover-degraded-budget",
        ) as unknown as string,
      }),
    );
    // The cover was lost to the budget: "partial" must win over "no_metadata"
    // so the UI can still show that this entry is not a plain cache miss.
    expect(r.outcome).toBe("partial");
  });

  it("evicts the oldest full picture when the entry cap (64) is exceeded", async () => {
    const mod = await fresh();
    const { getTrackMetadata, getFullPictureData } = mod;
    makeFetchMock(
      buildMp3WithPicture(
        "Evict Song",
        "Evict Artist",
        "Evict Album",
        makeJpeg(),
      ),
    );
    vi.mocked(compressCoverVariants).mockImplementation(
      (_data, _fmt, variants) =>
        Promise.resolve(
          variants.map((v) => ({
            ok: true as const,
            result: {
              data:
                v.maxSize >= FULL_MAX_SIZE
                  ? new Uint8Array(1024)
                  : new Uint8Array([1, 2, 3]),
              format: "image/jpeg",
              keptOriginal: false,
            },
          })),
        ),
    );

    for (let i = 0; i < 65; i++) {
      await getTrackMetadata(`ev-e${String(i)}`, "tok", 2048, "ev.mp3");
    }

    expect(getFullPictureData("ev-e0")).toBeNull();
    expect(getFullPictureData("ev-e64")).not.toBeNull();
    let resident = 0;
    for (let i = 0; i < 65; i++) {
      if (getFullPictureData(`ev-e${String(i)}`) !== null) resident++;
    }
    expect(resident).toBe(64);
  });

  it("evicts the oldest full picture when the byte cap (16MB) is exceeded", async () => {
    const mod = await fresh();
    const { getTrackMetadata, getFullPictureData } = mod;
    makeFetchMock(
      buildMp3WithPicture(
        "Evict Song",
        "Evict Artist",
        "Evict Album",
        makeJpeg(),
      ),
    );
    vi.mocked(compressCoverVariants).mockImplementation(
      (_data, _fmt, variants) =>
        Promise.resolve(
          variants.map((v) => ({
            ok: true as const,
            result: {
              data:
                v.maxSize >= FULL_MAX_SIZE
                  ? new Uint8Array(300 * 1024)
                  : new Uint8Array([1, 2, 3]),
              format: "image/jpeg",
              keptOriginal: false,
            },
          })),
        ),
    );

    for (let i = 0; i < 55; i++) {
      await getTrackMetadata(`ev-b${String(i)}`, "tok", 2048, "ev.mp3");
    }

    expect(getFullPictureData("ev-b0")).toBeNull();
    expect(getFullPictureData("ev-b1")).not.toBeNull();
    expect(getFullPictureData("ev-b54")).not.toBeNull();
  });

  it("re-setting a full picture refreshes its write-recency (write-LRU eviction order)", async () => {
    const cacheMod = await import("./metadata/cache");
    const { setFullPictureCache, getFullPictureData } = cacheMod;
    // Entry-count cap (64) drives eviction with tiny payloads.
    setFullPictureCache("lru-a", new Uint8Array(8));
    setFullPictureCache("lru-b", new Uint8Array(8));
    // Re-set = write-touch: A is now newer than B.
    setFullPictureCache("lru-a", new Uint8Array(8));
    for (let i = 0; i < 63; i++) {
      setFullPictureCache(`lru-fill-${String(i)}`, new Uint8Array(8));
    }
    // 65 distinct keys: the least-recently-WRITTEN (B) is evicted, A survives.
    expect(getFullPictureData("lru-b")).toBeNull();
    expect(getFullPictureData("lru-a")).not.toBeNull();
  });

  it("FLAC without a picture block yields a v:8 entry with null picture fields", async () => {
    const { getTrackMetadata } = await fresh();
    const fixture = buildFlacWithPicture("Plain FLAC", "Plain Artist", []);
    makeFetchMock(fixture);

    const r = await getTrackMetadata(
      "pic-i",
      "tok",
      fixture.length,
      "pic.flac",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Plain FLAC");
    expect(r.pictureData).toBeNull();
    expect(r.pictureDataFull).toBeNull();
    expect(compressCoverVariants).not.toHaveBeenCalled();
  });

  it("MP3 with a 25MB ID3v2 tag parses with a raised tokenizer budget (v:8 + cover)", async () => {
    const tagBody = 25 * 1024 * 1024;
    const fixture = buildHugeTagMp3(tagBody, {
      title: "Big Tag Song",
      artist: "Big Tag Artist",
      album: "Big Tag Album",
      image: makeJpeg(),
    });
    makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "big-tag-id",
      "tok",
      fixture.length,
      "big-tag.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Big Tag Song");
    expect(r.artist).toBe("Big Tag Artist");
    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    // Default tokenizer + one raised-budget tokenizer (tag + header + 1MB
    // slack + the head bytes the raised tokenizer INHERITS, C13).
    expect(tokenizerConstructions).toHaveLength(2);
    // C13: the raised tokenizer starts with the head spend already counted, so
    // its own budget only has to cover the local spend plus that prefix — the
    // whole op still lands under TAG_BUDGET_MAX. The +HEAD_TAG_FETCH_BYTES is
    // the head region the fresh tokenizer re-fetches in prefetchHead (already
    // paid once by the head tokenizer, charged twice on purpose so the
    // inherited prefix and the local budget cannot be double-spent).
    expect(tokenizerConstructions[1]?.budgetUsedBytes).toBe(
      HEAD_TAG_FETCH_BYTES,
    );
    expect(tokenizerConstructions[1]?.budgetBytes).toBe(
      tagBody + 10 + 1024 * 1024 + HEAD_TAG_FETCH_BYTES,
    );
    expect(tokenizerConstructions[1]?.budgetBytes).toBeLessThanOrEqual(
      TAG_BUDGET_MAX,
    );
  });

  it("MP3 with a small ID3v2 tag uses a single tokenizer with the default budget", async () => {
    const fixture = buildMp3WithPicture(
      "Small Tag",
      "Small Artist",
      "Small Album",
      makeJpeg(),
    );
    makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "small-tag-id",
      "tok",
      fixture.length,
      "small.mp3",
    );
    expect(r.v).toBe(8);
    expect(tokenizerConstructions).toHaveLength(1);
    expect(tokenizerConstructions[0]?.budgetBytes).toBeUndefined();
  });

  it("MP3 without an ID3v2 header keeps the default budget (no ID3v2 logic)", async () => {
    const noTags = new Uint8Array(2048);
    noTags.set([0xff, 0xfb, 0x90, 0x00, ...new Array<number>(413).fill(0)], 0);
    makeFetchMock(noTags);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "untagged-budget-id",
      "tok",
      2048,
      "untagged.mp3",
    );
    expect(r.v).toBe(8);
    expect(tokenizerConstructions).toHaveLength(1);
    expect(tokenizerConstructions[0]?.budgetBytes).toBeUndefined();
  });

  it("syncsafe above TAG_BUDGET_MAX caps the raised budget at 32MB and falls back to the placeholder", async () => {
    // Declared tag body must FIT the file (a shorter file would end the read
    // with EndOfStreamError before the budget is ever hit), while still
    // exceeding the 32MB cap: declared 33MB body in a 33MB+ file.
    const declared = 33 * 1024 * 1024;
    const fixture = buildSparseMp3(declared, declared + 10 + 417);
    makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "huge-sync-id",
      "tok",
      fixture.length,
      "huge.mp3",
    );
    expect(r.v).toBe(V_PLACEHOLDER);
    // D24: a budget-exceeded parse is deterministic for THIS file, so its
    // outcome is the explicit "parse_error" (still pinned, never retried).
    expect(r.outcome).toBe("parse_error");
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "metadata-fetch-failed",
        ) as unknown as string,
      }),
    );
    expect(tokenizerConstructions[1]?.budgetBytes).toBe(TAG_BUDGET_MAX);
  });
});

describe("cover POST to the Rust disk cache (S4)", () => {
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

  beforeEach(() => {
    postCoverToCacheMock.mockReset();
    vi.mocked(compressCoverVariants).mockReset();
    mockCompress(new Uint8Array([1, 2, 3]), new Uint8Array([9, 8, 7]));
  });

  it("POSTs thumb+full with the exact compressed bytes, then never again on cache-first hits", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture("Pic Song", "Pic Artist", "Pic Album", makeJpeg()),
    );

    await getTrackMetadata("pic-post-1", "tok", 2048, "pic.mp3");

    expect(postCoverToCacheMock).toHaveBeenCalledTimes(2);
    expect(postCoverToCacheMock).toHaveBeenCalledWith(
      "pic-post-1",
      true,
      new Uint8Array([1, 2, 3]),
    );
    expect(postCoverToCacheMock).toHaveBeenCalledWith(
      "pic-post-1",
      false,
      new Uint8Array([9, 8, 7]),
    );

    postCoverToCacheMock.mockClear();
    await getTrackMetadata("pic-post-1", "tok", 2048, "pic.mp3");
    expect(postCoverToCacheMock).not.toHaveBeenCalled();
  });

  it("POSTs only the thumb when full compression fails (per-variant independence)", async () => {
    // Encode failures are isolated per variant: the full outcome carries the
    // error while the thumb still succeeds (one compressCoverVariants call
    // yields both outcomes from the shared decode).
    vi.mocked(compressCoverVariants).mockResolvedValue([
      {
        ok: true as const,
        result: {
          data: new Uint8Array([1, 2, 3]),
          format: "image/jpeg",
          keptOriginal: false,
        },
      },
      {
        ok: false as const,
        error: new CoverEncodeError("full encode failed"),
      },
    ]);

    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture("Pic Song", "Pic Artist", "Pic Album", makeJpeg()),
    );

    const r = await getTrackMetadata("pic-post-2", "tok", 2048, "pic.mp3");

    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    expect(r.pictureDataFull).toBeNull();
    expect(postCoverToCacheMock).toHaveBeenCalledTimes(1);
    expect(postCoverToCacheMock).toHaveBeenCalledWith(
      "pic-post-2",
      true,
      new Uint8Array([1, 2, 3]),
    );
  });

  it("does not POST any variant when the cover is not JPEG (PNG bytes kept original)", async () => {
    vi.mocked(compressCoverVariants).mockImplementation(
      (_data, _fmt, variants) =>
        Promise.resolve(
          variants.map((v) => ({
            ok: true as const,
            result: {
              data:
                v.maxSize >= FULL_MAX_SIZE
                  ? new Uint8Array([9, 8, 7])
                  : new Uint8Array([1, 2, 3]),
              format: "image/png",
              keptOriginal: true,
            },
          })),
        ),
    );

    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture("PNG Song", "PNG Artist", "PNG Album", makeJpeg()),
    );

    const r = await getTrackMetadata("pic-post-png", "tok", 2048, "pic.mp3");
    expect(r.pictureFormat).toBe("image/png");
    expect(r.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    // Rust disk cache contract is JPEG-only — original PNG/WEBP bytes never POST.
    expect(postCoverToCacheMock).not.toHaveBeenCalled();
  });

  it("POSTs only the JPEG thumb when the full variant is a PNG original (mixed formats)", async () => {
    vi.mocked(compressCoverVariants).mockResolvedValue([
      {
        ok: true as const,
        result: {
          data: new Uint8Array([1, 2, 3]),
          format: "image/jpeg",
          keptOriginal: false,
        },
      },
      {
        ok: true as const,
        result: {
          data: new Uint8Array([9, 8, 7]),
          format: "image/png",
          keptOriginal: true,
        },
      },
    ]);

    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture(
        "Mixed Song",
        "Mixed Artist",
        "Mixed Album",
        makeJpeg(),
      ),
    );

    await getTrackMetadata("pic-post-mixed", "tok", 2048, "pic.mp3");
    expect(postCoverToCacheMock).toHaveBeenCalledTimes(1);
    expect(postCoverToCacheMock).toHaveBeenCalledWith(
      "pic-post-mixed",
      true,
      new Uint8Array([1, 2, 3]),
    );
  });

  it("does not POST when there is no picture at all", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(buildMp3Fixture("No Pic", "No Pic Artist", "No Pic Album"));

    await getTrackMetadata("pic-post-3", "tok", 2048, "pic.mp3");

    expect(postCoverToCacheMock).not.toHaveBeenCalled();
  });

  it("a rejecting POST never blocks the entry (fire-and-forget, non-fatal)", async () => {
    const rejecting = Promise.reject(new Error("post boom"));
    rejecting.catch(() => {});
    postCoverToCacheMock.mockReturnValue(rejecting);

    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture("Pic Song", "Pic Artist", "Pic Album", makeJpeg()),
    );

    const r = await getTrackMetadata("pic-post-4", "tok", 2048, "pic.mp3");

    expect(r.v).toBe(8);
    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    expect(r.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    expect(postCoverToCacheMock).toHaveBeenCalledTimes(2);
  });
});

describe("getTrackMetadata large-file head-only parse (Fix E)", () => {
  const fresh = () => import("./metadata");

  // Virtual size of the Drive-side file. The fixture only materializes the
  // head region (tag + 4 frames + zero padding) — reads past it come back
  // empty from the mock, which mirrors a tail read that cannot be served.
  const LARGE_VIRTUAL_SIZE = 150 * 1024 * 1024;
  const HEAD_BYTES = 131_072;
  // MPEG1 Layer III, 128kbps, 44.1kHz, stereo → 417-byte frames.
  const FRAME_BYTES = 417;

  function rangeStart(range: string | null): number {
    const m = /bytes=(\d+)-/.exec(range ?? "");
    return m ? Number(m[1]) : -1;
  }

  // First MPEG frame with an optional Xing tag. Xing layout (music-metadata
  // readXingHeader): frame header(4) + side info(32, stereo MPEG1) + "Xing" +
  // flags + numFrames + streamSize. Flags 0x03 = numFrames + streamSize
  // present — both are required for music-metadata to set a Xing duration.
  // byte2 defaults to 0x90 (MPEG1 Layer III 128kbps 44.1kHz); callers can
  // pass another value (e.g. 0xa0 = 160kbps) to build a VBR stream.
  // Frame sizes follow the MPEG1 Layer III math floor(144 * bitrate / 44100):
  // 128kbps → 417 bytes, 160kbps → 522 bytes. Frames MUST sit at their
  // computed sizes — music-metadata advances frame-to-frame by the COMPUTED
  // size, so undersized frames make its walk skip the next frame header,
  // frameCount stalls below 4 and NONE of its quit paths (CBR / Xing /
  // duration flag) ever fire (the parse then sync-scans to EOF regardless of
  // options.duration).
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

  // ID3v2.3 tag carrying TIT2/TPE1/TALB + an APIC cover, as byte array.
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

  // tag + 4 identical MPEG frames (the parser reaches the frameCount===4 CBR /
  // quit path that derives duration from the tokenizer size) + zeros to 200KB.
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

  // tag + 4 identical CBR frames (128kbps 44.1kHz, no Xing): a large file
  // whose duration music-metadata CAN derive exactly from the real file size
  // (finalize on the CBR quit path). Returns the tag end offset (= the first
  // MPEG frame sync) so tests can reproduce the expected duration math.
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

  // ---- Slice 3 (duration:false): no file may scan its audio region for a
  // duration. music-metadata only stream-scans when options.duration is set
  // (MpegParser.js:419-421); Xing/LAME durations are set unconditionally
  // (544-551) and CBR is size-derived in finalize() (298-307, quit at
  // 407-414). All three tests pin the same request pattern: blind head +
  // the pre-parse scanAppendingHeaders EOF probe, nothing else.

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

describe("getTrackMetadata prefetchRange (one request per region, was many chunk requests)", () => {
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

  beforeEach(() => {
    vi.mocked(compressCoverVariants).mockReset();
    mockCompress(new Uint8Array([1, 2, 3]), new Uint8Array([9, 8, 7]));
  });

  it("MP3 with a 600KB ID3v2 tag: the whole file arrives in ONE blind head request (was head + byte-0 refetch)", async () => {
    const fixture = buildHugeTagMp3(600 * 1024, {
      title: "Big Tag",
      artist: "Big Artist",
      album: "Big Album",
      image: makeJpeg(),
    });
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "prefetch-tag-600k",
      "tok",
      fixture.length,
      "big.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Big Tag");
    // SLICE 2 CONTRACT CHANGE: the file (~615KB) fits the 1.5MB blind head,
    // so ONE request covers head + the whole tag — the old byte-0 tag-region
    // refetch (calls[1] = bytes=0-{len-1}) is gone by design. Before the
    // blind fetch existed the tag body alone cost 8 chunk reads.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.range).toBe(`bytes=0-${String(fixture.length - 1)}`);
  });

  it("MP3 with a 4MB ID3v2 tag (fits the chunk-cache LRU): 2 requests total (was ~64)", async () => {
    const fixture = buildHugeTagMp3(4 * 1024 * 1024, {
      title: "Big Tag Song",
      artist: "Big Tag Artist",
      album: "Big Tag Album",
      image: makeJpeg(),
    });
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "prefetch-tag-4m",
      "tok",
      fixture.length,
      "big-tag.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Big Tag Song");
    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    // head prefetch on the default tokenizer (1) + tag-region prefetch (1) —
    // the whole 4MB tag parse is served from the seeded cache.
    expect(calls.length).toBeLessThanOrEqual(3);
  });

  it("MP3 with a 25MB ID3v2 tag (region exceeds the chunk-cache LRU): prefetch skipped, raised-budget parse still yields v:8", async () => {
    const fixture = buildHugeTagMp3(25 * 1024 * 1024, {
      title: "Big Tag Song",
      artist: "Big Tag Artist",
      album: "Big Tag Album",
      image: makeJpeg(),
    });
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "prefetch-tag-25m-skip",
      "tok",
      fixture.length,
      "big-tag.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Big Tag Song");
    expect(tokenizerConstructions).toHaveLength(2);
    // The raised-budget tokenizer starts on an EMPTY chunk cache — the head
    // is restored by ONE prefetchHead request (calls[1]) instead of the ~24
    // 64KB chunked re-reads it would otherwise trigger (calls[1] would be
    // bytes=0-65535 before that reseed existed).
    expect(calls[1]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
    // A 25MB region cannot survive the 128-chunk LRU — seeding it would
    // double-spend the raised budget (evicted chunks re-fetched), so the
    // remainder prefetch is skipped and the parse reads it chunked within
    // the raised budget (the head itself comes from the reseed above).
    expect(calls.length).toBeGreaterThan(100);
  });

  it("m4a non-faststart with a 1MB tail: tail scan prefetch (3 requests total, was 17)", async () => {
    const fixture = buildM4aNonFaststart(3 * 1024 * 1024);
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "m4a-prefetch-tail",
      "tok",
      fixture.length,
      "slow.m4a",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("slow");
    // D19: no files row write — the flag is carried by the cached entry only.
    expect(filesUpdate).not.toHaveBeenCalled();
    // PHASE B2 CONTRACT: head (1) + ONE pre-parse tail prewarm (1), which is
    // then REUSED by music-metadata's scanAppendingHeaders EOF probe AND by
    // the authoritative moov scan. Previously: head + probe + tail prefetch
    // = 3 requests (and 17 before the tail prefetch existed).
    expect(calls.length).toBe(2);
  });

  it("a failed tag-remainder prefetch falls back to the chunked parse and still yields v:8", async () => {
    // SLICE 2 CONTRACT CHANGE: the tag prefetch now covers ONLY the part past
    // the blind head, so the fixture needs a 2MB tag for the prefetch
    // ([1.5MB, EOF)) to fire at all (the old 600KB fixture fit the blind
    // head entirely and no longer triggers it).
    const fixture = buildHugeTagMp3(2 * 1024 * 1024, {
      title: "Big Tag",
      artist: "Big Artist",
      album: "Big Album",
      image: makeJpeg(),
    });
    const { mock } = makeFetchMock(fixture);
    const serveSlice = mock.getMockImplementation();
    if (!serveSlice)
      throw new Error("makeFetchMock must install an implementation");
    // blind head succeeds; the tag-remainder prefetch request fails;
    // everything after is served normally so the chunked fallback can
    // complete the parse.
    mock
      .mockImplementationOnce((...args) => serveSlice(...args))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementation((...args) => serveSlice(...args));
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "prefetch-fail",
      "tok",
      fixture.length,
      "big.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Big Tag");
    // 1 blind head + 1 failed remainder prefetch + 9 chunked reads of the
    // tag tail past the blind head (chunks 24-32 of the 2MB tag body).
    expect(mock).toHaveBeenCalledTimes(11);
  });

  it("LARGE file (150MB) with a tag larger than the clamped head: NO tag prefetch, head-only fetch", async () => {
    const fixture = buildSparseMp3(200 * 1024, 131_072);
    const { calls } = makeFetchMock(fixture, {
      virtualSize: 150 * 1024 * 1024,
    });
    const { getTrackMetadata } = await fresh();

    await getTrackMetadata(
      "large-huge-tag",
      "tok",
      150 * 1024 * 1024,
      "huge.mp3",
    );
    // the head prefetch is the ONLY request: the tag region must NOT be
    // re-fetched for a large file whose tag cannot fit the clamped head.
    expect(calls).toHaveLength(1);
    // SLICE 2 GUARD: the blind fetch still clamps to the 128KB head for
    // large files (min(HEAD_TAG_FETCH_BYTES, parseSize) == HEAD_BYTES) —
    // byte pattern identical to the pre-slice behavior.
    expect(calls[0]?.range).toBe("bytes=0-131071");
  });
});

describe("getTrackMetadata FLAC picture prefetch (one request past the head, was ~8 chunk requests)", () => {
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

  beforeEach(() => {
    vi.mocked(compressCoverVariants).mockReset();
    mockCompress(new Uint8Array([1, 2, 3]), new Uint8Array([9, 8, 7]));
  });

  it("FLAC with a ~2MB picture spilling past the head: head + 1 prefetch (was ~10 requests)", async () => {
    const fixture = buildFlacWithPicture("FLAC Cover", "FLAC Artist", [
      makeJpeg(2 * 1024 * 1024),
    ]);
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "flac-prefetch-2m",
      "tok",
      fixture.length,
      "cover.flac",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("FLAC Cover");
    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    // head (1) + ONE picture-remainder prefetch (1); the EOF probe chunk is
    // already seeded by the prefetch so no third request is needed.
    expect(calls.length).toBeLessThanOrEqual(3);
    expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
    expect(calls[1]?.range).toBe(
      `bytes=${String(HEAD_TAG_FETCH_BYTES)}-${String(fixture.length - 1)}`,
    );
  });

  it("FLAC without a picture block: no extra prefetch request (pattern unchanged)", async () => {
    const fixture = buildFlacWithPicture("Plain FLAC", "Plain Artist", []);
    const { mock } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "flac-prefetch-plain",
      "tok",
      fixture.length,
      "plain.flac",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Plain FLAC");
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("a failed FLAC picture prefetch falls back to chunked reads and still yields v:8", async () => {
    const fixture = buildFlacWithPicture("FLAC Fallback", "FLAC Artist", [
      makeJpeg(2 * 1024 * 1024),
    ]);
    const { mock } = makeFetchMock(fixture);
    const serveSlice = mock.getMockImplementation();
    if (!serveSlice)
      throw new Error("makeFetchMock must install an implementation");
    // blind head succeeds; the picture-remainder prefetch fails (network
    // errors are NOT retried by the chunk fetcher); the chunked fallback
    // serves the rest.
    mock
      .mockImplementationOnce((...args) => serveSlice(...args))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementation((...args) => serveSlice(...args));
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "flac-prefetch-fail",
      "tok",
      fixture.length,
      "fallback.flac",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("FLAC Fallback");
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "picture-prefetch-failed",
        ) as unknown as string,
      }),
    );
    // head + failed prefetch + EOF probe + 8 chunked picture reads.
    expect(mock.mock.calls.length).toBeGreaterThan(3);
  });

  it("MP3 with a 2MB tag: head + slot-aligned tag-remainder prefetch (2 requests)", async () => {
    const fixture = buildHugeTagMp3(2 * 1024 * 1024, {
      title: "MP3 Guard",
      artist: "MP3 Artist",
      album: "MP3 Album",
      image: makeJpeg(),
    });
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "mp3-prefetch-guard",
      "tok",
      fixture.length,
      "guard.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("MP3 Guard");
    // C12 (+ S5 align-up): the remainder now stops at the tag's chunk boundary
    // instead of tagEnd + COVER_SLACK_BYTES. Here alignUp(tagEnd) falls PAST
    // EOF, so the range is clamped to parseSize = EOF: the last chunk ends at
    // EOF and is cacheable, which makes the EOF probe AND the single MPEG frame
    // at tagEnd cache hits — 2 requests, same as before C12.
    expect(calls).toHaveLength(2);
    expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
    expect(calls[1]?.range).toBe(
      `bytes=${String(HEAD_TAG_FETCH_BYTES)}-${String(fixture.length - 1)}`,
    );
  });
});

describe("getTrackMetadata blind head fetch (1.5MB head, no byte-0 tag refetch)", () => {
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

  beforeEach(() => {
    vi.mocked(compressCoverVariants).mockReset();
    mockCompress(new Uint8Array([1, 2, 3]), new Uint8Array([9, 8, 7]));
  });

  it("tag > 1.5MB: request 2 fetches ONLY the remainder (bytes=1572864-...), never a byte-0 refetch", async () => {
    // 4MB tag body: the blind 1.5MB head covers the first chunk of the tag;
    // the tag-region prefetch must start AT the blind boundary (64KB-aligned)
    // and stop at the tag's chunk boundary (C12 — it used to run to
    // tagEnd + 1MB). alignUp(tagEnd) lands past EOF here, so the range is
    // clamped to the file end: the last chunk ends at EOF, stays cacheable and
    // keeps the EOF probe + the trailing MPEG frame as cache hits → 2 requests.
    const fixture = buildHugeTagMp3(4 * 1024 * 1024, {
      title: "Blind Split",
      artist: "Blind Artist",
      album: "Blind Album",
      image: makeJpeg(),
    });
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "blind-split",
      "tok",
      fixture.length,
      "blind-split.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Blind Split");
    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls).toHaveLength(2);
    expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
    expect(calls[1]?.range).toBe(
      `bytes=${String(HEAD_TAG_FETCH_BYTES)}-${String(fixture.length - 1)}`,
    );
  });

  it("passes skipPostHeaders: true to every parseFromTokenizer call (drops the EOF-probe request)", async () => {
    const fixture = buildMp3WithPicture(
      "Post Headers",
      "Post Artist",
      "Post Album",
      makeJpeg(),
    );
    makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "post-headers",
      "tok",
      fixture.length,
      "post.mp3",
    );
    expect(r.v).toBe(8);
    const mm = await import("music-metadata");
    const optionSets = vi
      .mocked(mm.parseFromTokenizer)
      .mock.calls.map((call) => call[1]);
    expect(optionSets.length).toBeGreaterThan(0);
    for (const opt of optionSets) {
      expect(opt?.skipPostHeaders).toBe(true);
    }
  });
});

// ---- Request-count pins (test pin hiện trạng — NOT TDD): three metadata
// shapes that had NO request-count coverage before the fetch-budget work. Each
// test runs ONE getTrackMetadata() (no forceNetwork) on a synthetic Range-
// serving fixture and pins the EXACT number of network requests + a per-request
// breakdown. The point is a baseline: the upcoming prefetch/budget slices can
// then prove whether they add a request to any of these paths, instead of
// "the pattern looks unchanged".
// The pinned numbers are OBSERVED, not designed — if a slice changes one, that
// is a deliberate contract change and the comment must be updated with it.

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

// ---- Frozen constants (T3): these values are load-bearing — every one is a
// production-evidence-derived threshold or a wire-format/cache-compat marker.
// Changing one must be a deliberate decision that updates the corresponding
// rationale, not a side effect of a refactor. A failing assert here = "you
// changed a survival constant, re-justify it".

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

// ---- C11: the persisted metadata cache is ACCOUNT-SCOPED -------------------
//
// Rows are keyed `metadata_<email>_<fileId>` (metadata/cacheKeys.ts). The
// regression this covers: with the old global `metadata_<id>` key, user A's
// parsed title/cover for a file was served to user B on the same device.
describe("C11: metadata cache rows are keyed per account", () => {
  const fresh = () => import("./metadata");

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

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("a second account never reads the first account's row (and A gets its own row back)", async () => {
    const store = stubLocalStorage({ [USER_EMAIL_KEY]: "a@x.com" });
    const mod = await fresh();

    // A parses the file: the row is written under A's key.
    const { mock: mockA, calls: callsA } = makeFetchMock(
      buildMp3Fixture("A Title", "A Artist", "A Album"),
    );
    const asA1 = await mod.getTrackMetadata("iso-id", "tok", 2048, "x.mp3");
    expect(asA1.title).toBe("A Title");
    expect(memoryStore.has(metadataRowKeyFor("a@x.com", "iso-id"))).toBe(true);

    // A re-mount is a plain cache hit (no network).
    const callsAfterParse = callsA.length;
    const asA2 = await mod.getTrackMetadata("iso-id", "tok", 2048, "x.mp3");
    expect(asA2.title).toBe("A Title");
    expect(callsA.length).toBe(callsAfterParse);
    expect(mockA).toHaveBeenCalled();

    // B logs in on the same device: A's persisted row must NOT be served.
    // (Account switch wipes the mem layers — only IDB rows survive it.)
    mod.clearAllMetadataCache();
    store.set(USER_EMAIL_KEY, "b@x.com");
    const { mock: mockB } = makeFetchMock(
      buildMp3Fixture("B Title", "B Artist", "B Album"),
    );
    const asB = await mod.getTrackMetadata("iso-id", "tok", 2048, "x.mp3");
    expect(asB.title).toBe("B Title");
    expect(mockB).toHaveBeenCalled();
    // B's parse persisted beside A's untouched row, never over it.
    expect(
      memoryStore.get(metadataRowKeyFor("a@x.com", "iso-id")),
    ).toBeDefined();
    expect(memoryStore.has(metadataRowKeyFor("b@x.com", "iso-id"))).toBe(true);

    // Back to A: A's OWN row is still there and is a hit again.
    mod.clearAllMetadataCache();
    store.set(USER_EMAIL_KEY, "a@x.com");
    const { mock: mockA2 } = makeFetchMock(
      buildMp3Fixture("Should Not Fetch", "N", "N"),
    );
    const asA3 = await mod.getTrackMetadata("iso-id", "tok", 2048, "x.mp3");
    expect(asA3.title).toBe("A Title");
    expect(mockA2).not.toHaveBeenCalled();
  });
});

// ---- C16 + B8: TTL freshness, size guard and stale-while-revalidate -------
describe("C16 + B8: cache TTL, size guard and stale-while-revalidate", () => {
  const fresh = () => import("./metadata");
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("a row inside the TTL is a plain hit: no network, no revalidation", async () => {
    putCacheRow(
      metadataRowKey("ttl-fresh"),
      makeRealEntry({ title: "Fresh Title", size: 2048 }),
      2,
      Date.now(),
    );
    const { getTrackMetadata } = await fresh();
    const { mock } = makeFetchMock(buildMp3Fixture("Net Title", "N", "N"));

    const r = await getTrackMetadata("ttl-fresh", "tok", 2048, "f.mp3");
    expect(r.title).toBe("Fresh Title");
    await flush();
    expect(mock).not.toHaveBeenCalled();
  });

  it("a STALE row is returned immediately and revalidated ONCE in the background", async () => {
    const staleTs = Date.now() - METADATA_CACHE_TTL_MS - 1;
    putCacheRow(
      metadataRowKey("ttl-stale"),
      makeRealEntry({ title: "Old Title", size: 2048 }),
      2,
      staleTs,
    );
    const mod = await fresh();
    const { mock } = makeFetchMock(
      buildMp3Fixture("New Title", "New Artist", "New Album"),
    );

    const pending = mod.getTrackMetadata("ttl-stale", "tok", 2048, "s.mp3");
    // Same tick: the cache read is async, nothing has gone to the network.
    expect(mock).not.toHaveBeenCalled();
    const first = await pending;
    // The caller is served the STALE entry (stale-while-revalidate): it does
    // not wait for — or receive — the re-fetched title.
    expect(first.title).toBe("Old Title");

    await vi.waitFor(() => {
      expect(mock).toHaveBeenCalledTimes(1);
    });
    await flush();
    // Exactly ONE background fetch, even though two layers changed under it.
    expect(mock).toHaveBeenCalledTimes(1);
    // Both cache layers now carry the revalidated entry.
    expect(mod.metadataCache.get("ttl-stale")?.title).toBe("New Title");
    const row = memoryStore.get(metadataRowKey("ttl-stale"));
    const stored = row?.entry as { ts: number; data: CachedMetadata };
    expect(stored.data.title).toBe("New Title");
    // The refresh also resets the TTL clock (it is not stale any more).
    expect(Date.now() - stored.ts).toBeLessThan(METADATA_CACHE_TTL_MS);

    // A later mount is a plain fresh hit: no second revalidate.
    const second = await mod.getTrackMetadata(
      "ttl-stale",
      "tok",
      2048,
      "s.mp3",
    );
    expect(second.title).toBe("New Title");
    await flush();
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("a size mismatch is a MISS — another version's title is never served", async () => {
    putCacheRow(
      metadataRowKey("size-mm"),
      makeRealEntry({ title: "Old Version", size: 1000 }),
    );
    const mod = await fresh();
    const { mock } = makeFetchMock(
      buildMp3Fixture("New Version", "V Artist", "V Album"),
    );

    const r = await mod.getTrackMetadata("size-mm", "tok", 2048, "v.mp3");
    expect(r.title).toBe("New Version");
    expect(mock).toHaveBeenCalled();
  });

  it("a cached row WITHOUT a size is a mismatch too (it cannot prove the version)", async () => {
    putCacheRow(
      metadataRowKey("size-legacy"),
      makeRealEntry({ title: "No Size Title" }),
    );
    const mod = await fresh();
    const { mock } = makeFetchMock(
      buildMp3Fixture("Reparsed Title", "R Artist", "R Album"),
    );

    const r = await mod.getTrackMetadata("size-legacy", "tok", 2048, "l.mp3");
    expect(r.title).toBe("Reparsed Title");
    expect(mock).toHaveBeenCalled();
  });
});

// ---- A2: an unknown size must never PIN; the mem cache is size-aware -------
//
// Both halves guard the same rule: a caller's MISSING/DIFFERENT size is not a
// property of the file. A v:9 placeholder stored by fileId made the file
// unparseable for every later caller (including one that knows the real size),
// and a mem entry stored for another byte size describes another upload.
describe("A2: unknown size is not pinned + size-aware memory cache", () => {
  const fresh = () => import("./metadata");

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("size 0 / undefined returns the placeholder WITHOUT pinning it; a later real-size call fetches", async () => {
    const mod = await fresh();
    const { mock } = makeFetchMock(
      buildMp3Fixture("Later Title", "Later Artist", "Later Album"),
    );

    const noSize = await mod.getTrackMetadata(
      "a2-nosize",
      "tok",
      0,
      "nosize.mp3",
    );
    expect(noSize.v).toBe(V_PLACEHOLDER);
    expect(noSize.outcome).toBe("unsupported");
    expect(noSize.title).toBe("nosize");
    expect(mock).not.toHaveBeenCalled();
    // The whole point of A2: no pin, so the file is still fetchable.
    expect(mod.metadataCache.get("a2-nosize")).toBeUndefined();

    const undefinedSize = await mod.getTrackMetadata(
      "a2-nosize",
      "tok",
      undefined,
      "nosize.mp3",
    );
    expect(undefinedSize.v).toBe(V_PLACEHOLDER);
    expect(mock).not.toHaveBeenCalled();
    expect(mod.metadataCache.get("a2-nosize")).toBeUndefined();

    // A caller that DOES know the size must not be blocked by the earlier
    // placeholder: real network fetch, real v:8 entry.
    const real = await mod.getTrackMetadata(
      "a2-nosize",
      "tok",
      2048,
      "nosize.mp3",
    );
    expect(mock).toHaveBeenCalled();
    expect(real.v).toBe(REAL_METADATA_VERSION);
    expect(real.title).toBe("Later Title");
    expect(real.artist).toBe("Later Artist");
    expect(mod.metadataCache.get("a2-nosize")?.title).toBe("Later Title");
  });

  it("a mem entry stored for size 1000 is a MISS for a size-2000 caller (re-upload)", async () => {
    const mod = await fresh();
    mod.cacheTrackMetadata(
      "a2-mem-mm",
      makeRealEntry({ title: "Old Size Title", size: 1000 }),
    );
    // Sanity: the entry IS in the mem map under the bare fileId (readers
    // outside the pipeline keep working).
    expect(mod.metadataCache.get("a2-mem-mm")?.title).toBe("Old Size Title");

    const { mock } = makeFetchMock(
      buildMp3Fixture("New Size Title", "N Artist", "N Album"),
    );
    const r = await mod.getTrackMetadata("a2-mem-mm", "tok", 2000, "v.mp3");
    expect(mock).toHaveBeenCalled();
    expect(r.title).toBe("New Size Title");
    expect(r.v).toBe(REAL_METADATA_VERSION);
    // The refreshed entry now describes the version the caller asked for.
    expect(mod.metadataCache.get("a2-mem-mm")?.size).toBe(2000);
  });

  it("a size-less caller is still served by the mem entry (unchanged behavior)", async () => {
    const mod = await fresh();
    mod.cacheTrackMetadata(
      "a2-mem-unknown-caller",
      makeRealEntry({ title: "Mem Title", size: 1000 }),
    );
    const { mock } = makeFetchMock(buildMp3Fixture("Net Title", "X", "X"));

    const r = await mod.getTrackMetadata(
      "a2-mem-unknown-caller",
      "tok",
      undefined,
      "u.mp3",
    );
    expect(r.title).toBe("Mem Title");
    expect(mock).not.toHaveBeenCalled();
  });

  it("a mem entry WITHOUT a size (legacy placeholder) is still served (tolerance kept)", async () => {
    const mod = await fresh();
    mod.metadataCache.set(
      "a2-mem-legacy",
      makeRealEntry({ title: "Legacy Title" }),
    );
    const { mock } = makeFetchMock(buildMp3Fixture("Net Title", "X", "X"));

    const r = await mod.getTrackMetadata("a2-mem-legacy", "tok", 2048, "g.mp3");
    expect(r.title).toBe("Legacy Title");
    expect(mock).not.toHaveBeenCalled();
  });
});
