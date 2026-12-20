import { describe, expect, it } from "vitest";
import type { SkipCategoryActions } from "./types";
import { AUTO_SKIP_MAX_JUMP_SECONDS, END_GUARD_SECONDS, clampSegmentToDuration, decideAutoSkip, resolvePromptSegment } from "./logic";
import { makeSegment, makeActive, allActions, makeInput } from "./logic.testUtils";

describe("decideAutoSkip", () => {
  it("skips to the segment end on a natural entry", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(decideAutoSkip([segment], makeInput())).toEqual({
      segment,
      target: 20,
    });
  });

  it("returns null while paused, even inside a segment", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip([segment], makeInput({ isPlaying: false })),
    ).toBeNull();
  });

  it("returns null when the duration is unknown", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip([segment], makeInput({ duration: Number.NaN })),
    ).toBeNull();
    expect(decideAutoSkip([segment], makeInput({ duration: 0 }))).toBeNull();
  });

  it("returns null for a non-finite playhead", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip([segment], makeInput({ time: Number.NaN })),
    ).toBeNull();
  });

  it("returns null when the playhead is outside every segment", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(decideAutoSkip([segment], makeInput({ time: 50 }))).toBeNull();
  });

  it("skips a segment only once per track load", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip([segment], makeInput({ skippedIds: [segment.id] })),
    ).toBeNull();
    // A DIFFERENT id in the list must not block this segment.
    expect(
      decideAutoSkip([segment], makeInput({ skippedIds: ["someone-else"] })),
    ).not.toBeNull();
  });

  it("respects an undo (suppressed id)", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip([segment], makeInput({ suppressedIds: [segment.id] })),
    ).toBeNull();
  });

  it("respects a category that is not on auto", () => {
    const segment = makeActive({ start: 10, end: 20, category: "sponsor" });
    // `ask` means "offer it", which is the prompt path — never this one.
    const askOnly = allActions("ask");
    expect(
      decideAutoSkip([segment], makeInput({ categoryActions: askOnly })),
    ).toBeNull();
    // `off` means "never act" for the same reason, more strongly.
    const offOnly = allActions("off");
    expect(
      decideAutoSkip([segment], makeInput({ categoryActions: offOnly })),
    ).toBeNull();
    // ... and the same map with `sponsor` switched to auto DOES act, proving the
    // block above came from this category rather than from all of them.
    expect(
      decideAutoSkip(
        [segment],
        makeInput({
          categoryActions: { ...allActions("off"), sponsor: "auto" },
        }),
      ),
    ).not.toBeNull();
  });

  it("never SEEKS to or past the very end of the track, but still skips", () => {
    const segment = makeActive({ start: 10, end: 20 });
    // duration - end = 0.02, inside the 0.05 end guard. The guard clamps the
    // DESTINATION; it does not cancel the skip. Refusing here is what made a
    // closing-chapter preview unskippable (the reported bug).
    expect(
      decideAutoSkip([segment], makeInput({ duration: 20.02 }))?.target,
    ).toBe(20.02 - END_GUARD_SECONDS);
    // Exactly 0.05 away: the clamp is a no-op at the boundary, so the segment's
    // own end is still a legal destination.
    expect(
      decideAutoSkip([segment], makeInput({ duration: 20.05 }))?.target,
    ).toBe(20);
    // 0.06 away: untouched, same destination.
    expect(
      decideAutoSkip([segment], makeInput({ duration: 20.06 }))?.target,
    ).toBe(20);
  });

  it("lands strictly before the duration and never at or past it", () => {
    const segment = makeActive({ start: 10, end: 20 });
    for (const duration of [20, 20.01, 20.02, 20.05, 20.5]) {
      const decision = decideAutoSkip([segment], makeInput({ duration }));
      // A skip from t=10 is always worth making here, so every case must act…
      expect(decision).not.toBeNull();
      // …and it must stop short of the end, whatever the epoch.
      expect(decision?.target).toBeLessThan(duration);
      expect(decision?.target).toBeGreaterThan(segment.start);
    }
  });

  it("skips a chapter that ends EXACTLY at the duration (the reported shape)", () => {
    // A next-episode preview ends at the last byte of the file. The old guard
    // returned null for this — the exact case the user hit.
    const segment = makeActive({ start: 100, end: 200, category: "preview" });
    const decision = decideAutoSkip(
      [segment],
      makeInput({ time: 100.4, previousTime: 100.1, duration: 200 }),
    );

    expect(decision).not.toBeNull();
    expect(decision?.target).toBe(200 - END_GUARD_SECONDS);
    // Within [duration - END_GUARD_SECONDS, duration) and past the start.
    expect(decision?.target).toBeGreaterThanOrEqual(200 - END_GUARD_SECONDS);
    expect(decision?.target).toBeLessThan(200);
    expect(decision?.target).toBeGreaterThan(segment.start);
  });

  it("refuses when the CLAMPED remainder is not worth a seek", () => {
    // The worth-it rule must be measured on the clamped target: a segment that
    // looks long enough from its declared end but leaves < MIN_SEGMENT_SECONDS
    // once the end guard is applied is still not worth a jump.
    const segment = makeActive({ start: 10, end: 20 });
    // Clamped target is 19.75; entering at 19.5 leaves 0.25s.
    const decision = decideAutoSkip(
      [segment],
      makeInput({ time: 19.5, previousTime: 19.3, duration: 19.8 }),
    );

    expect(decision).toBeNull();

    // Control: the same entry with room to spare (target 19.95) does skip, so
    // the refusal above came from the clamped remainder, not from a blanket no.
    expect(
      decideAutoSkip(
        [segment],
        makeInput({ time: 19.2, previousTime: 19, duration: 20 }),
      )?.target,
    ).toBe(19.95);
  });

  it("refuses when the whole clamped window is already behind the playhead", () => {
    // duration - END_GUARD_SECONDS <= time: there is nothing ahead to skip to,
    // so the guard plus the worth-it rule still produce "no action".
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip(
        [segment],
        makeInput({ time: 19.99, previousTime: 19.8, duration: 20 }),
      ),
    ).toBeNull();
  });

  it("returns null when too little is left to be worth a jump", () => {
    const segment = makeActive({ start: 10, end: 10.4 });
    expect(decideAutoSkip([segment], makeInput({ time: 10 }))).toBeNull();
  });

  it("allows a jump with exactly the minimum remaining time", () => {
    const segment = makeActive({ start: 10, end: 10.5 });
    expect(decideAutoSkip([segment], makeInput({ time: 10 }))?.target).toBe(
      10.5,
    );
  });

  it("skips on the first tick when resuming inside a segment", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip(
        [segment],
        makeInput({ time: 15, previousTime: 0, isFirstTick: true }),
      ),
    ).toEqual({ segment, target: 20 });
  });

  it("skips when the playhead crosses into the segment naturally", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip([segment], makeInput({ time: 10.1, previousTime: 9.6 })),
    ).toEqual({ segment, target: 20 });
  });

  it("accepts a delta of exactly the jump tolerance", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip(
        [segment],
        makeInput({ time: 10 + AUTO_SKIP_MAX_JUMP_SECONDS, previousTime: 10 }),
      ),
    ).not.toBeNull();
  });

  it("refuses a delta just over the jump tolerance", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip(
        [segment],
        makeInput({
          time: 10 + AUTO_SKIP_MAX_JUMP_SECONDS + 0.001,
          previousTime: 10,
        }),
      ),
    ).toBeNull();
  });

  it("treats a large forward seek as a deliberate landing, not an entry", () => {
    const segment = makeActive({ start: 20, end: 40 });
    expect(
      decideAutoSkip([segment], makeInput({ time: 25, previousTime: 0 })),
    ).toBeNull();
  });

  it("treats a backward seek as a deliberate landing, not an entry", () => {
    const segment = makeActive({ start: 10, end: 40 });
    expect(
      decideAutoSkip([segment], makeInput({ time: 10, previousTime: 30 })),
    ).toBeNull();
  });

  it("refuses when the previous playhead is unknown and this is not the first tick", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip(
        [segment],
        makeInput({ time: 15, previousTime: Number.NaN }),
      ),
    ).toBeNull();
  });
});

