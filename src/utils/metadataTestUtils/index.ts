import { vi } from "vitest";
import type { CachedMetadata } from "../metadata";
import type { MetadataCacheRow } from "../../db/db";
import { CACHE_VERSION } from "../metadata/constants";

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

export function syncsafe32(n: number): number[] {
  return [(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f];
}

export function id3Frame(id: string, text: string): number[] {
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

export function buildMp3Fixture(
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

export function makeJpeg(length = 11): Uint8Array {
  const img = new Uint8Array(length);
  img[0] = 0xff;
  img[1] = 0xd8;
  img[length - 2] = 0xff;
  img[length - 1] = 0xd9;
  return img;
}

export function apicFrame(imageBytes: Uint8Array): number[] {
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

export function buildMp3WithPicture(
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

export function buildHugeTagMp3(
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

export function buildSparseMp3(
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

export function u32be(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

export function u64be(n: bigint): number[] {
  const out: number[] = [];
  for (let shift = 56; shift >= 0; shift -= 8) {
    out.push(Number((n >> BigInt(shift)) & 0xffn));
  }
  return out;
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

export function u32le(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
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

export function fourCC(s: string): number[] {
  return Array.from(s, (c) => c.charCodeAt(0));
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
