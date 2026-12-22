import type { DateBox } from "../types";
import { daysInMonth } from "./calendar";
import { YEAR_MAX, YEAR_MIN } from "./constants";

function compareNullableMin(
  a: number | null,
  b: number | null,
  takeMax: boolean,
): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return takeMax ? Math.max(a, b) : Math.min(a, b);
}

export function boxHasValidDate(box: DateBox): boolean {
  const yMin = box.yearMin ?? YEAR_MIN;
  const yMax = box.yearMax ?? YEAR_MAX;
  const mMin = box.monthMin ?? 1;
  const mMax = box.monthMax ?? 12;
  const dMin = box.dayMin ?? 1;
  const dMax = box.dayMax ?? 31;
  if (yMin > yMax || mMin > mMax || dMin > dMax) return false;
  if (yMax < YEAR_MIN || yMin > YEAR_MAX) return false;
  if (mMax < 1 || mMin > 12 || dMax < 1 || dMin > 31) return false;
  const startYear = Math.max(YEAR_MIN, yMin);
  const endYear = Math.min(YEAR_MAX, yMax);
  // Leap pattern repeats every 400 years and only leap/non-leap matters.
  const yearsToCheck = Math.min(8, endYear - startYear + 1);
  for (let offset = 0; offset < yearsToCheck; offset++) {
    const year = startYear + offset;
    const mStart = Math.max(1, mMin);
    const mEnd = Math.min(12, mMax);
    for (let month = mStart; month <= mEnd; month++) {
      const maxDay = daysInMonth(year, month);
      if (dMin <= maxDay && dMax >= 1) return true;
    }
  }
  return false;
}

export function boxSetIsSatisfiable(boxes: readonly DateBox[]): boolean {
  return boxes.some((box) => boxHasValidDate(box));
}

export function boxContainsDate(
  box: DateBox,
  year: number,
  month: number,
  day: number,
): boolean {
  if (box.yearMin !== null && year < box.yearMin) return false;
  if (box.yearMax !== null && year > box.yearMax) return false;
  if (box.monthMin !== null && month < box.monthMin) return false;
  if (box.monthMax !== null && month > box.monthMax) return false;
  if (box.dayMin !== null && day < box.dayMin) return false;
  if (box.dayMax !== null && day > box.dayMax) return false;
  return true;
}

export function boxSetContainsDate(
  boxes: readonly DateBox[],
  year: number,
  month: number,
  day: number,
): boolean {
  return boxes.some((box) => boxContainsDate(box, year, month, day));
}

export function intersectBoxes(a: DateBox, b: DateBox): DateBox | null {
  const box: DateBox = {
    yearMin: compareNullableMin(a.yearMin, b.yearMin, true),
    yearMax: compareNullableMin(a.yearMax, b.yearMax, false),
    monthMin: compareNullableMin(a.monthMin, b.monthMin, true),
    monthMax: compareNullableMin(a.monthMax, b.monthMax, false),
    dayMin: compareNullableMin(a.dayMin, b.dayMin, true),
    dayMax: compareNullableMin(a.dayMax, b.dayMax, false),
  };
  return boxHasValidDate(box) ? box : null;
}

export function intersectBoxSets(
  a: readonly DateBox[],
  b: readonly DateBox[],
): DateBox[] {
  const out: DateBox[] = [];
  const seen = new Set<string>();
  for (const left of a) {
    for (const right of b) {
      const hit = intersectBoxes(left, right);
      if (hit === null) continue;
      const key = boxKey(hit);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(hit);
    }
  }
  return out;
}

function boxKey(box: DateBox): string {
  return [
    box.yearMin ?? "",
    box.yearMax ?? "",
    box.monthMin ?? "",
    box.monthMax ?? "",
    box.dayMin ?? "",
    box.dayMax ?? "",
  ].join("|");
}

function complementSingleBox(box: DateBox): DateBox[] {
  const out: DateBox[] = [];
  const wildcard = {
    monthMin: null,
    monthMax: null,
    dayMin: null,
    dayMax: null,
  };
  const yearRange = { yearMin: box.yearMin, yearMax: box.yearMax, ...wildcard };
  if (box.yearMin !== null && box.yearMin > YEAR_MIN) {
    out.push({ yearMin: YEAR_MIN, yearMax: box.yearMin - 1, ...wildcard });
  }
  if (box.yearMax !== null && box.yearMax < YEAR_MAX) {
    out.push({ yearMin: box.yearMax + 1, yearMax: YEAR_MAX, ...wildcard });
  }
  if (box.monthMin !== null && box.monthMin > 1) {
    out.push({
      ...yearRange,
      monthMin: 1,
      monthMax: box.monthMin - 1,
      dayMin: null,
      dayMax: null,
    });
  }
  if (box.monthMax !== null && box.monthMax < 12) {
    out.push({
      ...yearRange,
      monthMin: box.monthMax + 1,
      monthMax: 12,
      dayMin: null,
      dayMax: null,
    });
  }
  const monthBox = {
    yearMin: box.yearMin,
    yearMax: box.yearMax,
    monthMin: box.monthMin,
    monthMax: box.monthMax,
  };
  if (box.dayMin !== null && box.dayMin > 1) {
    out.push({ ...monthBox, dayMin: 1, dayMax: box.dayMin - 1 });
  }
  if (box.dayMax !== null && box.dayMax < 31) {
    out.push({ ...monthBox, dayMin: box.dayMax + 1, dayMax: 31 });
  }
  return out.filter((candidate) => boxHasValidDate(candidate));
}

export function complementBoxSet(boxes: readonly DateBox[]): DateBox[] {
  const universe: DateBox = {
    yearMin: YEAR_MIN,
    yearMax: YEAR_MAX,
    monthMin: 1,
    monthMax: 12,
    dayMin: 1,
    dayMax: 31,
  };
  let result: DateBox[] = [universe];
  for (const box of boxes) {
    const complement = complementSingleBox(box);
    result = intersectBoxSets(result, complement);
    if (result.length === 0) break;
  }
  return result;
}
