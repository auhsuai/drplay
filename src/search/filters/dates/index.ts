import type { DateBox } from "../types";

export const YEAR_MIN = 1000;
export const YEAR_MAX = 9999;

export interface DateSpecOk {
  readonly ok: true;
  readonly boxes: readonly DateBox[];
  readonly canonical: string;
  /** True when every component is an exact single value (full date). */
  readonly singleDay: boolean;
  readonly year: number | null;
  readonly month: number | null;
  readonly day: number | null;
}

export interface DateSpecError {
  readonly ok: false;
  readonly code: "INVALID_DATE" | "REVERSED_RANGE";
  readonly suggestion: string | null;
  /** Offending component text (e.g. `32`, `13`, `09-01`) or null for the whole date. */
  readonly part: string | null;
}

export type DateSpecResult = DateSpecOk | DateSpecError;

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

export function formatIsoDate(
  year: number,
  month: number,
  day: number,
): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function compareNullableMin(
  a: number | null,
  b: number | null,
  takeMax: boolean,
): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return takeMax ? Math.max(a, b) : Math.min(a, b);
}

function boxHasValidDate(box: DateBox): boolean {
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

interface ComponentSpec {
  readonly first: number;
  readonly second: number;
  readonly min: number;
  readonly max: number;
  readonly reversed: boolean;
}

const COMPONENT_RE = /^(\d+)(?:-(\d+))?$/;
const ISO_DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

function parseComponent(part: string): ComponentSpec | null {
  const match = COMPONENT_RE.exec(part);
  if (match === null) return null;
  const first = Number(match[1]);
  const second = match[2] === undefined ? first : Number(match[2]);
  if (!Number.isInteger(first) || !Number.isInteger(second)) return null;
  return {
    first,
    second,
    min: Math.min(first, second),
    max: Math.max(first, second),
    reversed: first > second,
  };
}

function isYearPart(part: string): boolean {
  const spec = parseComponent(part);
  if (spec === null) return false;
  const firstRaw = part.split("-")[0] ?? "";
  const lastRaw = part.split("-")[1] ?? part;
  return firstRaw.length === 4 && lastRaw.length === 4;
}

function buildSingleDateBox(year: number, month: number, day: number): DateBox {
  return {
    yearMin: year,
    yearMax: year,
    monthMin: month,
    monthMax: month,
    dayMin: day,
    dayMax: day,
  };
}

function serializeComponent(min: number, max: number, pad: number): string {
  const fmt = (v: number) => String(v).padStart(pad, "0");
  return min === max ? fmt(min) : `${fmt(min)}-${fmt(max)}`;
}

function parseSlashSpec(input: string): DateSpecResult {
  const parts = input.split("/");
  if (parts.length !== 3) {
    return { ok: false, code: "INVALID_DATE", suggestion: null, part: null };
  }
  const [p0, p1, p2] = parts as [string, string, string];
  let dayPart: string;
  let monthPart: string;
  let yearPart: string;
  if (isYearPart(p0)) {
    yearPart = p0;
    monthPart = p1;
    dayPart = p2;
  } else if (isYearPart(p2)) {
    dayPart = p0;
    monthPart = p1;
    yearPart = p2;
  } else {
    // Reject 2-digit years and malformed order.
    const yearCandidate = !isYearPart(p1) ? p2 : null;
    return {
      ok: false,
      code: "INVALID_DATE",
      suggestion: null,
      part: yearCandidate,
    };
  }
  const day = parseComponent(dayPart);
  const month = parseComponent(monthPart);
  const year = parseComponent(yearPart);
  if (day === null || month === null || year === null) {
    const part =
      day === null
        ? dayPart
        : month === null
          ? monthPart
          : year === null
            ? yearPart
            : null;
    return { ok: false, code: "INVALID_DATE", suggestion: null, part };
  }
  if (day.reversed || month.reversed || year.reversed) {
    const fixYear = year.reversed
      ? serializeComponent(year.second, year.first, 4)
      : serializeComponent(year.min, year.max, 4);
    const fixMonth = month.reversed
      ? serializeComponent(month.second, month.first, 2)
      : serializeComponent(month.min, month.max, 2);
    const fixDay = day.reversed
      ? serializeComponent(day.second, day.first, 2)
      : serializeComponent(day.min, day.max, 2);
    const suggestion = isYearPart(p0)
      ? `${fixYear}/${fixMonth}/${fixDay}`
      : `${fixDay}/${fixMonth}/${fixYear}`;
    const part = day.reversed ? dayPart : month.reversed ? monthPart : yearPart;
    return { ok: false, code: "REVERSED_RANGE", suggestion, part };
  }
  if (
    day.min < 1 ||
    month.min < 1 ||
    month.max > 12 ||
    day.max > 31 ||
    year.min < YEAR_MIN ||
    year.max > YEAR_MAX
  ) {
    const clampedMonthMin = Math.min(Math.max(month.min, 1), 12);
    const clampedMonthMax = Math.min(Math.max(month.max, 1), 12);
    const yearExact =
      year.min === year.max && year.min >= YEAR_MIN && year.min <= YEAR_MAX;
    const maxDay =
      clampedMonthMin === clampedMonthMax
        ? yearExact
          ? daysInMonth(year.min, clampedMonthMin)
          : clampedMonthMin === 2
            ? 29
            : daysInMonth(2024, clampedMonthMin)
        : 31;
    const clampedDayMin = Math.min(Math.max(day.min, 1), maxDay);
    const clampedDayMax = Math.min(Math.max(day.max, 1), maxDay);
    const cYear = serializeComponent(
      Math.min(Math.max(year.min, YEAR_MIN), YEAR_MAX),
      Math.min(Math.max(year.max, YEAR_MIN), YEAR_MAX),
      4,
    );
    const cMonth = serializeComponent(clampedMonthMin, clampedMonthMax, 2);
    const cDay = serializeComponent(clampedDayMin, clampedDayMax, 2);
    const suggestion = isYearPart(p0)
      ? `${cYear}/${cMonth}/${cDay}`
      : `${cDay}/${cMonth}/${cYear}`;
    const part =
      year.min < YEAR_MIN || year.max > YEAR_MAX
        ? yearPart
        : month.min < 1 || month.max > 12
          ? monthPart
          : dayPart;
    return { ok: false, code: "INVALID_DATE", suggestion, part };
  }
  const box: DateBox = {
    yearMin: year.min,
    yearMax: year.max,
    monthMin: month.min,
    monthMax: month.max,
    dayMin: day.min,
    dayMax: day.max,
  };
  if (!boxHasValidDate(box)) {
    const cYear = serializeComponent(year.min, year.max, 4);
    const cMonth = serializeComponent(month.min, month.max, 2);
    let cDay = serializeComponent(1, 1, 2);
    if (month.min === month.max && year.min === year.max) {
      const maxDay = daysInMonth(year.min, month.min);
      cDay = serializeComponent(
        Math.min(day.min, maxDay),
        Math.min(day.max, maxDay),
        2,
      );
    }
    const suggestion = isYearPart(p0)
      ? `${cYear}/${cMonth}/${cDay}`
      : `${cDay}/${cMonth}/${cYear}`;
    return { ok: false, code: "INVALID_DATE", suggestion, part: dayPart };
  }
  const singleDay =
    day.min === day.max && month.min === month.max && year.min === year.max;
  const canonical = singleDay
    ? formatIsoDate(year.min, month.min, day.min)
    : isYearPart(p0)
      ? `${serializeComponent(year.min, year.max, 4)}/${serializeComponent(month.min, month.max, 2)}/${serializeComponent(day.min, day.max, 2)}`
      : `${serializeComponent(day.min, day.max, 2)}/${serializeComponent(month.min, month.max, 2)}/${serializeComponent(year.min, year.max, 4)}`;
  return {
    ok: true,
    boxes: [box],
    canonical,
    singleDay,
    year: year.min === year.max ? year.min : null,
    month: month.min === month.max ? month.min : null,
    day: day.min === day.max ? day.min : null,
  };
}

/**
 * Parse a single date or component-range date.
 * Accepted: `dd/mm/yyyy`, `yyyy/mm/dd`, ISO `yyyy-mm-dd`, and per-component
 * ranges like `01-09/03-07/2023-2025`. Two-digit years are rejected.
 */
export function parseDateSpec(input: string): DateSpecResult {
  const trimmed = input.trim();
  if (trimmed === "")
    return { ok: false, code: "INVALID_DATE", suggestion: null, part: null };

  const iso = ISO_DATE_RE.exec(trimmed);
  if (iso !== null) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    if (
      year < YEAR_MIN ||
      year > YEAR_MAX ||
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > daysInMonth(year, month)
    ) {
      let suggestion: string | null = null;
      if (month >= 1 && month <= 12) {
        const clampedDay = Math.min(Math.max(day, 1), daysInMonth(year, month));
        suggestion = formatIsoDate(year, month, clampedDay);
      } else if (year >= YEAR_MIN && year <= YEAR_MAX) {
        suggestion = formatIsoDate(year, 1, 1);
      }
      const part =
        year < YEAR_MIN || year > YEAR_MAX
          ? (iso[1] ?? null)
          : month < 1 || month > 12
            ? (iso[2] ?? null)
            : (iso[3] ?? null);
      return { ok: false, code: "INVALID_DATE", suggestion, part };
    }
    return {
      ok: true,
      boxes: [buildSingleDateBox(year, month, day)],
      canonical: formatIsoDate(year, month, day),
      singleDay: true,
      year,
      month,
      day,
    };
  }

  if (trimmed.includes("/")) {
    return parseSlashSpec(trimmed);
  }
  return { ok: false, code: "INVALID_DATE", suggestion: null, part: null };
}

