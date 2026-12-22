import type { FilterFieldId, NumericInterval } from "./types";
import {
  closedInterval,
  complementIntervalSet,
  exactInterval,
  greaterThan,
  lessThan,
  normalizeIntervals,
} from "./intervals";

export interface NumericParseError {
  readonly ok: false;
  readonly code: "INVALID_VALUE" | "REVERSED_RANGE";
  readonly suggestion: string | null;
}

export type NumericConstraintResult =
  | {
      readonly ok: true;
      readonly intervals: readonly NumericInterval[];
      readonly canonicalValue: string;
    }
  | NumericParseError;

const SIZE_MULTIPLIERS: Readonly<Record<string, number>> = {
  b: 1,
  kb: 1024,
  mb: 1024 ** 2,
  gb: 1024 ** 3,
  tb: 1024 ** 4,
};

function roundNearInteger(value: number): number {
  const rounded = Math.round(value);
  return Math.abs(value - rounded) < 1e-6 ? rounded : value;
}

export interface ScalarParseResult {
  readonly ok: true;
  readonly value: number;
  readonly canonical: string;
}

function fail(): null {
  return null;
}

function parseSize(raw: string): ScalarParseResult | null {
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?$/i.exec(raw.trim());
  if (m === null) return fail();
  const amount = Number(m[1]);
  if (!Number.isFinite(amount)) return fail();
  const unit = (m[2] ?? "b").toLowerCase();
  const multiplier = SIZE_MULTIPLIERS[unit];
  if (multiplier === undefined) return fail();
  const value = roundNearInteger(amount * multiplier);
  return { ok: true, value, canonical: String(value) };
}

function parseDuration(raw: string): ScalarParseResult | null {
  const trimmed = raw.trim().toLowerCase();
  const hms = /^(\d+):([0-5]\d):([0-5]\d)$/.exec(trimmed);
  if (hms !== null) {
    const value = Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
    return { ok: true, value, canonical: String(value) };
  }
  const ms = /^(\d+):([0-5]\d)$/.exec(trimmed);
  if (ms !== null) {
    const value = Number(ms[1]) * 60 + Number(ms[2]);
    return { ok: true, value, canonical: String(value) };
  }
  const unit = /^(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|hr)?$/.exec(trimmed);
  if (unit === null) return fail();
  const amount = Number(unit[1]);
  if (!Number.isFinite(amount)) return fail();
  const suffix = unit[2] ?? "s";
  const multiplier =
    suffix === "h" || suffix === "hr"
      ? 3600
      : suffix === "m" || suffix === "min"
        ? 60
        : 1;
  const value = roundNearInteger(amount * multiplier);
  return { ok: true, value, canonical: String(value) };
}

function parseBitrate(raw: string): ScalarParseResult | null {
  const m = /^(\d+(?:\.\d+)?)\s*(k|kbps)?$/i.exec(raw.trim());
  if (m === null) return fail();
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return fail();
  return { ok: true, value, canonical: String(value) };
}

function parseBitDepth(raw: string): ScalarParseResult | null {
  const m = /^(\d+)\s*(b|bit|bits)?$/i.exec(raw.trim());
  if (m === null) return fail();
  const value = Number(m[1]);
  if (!Number.isFinite(value) || value < 1) return fail();
  return { ok: true, value, canonical: String(value) };
}

function parseSampleRate(raw: string): ScalarParseResult | null {
  const m = /^(\d+(?:\.\d+)?)\s*(k|khz|hz)?$/i.exec(raw.trim());
  if (m === null) return fail();
  const amount = Number(m[1]);
  if (!Number.isFinite(amount) || amount < 0) return fail();
  const suffix = (m[2] ?? "hz").toLowerCase();
  const multiplier = suffix === "k" || suffix === "khz" ? 1000 : 1;
  const value = roundNearInteger(amount * multiplier);
  if (value <= 0) return fail();
  return { ok: true, value, canonical: String(value) };
}

function parseYear(raw: string): ScalarParseResult | null {
  const m = /^(\d{4})$/.exec(raw.trim());
  if (m === null) return fail();
  const value = Number(m[1]);
  if (value < 1000 || value > 9999) return fail();
  return { ok: true, value, canonical: String(value) };
}

