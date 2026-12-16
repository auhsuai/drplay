import { describe, expect, it } from "vitest";
import {
  buildEngineConfig,
  buildEpisodeEdl,
  projectDurationFrames,
} from "./project";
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
});
