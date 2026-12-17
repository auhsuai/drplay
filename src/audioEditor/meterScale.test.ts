import { describe, expect, it } from "vitest";
import {
  METER_MARKS,
  METER_MAX_DB,
  METER_MIN_DB,
  METER_RED_ZONE_PERCENT,
  METER_RED_ZONE_START_DB,
  METER_SILENCE_LINEAR,
  clampMeterDb,
  dbToMeterPercent,
  dbToMeterPosition,
  linearPeakToDb,
} from "./meterScale";

describe("meterScale", () => {
  it("lists dBFS marks top to bottom with positions matching the formula", () => {
    expect(METER_MARKS.map((mark) => mark.db)).toEqual([
      0, -3, -6, -9, -12, -18, -24,
    ]);
    expect(METER_MARKS.map((mark) => mark.label)).toEqual([
      "0",
      "-3",
      "-6",
      "-9",
      "-12",
      "-18",
      "-24",
    ]);
    expect(METER_MARKS[0]?.position).toBe(1);
    expect(METER_MARKS[0]?.percent).toBe(100);
    for (let i = 1; i < METER_MARKS.length; i += 1) {
      const prev = METER_MARKS[i - 1];
      const cur = METER_MARKS[i];
      if (!prev || !cur) throw new Error("missing mark");
      expect(cur.position).toBeLessThan(prev.position);
      expect(cur.percent).toBeCloseTo(dbToMeterPercent(cur.db), 6);
      expect(cur.position).toBeCloseTo(dbToMeterPosition(cur.db), 6);
    }
    expect(METER_MARKS.find((mark) => mark.db === -24)?.percent).toBeCloseTo(
      21.6,
      5,
    );
  });

  it("stretches the top of the dBFS scale more than the bottom", () => {
    const topPerDb = (dbToMeterPosition(0) - dbToMeterPosition(-3)) / 3;
    const upperPerDb = (dbToMeterPosition(-3) - dbToMeterPosition(-9)) / 6;
    const bottomPerDb = (dbToMeterPosition(-24) - dbToMeterPosition(-60)) / 36;
    expect(topPerDb).toBeGreaterThan(bottomPerDb * 2);
    expect(upperPerDb).toBeGreaterThan(bottomPerDb * 2);
    expect(dbToMeterPosition(0) - dbToMeterPosition(-6)).toBeGreaterThan(
      dbToMeterPosition(-24) - dbToMeterPosition(-30),
    );
  });

  it("clamps silence to the floor and loud signals at 0 dBFS", () => {
    expect(dbToMeterPosition(-Infinity)).toBe(0);
    expect(dbToMeterPosition(-120)).toBe(0);
    expect(dbToMeterPosition(METER_MIN_DB)).toBe(0);
    expect(dbToMeterPosition(Number.NaN)).toBe(0);
    expect(dbToMeterPosition(0)).toBe(1);
    expect(dbToMeterPosition(6)).toBe(1);
    expect(dbToMeterPosition(Infinity)).toBe(1);
    expect(clampMeterDb(-100)).toBe(METER_MIN_DB);
    expect(clampMeterDb(12)).toBe(METER_MAX_DB);
  });

  it("marks the red zone from -3 dBFS to 0 dBFS", () => {
    expect(METER_RED_ZONE_START_DB).toBe(-3);
    expect(METER_RED_ZONE_PERCENT).toBeCloseTo(dbToMeterPercent(-3), 6);
    expect(METER_RED_ZONE_PERCENT).toBeGreaterThan(80);
    expect(METER_RED_ZONE_PERCENT).toBeLessThan(100);
    expect(
      METER_MARKS.filter((mark) => mark.red).map((mark) => mark.db),
    ).toEqual([0, -3]);
  });

  it("converts linear peaks to clamped dBFS", () => {
    expect(linearPeakToDb(1)).toBeCloseTo(0, 5);
    expect(linearPeakToDb(0.5)).toBeCloseTo(-6.0206, 3);
    expect(linearPeakToDb(0.25)).toBeCloseTo(-12.0412, 3);
    expect(linearPeakToDb(2)).toBe(0);
    expect(linearPeakToDb(0)).toBe(METER_MIN_DB);
    expect(linearPeakToDb(METER_SILENCE_LINEAR)).toBe(METER_MIN_DB);
    expect(linearPeakToDb(Number.NaN)).toBe(METER_MIN_DB);
  });
});
