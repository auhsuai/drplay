import { ERROR_I18N_KEYS } from "./fields";
import type { FilterError, FilterErrorCode, FilterFieldId } from "./types";

export interface ErrorMarkSpan {
  readonly start: number;
  readonly end: number;
}

export function makeError(
  code: FilterErrorCode,
  raw: string,
  start: number,
  end: number,
  suggestion: string | null,
  field?: FilterFieldId,
  replaceStart?: number,
  replaceEnd?: number,
): FilterError {
  return {
    code,
    i18nKey: ERROR_I18N_KEYS[code],
    raw,
    start,
    end,
    replaceStart: replaceStart ?? start,
    replaceEnd: replaceEnd ?? end,
    severity: "error",
    suggestion,
    field,
  };
}

/**
 * Value part after `field:` (trimmed), skipping an optional leading `-`
 * negation. Chained tokens without a colon mark the whole token.
 */
export function tokenValueSpan(raw: string, tokenStart: number): ErrorMarkSpan {
  const negLength = raw.startsWith("-") ? 1 : 0;
  const colon = raw.indexOf(":", negLength);
  if (colon < 0) return { start: tokenStart, end: tokenStart + raw.length };
  let relStart = colon + 1;
  let relEnd = raw.length;
  while (relStart < relEnd && /\s/.test(raw[relStart] ?? "")) relStart++;
  while (relEnd > relStart && /\s/.test(raw[relEnd - 1] ?? "")) relEnd--;
  if (relEnd <= relStart) {
    return { start: tokenStart, end: tokenStart + raw.length };
  }
  return { start: tokenStart + relStart, end: tokenStart + relEnd };
}

/** Field/operator alias before the colon, excluding `-` and `:`. */
export function tokenPrefixSpan(
  raw: string,
  tokenStart: number,
): ErrorMarkSpan {
  const negLength = raw.startsWith("-") ? 1 : 0;
  const colon = raw.indexOf(":", negLength);
  const end = colon < 0 ? raw.length : colon;
  return { start: tokenStart + negLength, end: tokenStart + end };
}
