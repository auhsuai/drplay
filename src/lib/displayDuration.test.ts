import { describe, expect, it } from "vitest";
import {
  DISPLAY_DURATION_LARGE_DELTA_SECONDS,
  DISPLAY_DURATION_STABILITY_MS,
  applyEngineDuration,
  createDisplayDuration,
  syncDisplayDuration,
} from "./displayDuration";

describe("displayDuration policy", () => {
  it("uses the restoreDuration anchor until the engine qualifies", () => {
    const start = createDisplayDuration("A", 180);
    expect(start.value).toBe(180);

    // A 1.5s estimate inside the unstable window must not replace the anchor.
    const pending = applyEngineDuration(start, 178.5, 1_000);
    expect(pending.value).toBe(180);
    expect(pending.pending).toBe(178.5);

    // Back to the anchor value: the candidate is cleared, still 180.
    const back = applyEngineDuration(pending, 180, 1_200);
    expect(back.value).toBe(180);
    expect(back.pending).toBe(0);
  });

  it("accepts a small engine delta once the same value is stable for the window", () => {
    const start = createDisplayDuration("A", 180);
    const first = applyEngineDuration(start, 178.5, 1_000);
    expect(first.value).toBe(180);

    const almost = applyEngineDuration(
      first,
      178.5,
      1_000 + DISPLAY_DURATION_STABILITY_MS - 1,
    );
    expect(almost.value).toBe(180);

    const settled = applyEngineDuration(
      almost,
      178.5,
      1_000 + DISPLAY_DURATION_STABILITY_MS,
    );
    expect(settled.value).toBe(178.5);
    expect(settled.pending).toBe(0);
  });

  it("restarts the window when the candidate changes", () => {
    let state = applyEngineDuration(createDisplayDuration("A", 180), 178.5, 0);
    state = applyEngineDuration(state, 178.7, 500);
    expect(state.value).toBe(180);

    state = applyEngineDuration(state, 178.7, 1_000);
    expect(state.value).toBe(180);
    state = applyEngineDuration(state, 178.7, 1_500);
    expect(state.value).toBe(178.7);
  });

  it("without an anchor shows the first engine value, then smooths small changes", () => {
    let state = createDisplayDuration("A", 0);
    expect(state.value).toBe(0);

    state = applyEngineDuration(state, 180, 0);
    expect(state.value).toBe(180);

    state = applyEngineDuration(state, 178.5, 200);
    expect(state.value).toBe(180);

    state = applyEngineDuration(state, 180, 400);
    expect(state.value).toBe(180);
  });

  it("accepts a genuine large correction immediately (up or down)", () => {
    const start = createDisplayDuration("A", 180);

    const up = applyEngineDuration(start, 200, 0);
    expect(up.value).toBe(200);

    const down = applyEngineDuration(start, 150, 0);
    expect(down.value).toBe(150);

    const boundary = applyEngineDuration(
      start,
      180 + DISPLAY_DURATION_LARGE_DELTA_SECONDS,
      0,
    );
    expect(boundary.value).toBe(183);
  });

  it("ignores 0 / non-finite engine readings so they never erase the anchor or previous value", () => {
    const anchored = createDisplayDuration("A", 200);
    expect(applyEngineDuration(anchored, 0, 0).value).toBe(200);
    expect(applyEngineDuration(anchored, Number.NaN, 0).value).toBe(200);
    expect(
      applyEngineDuration(anchored, Number.POSITIVE_INFINITY, 0).value,
    ).toBe(200);
    expect(applyEngineDuration(anchored, -5, 0).value).toBe(200);

    const learned = applyEngineDuration(createDisplayDuration("A", 0), 240, 0);
    expect(applyEngineDuration(learned, 0, 100).value).toBe(240);
  });

  it("resets on a track change and leaves same-track metadata updates alone", () => {
    const start = applyEngineDuration(createDisplayDuration("A", 180), 200, 0);
    expect(start.value).toBe(200);

    const sameTrack = syncDisplayDuration(start, "A", 190);
    expect(sameTrack).toBe(start);
    expect(sameTrack.value).toBe(200);

    const nextTrack = syncDisplayDuration(sameTrack, "B", 120);
    expect(nextTrack.value).toBe(120);
    expect(nextTrack.trackId).toBe("B");
    expect(nextTrack.pending).toBe(0);
  });

  it("sanitizes a missing/negative anchor to 0", () => {
    expect(createDisplayDuration("A", Number.NaN).value).toBe(0);
    expect(createDisplayDuration("A", -10).value).toBe(0);
  });
});
