import { createEdl } from "./edl";
import type { Clip, Edl, TrackInput } from "./edl";
import { DEFAULT_PROJECT_SAMPLE_RATE, secondsToFrames } from "./timeline";
import { TRACK_COLOR_PALETTE } from "./trackColors";

export const SAMPLE_TRACK_NAMES = ["271_dub", "272_dub", "273_dub"] as const;

export const SAMPLE_EPISODES: readonly {
  episode: number;
  hasSource: boolean;
  hasDub: boolean;
}[] = [
  { episode: 271, hasSource: true, hasDub: true },
  { episode: 272, hasSource: true, hasDub: true },
  { episode: 273, hasSource: true, hasDub: false },
  { episode: 274, hasSource: false, hasDub: true },
];

export const SAMPLE_PLAYHEAD_SECONDS = 1.8;
export const SAMPLE_SNAP_SECONDS = 6.6;

export function createSampleEdl(): Edl {
  const sr = DEFAULT_PROJECT_SAMPLE_RATE;
  const tracks: TrackInput[] = [
    { id: "271_dub", name: "271_dub", volumeDb: 0, muted: false, solo: false },
    {
      id: "272_dub",
      name: "272_dub",
      volumeDb: -2,
      muted: false,
      solo: false,
    },
    {
      id: "273_dub",
      name: "273_dub",
      volumeDb: -4,
      muted: true,
      solo: false,
    },
  ];
  const clips: Clip[] = [
    {
      id: "271_dub-1",
      name: "271_dub",
      sourceName: "271_dub",
      trackId: "271_dub",
      color: TRACK_COLOR_PALETTE[0],
      startFrame: secondsToFrames(0, sr),
      durationFrames: secondsToFrames(6, sr),
      offsetFrames: 0n,
    },
    {
      id: "al_271",
      name: "al_271",
      sourceName: "al_271",
      trackId: "271_dub",
      color: TRACK_COLOR_PALETTE[0],
      startFrame: secondsToFrames(6.6, sr),
      durationFrames: secondsToFrames(3.4, sr),
      offsetFrames: 0n,
    },
    {
      id: "272_dub-1",
      name: "272_dub",
      sourceName: "272_dub",
      trackId: "272_dub",
      color: TRACK_COLOR_PALETTE[1],
      startFrame: secondsToFrames(0.2, sr),
      durationFrames: secondsToFrames(5.5, sr),
      offsetFrames: 0n,
    },
    {
      id: "273_dub-1",
      name: "273_dub",
      sourceName: "273_dub",
      trackId: "273_dub",
      color: TRACK_COLOR_PALETTE[2],
      startFrame: secondsToFrames(0.5, sr),
      durationFrames: secondsToFrames(6, sr),
      offsetFrames: 0n,
    },
  ];
  return {
    ...createEdl({ sampleRate: sr, tracks, clips }),
    selectedTrackId: "271_dub",
  };
}