function parsePlays(raw: string): ScalarParseResult | null {
  const m = /^(\d+)$/.exec(raw.trim());
  if (m === null) return fail();
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return fail();
  return { ok: true, value, canonical: String(value) };
}

export function parseRecentDays(raw: string): ScalarParseResult | null {
  const m = /^(\d+)\s*(d|day|days|ngay)?$/i.exec(raw.trim());
  if (m === null) return fail();
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return fail();
  return { ok: true, value, canonical: String(value) };
}

/** Parse one unit-bearing scalar for a numeric field. */
export function parseScalarForField(
  field: FilterFieldId,
  raw: string,
): ScalarParseResult | null {
  switch (field) {
    case "size":
      return parseSize(raw);
    case "duration":
      return parseDuration(raw);
    case "bitrate":
      return parseBitrate(raw);
    case "bitdepth":
      return parseBitDepth(raw);
    case "samplerate":
      return parseSampleRate(raw);
    case "year":
      return parseYear(raw);
    case "plays":
      return parsePlays(raw);
    case "recent":
      return parseRecentDays(raw);
    default:
      return null;
  }
}

export function isNumericScalarCandidate(raw: string): boolean {
  return /^\d+(?:\.\d+)?\s*[a-z]*$/i.test(raw.trim());
}

export function splitValueAlternatives(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] ?? "";
    if (quote !== null) {
      current += ch;
      if (ch === "\\" && i + 1 < value.length) {
        current += value[i + 1] ?? "";
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "|" || ch === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((p) => p.trim());
}

export function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

type AtomicResult =
  | {
      readonly ok: true;
      readonly interval: NumericInterval;
      readonly canonical: string;
    }
  | NumericParseError;

function parseAtomic(field: FilterFieldId, raw: string): AtomicResult {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, code: "INVALID_VALUE", suggestion: null };
  }
  let op: string | null = null;
  let rest = trimmed;
  for (const candidate of ["<=", ">=", "!=", "=", "<", ">"]) {
    if (trimmed.startsWith(candidate)) {
      op = candidate;
      rest = trimmed.slice(candidate.length).trim();
      break;
    }
  }
  const parseOne = (text: string): ScalarParseResult | null =>
    parseScalarForField(field, stripQuotes(text));

  if (op === "!=") {
    return { ok: false, code: "INVALID_VALUE", suggestion: null };
  }

  if (op !== null) {
    const scalar = parseOne(rest);
    if (scalar === null) {
      return { ok: false, code: "INVALID_VALUE", suggestion: null };
    }
    const interval =
      op === ">="
        ? greaterThan(scalar.value, true)
        : op === ">"
          ? greaterThan(scalar.value, false)
          : op === "<="
            ? lessThan(scalar.value, true)
            : op === "<"
              ? lessThan(scalar.value, false)
              : exactInterval(scalar.value);
    return { ok: true, interval, canonical: `${op}${scalar.canonical}` };
  }

  // Range detection: a hyphen between a non-empty left and right side.
  const dashIndex = trimmed.indexOf("-", 1);
  if (dashIndex > 0) {
    const leftRaw = trimmed.slice(0, dashIndex).trim();
    const rightRaw = trimmed.slice(dashIndex + 1).trim();
    const left = parseOne(leftRaw);
    const right = parseOne(rightRaw);
    if (left !== null && right !== null) {
      if (left.value > right.value) {
        return {
          ok: false,
          code: "REVERSED_RANGE",
          suggestion: `${rightRaw}-${leftRaw}`,
        };
      }
      return {
        ok: true,
        interval: closedInterval(left.value, right.value),
        canonical: `${left.canonical}-${right.canonical}`,
      };
    }
    return { ok: false, code: "INVALID_VALUE", suggestion: null };
  }

  const scalar = parseOne(trimmed);
  if (scalar === null) {
    return { ok: false, code: "INVALID_VALUE", suggestion: null };
  }
  return {
    ok: true,
    interval: exactInterval(scalar.value),
    canonical: scalar.canonical,
  };
}

