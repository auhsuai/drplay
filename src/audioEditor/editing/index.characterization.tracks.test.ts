import { SR, format, track, makeClip, edl } from "./characterizationTestUtils";
import { describe, expect, it } from "vitest";
import { applyTrackSetup, deleteTrack, duplicateTrack, renameTrack, setTrackSampleFormat, setTrackSampleRate } from "./index";



describe("track operations edge branches", () => {
  it("resolves default formats from clips and scales duration edge cases", () => {
    const defaulted = edl(
      [
        makeClip("b", "t1", 2, 1),
        makeClip("a", "t1", 0, 1),
        makeClip("c", "t2", 5, 1),
      ],
      [track("t1", null), track("t2", null)],
    );
    expect(setTrackSampleRate(defaulted, "t1", SR)).toBe(defaulted);

    const zeroRate = edl(
      [makeClip("a", "t1", 0, 1)],
      [track("t1", format({ sampleRate: 0, durationFrames: 123n }))],
    );
    const resampled = setTrackSampleRate(zeroRate, "t1", SR);
    expect(resampled.tracks[0]?.format?.sampleRate).toBe(SR);
    expect(resampled.tracks[0]?.format?.durationFrames).toBe(123n);

    const base = edl(
      [makeClip("a", "t1", 0, 1)],
      [track("t1", format({ channels: 2 }))],
    );
    const channelOnly = applyTrackSetup(base, "t1", {
      format: "WAV",
      channels: 1,
      sampleRate: SR,
      bitDepth: 16,
    });
    expect(channelOnly.tracks[0]?.format?.channels).toBe(1);

    const bitDepthOnly = applyTrackSetup(base, "t1", {
      format: "wav",
      channels: 2,
      sampleRate: SR,
      bitDepth: 24,
    });
    expect(bitDepthOnly.tracks[0]?.format?.bitDepth).toBe(24);

    const same = applyTrackSetup(base, "t1", {
      format: "wav",
      channels: 2,
      sampleRate: SR,
      bitDepth: 16,
    });
    expect(same).toBe(base);
  });

  it("renameTrack ignores missing and unchanged names", () => {
    const base = edl([], [track("t1")]);
    expect(renameTrack(base, "missing", "X")).toBe(base);
    expect(renameTrack(base, "t1", " t1 ")).toBe(base);
    expect(renameTrack(base, "t1", " Voice ").tracks[0]?.name).toBe("Voice");
  });

  it("duplicateTrack ignores missing tracks and suffixes repeated copy names", () => {
    const base = edl([], [track("t1")]);
    expect(duplicateTrack(base, "missing")).toBe(base);

    const once = duplicateTrack(base, "t1");
    const twice = duplicateTrack(once, "t1");
    const thrice = duplicateTrack(twice, "t1");
    expect(thrice.tracks.map((t) => t.name)).toEqual([
      "t1",
      "t1 copy 3",
      "t1 copy 2",
      "t1 copy",
    ]);

    const withFormats = edl(
      [
        makeClip("a", "t1", 0, 1, {
          sourceFormat: format({ format: "flac" }),
        }),
      ],
      [track("t1")],
    );
    const duplicated = duplicateTrack(withFormats, "t1");
    const clone = duplicated.clips.find((c) => c.trackId !== "t1");
    expect(clone?.sourceFormat).toEqual({ ...format({ format: "flac" }) });
    expect(clone?.sourceFormat).not.toBe(withFormats.clips[0]?.sourceFormat);
  });

  it("deleteTrack falls back selection through next, previous and null", () => {
    const base = edl([], [track("t0"), track("t1"), track("t2")], {
      selectedTrackId: "t1",
    });
    expect(deleteTrack(base, "missing")).toBe(base);

    const selectedMiddle = deleteTrack(base, "t1");
    expect(selectedMiddle.selectedTrackId).toBe("t2");

    const lastSelected = edl([], [track("t0"), track("t1"), track("t2")], {
      selectedTrackId: "t2",
    });
    expect(deleteTrack(lastSelected, "t2").selectedTrackId).toBe("t1");

    const onlySelected = edl([], [track("t0")], {
      selectedTrackId: "t0",
    });
    expect(deleteTrack(onlySelected, "t0").selectedTrackId).toBeNull();

    const otherSelected = deleteTrack(base, "t0");
    expect(otherSelected.selectedTrackId).toBe("t1");
  });

  it("setTrackSampleFormat covers missing, invalid depth, no-op and format fallback", () => {
    const wav = edl([], [track("t1", format({ format: "wav" }))]);
    expect(setTrackSampleFormat(wav, "missing", 24)).toBe(wav);
    expect(setTrackSampleFormat(wav, "t1", 20)).toBe(wav);
    expect(setTrackSampleFormat(wav, "t1", 16)).toBe(wav);
    expect(setTrackSampleFormat(wav, "t1", 24).tracks[0]?.format).toMatchObject(
      { format: "wav", bitDepth: 24 },
    );

    const mp3 = edl([], [track("t1", format({ format: "mp3" }))]);
    expect(setTrackSampleFormat(mp3, "t1", 24).tracks[0]?.format).toMatchObject(
      { format: "wav", bitDepth: 24 },
    );
  });

  it("setTrackSampleRate validates range and ignores missing/same rate", () => {
    const base = edl([], [track("t1", format({ sampleRate: 44100 }))]);
    for (const rate of [1.5, 999, 384001, Number.NaN]) {
      expect(setTrackSampleRate(base, "t1", rate)).toBe(base);
    }
    expect(setTrackSampleRate(base, "missing", 48000)).toBe(base);

    const same = edl([], [track("t1", format({ sampleRate: 48000 }))]);
    expect(setTrackSampleRate(same, "t1", 48000)).toBe(same);
  });

  it("applyTrackSetup rejects invalid setup fields and missing track", () => {
    const base = edl([], [track("t1")]);
    const invalid = [
      { format: "   ", channels: 2, sampleRate: SR, bitDepth: 16 },
      { format: "wav", channels: 0, sampleRate: SR, bitDepth: 16 },
      { format: "wav", channels: 9, sampleRate: SR, bitDepth: 16 },
      { format: "wav", channels: 1.5, sampleRate: SR, bitDepth: 16 },
      { format: "wav", channels: 2, sampleRate: 999, bitDepth: 16 },
      { format: "wav", channels: 2, sampleRate: 384001, bitDepth: 16 },
      { format: "wav", channels: 2, sampleRate: 1.5, bitDepth: 16 },
      { format: "wav", channels: 2, sampleRate: SR, bitDepth: 20 },
    ];
    for (const setup of invalid) {
      expect(applyTrackSetup(base, "t1", setup)).toBe(base);
    }
    expect(
      applyTrackSetup(base, "missing", {
        format: "wav",
        channels: 2,
        sampleRate: SR,
        bitDepth: 16,
      }),
    ).toBe(base);
  });
});
