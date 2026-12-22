import type { FilterError } from "../../../search/filters";

export interface FilterErrorSegment {
  readonly key: string;
  readonly text: string;
  readonly error: boolean;
}

/** True when [start, end) overlaps an errored token span (suggestion edits it). */
export function spanTouchesFilterError(
  start: number,
  end: number,
  errors: readonly FilterError[],
): boolean {
  return errors.some((error) => {
    if (start === end) {
      return start >= error.replaceStart && start <= error.replaceEnd;
    }
    return start < error.replaceEnd && end > error.replaceStart;
  });
}

export function templateText(
  template: string,
  values: Readonly<Record<string, string>>,
): string {
  let out = template;
  for (const [key, value] of Object.entries(values)) {
    out = out.split(`{{${key}}}`).join(value);
  }
  return out;
}

/**
 * Shared wavy-underline segmentation for the filter editor mirror. Overlapping
 * spans from later errors are skipped so segments remain non-overlapping.
 */
export function buildFilterErrorSegments(
  inputText: string,
  errors: readonly FilterError[],
  showErrors: boolean,
): readonly FilterErrorSegment[] {
  if (!showErrors || errors.length === 0) {
    return inputText === ""
      ? []
      : [{ key: "plain", text: inputText, error: false }];
  }
  const spans = errors
    .map((error) => ({
      start: Math.max(0, Math.min(error.start, inputText.length)),
      end: Math.max(0, Math.min(error.end, inputText.length)),
    }))
    .filter((span) => span.end > span.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const segments: FilterErrorSegment[] = [];
  let cursor = 0;
  let index = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    if (span.start > cursor) {
      segments.push({
        key: `text-${String(index)}`,
        text: inputText.slice(cursor, span.start),
        error: false,
      });
      index++;
    }
    segments.push({
      key: `error-${String(index)}`,
      text: inputText.slice(span.start, span.end),
      error: true,
    });
    index++;
    cursor = span.end;
  }
  if (cursor < inputText.length) {
    segments.push({
      key: `text-${String(index)}`,
      text: inputText.slice(cursor),
      error: false,
    });
  }
  return segments;
}

/**
 * One concise red line per error: the localized Did-you-mean suggestion when
 * available, otherwise the specific error copy. The retired generic
 * "Invalid value" code renders only its wavy underline (returns null) so no
 * generic invalid-value box/copy ever appears for filter errors.
 */
export function formatFilterErrorText(
  error: FilterError,
  t: (key: FilterError["i18nKey"]) => string,
  formatDidYouMean: (suggestion: string) => string,
): string | null {
  if (error.suggestion !== null) return formatDidYouMean(error.suggestion);
  if (error.code === "INVALID_VALUE") return null;
  return t(error.i18nKey);
}