/** Parse an atomic or OR-list numeric value (after `field:`). */
export function parseNumericConstraint(
  field: FilterFieldId,
  rawValue: string,
): NumericConstraintResult {
  const alternatives = splitValueAlternatives(rawValue);
  if (alternatives.length === 0 || alternatives.some((a) => a === "")) {
    return { ok: false, code: "INVALID_VALUE", suggestion: null };
  }
  const intervals: NumericInterval[] = [];
  const canonicalParts: string[] = [];
  for (const alt of alternatives) {
    const trimmed = alt.trim();
    if (trimmed.startsWith("!=")) {
      const scalar = parseScalarForField(
        field,
        stripQuotes(trimmed.slice(2).trim()),
      );
      if (scalar === null) {
        return { ok: false, code: "INVALID_VALUE", suggestion: null };
      }
      intervals.push(...complementIntervalSet([exactInterval(scalar.value)]));
      canonicalParts.push(`!=${scalar.canonical}`);
      continue;
    }
    const atomic = parseAtomic(field, trimmed);
    if (!atomic.ok) return atomic;
    intervals.push(atomic.interval);
    canonicalParts.push(atomic.canonical);
  }
  const normalized = normalizeIntervals(intervals);
  if (normalized.length === 0) {
    return { ok: false, code: "INVALID_VALUE", suggestion: null };
  }
  return {
    ok: true,
    intervals: normalized,
    canonicalValue: canonicalParts.join("|"),
  };
}

export function parseRecentAgeConstraint(
  rawValue: string,
):
  | {
      readonly ok: true;
      readonly intervals: readonly NumericInterval[];
      readonly canonicalValue: string;
    }
  | NumericParseError {
  const alternatives = splitValueAlternatives(rawValue);
  if (alternatives.length === 0 || alternatives.some((a) => a === "")) {
    return { ok: false, code: "INVALID_VALUE", suggestion: null };
  }
  const intervals: NumericInterval[] = [];
  const parts: string[] = [];
  for (const alt of alternatives) {
    const trimmed = alt.trim();
    let op: string | null = null;
    let rest = trimmed;
    for (const candidate of ["<=", ">=", "!=", "=", "<", ">"]) {
      if (trimmed.startsWith(candidate)) {
        op = candidate;
        rest = trimmed.slice(candidate.length).trim();
        break;
      }
    }
    if (op === "!=") {
      const scalar = parseRecentDays(stripQuotes(rest));
      if (scalar === null)
        return { ok: false, code: "INVALID_VALUE", suggestion: null };
      intervals.push(...complementIntervalSet([exactInterval(scalar.value)]));
      parts.push(`!=${scalar.canonical}`);
      continue;
    }
    if (op !== null) {
      const scalar = parseRecentDays(stripQuotes(rest));
      if (scalar === null)
        return { ok: false, code: "INVALID_VALUE", suggestion: null };
      intervals.push(
        op === ">="
          ? greaterThan(scalar.value, true)
          : op === ">"
            ? greaterThan(scalar.value, false)
            : op === "<="
              ? lessThan(scalar.value, true)
              : op === "<"
                ? lessThan(scalar.value, false)
                : exactInterval(scalar.value),
      );
      parts.push(`${op}${scalar.canonical}`);
      continue;
    }
    const dash = trimmed.indexOf("-", 1);
    if (dash > 0) {
      const leftRaw = trimmed.slice(0, dash).trim();
      const rightRaw = trimmed.slice(dash + 1).trim();
      const left = parseRecentDays(leftRaw);
      const right = parseRecentDays(rightRaw);
      if (left !== null && right !== null) {
        if (left.value > right.value) {
          return {
            ok: false,
            code: "REVERSED_RANGE",
            suggestion: `${rightRaw}-${leftRaw}`,
          };
        }
        intervals.push(closedInterval(left.value, right.value));
        parts.push(`${left.canonical}-${right.canonical}`);
        continue;
      }
      return { ok: false, code: "INVALID_VALUE", suggestion: null };
    }
    const scalar = parseRecentDays(trimmed);
    if (scalar === null)
      return { ok: false, code: "INVALID_VALUE", suggestion: null };
    // Bare `recent:N` means "within the last N days" (age 0..N).
    intervals.push(closedInterval(0, scalar.value));
    parts.push(scalar.canonical);
  }
  const normalized = normalizeIntervals(intervals);
  if (normalized.length === 0) {
    return { ok: false, code: "INVALID_VALUE", suggestion: null };
  }
  return { ok: true, intervals: normalized, canonicalValue: parts.join("|") };
}
