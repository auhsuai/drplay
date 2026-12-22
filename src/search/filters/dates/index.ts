import type { DateBox } from "../types";
import { boxHasValidDate } from "./boxes";
import { daysInMonth } from "./calendar";
import { YEAR_MAX, YEAR_MIN } from "./constants";
import { parseDateSpec, parseSingleFullDate } from "./parseDateSpec";
import type { DateComparisonOp, DateSpecResult } from "./types";

export { YEAR_MAX, YEAR_MIN } from "./constants";
export type {
  DateComparisonOp,
  DateParts,
  DateSpecError,
  DateSpecOk,
  DateSpecResult,
} from "./types";
export {
  datePartsFromTimestamp,
  daysInMonth,
  formatIsoDate,
  isLeapYear,
} from "./calendar";
export {
  boxContainsDate,
  boxSetContainsDate,
  boxSetIsSatisfiable,
  complementBoxSet,
  intersectBoxes,
  intersectBoxSets,
} from "./boxes";
export { parseDateSpec, parseSingleFullDate } from "./parseDateSpec";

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
