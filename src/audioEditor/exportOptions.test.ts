import { describe, expect, it } from "vitest";
import { DEFAULT_DASHBOARD_SETTINGS, type DashboardSettings } from "./settings";
import type { AudioFormatInfo, Edl } from "./edl";
import { TRACK_COLOR_PALETTE } from "./trackColors";
import {
  buildExportRenderRequest,
  normalizeDashboardSettings,
  proposeDashboardSettingsFromFormat,
  sanitizeFileName,
} from "./exportOptions";

function formatInfo(patch: Partial<AudioFormatInfo> = {}): AudioFormatInfo {
  return {
    format: "flac",
    channels: 2,
    sampleRate: 44100,
    bitDepth: 24,
    durationFrames: 44100n,
    sizeBytes: 1000,
    md5: "md5",
    ...patch,
  };
}

function baseSettings(
  patch: Partial<DashboardSettings> = {},
): DashboardSettings {
  return {
    ...DEFAULT_DASHBOARD_SETTINGS,
    channelMatrix: DEFAULT_DASHBOARD_SETTINGS.channelMatrix.map((row) => [
      ...row,
    ]),
    ...patch,
  };
}

describe("export audio option proposal from the real dub format", () => {
  it("proposes format, channels, sample rate, bit depth and extension from dub", () => {
    const proposed = proposeDashboardSettingsFromFormat(
      baseSettings(),
      formatInfo({
        format: "flac",
        channels: 2,
        sampleRate: 44100,
        bitDepth: 24,
      }),
    );
    expect(proposed).toMatchObject({
      format: "flac",
      channels: "stereo",
      sampleRate: 44100,
      bitDepth: 24,
      fileExtension: "flac",
    });
  });

  it("proposes mono wav 16-bit and mp3/m4a without a bit depth", () => {
    const wav = proposeDashboardSettingsFromFormat(
      baseSettings(),
      formatInfo({
        format: "wav",
        channels: 1,
        sampleRate: 48000,
        bitDepth: 16,
      }),
    );
    expect(wav).toMatchObject({
      format: "wav",
      channels: "mono",
      sampleRate: 48000,
      bitDepth: 16,
      fileExtension: "wav",
    });

    const mp3 = proposeDashboardSettingsFromFormat(
      baseSettings(),
      formatInfo({
        format: "mp3",
        channels: 2,
        sampleRate: 48000,
        bitDepth: null,
      }),
    );
    expect(mp3).toMatchObject({
      format: "mp3",
      channels: "stereo",
      sampleRate: 48000,
      fileExtension: "mp3",
    });

    const m4a = proposeDashboardSettingsFromFormat(
      baseSettings(),
      formatInfo({
        format: "m4a",
        channels: 2,
        sampleRate: 44100,
        bitDepth: null,
      }),
    );
    expect(m4a).toMatchObject({
      format: "m4a",
      channels: "stereo",
      sampleRate: 44100,
      bitrateKbps: 256,
      fileExtension: "m4a",
    });
  });

  it("proposes custom mapping with one matrix row per dub channel", () => {
    const proposed = proposeDashboardSettingsFromFormat(
      baseSettings(),
      formatInfo({
        format: "flac",
        channels: 6,
        sampleRate: 48000,
        bitDepth: 24,
      }),
    );
    expect(proposed.channels).toBe("custom");
    expect(proposed.customChannelCount).toBe(6);
    expect(proposed.channelMatrix).toHaveLength(6);
    expect(proposed.channelMatrix[0]).toEqual([1, 0]);
    expect(proposed.channelMatrix[1]).toEqual([0, 1]);
    expect(proposed.channelMatrix[2]).toEqual([0, 0]);
  });

  it("proposes export options from the real dub FLAC 48k mono 24-bit metadata", () => {
    // Real metadata of fixtures/mismatch_dub_48000_mono.flac; the proposal
    // always follows the real dub file (file đích), not a track format that
    // mismatch mode 2 may have converted to the source format.
    const proposed = proposeDashboardSettingsFromFormat(
      baseSettings({
        format: "wav",
        channels: "stereo",
        sampleRate: 44100,
        bitDepth: 16,
        fileExtension: "wav",
      }),
      formatInfo({
        format: "flac",
        channels: 1,
        sampleRate: 48000,
        bitDepth: 24,
        durationFrames: 4800n,
        sizeBytes: 14605,
        md5: "real-dub-md5",
      }),
    );
    expect(proposed).toMatchObject({
      format: "flac",
      channels: "mono",
      sampleRate: 48000,
      bitDepth: 24,
      fileExtension: "flac",
    });
  });

  it("normalizes format-specific options instead of exporting invalid values", () => {
    const flac = normalizeDashboardSettings(
      baseSettings({ format: "flac", bitDepth: 32 }),
    );
    expect(flac.bitDepth).toBe(24);

    const mp3 = normalizeDashboardSettings(
      baseSettings({
        format: "mp3",
        sampleRate: 96000,
        channels: "custom",
        customChannelCount: 6,
        channelMatrix: Array.from({ length: 6 }, () => [1, 0]),
        bitRateMode: "constant",
        bitrateKbps: 999,
      }),
    );
    expect(mp3.sampleRate).toBe(48000);
    expect(mp3.customChannelCount).toBe(2);
    expect(mp3.channelMatrix).toHaveLength(2);
    expect(mp3.bitrateKbps).toBe(320);

    const m4a = normalizeDashboardSettings(
      baseSettings({ format: "m4a", bitrateKbps: 10, channels: "mono" }),
    );
    expect(m4a.bitrateKbps).toBe(98);
  });
});

