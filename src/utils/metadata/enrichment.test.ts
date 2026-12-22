import { describe, expect, it } from "vitest";
import type { IAudioMetadata } from "music-metadata";
import {
  extractHeaderFields,
  isExtractableVideoName,
  normalizeCodecName,
} from "./enrichment";

type MetadataInput = Pick<IAudioMetadata, "format" | "common">;

function metadataInput(input: {
  format: Record<string, unknown>;
  common?: Record<string, unknown>;
}): MetadataInput {
  return {
    format: { tagTypes: [], trackInfo: [], ...input.format },
    common: {
      track: { no: null, of: null },
      disk: { no: null, of: null },
      ...input.common,
    },
  } as unknown as MetadataInput;
}

describe("progressive metadata header extraction", () => {
  it("extracts audio fields from parsed common/format metadata", () => {
    const fields = extractHeaderFields(
      metadataInput({
        format: {
          container: "MPEG",
          codec: "MPEG-1 Layer 3",
          sampleRate: 44100,
          bitsPerSample: 16,
          numberOfChannels: 2,
          bitrate: 320000,
        },
        common: {
          genre: ["Rock", "Pop"],
          year: 2020,
          track: { no: 3, of: 12 },
          albumartist: " Album Artist ",
        },
      }),
    );
    expect(fields).toMatchObject({
      genre: "Rock, Pop",
      year: 2020,
      trackNumber: 3,
      albumArtist: "Album Artist",
      sampleRate: 44100,
      bitDepth: 16,
      channels: 2,
      codec: "mp3",
    });
    expect(fields.videoWidth).toBeUndefined();
    expect(fields.videoHeight).toBeUndefined();
    expect(fields.hasSubtitle).toBeUndefined();
  });

  it("extracts Matroska video codec, resolution and subtitle presence", () => {
    const fields = extractHeaderFields(
      metadataInput({
        format: {
          container: "EBML/matroska",
          hasVideo: true,
          codec: "AAC",
          sampleRate: 48000,
          numberOfChannels: 2,
          trackInfo: [
            {
              type: 1,
              codecName: "MPEGH/ISO/HEVC",
              video: { pixelWidth: 1920, pixelHeight: 1080 },
            },
            {
              type: 2,
              codecName: "AAC",
              audio: { samplingFrequency: 48000, channels: 2 },
            },
            { type: 17, codecName: "UTF8" },
          ],
        },
      }),
    );
    expect(fields.codec).toBe("hevc");
    expect(fields.videoWidth).toBe(1920);
    expect(fields.videoHeight).toBe(1080);
    expect(fields.hasSubtitle).toBe(true);
  });

  it("reports no subtitles for a Matroska file whose track list has none", () => {
    const fields = extractHeaderFields(
      metadataInput({
        format: {
          container: "EBML/webm",
          trackInfo: [
            {
              type: 1,
              codecName: "VP9",
              video: { pixelWidth: 1280, pixelHeight: 720 },
            },
            { type: 2, codecName: "OPUS" },
          ],
        },
      }),
    );
    expect(fields.codec).toBe("vp9");
    expect(fields.hasSubtitle).toBe(false);
  });

  it("extracts MP4 video codec heuristically without faking resolution/subtitles", () => {
    const fields = extractHeaderFields(
      metadataInput({
        format: {
          container: "isom",
          hasVideo: true,
          codec: "MPEG-4/AAC",
          trackInfo: [
            { codecName: "<avc1>" },
            {
              type: 2,
              codecName: "MPEG-4/AAC",
              audio: { samplingFrequency: 44100 },
            },
          ],
        },
      }),
    );
    expect(fields.codec).toBe("h264");
    expect(fields.videoWidth).toBeUndefined();
    expect(fields.videoHeight).toBeUndefined();
    expect(fields.hasSubtitle).toBeUndefined();
  });

  it("normalizes common codec labels to stable tokens", () => {
    expect(normalizeCodecName("MPEG-4/AAC")).toBe("aac");
    expect(normalizeCodecName("MPEG-1 Layer 3")).toBe("mp3");
    expect(normalizeCodecName("<avc1>")).toBe("h264");
    expect(normalizeCodecName("MPEGH/ISO/HEVC")).toBe("hevc");
    expect(normalizeCodecName("FLAC")).toBe("flac");
    expect(normalizeCodecName("ALAC")).toBe("alac");
    expect(normalizeCodecName("OPUS")).toBe("opus");
    expect(normalizeCodecName("SomeCodec")).toBe("somecodec");
    expect(normalizeCodecName("  ")).toBeUndefined();
  });

  it("accepts video containers music-metadata can parse for header enrichment", () => {
    expect(isExtractableVideoName("Movie.mkv")).toBe(true);
    expect(isExtractableVideoName("Clip.MP4")).toBe(true);
    expect(isExtractableVideoName("clip.webm")).toBe(true);
    expect(isExtractableVideoName("clip.mov")).toBe(true);
    expect(isExtractableVideoName("clip.avi")).toBe(false);
    expect(isExtractableVideoName("clip.wmv")).toBe(false);
  });
});
