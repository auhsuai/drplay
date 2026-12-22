import type { NumericInterval } from "./types";

export function exactInterval(value: number): NumericInterval {
  return { low: value, lowInclusive: true, high: value, highInclusive: true };
}

export function greaterThan(
  value: number,
  inclusive: boolean,
): NumericInterval {
  return {
    low: value,
    lowInclusive: inclusive,
    high: null,
    highInclusive: false,
  };
}

export function lessThan(value: number, inclusive: boolean): NumericInterval {
  return {
    low: null,
    lowInclusive: false,
    high: value,
    highInclusive: inclusive,
  };
}

export function closedInterval(low: number, high: number): NumericInterval {
  return { low, lowInclusive: true, high, highInclusive: true };
}

export const ALL_NUMBERS: NumericInterval = {
  low: null,
  lowInclusive: false,
  high: null,
  highInclusive: false,
};

function lowIsBelow(a: NumericInterval, b: NumericInterval): boolean {
  if (a.low === null) return b.low !== null;
  if (b.low === null) return false;
  return a.low < b.low;
}

function isEmptyInterval(i: NumericInterval): boolean {
  if (i.low === null || i.high === null) return false;
  if (i.low > i.high) return true;
  return i.low === i.high && !(i.lowInclusive && i.highInclusive);
}

export function normalizeIntervals(
  intervals: readonly NumericInterval[],
): NumericInterval[] {
  const valid = intervals.filter((i) => !isEmptyInterval(i));
  valid.sort((a, b) => {
    if (a.low === null && b.low !== null) return -1;
    if (b.low === null && a.low !== null) return 1;
    if (a.low !== null && b.low !== null && a.low !== b.low)
      return a.low - b.low;
    if (a.lowInclusive !== b.lowInclusive) return a.lowInclusive ? -1 : 1;
    return 0;
  });
  const merged: NumericInterval[] = [];
  for (const next of valid) {
    const prev = merged[merged.length - 1];
    if (prev === undefined) {
      merged.push(next);
      continue;
    }
    const prevHigh = prev.high;
    const nextLow = next.low;
    let overlaps: boolean;
    if (prevHigh === null || nextLow === null) {
      overlaps = true;
    } else if (nextLow < prevHigh) {
      overlaps = true;
    } else if (nextLow === prevHigh) {
      overlaps = prev.highInclusive || next.lowInclusive;
    } else {
      overlaps = false;
    }
    if (!overlaps) {
      merged.push(next);
      continue;
    }
    let high: number | null;
    let highInclusive: boolean;
    if (prevHigh === null) {
      high = null;
      highInclusive = false;
    } else if (next.high === null) {
      high = null;
      highInclusive = false;
    } else if (prevHigh > next.high) {
      high = prevHigh;
      highInclusive = prev.highInclusive;
    } else if (next.high > prevHigh) {
      high = next.high;
      highInclusive = next.highInclusive;
    } else {
      high = prevHigh;
      highInclusive = prev.highInclusive || next.highInclusive;
    }
    merged[merged.length - 1] = { ...prev, high, highInclusive };
  }
  return merged;
}

export function intersectIntervals(
  a: NumericInterval,
  b: NumericInterval,
): NumericInterval | null {
  let low: number | null;
  let lowInclusive: boolean;
  if (a.low === null) {
    low = b.low;
    lowInclusive = b.lowInclusive;
  } else if (b.low === null) {
    low = a.low;
    lowInclusive = a.lowInclusive;
  } else if (a.low > b.low) {
    low = a.low;
    lowInclusive = a.lowInclusive;
  } else if (b.low > a.low) {
    low = b.low;
    lowInclusive = b.lowInclusive;
  } else {
    low = a.low;
    lowInclusive = a.lowInclusive && b.lowInclusive;
  }

  let high: number | null;
  let highInclusive: boolean;
  if (a.high === null) {
    high = b.high;
    highInclusive = b.highInclusive;
  } else if (b.high === null) {
    high = a.high;
    highInclusive = a.highInclusive;
  } else if (a.high < b.high) {
    high = a.high;
    highInclusive = a.highInclusive;
  } else if (b.high < a.high) {
    high = b.high;
    highInclusive = b.highInclusive;
  } else {
    high = a.high;
    highInclusive = a.highInclusive && b.highInclusive;
  }

  const result: NumericInterval = { low, lowInclusive, high, highInclusive };
  return isEmptyInterval(result) ? null : result;
}

