import { describe, expect, it } from "vitest";
import {
  buildEngineConfig,
  buildEpisodeEdl,
  projectDurationFrames,
} from "./project";
import { applyTrackSetup } from "./editing";
import { createSampleEdl } from "./sampleProject";
import { TRACK_COLOR_PALETTE } from "./trackColors";
import type { Edl } from "./edl";
import type { OpenSourceInfo } from "./native";
import type { EpisodeFile } from "./episodeScan";

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error("expected value to be defined");
  }
  return value;
}

const sourceFile: EpisodeFile = {
  id: "src-id",
  name: "271.flac",
  mimeType: "audio/flac",
  sizeBytes: 5000,
  md5: "md5-src",
};
const dubFile: EpisodeFile = {
  id: "dub-id",
  name: "271_dub.mp3",
  mimeType: "audio/mpeg",
  sizeBytes: 4000,
  md5: "md5-dub",
};
const sourceInfo: OpenSourceInfo = {
  sourceId: "src-id",
  format: "flac",
  channels: 2,
  sampleRate: 44100,
  bitDepth: 24,
  durationFrames: 44100 * 3,
  sizeBytes: 5000,
  md5: "md5-src",
  seekAnchors: 3,
  peaksCached: false,
};
const dubInfo: OpenSourceInfo = {
  sourceId: "dub-id",
  format: "mp3",
  channels: 1,
  sampleRate: 48000,
  bitDepth: null,
  durationFrames: 48000 * 4,
  sizeBytes: 4000,
  md5: "md5-dub",
  seekAnchors: 4,
  peaksCached: true,
};