describe("resolvePromptSegment", () => {
  /** The prompt path only exists for `ask`; `auto` jumps and `off` is silent. */
  const askAll = (): SkipCategoryActions => allActions("ask");
  it("returns the segment under the playhead when not suppressed", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      resolvePromptSegment([segment], 15, {
        suppressedIds: [],
        isFirstTick: false,
        isPlayable: true,
        categoryActions: askAll(),
      }),
    ).toBe(segment);
  });

  it("returns null when the user already dismissed it", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      resolvePromptSegment([segment], 15, {
        suppressedIds: [segment.id],
        isFirstTick: false,
        isPlayable: true,
        categoryActions: askAll(),
      }),
    ).toBeNull();
  });

  it("returns null outside every segment", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      resolvePromptSegment([segment], 20, {
        suppressedIds: [],
        isFirstTick: false,
        isPlayable: true,
        categoryActions: askAll(),
      }),
    ).toBeNull();
  });

  it("accepts the reserved isFirstTick flag without changing the result", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      resolvePromptSegment([segment], 15, {
        suppressedIds: [],
        isFirstTick: true,
        isPlayable: true,
        categoryActions: askAll(),
      }),
    ).toBe(segment);
  });

  it("returns null inside a segment when playback is not yet playable (A1 symmetry)", () => {
    // The playhead may be inside the range only as an interpolation of a load
    // that produced no audio; the pill must not be offered on that basis.
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      resolvePromptSegment([segment], 15, {
        suppressedIds: [],
        isFirstTick: false,
        isPlayable: false,
        categoryActions: askAll(),
      }),
    ).toBeNull();
  });

  it("lets suppression win over playability (no prompt for a dismissed range)", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      resolvePromptSegment([segment], 15, {
        suppressedIds: [segment.id],
        isFirstTick: false,
        isPlayable: true,
        categoryActions: askAll(),
      }),
    ).toBeNull();
  });
});

