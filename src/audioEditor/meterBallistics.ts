import {
  METER_MIN_DB,
  METER_RED_ZONE_START_DB,
  METER_SILENCE_DB,
  clampMeterDb,
} from "./meterScale";

// Digital peak ballistics (IEC 60268-18 style): instant attack from the raw
// sample peak, linear dB release of 20 dB per 1.7 s, and a 2 s peak hold.
export const METER_RELEASE_DB_PER_SECOND = 20 / 1.7;
export const METER_PEAK_HOLD_MS = 2000;
// A suspended rAF (hidden tab) must not make the meter jump far on resume.
export const METER_MAX_FRAME_DT_MS = 100;

export interface MeterBallisticsState {
  levelDb: number;
  peakDb: number;
  peakHoldRemainingMs: number;
}

export function createMeterBallisticsState(): MeterBallisticsState {
  return {
    levelDb: METER_SILENCE_DB,
    peakDb: METER_SILENCE_DB,
    peakHoldRemainingMs: 0,
  };
}

function clampFrameDtMs(dtMs: number): number {
  if (!Number.isFinite(dtMs) || dtMs <= 0) return 0;
  return Math.min(METER_MAX_FRAME_DT_MS, dtMs);
}

export function isPeakInRedZone(peakDb: number): boolean {
  return peakDb >= METER_RED_ZONE_START_DB;
}

export function stepMeterBallistics(
  state: MeterBallisticsState,
  rawLevelDb: number,
  dtMs: number,
): MeterBallisticsState {
  const rawDb = clampMeterDb(rawLevelDb);
  const dt = clampFrameDtMs(dtMs);
  const releaseDb = METER_RELEASE_DB_PER_SECOND * (dt / 1000);

  // Instant attack when raw rises; controlled linear-dB release otherwise.
  const levelDb =
    rawDb >= state.levelDb
      ? rawDb
      : Math.max(METER_MIN_DB, rawDb, state.levelDb - releaseDb);

  let peakDb = state.peakDb;
  let peakHoldRemainingMs = state.peakHoldRemainingMs;
  if (levelDb >= peakDb) {
    peakDb = levelDb;
    peakHoldRemainingMs = METER_PEAK_HOLD_MS;
  } else if (peakHoldRemainingMs > 0) {
    const holdElapsedMs = Math.min(dt, peakHoldRemainingMs);
    peakHoldRemainingMs -= holdElapsedMs;
    const decayMs = dt - holdElapsedMs;
    if (decayMs > 0) {
      peakDb = Math.max(
        levelDb,
        peakDb - METER_RELEASE_DB_PER_SECOND * (decayMs / 1000),
      );
    }
  } else {
    peakDb = Math.max(levelDb, peakDb - releaseDb);
  }

  return { levelDb, peakDb, peakHoldRemainingMs };
}
