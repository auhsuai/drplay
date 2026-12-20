// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createEdl } from "../../../audioEditor/edl";
import {
  DEFAULT_DASHBOARD_SETTINGS,
  type DashboardSettings,
} from "../../../audioEditor/settings";
import {
  zoomFramesPerPixelByFactor,
  type FrameTimelineView,
} from "../../../audioEditor/timeline";
import {
  clampSeekFrame,
  editableContentSignature,
  errorMessage,
  errorText,
  hasSelectionForEdit,
  hasTimeRangeSelection,
  isEditableTarget,
  resolvePitchSpeedTarget,
  resolvePlaybackRange,
  resolveRenameClipTarget,
  trackSetupFromSettings,
  zoomViewForShortcut,
} from "./editorModel";

function sampleEdl() {
  return createEdl({
    sampleRate: 48000,
    tracks: [
      {
        id: "t1",
        name: "Track 1",
        volumeDb: 0,
        muted: false,
        solo: false,
      },
    ],
    clips: [
      {
        id: "clip-1",
        name: "Intro",
        sourceName: "271.flac",
        trackId: "t1",
        startFrame: 0n,
        durationFrames: 288000n,
        offsetFrames: 0n,
        sourceId: "src-271",
      },
    ],
  });
}

function selection(startFrame: bigint, endFrame: bigint) {
  return { startFrame, endFrame, trackIds: ["t1"] };
}