describe("clampSegmentToDuration", () => {
  it("clamps an end past the duration", () => {
    const segment = makeSegment({ start: 10, end: 120 });
    const result = clampSegmentToDuration(segment, 60);
    expect(result.start).toBe(10);
    expect(result.end).toBe(60);
    expect(result).not.toBe(segment);
  });

  it("clamps a negative start to zero", () => {
    const segment = makeSegment({ start: -5, end: 20 });
    const result = clampSegmentToDuration(segment, 60);
    expect(result.start).toBe(0);
    expect(result.end).toBe(20);
  });

  it("clamps both bounds at once", () => {
    const segment = makeSegment({ start: -5, end: 120 });
    const result = clampSegmentToDuration(segment, 60);
    expect(result.start).toBe(0);
    expect(result.end).toBe(60);
  });

  it("returns the segment unchanged for an unusable duration", () => {
    const segment = makeSegment({ start: 10, end: 20 });
    expect(clampSegmentToDuration(segment, Number.NaN)).toBe(segment);
    expect(clampSegmentToDuration(segment, 0)).toBe(segment);
    expect(clampSegmentToDuration(segment, -10)).toBe(segment);
  });

  it("returns the segment unchanged when clamping would empty the range", () => {
    const segment = makeSegment({ start: 50, end: 70 });
    expect(clampSegmentToDuration(segment, 40)).toBe(segment);
  });

  it("keeps the identity and metadata of the row", () => {
    const segment = makeSegment({
      id: "stable",
      start: 10,
      end: 120,
      category: "sponsor",
      label: "Ad read",
    });
    const result = clampSegmentToDuration(segment, 60);
    expect(result.id).toBe("stable");
    expect(result.category).toBe("sponsor");
    expect(result.label).toBe("Ad read");
    expect(result.scope).toEqual(segment.scope);
  });
});