export function parseSingleFullDate(input: string):
  | {
      readonly ok: true;
      readonly year: number;
      readonly month: number;
      readonly day: number;
      readonly iso: string;
    }
  | DateSpecError {
  const parsed = parseDateSpec(input);
  if (!parsed.ok) return parsed;
  if (
    !parsed.singleDay ||
    parsed.year === null ||
    parsed.month === null ||
    parsed.day === null
  ) {
    return { ok: false, code: "INVALID_DATE", suggestion: null, part: null };
  }
  return {
    ok: true,
    year: parsed.year,
    month: parsed.month,
    day: parsed.day,
    iso: formatIsoDate(parsed.year, parsed.month, parsed.day),
  };
}

function boxesAfterDate(
  year: number,
  month: number,
  day: number,
  inclusive: boolean,
): DateBox[] {
  const minDay = inclusive ? day : day + 1;
  const out: DateBox[] = [];
  if (year < YEAR_MAX) {
    out.push({
      yearMin: year + 1,
      yearMax: YEAR_MAX,
      monthMin: 1,
      monthMax: 12,
      dayMin: 1,
      dayMax: 31,
    });
  }
  if (month < 12) {
    out.push({
      yearMin: year,
      yearMax: year,
      monthMin: month + 1,
      monthMax: 12,
      dayMin: 1,
      dayMax: 31,
    });
  }
  if (minDay <= daysInMonth(year, month)) {
    out.push({
      yearMin: year,
      yearMax: year,
      monthMin: month,
      monthMax: month,
      dayMin: minDay,
      dayMax: 31,
    });
  }
  return out.filter((box) => boxHasValidDate(box));
}