export function intersectIntervalSets(
  a: readonly NumericInterval[],
  b: readonly NumericInterval[],
): NumericInterval[] {
  const out: NumericInterval[] = [];
  for (const left of a) {
    for (const right of b) {
      const hit = intersectIntervals(left, right);
      if (hit !== null) out.push(hit);
    }
  }
  return normalizeIntervals(out);
}

export function unionIntervalSets(
  a: readonly NumericInterval[],
  b: readonly NumericInterval[],
): NumericInterval[] {
  return normalizeIntervals([...a, ...b]);
}

function complementEndpoint(
  value: number | null,
  inclusive: boolean,
): {
  low: number | null;
  lowInclusive: boolean;
  high: number | null;
  highInclusive: boolean;
} | null {
  if (value === null) return null;
  // (a, ...) becomes (-inf, a]; [... a, ...) becomes (-inf, a)
  return inclusive
    ? { low: null, lowInclusive: false, high: value, highInclusive: false }
    : { low: null, lowInclusive: false, high: value, highInclusive: true };
}

export function complementIntervalSet(
  intervals: readonly NumericInterval[],
): NumericInterval[] {
  const normalized = normalizeIntervals(intervals);
  if (normalized.length === 0) return [ALL_NUMBERS];
  const out: NumericInterval[] = [];
  const first = normalized[0];
  if (first === undefined) return [ALL_NUMBERS];
  const before = complementEndpoint(first.low, first.lowInclusive);
  if (first.low !== null && before !== null) out.push(before);
  for (let i = 0; i < normalized.length - 1; i++) {
    const current = normalized[i];
    const next = normalized[i + 1];
    if (current === undefined || next === undefined) continue;
    if (current.high === null || next.low === null) continue;
    out.push({
      low: current.high,
      lowInclusive: !current.highInclusive,
      high: next.low,
      highInclusive: !next.lowInclusive,
    });
  }
  const last = normalized[normalized.length - 1];
  if (last !== undefined && last.high !== null) {
    out.push({
      low: last.high,
      lowInclusive: !last.highInclusive,
      high: null,
      highInclusive: false,
    });
  }
  return normalizeIntervals(out);
}

export function intervalSetIsEmpty(
  intervals: readonly NumericInterval[],
): boolean {
  return normalizeIntervals(intervals).length === 0;
}

export function intervalSetContains(
  intervals: readonly NumericInterval[],
  value: number,
): boolean {
  if (!Number.isFinite(value)) return false;
  for (const i of intervals) {
    const lowOk =
      i.low === null || (i.lowInclusive ? value >= i.low : value > i.low);
    const highOk =
      i.high === null || (i.highInclusive ? value <= i.high : value < i.high);
    if (lowOk && highOk) return true;
  }
  return false;
}

export function intervalsEqual(
  a: readonly NumericInterval[],
  b: readonly NumericInterval[],
): boolean {
  const left = normalizeIntervals(a);
  const right = normalizeIntervals(b);
  if (left.length !== right.length) return false;
  return left.every((item, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      item.low === other.low &&
      item.lowInclusive === other.lowInclusive &&
      item.high === other.high &&
      item.highInclusive === other.highInclusive
    );
  });
}

export function compareIntervalLows(
  a: NumericInterval,
  b: NumericInterval,
): number {
  if (lowIsBelow(a, b)) return -1;
  if (lowIsBelow(b, a)) return 1;
  return 0;
}
