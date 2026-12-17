import { describe, expect, it } from "vitest";
import {
  METER_MAX_FRAME_DT_MS,
  METER_PEAK_HOLD_MS,
  METER_RELEASE_DB_PER_SECOND,
  createMeterBallisticsState,
  isPeakInRedZone,
  stepMeterBallistics,
} from "./meterBallistics";
import {
  METER_MIN_DB,
  METER_RED_ZONE_START_DB,
  METER_SILENCE_DB,
  dbToMeterPercent,
} from "./meterScale";

function run(
  rawDb: number,
  dtMs: number,
  steps: number,
  initial = createMeterBallisticsState(),
) {
  let state = initial;
  for (let i = 0; i < steps; i += 1) {
    state = stepMeterBallistics(state, rawDb, dtMs);
  }
  return state;
}

describe("meterBallistics", () => {
  it("starts at the -60 dBFS floor with no held peak", () => {
    const state = createMeterBallisticsState();
    expect(state.levelDb).toBe(METER_MIN_DB);
    expect(state.peakDb).toBe(METER_MIN_DB);
    expect(state.peakHoldRemainingMs).toBe(0);
    expect(METER_RELEASE_DB_PER_SECOND).toBeCloseTo(20 / 1.7, 10);
    expect(METER_PEAK_HOLD_MS).toBe(2000);
    expect(METER_RED_ZONE_START_DB).toBe(-3);
  });

  it("attacks immediately to the raw peak without integration or smoothing", () => {
    const state = stepMeterBallistics(createMeterBallisticsState(), -0.5, 0);
    expect(state.levelDb).toBe(-0.5);
    expect(state.peakDb).toBe(-0.5);
    expect(state.peakHoldRemainingMs).toBe(METER_PEAK_HOLD_MS);

    // Rising again in the same frame also snaps up instantly.
    const raised = stepMeterBallistics(state, 0, 1 / 60);
    expect(raised.levelDb).toBe(0);
    expect(raised.peakDb).toBe(0);
    expect(raised.peakHoldRemainingMs).toBe(METER_PEAK_HOLD_MS);
  });

  it("releases 20 dB in 1.7 s regardless of frame rate", () => {
    const fpsList = [30, 60, 120];
    for (const fps of fpsList) {
      const dtMs = 1000 / fps;
      const start = stepMeterBallistics(createMeterBallisticsState(), 0, 0);
      const frames = Math.round(1.7 * fps);
      const released = run(METER_SILENCE_DB, dtMs, frames, start);
      expect(released.levelDb).toBeCloseTo(-20, 1);
    }

    // Coarser 100 ms steps: 17 steps = 1.7 s -> exactly -20 dB.
    const start = stepMeterBallistics(createMeterBallisticsState(), 0, 0);
    const stepped = run(METER_SILENCE_DB, 100, 17, start);
    expect(stepped.levelDb).toBeCloseTo(-20, 5);
    expect(dbToMeterPercent(stepped.levelDb)).toBeCloseTo(
      dbToMeterPercent(-20),
      5,
    );
  });

  it("decays at the measured rate between frames and clamps at the floor", () => {
    const start = stepMeterBallistics(createMeterBallisticsState(), 0, 0);
    const oneSec = run(METER_SILENCE_DB, 100, 10, start);
    expect(oneSec.levelDb).toBeCloseTo(-METER_RELEASE_DB_PER_SECOND, 5);
    expect(oneSec.levelDb).toBeCloseTo(-11.7647, 3);

    const floored = run(METER_SILENCE_DB, 100, 100, start);
    expect(floored.levelDb).toBe(METER_MIN_DB);
    expect(floored.peakDb).toBe(METER_MIN_DB);
  });

  it("never releases below the raw level", () => {
    const start = stepMeterBallistics(createMeterBallisticsState(), 0, 0);
    // Raw stays at -10 dBFS: release clamps at raw instead of dropping below.
    const state = run(-10, 100, 20, start);
    expect(state.levelDb).toBe(-10);
    expect(state.peakDb).toBe(0);
  });

  it("clamps oversized frame dt (hidden tab / suspended rAF)", () => {
    const start = stepMeterBallistics(createMeterBallisticsState(), 0, 0);
    const jumped = stepMeterBallistics(start, METER_SILENCE_DB, 60_000);
    expect(jumped.levelDb).toBeCloseTo(
      -METER_RELEASE_DB_PER_SECOND * (METER_MAX_FRAME_DT_MS / 1000),
      5,
    );
    const negative = stepMeterBallistics(start, METER_SILENCE_DB, -500);
    expect(negative.levelDb).toBe(0);
    const invalid = stepMeterBallistics(start, METER_SILENCE_DB, Number.NaN);
    expect(invalid.levelDb).toBe(0);
  });

  it("holds the peak for 2000 ms, then decays at the release rate without passing the level", () => {
    // Attack 0 dBFS at t=0, then silence.
    const peak = stepMeterBallistics(createMeterBallisticsState(), 0, 0);
    // 1700 ms later: level -20 dB, peak still held at 0.
    const held = run(METER_SILENCE_DB, 100, 17, peak);
    expect(held.levelDb).toBeCloseTo(-20, 5);
    expect(held.peakDb).toBe(0);
    expect(held.peakHoldRemainingMs).toBe(300);

    // At exactly 2000 ms the hold is exhausted but the peak has not decayed yet.
    const atHoldEnd = run(METER_SILENCE_DB, 100, 3, held);
    expect(atHoldEnd.peakDb).toBe(0);
    expect(atHoldEnd.peakHoldRemainingMs).toBe(0);

    // 300 ms after hold end: peak decayed 300 ms * rate.
    const decaying = run(METER_SILENCE_DB, 100, 3, atHoldEnd);
    expect(decaying.peakDb).toBeCloseTo(
      (-300 * METER_RELEASE_DB_PER_SECOND) / 1000,
      5,
    );
    expect(decaying.peakDb).toBeLessThan(atHoldEnd.peakDb);
    expect(decaying.peakDb).toBeGreaterThanOrEqual(decaying.levelDb);
  });

  it("resets the hold when a new peak arrives and never lets peak drop below current level", () => {
    const peak = stepMeterBallistics(createMeterBallisticsState(), -12, 0);
    const afterOneSec = run(METER_SILENCE_DB, 100, 10, peak);
    expect(afterOneSec.peakHoldRemainingMs).toBe(1000);
    expect(afterOneSec.peakDb).toBe(-12);

    // A higher peak (-6 dBFS) resets the hold from that moment.
    const newPeak = stepMeterBallistics(afterOneSec, -6, 100);
    expect(newPeak.levelDb).toBe(-6);
    expect(newPeak.peakDb).toBe(-6);
    expect(newPeak.peakHoldRemainingMs).toBe(METER_PEAK_HOLD_MS);

    // During hold, peak stays flat even as level releases.
    const midHold = run(METER_SILENCE_DB, 100, 10, newPeak);
    expect(midHold.peakDb).toBe(-6);
    expect(midHold.peakHoldRemainingMs).toBe(1000);

    // After hold, peak decays but stays >= level.
    const afterHold = run(METER_SILENCE_DB, 100, 15, midHold);
    expect(afterHold.peakDb).toBeCloseTo(
      -6 - (500 * METER_RELEASE_DB_PER_SECOND) / 1000,
      5,
    );
    expect(afterHold.peakDb).toBeGreaterThanOrEqual(afterHold.levelDb);
  });

  it("keeps the red threshold decision on the held peak for 2 s", () => {
    expect(isPeakInRedZone(-3)).toBe(true);
    expect(isPeakInRedZone(-3.01)).toBe(false);

    const peak = stepMeterBallistics(createMeterBallisticsState(), -1, 0);
    expect(isPeakInRedZone(peak.peakDb)).toBe(true);

    // 1.9 s of silence: peak still held at -1 dBFS -> still red.
    const nearEnd = run(METER_SILENCE_DB, 100, 19, peak);
    expect(nearEnd.peakDb).toBe(-1);
    expect(isPeakInRedZone(nearEnd.peakDb)).toBe(true);

    // After hold + 300 ms the peak has dropped below -3 dBFS -> no longer red.
    const dropped = run(METER_SILENCE_DB, 100, 13, nearEnd);
    expect(dropped.peakDb).toBeLessThan(METER_RED_ZONE_START_DB);
    expect(isPeakInRedZone(dropped.peakDb)).toBe(false);
  });

  it("treats stop/mute as silence with controlled release, never an instant snap", () => {
    const active = stepMeterBallistics(createMeterBallisticsState(), -6, 0);
    const firstFrame = stepMeterBallistics(active, -60, 16);
    expect(firstFrame.levelDb).toBeLessThan(-6);
    expect(firstFrame.levelDb).toBeGreaterThan(-6.5);
    expect(firstFrame.peakDb).toBe(-6);

    const atHoldEnd = run(-60, 100, 21, active);
    expect(atHoldEnd.levelDb).toBeCloseTo(
      -6 - (2100 * METER_RELEASE_DB_PER_SECOND) / 1000,
      5,
    );
    expect(atHoldEnd.peakDb).toBeCloseTo(
      -6 - (100 * METER_RELEASE_DB_PER_SECOND) / 1000,
      5,
    );

    const settled = run(-60, 100, 80, active);
    expect(settled.levelDb).toBe(METER_MIN_DB);
    expect(settled.peakDb).toBe(METER_MIN_DB);
  });

  it("sanitises invalid raw levels to the floor", () => {
    const active = stepMeterBallistics(createMeterBallisticsState(), 0, 0);
    const nan = stepMeterBallistics(active, Number.NaN, 100);
    expect(nan.levelDb).toBeLessThan(0);
    const negInf = stepMeterBallistics(active, -Infinity, 100);
    expect(negInf.levelDb).toBeLessThan(0);
  });
});