describe("sanitized export file names", () => {
  it("replaces Drive/Windows forbidden characters and trailing dots/spaces", () => {
    expect(sanitizeFileName('a/b\\c:d*e?f"g<h>i|j.wav')).toBe(
      "a_b_c_d_e_f_g_h_i_j.wav",
    );
    expect(sanitizeFileName("ok_271. . ")).toBe("ok_271");
    expect(sanitizeFileName("CON.wav")).toBe("_CON.wav");
  });
});

describe("export render request", () => {
  it("passes EDL engine config plus resolved per-format export options", () => {
    const edl: Edl = {
      sampleRate: 48000,
      selectedTrackId: null,
      selectedClipIds: [],
      tracks: [
        {
          id: "source",
          name: "source",
          volumeDb: -12,
          muted: false,
          solo: false,
          color: TRACK_COLOR_PALETTE[0],
          format: formatInfo({
            format: "flac",
            channels: 2,
            sampleRate: 44100,
          }),
        },
        {
          id: "dub",
          name: "dub",
          volumeDb: -3,
          muted: false,
          solo: true,
          color: TRACK_COLOR_PALETTE[1],
          format: formatInfo({
            format: "mp3",
            channels: 1,
            sampleRate: 48000,
            bitDepth: null,
          }),
        },
      ],
      clips: [
        {
          id: "clip",
          name: "clip",
          sourceName: "271.flac",
          trackId: "dub",
          color: TRACK_COLOR_PALETTE[0],
          startFrame: 0n,
          durationFrames: 48000n,
          offsetFrames: 0n,
          sourceId: "src",
          sourceFormat: formatInfo({
            format: "flac",
            channels: 2,
            sampleRate: 44100,
          }),
        },
      ],
    };
    const settings = baseSettings({
      format: "wav",
      channels: "custom",
      customChannelCount: 3,
      channelMatrix: [
        [1, 0],
        [0, 1],
        [0.5, 0.5],
      ],
      sampleRate: 48000,
      bitDepth: 24,
    });
    const request = buildExportRenderRequest(edl, settings);
    expect(request.config.sampleRate).toBe(48000);
    expect(request.config.clips[0]?.sourceSampleRate).toBe(44100);
    expect(request.options).toMatchObject({
      format: "wav",
      channels: "custom",
      outputChannels: 3,
      sampleRate: 48000,
      bitDepth: 24,
      channelMatrix: [
        [1, 0],
        [0, 1],
        [0.5, 0.5],
      ],
    });
    // Monitoring volume stays out of the export contract.
    expect(request.options).not.toHaveProperty("volumeDb");

    const stereo = buildExportRenderRequest(
      { ...edl, tracks: edl.tracks.map((t) => ({ ...t })) },
      baseSettings({
        format: "mp3",
        channels: "stereo",
        sampleRate: 44100,
        bitRateMode: "variable",
        quality: 2,
      }),
    );
    expect(stereo.options).toMatchObject({
      format: "mp3",
      channels: "stereo",
      outputChannels: 2,
      sampleRate: 44100,
      bitRateMode: "variable",
      quality: 2,
    });
    expect(stereo.options).not.toHaveProperty("channelMatrix");
  });

  it("normalizes legacy mute+solo tracks in the export render request (mute wins)", () => {
    const edl: Edl = {
      sampleRate: 48000,
      selectedTrackId: null,
      selectedClipIds: [],
      tracks: [
        {
          id: "legacy",
          name: "legacy",
          volumeDb: -6,
          muted: true,
          solo: true,
          color: TRACK_COLOR_PALETTE[0],
        },
      ],
      clips: [],
    };
    const request = buildExportRenderRequest(edl, baseSettings({}));
    expect(request.config.tracks[0]).toMatchObject({
      id: "legacy",
      volumeDb: -6,
      muted: true,
      solo: false,
    });
  });
});
