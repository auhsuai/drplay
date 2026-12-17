// Digital peak meter scale: dBFS (IEC 60268-18 style) over [-60, 0].
// A power curve stretches the top dB range (near 0 dBFS) where level
// resolution matters most, compressing the quiet bottom range.
export const METER_MIN_DB = -60;
export const METER_MAX_DB = 0;
export const METER_SCALE_GAMMA = 3;
export const METER_SILENCE_DB = METER_MIN_DB;
/** Linear peak at or below this value maps to the -60 dBFS floor. */
export const METER_SILENCE_LINEAR = 1e-3;
export const METER_RED_ZONE_START_DB = -3;
const METER_MARK_DBS = [0, -3, -6, -9, -12, -18, -24] as const;

export interface MeterMark {
  db: number;
  label: string;
  /** 0 at the -60 dBFS floor, 1 at the 0 dBFS ceiling. */
  position: number;
  percent: number;
  red: boolean;
}

export function clampMeterDb(db: number): number {
  if (Number.isNaN(db)) return METER_MIN_DB;
  if (db === Infinity) return METER_MAX_DB;
  if (db === -Infinity) return METER_MIN_DB;
  return Math.min(METER_MAX_DB, Math.max(METER_MIN_DB, db));
}

export function dbToMeterPosition(db: number): number {
  const clamped = clampMeterDb(db);
  const normalized = (clamped - METER_MIN_DB) / (METER_MAX_DB - METER_MIN_DB);
  return Math.pow(normalized, METER_SCALE_GAMMA);
}

export function dbToMeterPercent(db: number): number {
  return dbToMeterPosition(db) * 100;
}

export function linearPeakToDb(peak: number): number {
  if (!Number.isFinite(peak) || peak <= METER_SILENCE_LINEAR) {
    return METER_MIN_DB;
  }
  return clampMeterDb(20 * Math.log10(peak));
}

export const METER_RED_ZONE_PERCENT = dbToMeterPercent(METER_RED_ZONE_START_DB);

export const METER_MARKS: readonly MeterMark[] = METER_MARK_DBS.map((db) => ({
  db,
  label: String(db),
  position: dbToMeterPosition(db),
  percent: dbToMeterPercent(db),
  red: db >= METER_RED_ZONE_START_DB,
}));

export const METER_COLORS = {
  railBackground: "#101317",
  railBorder: "#33383d",
  fill: "#4ade80",
  fillRed: "#ef4444",
  peak: "#f8fafc",
  peakRed: "#ef4444",
  redZoneBackground: "rgba(239, 68, 68, 0.24)",
  redZoneBorder: "#ef4444",
  tick: "rgba(240, 245, 250, 0.35)",
  tickRed: "rgba(248, 113, 113, 0.8)",
  label: "#b9c2ca",
  labelRed: "#fca5a5",
} as const;