describe("real episode -> EDL", () => {
  it("puts source on the top track and dub below with per-track format", () => {
    const edl = buildEpisodeEdl({
      episode: 271,
      sourceFile,
      dubFile,
      sourceInfo,
      dubInfo,
      projectSampleRate: 48000,
    });
    expect(edl.sampleRate).toBe(48000);
    expect(edl.tracks.map((t) => t.name)).toEqual(["271", "271_dub"]);
    const top = edl.tracks.find((t) => t.name === "271");
    const bottom = edl.tracks.find((t) => t.name === "271_dub");
    expect(edl.selectedTrackId).toBe(top?.id);
    expect(top?.format?.format).toBe("flac");
    expect(top?.format?.sampleRate).toBe(44100);
    expect(top?.format?.bitDepth).toBe(24);
    expect(top?.format?.sizeBytes).toBe(5000);
    expect(top?.format?.md5).toBe("md5-src");
    expect(bottom?.format?.format).toBe("mp3");
    expect(bottom?.format?.bitDepth).toBeNull();
    expect(edl.clips).toHaveLength(2);
    const topClip = edl.clips.find((c) => c.trackId === top?.id);
    const bottomClip = edl.clips.find((c) => c.trackId === bottom?.id);
    expect(topClip?.sourceId).toBe("src-id");
    expect(bottomClip?.sourceId).toBe("dub-id");
    expect(topClip?.durationFrames).toBe(144000n); // 3s at project 48k
    expect(bottomClip?.durationFrames).toBe(192000n); // 4s at project 48k
    expect(topClip?.offsetFrames).toBe(0n);
    expect(topClip?.stretch).toBe(1);
  });

  it("colors the source track red and the dub track orange", () => {
    const edl = buildEpisodeEdl({
      episode: 271,
      sourceFile,
      dubFile,
      sourceInfo,
      dubInfo,
      projectSampleRate: 48000,
    });
    expect(edl.tracks.map((t) => t.color)).toEqual([
      TRACK_COLOR_PALETTE[0],
      TRACK_COLOR_PALETTE[1],
    ]);
  });

  it("colors the three sample tracks red, orange and yellow", () => {
    expect(createSampleEdl().tracks.map((t) => t.color)).toEqual([
      TRACK_COLOR_PALETTE[0],
      TRACK_COLOR_PALETTE[1],
      TRACK_COLOR_PALETTE[2],
    ]);
  });

  it("builds engine config with numeric frames and source sample rates", () => {
    const edl = buildEpisodeEdl({
      episode: 271,
      sourceFile,
      dubFile,
      sourceInfo,
      dubInfo,
      projectSampleRate: 48000,
    });
    const cfg = buildEngineConfig(edl);
    expect(cfg.sampleRate).toBe(48000);
    expect(cfg.tracks.map((t) => t.id)).toEqual(edl.tracks.map((t) => t.id));
    const top = cfg.clips.find((c) => c.sourceId === "src-id");
    expect(top?.startFrame).toBe(0);
    expect(top?.durationFrames).toBe(144000);
    expect(top?.sourceSampleRate).toBe(44100);
    expect(top?.stretch).toBe(1);
    const bottom = cfg.clips.find((c) => c.sourceId === "dub-id");
    expect(bottom?.sourceSampleRate).toBe(48000);
    expect(projectDurationFrames(edl)).toBe(192000n);
  });

  it("normalizes legacy mute+solo tracks in engine config (mute wins)", () => {
    const edl: Edl = {
      sampleRate: 48000,
      selectedTrackId: "legacy",
      selectedClipIds: [],
      tracks: [
        {
          id: "legacy",
          name: "legacy",
          volumeDb: -3,
          muted: true,
          solo: true,
          color: TRACK_COLOR_PALETTE[0],
        },
        {
          id: "solo",
          name: "solo",
          volumeDb: 0,
          muted: false,
          solo: true,
          color: TRACK_COLOR_PALETTE[1],
        },
      ],
      clips: [],
    };
    const cfg = buildEngineConfig(edl);
    expect(cfg.tracks[0]).toEqual({
      id: "legacy",
      volumeDb: -3,
      muted: true,
      solo: false,
      channels: 0,
    });
    expect(cfg.tracks[1]).toEqual({
      id: "solo",
      volumeDb: 0,
      muted: false,
      solo: true,
      channels: 0,
    });
  });

  it("converts the source track format to the dub format on load (matchSource)", () => {
    const edl = buildEpisodeEdl({
      episode: 271,
      sourceFile,
      dubFile,
      sourceInfo,
      dubInfo,
      projectSampleRate: 48000,
      mismatchHandling: "matchSource",
    });
    const top = must(edl.tracks.find((t) => t.name === "271"));
    const bottom = must(edl.tracks.find((t) => t.name === "271_dub"));
    expect(top.format).toMatchObject({
      format: "mp3",
      channels: 1,
      sampleRate: 48000,
      bitDepth: null,
      durationFrames: 144000n,
    });
    expect(bottom.format).toMatchObject({
      format: "mp3",
      channels: 1,
      sampleRate: 48000,
    });
    // The clip keeps the real source format so decoding/resampling is correct.
    const topClip = must(edl.clips.find((c) => c.trackId === top.id));
    expect(topClip.sourceFormat).toMatchObject({
      format: "flac",
      channels: 2,
      sampleRate: 44100,
    });
  });

  it("converts the dub track format to the source format on load (matchDub)", () => {
    const edl = buildEpisodeEdl({
      episode: 271,
      sourceFile,
      dubFile,
      sourceInfo,
      dubInfo,
      projectSampleRate: 48000,
      mismatchHandling: "matchDub",
    });
    const top = must(edl.tracks.find((t) => t.name === "271"));
    const bottom = must(edl.tracks.find((t) => t.name === "271_dub"));
    expect(top.format).toMatchObject({
      format: "flac",
      channels: 2,
      sampleRate: 44100,
    });
    expect(bottom.format).toMatchObject({
      format: "flac",
      channels: 2,
      sampleRate: 44100,
      bitDepth: 24,
      durationFrames: 176400n,
    });
    const bottomClip = must(edl.clips.find((c) => c.trackId === bottom.id));
    expect(bottomClip.sourceFormat).toMatchObject({
      format: "mp3",
      channels: 1,
      sampleRate: 48000,
    });
  });

  it("keeps each track's own format when mismatch handling is off", () => {
    const edl = buildEpisodeEdl({
      episode: 271,
      sourceFile,
      dubFile,
      sourceInfo,
      dubInfo,
      projectSampleRate: 48000,
      mismatchHandling: "off",
    });
    const top = must(edl.tracks.find((t) => t.name === "271"));
    const bottom = must(edl.tracks.find((t) => t.name === "271_dub"));
    expect(top.format?.format).toBe("flac");
    expect(top.format?.sampleRate).toBe(44100);
    expect(bottom.format?.format).toBe("mp3");
    expect(bottom.format?.sampleRate).toBe(48000);
  });

  it("handles a real WAV 44.1k stereo + FLAC 48k mono pair in all 3 mismatch modes", () => {
    // Metadata measured from the committed ffmpeg fixtures
    // mismatch_source_44100_stereo.wav and mismatch_dub_48000_mono.flac.
    const realSourceInfo: OpenSourceInfo = {
      sourceId: "real-src",
      format: "wav",
      channels: 2,
      sampleRate: 44100,
      bitDepth: 16,
      durationFrames: 4410,
      sizeBytes: 17718,
      md5: "real-src-md5",
      seekAnchors: 1,
      peaksCached: false,
    };
    const realDubInfo: OpenSourceInfo = {
      sourceId: "real-dub",
      format: "flac",
      channels: 1,
      sampleRate: 48000,
      bitDepth: 24,
      durationFrames: 4800,
      sizeBytes: 14605,
      md5: "real-dub-md5",
      seekAnchors: 1,
      peaksCached: false,
    };
    const realSourceFile: EpisodeFile = {
      id: "real-src",
      name: "mismatch_source_44100_stereo.wav",
      mimeType: "audio/wav",
      sizeBytes: 17718,
      md5: "real-src-md5",
    };
    const realDubFile: EpisodeFile = {
      id: "real-dub",
      name: "mismatch_dub_48000_mono.flac",
      mimeType: "audio/flac",
      sizeBytes: 14605,
      md5: "real-dub-md5",
    };
    const expected = {
      off: {
        source: { format: "wav", channels: 2, sampleRate: 44100, bitDepth: 16 },
        dub: { format: "flac", channels: 1, sampleRate: 48000, bitDepth: 24 },
      },
      matchSource: {
        source: {
          format: "flac",
          channels: 1,
          sampleRate: 48000,
          bitDepth: 24,
        },
        dub: { format: "flac", channels: 1, sampleRate: 48000, bitDepth: 24 },
      },
      matchDub: {
        source: { format: "wav", channels: 2, sampleRate: 44100, bitDepth: 16 },
        dub: { format: "wav", channels: 2, sampleRate: 44100, bitDepth: 16 },
      },
    } as const;
    for (const mode of ["off", "matchSource", "matchDub"] as const) {
      const edl = buildEpisodeEdl({
        episode: 1,
        sourceFile: realSourceFile,
        dubFile: realDubFile,
        sourceInfo: realSourceInfo,
        dubInfo: realDubInfo,
        projectSampleRate: 48000,
        mismatchHandling: mode,
      });
      const top = must(edl.tracks.find((t) => t.id === "source-real-src"));
      const bottom = must(edl.tracks.find((t) => t.id === "dub-real-dub"));
      expect(top.format).toMatchObject(expected[mode].source);
      expect(bottom.format).toMatchObject(expected[mode].dub);
      // Clips never lose their real source format, even after load-time
      // track format conversion.
      expect(
        must(edl.clips.find((c) => c.id === "source-real-src-clip"))
          .sourceFormat,
      ).toMatchObject({
        format: "wav",
        channels: 2,
        sampleRate: 44100,
        bitDepth: 16,
      });
      expect(
        must(edl.clips.find((c) => c.id === "dub-real-dub-clip")).sourceFormat,
      ).toMatchObject({
        format: "flac",
        channels: 1,
        sampleRate: 48000,
        bitDepth: 24,
      });
      expect(
        must(edl.clips.find((c) => c.id === "source-real-src-clip"))
          .durationFrames,
      ).toBe(4800n);
      expect(
        must(edl.clips.find((c) => c.id === "dub-real-dub-clip"))
          .durationFrames,
      ).toBe(4800n);
    }
  });

  it("keeps the clip's source format/pitch when pasted onto another-format track", () => {
    const edl = buildEpisodeEdl({
      episode: 271,
      sourceFile,
      dubFile,
      sourceInfo,
      dubInfo,
      projectSampleRate: 48000,
    });
    const topClip = must(edl.clips.find((c) => c.sourceId === "src-id"));
    const dubTrack = must(edl.tracks.find((t) => t.name === "271_dub"));
    const moved = {
      ...edl,
      clips: [
        {
          ...topClip,
          id: "pasted",
          trackId: dubTrack.id,
          pitchSemitones: 2,
          stretch: 1.5,
        },
      ],
    };
    const cfg = buildEngineConfig(moved);
    const clip = must(cfg.clips.find((c) => c.id === "pasted"));
    // Destination track is 48k mp3 mono, but the clip's source is 44.1k flac.
    expect(dubTrack.format?.sampleRate).toBe(48000);
    expect(clip.sourceSampleRate).toBe(44100);
    expect(clip.pitchSemitones).toBe(2);
    expect(clip.stretch).toBe(1.5);
    expect(cfg.formantCompensation).toBe(false);
    expect(cfg.stretchPreset).toBe("speech");
    expect(cfg.tracks.find((t) => t.id === dubTrack.id)?.channels).toBe(1);
  });

  it("passes per-clip Optimize for voice (formantCompensation) to the engine", () => {
    const edl = buildEpisodeEdl({
      episode: 271,
      sourceFile,
      dubFile,
      sourceInfo,
      dubInfo,
      projectSampleRate: 48000,
    });
    const edited = {
      ...edl,
      clips: edl.clips.map((clip) =>
        clip.sourceId === "dub-id"
          ? { ...clip, formantCompensation: true, pitchSemitones: 2 }
          : clip,
      ),
    };
    const cfg = buildEngineConfig(edited);
    expect(cfg.clips.find((c) => c.sourceId === "dub-id")).toMatchObject({
      formantCompensation: true,
      pitchSemitones: 2,
    });
    expect(
      "formantCompensation" in
        (cfg.clips.find((c) => c.sourceId === "src-id") ?? {}),
    ).toBe(false);
  });

  it("Apply setup converts the track's project format/channels without touching clip source data", () => {
    const edl = buildEpisodeEdl({
      episode: 271,
      sourceFile,
      dubFile,
      sourceInfo,
      dubInfo,
      projectSampleRate: 48000,
    });
    const dubTrack = must(edl.tracks.find((t) => t.name === "271_dub"));
    const dubClipBefore = must(
      edl.clips.find((c) => c.trackId === dubTrack.id),
    );
    const converted = applyTrackSetup(edl, dubTrack.id, {
      format: "wav",
      channels: 2,
      sampleRate: 96000,
      bitDepth: 24,
    });
    const trackAfter = must(converted.tracks.find((t) => t.id === dubTrack.id));
    expect(trackAfter.format).toMatchObject({
      format: "wav",
      channels: 2,
      sampleRate: 96000,
      bitDepth: 24,
    });
    const clipAfter = must(
      converted.clips.find((c) => c.id === dubClipBefore.id),
    );
    // Clip keeps real source format/rate and timeline geometry; playback/export
    // resamples it to project rate and converts to the track's channels.
    expect(clipAfter.sourceFormat).toEqual(dubClipBefore.sourceFormat);
    expect(clipAfter.durationFrames).toBe(dubClipBefore.durationFrames);
    expect(clipAfter.offsetFrames).toBe(dubClipBefore.offsetFrames);
    const cfg = buildEngineConfig(converted);
    expect(cfg.tracks.find((t) => t.id === dubTrack.id)?.channels).toBe(2);
    expect(
      cfg.clips.find((c) => c.id === dubClipBefore.id)?.sourceSampleRate,
    ).toBe(48000);
  });
});
