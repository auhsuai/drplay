import { fourCC, u32be } from "./bytes";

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
 * Optional `title` (Segment Info) and `attachmentBytes` (a zero-filled
 * image/jpeg attachment after the tracks).
 */
export function buildMinimalMkv(
  opts: { subtitle?: boolean; title?: string; attachmentBytes?: number } = {},
): Uint8Array {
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
    ...(opts.title ? ebmlString(0x7ba9, opts.title) : []),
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
  const attachmentData = new Array<number>(opts.attachmentBytes ?? 0).fill(0);
  if (attachmentData.length >= 2) {
    // JPEG SOI without an EOI: a truncated cover is skipped, text metadata kept.
    attachmentData[0] = 0xff;
    attachmentData[1] = 0xd8;
  }
  const attachments = opts.attachmentBytes
    ? ebmlElement(0x1941a469, [
        ...ebmlElement(0x61a7, [
          ...ebmlString(0x466e, "cover.jpg"),
          ...ebmlString(0x4660, "image/jpeg"),
          ...ebmlElement(0x465c, attachmentData),
        ]),
      ])
    : [];
  const segment = ebmlElement(0x18538067, [...info, ...tracks, ...attachments]);
  return new Uint8Array([...ebmlHeader, ...segment]);
}