describe("editorModel", () => {
  it("fingerprints editable content while ignoring monitoring volume", () => {
    const base = sampleEdl();
    const quiet = {
      ...base,
      tracks: base.tracks.map((track) => ({ ...track, volumeDb: -12 })),
    };
    expect(editableContentSignature(quiet)).toBe(
      editableContentSignature(base),
    );

    const moved = {
      ...base,
      clips: base.clips.map((clip) => ({ ...clip, startFrame: 600n })),
    };
    expect(editableContentSignature(moved)).not.toBe(
      editableContentSignature(base),
    );
    expect(editableContentSignature(base)).toContain('"startFrame":"0"');
  });

  it("identifies editable targets", () => {
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget(document.createElement("div"))).toBeFalsy();
    expect(isEditableTarget(document.createElement("input"))).toBe(true);
    expect(isEditableTarget(document.createElement("textarea"))).toBe(true);
    expect(isEditableTarget(document.createElement("select"))).toBe(true);
    const editable = document.createElement("div");
    Object.defineProperty(editable, "isContentEditable", { value: true });
    expect(isEditableTarget(editable)).toBe(true);
  });

  it("formats Error and non-Error values for logs and toasts", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("unknown");
    expect(errorMessage({ message: "x" })).toBe("unknown");
    expect(errorText(new Error("boom"))).toBe("boom");
    expect(errorText("plain")).toBe("plain");
    expect(errorText(42)).toBe("42");
  });

  it("resolves playback ranges from selection or playhead", () => {
    const edl = sampleEdl();
    expect(resolvePlaybackRange(edl, null, 100n)).toEqual({
      start: 100,
      end: 288000,
    });
    expect(resolvePlaybackRange(edl, selection(36000n, 108000n), 100n)).toEqual(
      { start: 36000, end: 108000 },
    );
    expect(
      resolvePlaybackRange(edl, selection(108000n, 36000n), 100n),
    ).toBeNull();
    expect(resolvePlaybackRange(edl, null, 288000n)).toBeNull();
  });

  it("clamps seek frames to the project or sample-project cap", () => {
    const edl = sampleEdl();
    expect(clampSeekFrame(72000n, edl, true)).toBe(72000n);
    expect(clampSeekFrame(999999n, edl, true)).toBe(288000n);
    expect(clampSeekFrame(999999n, edl, false)).toBe(960000n);
    expect(clampSeekFrame(72000n, edl, false)).toBe(72000n);
  });

  it.each([
    [
      "mono flac",
      { channels: "mono", format: "flac", bitDepth: 16 },
      { format: "flac", channels: 1, sampleRate: 48000, bitDepth: 16 },
    ],
    [
      "stereo wav",
      { channels: "stereo", format: "wav", bitDepth: 24 },
      { format: "wav", channels: 2, sampleRate: 48000, bitDepth: 24 },
    ],
    [
      "custom wav channels",
      {
        channels: "custom",
        customChannelCount: 3,
        format: "wav",
        bitDepth: 32,
      },
      { format: "wav", channels: 3, sampleRate: 48000, bitDepth: 32 },
    ],
    [
      "mp3 clears bit depth",
      { channels: "stereo", format: "mp3", bitDepth: 24 },
      { format: "mp3", channels: 2, sampleRate: 48000, bitDepth: null },
    ],
    [
      "m4a clears bit depth",
      { channels: "mono", format: "m4a", bitDepth: 24 },
      { format: "m4a", channels: 1, sampleRate: 48000, bitDepth: null },
    ],
  ] as const)(
    "trackSetupFromSettings builds %s setup",
    (_label, patch, expected) => {
      const settings: DashboardSettings = {
        ...DEFAULT_DASHBOARD_SETTINGS,
        ...patch,
      };
      expect(trackSetupFromSettings(settings)).toEqual(expected);
    },
  );

  it("resolves pitch/speed dialog targets for selected clips", () => {
    const empty = sampleEdl();
    expect(resolvePitchSpeedTarget(empty)).toBeNull();

    const stale = { ...empty, selectedClipIds: ["missing"] };
    expect(resolvePitchSpeedTarget(stale)).toBeNull();

    const single = {
      ...empty,
      selectedClipIds: ["clip-1"],
      clips: empty.clips.map((clip) => ({
        ...clip,
        pitchSemitones: -2.5,
        stretch: 0.5,
        formantCompensation: true,
      })),
    };
    expect(resolvePitchSpeedTarget(single)).toEqual({
      clipIds: ["clip-1"],
      clipLabel: "Intro",
      initial: {
        semitones: -2,
        cents: -50,
        speedPercent: 200,
        formantCompensation: true,
      },
    });

    const [cleanClip] = empty.clips;
    if (!cleanClip) throw new Error("missing fixture clip");
    const multi = {
      ...single,
      clips: [...single.clips, { ...cleanClip, id: "clip-2", name: "Outro" }],
      selectedClipIds: ["clip-1", "clip-2"],
    };
    expect(resolvePitchSpeedTarget(multi)).toMatchObject({
      clipIds: ["clip-1", "clip-2"],
      clipLabel: "2 clips",
    });
  });

  it("resolves the selected clip rename target", () => {
    const edl = sampleEdl();
    expect(resolveRenameClipTarget(edl)).toBeNull();
    expect(
      resolveRenameClipTarget({ ...edl, selectedClipIds: ["missing"] }),
    ).toBeNull();
    expect(
      resolveRenameClipTarget({ ...edl, selectedClipIds: ["clip-1"] }),
    ).toEqual({ clipId: "clip-1", value: "Intro" });
  });

  it("checks time-range and clip selection for edit guards", () => {
    expect(hasTimeRangeSelection(null)).toBe(false);
    expect(hasTimeRangeSelection(selection(100n, 100n))).toBe(false);
    expect(hasTimeRangeSelection(selection(100n, 50n))).toBe(false);
    expect(hasTimeRangeSelection(selection(50n, 100n))).toBe(true);

    expect(hasSelectionForEdit(null, [])).toBe(false);
    expect(hasSelectionForEdit(null, ["clip-1"])).toBe(true);
    expect(hasSelectionForEdit(selection(50n, 100n), [])).toBe(true);
    expect(hasSelectionForEdit(selection(100n, 50n), [])).toBe(false);
  });

  it("zooms around the clamped playhead anchor", () => {
    const prev: FrameTimelineView = {
      framesPerPixel: 600,
      viewStartFrame: 0n,
    };
    expect(
      zoomViewForShortcut("zoom-in", prev, 48000, 0n, 900).framesPerPixel,
    ).toBeCloseTo(480, 6);
    expect(
      zoomViewForShortcut("zoom-out", prev, 48000, 0n, 900).framesPerPixel,
    ).toBeCloseTo(750, 6);
    expect(zoomViewForShortcut("zoom-in", prev, 48000, 600000n, 900)).toEqual(
      zoomFramesPerPixelByFactor(prev, 48000, 1.25, 900),
    );
  });
});
