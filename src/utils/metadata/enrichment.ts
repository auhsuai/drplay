import type { IAudioMetadata } from "music-metadata";

type TrackInfo = IAudioMetadata["format"]["trackInfo"][number];

// Mirrors music-metadata/lib/matroska/types.js TrackType (not re-exported by
// the package entry point).
const TRACK_TYPE_VIDEO = 1;
const TRACK_TYPE_AUDIO = 2;
const TRACK_TYPE_SUBTITLE = 17;

// Containers music-metadata can actually parse (MP4/MOV family + Matroska/WebM).
// Other video containers keep the zero-network unsupported placeholder.
export const EXTRACTABLE_VIDEO_EXTENSIONS = [
  ".mkv",
  ".mp4",
  ".webm",
  ".m4v",
  ".mov",
  ".3gp",
] as const;

export function isExtractableVideoName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return EXTRACTABLE_VIDEO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

const CODEC_ALIASES: Readonly<Record<string, string>> = {
  "mpeg-1 layer 3": "mp3",
  "mpeg 1 layer 3": "mp3",
  "mpeg-1 layer iii": "mp3",
  "mpeg 1 layer iii": "mp3",
  "mpeg-2 layer 3": "mp3",
  "mpeg 2 layer 3": "mp3",
  "mpeg/l3": "mp3",
  mp3float: "mp3",
  mp3: "mp3",
  "mpeg-4/aac": "aac",
  mp4a: "aac",
  "aac lc": "aac",
  aac: "aac",
  flac: "flac",
  alac: "alac",
  vorbis: "vorbis",
  "vorbis i": "vorbis",
  opus: "opus",
  "mpegh/iso/hevc": "hevc",
  hevc: "hevc",
  h265: "hevc",
  hvc1: "hevc",
  hev1: "hevc",
  "mpeg4/iso/avc": "h264",
  avc: "h264",
  avc1: "h264",
  avc3: "h264",
  h264: "h264",
  h265x: "hevc",
  x264: "h264",
  vp8: "vp8",
  vp9: "vp9",
  av1: "av1",
  av01: "av1",
  "mpeg4/iso/asp": "mpeg4",
  mpeg4: "mpeg4",
  mp4v: "mpeg4",
  theora: "theora",
  pcm: "pcm",
  wavpack: "wavpack",
  ape: "ape",
  dsd: "dsd",
  "mpeg-4 als": "als",
};

export function normalizeCodecName(
  raw: string | null | undefined,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .trim()
    .replace(/^<+/, "")
    .replace(/>+$/, "")
    .replace(/^[av]_/i, "")
    .trim()
    .toLowerCase();
  if (cleaned === "") return undefined;
  if (cleaned.startsWith("pcm")) return "pcm";
  const aliased = CODEC_ALIASES[cleaned];
  if (aliased !== undefined) return aliased;
  // Matroska AAC IDs arrive as "AAC" / "MPEG4/ISO/..." after A_/V_ stripping;
  // keep the raw token when no alias applies so unknown codecs stay searchable.
  const slashPart = cleaned.split("/").pop() ?? cleaned;
  return CODEC_ALIASES[slashPart] ?? cleaned;
}

export interface ExtractedHeaderFields {
  genre?: string;
  year?: number;
  trackNumber?: number;
  albumArtist?: string;
  sampleRate?: number;
  bitDepth?: number;
  channels?: number;
  codec?: string;
  videoWidth?: number;
  videoHeight?: number;
  hasSubtitle?: boolean;
}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function isAudioTrack(track: TrackInfo): boolean {
  return track.type === TRACK_TYPE_AUDIO || track.audio !== undefined;
}

export function extractHeaderFields(
  metadata: Pick<IAudioMetadata, "format" | "common">,
): ExtractedHeaderFields {
  const format = metadata.format;
  const common = metadata.common;
  const fields: ExtractedHeaderFields = {};
  const trackInfo = Array.isArray(format.trackInfo) ? format.trackInfo : [];

  const genreParts = Array.isArray(common.genre)
    ? common.genre.map(nonEmpty).filter((g): g is string => g !== undefined)
    : [];
  if (genreParts.length > 0) fields.genre = genreParts.join(", ");

  const year = positiveFinite(common.year);
  if (year !== undefined) fields.year = Math.trunc(year);
  const track = common.track as { no?: number | null } | undefined;
  const trackNumber = positiveFinite(track?.no);
  if (trackNumber !== undefined) fields.trackNumber = Math.trunc(trackNumber);
  const albumArtist = nonEmpty(common.albumartist);
  if (albumArtist !== undefined) fields.albumArtist = albumArtist;

  const sampleRate = positiveFinite(format.sampleRate);
  if (sampleRate !== undefined) fields.sampleRate = sampleRate;
  const bitDepth = positiveFinite(format.bitsPerSample);
  if (bitDepth !== undefined) fields.bitDepth = Math.trunc(bitDepth);
  const channels = positiveFinite(format.numberOfChannels);
  if (channels !== undefined) fields.channels = Math.trunc(channels);

  const isMatroska =
    typeof format.container === "string" &&
    format.container.startsWith("EBML/");
  const typedVideo = trackInfo.find((track) => track.type === TRACK_TYPE_VIDEO);
  // music-metadata MP4Parser records video tracks without a TrackType and
  // formats their sample codec as `<fourcc>`; use only that explicit shape.
  const mp4VideoCandidate = format.hasVideo
    ? trackInfo.find(
        (track) =>
          track.type === undefined &&
          track.audio === undefined &&
          typeof track.codecName === "string" &&
          /^<[^>]+>$/.test(track.codecName),
      )
    : undefined;
  const videoTrack = typedVideo ?? mp4VideoCandidate;
  const videoCodec = normalizeCodecName(videoTrack?.codecName);
  const audioTrack = trackInfo.find(isAudioTrack);
  const audioCodec =
    normalizeCodecName(format.codec) ??
    normalizeCodecName(audioTrack?.codecName);
  const codec = videoCodec ?? audioCodec;
  if (codec !== undefined) fields.codec = codec;

  if (typedVideo !== undefined) {
    const video = typedVideo.video;
    const width =
      positiveFinite(video?.pixelWidth) ?? positiveFinite(video?.displayWidth);
    const height =
      positiveFinite(video?.pixelHeight) ??
      positiveFinite(video?.displayHeight);
    if (width !== undefined) fields.videoWidth = Math.trunc(width);
    if (height !== undefined) fields.videoHeight = Math.trunc(height);
  }

  if (isMatroska && trackInfo.length > 0) {
    fields.hasSubtitle = trackInfo.some(
      (track) => track.type === TRACK_TYPE_SUBTITLE,
    );
  }

  return fields;
}
