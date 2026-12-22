import { vi } from "vitest";
import type { CachedMetadata } from "../metadata";
import type { MetadataCacheRow } from "../../db/db";
import { CACHE_VERSION } from "../metadata/constants";
import { fourCC, u32be, u32le, u64be } from "./bytes";

export * from "./bytes";
export * from "./mp3Fixtures";

export const memoryStore = new Map<string, MetadataCacheRow>();

export function makeEntry(): CachedMetadata {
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

export function makeRealEntry(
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

export function putCacheRow(
  key: string,
  data: CachedMetadata,
  version = CACHE_VERSION,
  ts: number = Date.now(),
) {
  memoryStore.set(key, { key, entry: { version, data, ts } });
}

export function flacStreamInfo(): number[] {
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

export function flacBlockHeader(
  last: boolean,
  type: number,
  len: number,
): number[] {
  return [
    (last ? 0x80 : 0) | type,
    (len >>> 16) & 0xff,
    (len >>> 8) & 0xff,
    len & 0xff,
  ];
}

export function vorbisComment(title: string, artist: string): number[] {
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

export function buildFlacWithPicture(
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

export function buildFlacWithoutComment(pictures: Uint8Array[]): Uint8Array {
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

export function mp4Box(type: string, payload: number[]): number[] {
  return [...u32be(8 + payload.length), ...fourCC(type), ...payload];
}

export function mvhdPayload(): number[] {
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

export function buildM4aFaststart(totalSize = 1052): Uint8Array {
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

export function buildM4aNonFaststart(totalSize = 200_000): Uint8Array {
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

function ebmlId(id: number): number[] {
  const bytes: number[] = [];
  let value = id;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value = Math.floor(value / 256);
  }
  return bytes;
}

function ebmlSize(len: number): number[] {
  if (len < 0x7f) return [0x80 | len];
  if (len < 0x3fff) return [0x40 | (len >> 8), len & 0xff];
  if (len < 0x1fffff) {
    return [0x20 | (len >> 16), (len >> 8) & 0xff, len & 0xff];
  }
  return [
    0x10 | (len >> 24),
    (len >> 16) & 0xff,
    (len >> 8) & 0xff,
    len & 0xff,
  ];
}

export function ebmlElement(id: number, payload: number[]): number[] {
  return [...ebmlId(id), ...ebmlSize(payload.length), ...payload];
}

function ebmlString(id: number, value: string): number[] {
  return ebmlElement(
    id,
    Array.from(value, (c) => c.charCodeAt(0)),
  );
}

function ebmlUint(id: number, value: number): number[] {
  const bytes = [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ];
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  return ebmlElement(id, bytes.slice(start));
}

function ebmlFloat(id: number, value: number): number[] {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, value, false);
  return ebmlElement(id, Array.from(new Uint8Array(buf)));
}

/**
 * Minimal Matroska/WebM fixture for header-enrichment tests: one HEVC 1920x1080
 * video track, one AAC stereo 48kHz audio track and one subtitle track.
 */
export function buildMinimalMkv(opts: { subtitle?: boolean } = {}): Uint8Array {
  const ebmlHeader = ebmlElement(0x1a45dfa3, [
    ...ebmlUint(0x4286, 1),
    ...ebmlUint(0x42f7, 1),
    ...ebmlUint(0x42f2, 4),
    ...ebmlUint(0x42f3, 8),
    ...ebmlString(0x4282, "matroska"),
    ...ebmlUint(0x4287, 4),
    ...ebmlUint(0x4285, 2),
  ]);
  const info = ebmlElement(0x1549a966, [
    ...ebmlUint(0x2ad7b1, 1_000_000),
    ...ebmlFloat(0x4489, 8000),
  ]);
  const videoTrack = ebmlElement(0xae, [
    ...ebmlUint(0xd7, 1),
    ...ebmlUint(0x83, 1),
    ...ebmlString(0x86, "V_MPEGH/ISO/HEVC"),
    ...ebmlElement(0xe0, [...ebmlUint(0xb0, 1920), ...ebmlUint(0xba, 1080)]),
  ]);
  const audioTrack = ebmlElement(0xae, [
    ...ebmlUint(0xd7, 2),
    ...ebmlUint(0x83, 2),
    ...ebmlString(0x86, "A_AAC"),
    ...ebmlElement(0xe1, [...ebmlFloat(0xb5, 48000), ...ebmlUint(0x9f, 2)]),
  ]);
  const subtitleTrack =
    opts.subtitle === false
      ? []
      : ebmlElement(0xae, [
          ...ebmlUint(0xd7, 3),
          ...ebmlUint(0x83, 17),
          ...ebmlString(0x86, "S_TEXT/UTF8"),
        ]);
  const tracks = ebmlElement(0x1654ae6b, [
    ...videoTrack,
    ...audioTrack,
    ...subtitleTrack,
  ]);
  const segment = ebmlElement(0x18538067, [...info, ...tracks]);
  return new Uint8Array([...ebmlHeader, ...segment]);
}

export function urlName(url: RequestInfo | URL): string {
  if (typeof url === "string") return url;
  if (url instanceof URL) return url.href;
  return "(Request)";
}

export function makeFetchMock(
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

export function makeRangeIgnoredFetchMock(fileBytes: Uint8Array) {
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

export function totalFetchedBytes(
  calls: Array<{ range: string | null }>,
): number {
  const re = /bytes=(\d+)-(\d+)/;
  return calls.reduce((sum, c) => {
    const m = re.exec(c.range ?? "");
    if (!m) return sum;
    return sum + (Number(m[2]) - Number(m[1]) + 1);
  }, 0);
}