function boxesBeforeDate(
  year: number,
  month: number,
  day: number,
  inclusive: boolean,
): DateBox[] {
  const maxDay = inclusive ? day : day - 1;
  const out: DateBox[] = [];
  if (year > YEAR_MIN) {
    out.push({
      yearMin: YEAR_MIN,
      yearMax: year - 1,
      monthMin: 1,
      monthMax: 12,
      dayMin: 1,
      dayMax: 31,
    });
  }
  if (month > 1) {
    out.push({
      yearMin: year,
      yearMax: year,
      monthMin: 1,
      monthMax: month - 1,
      dayMin: 1,
      dayMax: 31,
    });
  }
  if (maxDay >= 1) {
    out.push({
      yearMin: year,
      yearMax: year,
      monthMin: month,
      monthMax: month,
      dayMin: 1,
      dayMax: maxDay,
    });
  }
  return out.filter((box) => boxHasValidDate(box));
}

export type DateComparisonOp = "=" | "<" | "<=" | ">" | ">=";

export function boxesForDateComparison(
  op: DateComparisonOp,
  input: string,
): DateSpecResult {
  if (op === "=") return parseDateSpec(input);
  const single = parseSingleFullDate(input);
  if (!single.ok) return single;
  const boxes =
    op === ">"
      ? boxesAfterDate(single.year, single.month, single.day, false)
      : op === ">="
        ? boxesAfterDate(single.year, single.month, single.day, true)
        : op === "<"
          ? boxesBeforeDate(single.year, single.month, single.day, false)
          : boxesBeforeDate(single.year, single.month, single.day, true);
  return {
    ok: true,
    boxes,
    canonical: `${op}${single.iso}`,
    singleDay: true,
    year: single.year,
    month: single.month,
    day: single.day,
  };
}

export interface DateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

export function datePartsFromTimestamp(
  value: number | string | Date | null | undefined,
): DateParts | null {
  if (value === null || value === undefined) return null;
  let date: Date;
  if (value instanceof Date) {
    date = value;
  } else if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    date = new Date(value);
  } else {
    if (value.trim() === "") return null;
    date = new Date(value);
  }
  const time = date.getTime();
  if (!Number.isFinite(time)) return null;
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}
