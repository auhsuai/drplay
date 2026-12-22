import { parseFilter } from "./parser";
import { parseFilterChips, replaceSpan, serializeChips } from "./chips";
import type {
  AppliedCondition,
  FilterChip,
  FilterError,
  FilterLanguage,
  ParseOptions,
  SourceSpan,
} from "./types";

export interface EditorQueryState {
  readonly chips: readonly FilterChip[];
  readonly inputText: string;
  readonly errors: readonly FilterError[];
}

export interface ConditionsOnlyInputState {
  readonly conditions: readonly AppliedCondition[];
  readonly conditionsText: string;
  readonly errors: readonly FilterError[];
  /** Plain free-text tokens ignored by conditions-only inputs. */
  readonly ignoredText: string;
}

function isStructuredCondition(condition: AppliedCondition): boolean {
  return condition.type !== "text";
}

/**
 * Parses an input that only accepts structured conditions (Display filter /
 * conditions-only editors). Plain free-text tokens are reported separately and
 * never become conditions; invalid tokens produce parser errors.
 */
export function analyzeConditionsOnlyInput(
  input: string,
  language: FilterLanguage,
): ConditionsOnlyInputState {
  const parsed = parseFilter(input, { language });
  const conditions = parsed.conditions.filter(isStructuredCondition);
  const ignoredText = parsed.conditions
    .filter((condition) => condition.type === "text")
    .map((condition) => condition.canonical)
    .join(" ");
  return {
    conditions,
    conditionsText: conditions
      .map((condition) => condition.canonical)
      .join(" "),
    errors: parsed.errors,
    ignoredText,
  };
}

function removeChipRanges(
  input: string,
  ranges: readonly { readonly start: number; readonly end: number }[],
): string {
  if (ranges.length === 0) return input;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const range of sorted) {
    if (range.start > cursor) out += input.slice(cursor, range.start);
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < input.length) out += input.slice(cursor);
  if (sorted[0]?.start === 0) {
    // Canonical editor queries keep chips as a prefix. Drop only the
    // separators left behind by the removed prefix; trailing spaces belong to
    // the pending free text the user is still typing.
    let firstText = 0;
    while (firstText < out.length && /\s/.test(out[firstText] ?? "")) {
      firstText++;
    }
    return out.slice(firstText);
  }
  return out.replace(/\s+/g, " ").trim();
}

function isStructuredChip(chip: FilterChip): boolean {
  return chip.condition !== null && chip.condition.type !== "text";
}

export function splitEditorQuery(
  query: string,
  language: FilterLanguage,
): EditorQueryState {
  const options: ParseOptions = { language };
  const parsed = parseFilterChips(query, options);
  const chips = parsed.chips.filter(isStructuredChip);
  const ranges = chips
    .map((chip) => chip.condition?.source)
    .filter((source): source is SourceSpan => source !== undefined);
  const inputText = removeChipRanges(query, ranges);
  const errors = parseFilter(inputText, options).errors;
  return { chips, inputText, errors };
}

export function serializeEditorQuery(
  chips: readonly FilterChip[],
  inputText: string,
): string {
  const serialized = serializeChips(chips, inputText);
  if (chips.length > 0 && inputText === "") return `${serialized} `;
  return serialized;
}

export function commitEditorInput(
  chips: readonly FilterChip[],
  inputText: string,
  language: FilterLanguage,
): EditorQueryState {
  const combined = serializeEditorQuery(chips, inputText);
  // A trailing whitespace is the parser's commit boundary. Only use the
  // forced result when it actually promoted at least one new condition.
  const forced = splitEditorQuery(`${combined} `, language);
  if (forced.chips.length > chips.length) return forced;
  return {
    chips,
    inputText,
    errors: parseFilter(inputText, { language }).errors,
  };
}

export interface AppliedErrorSuggestion {
  readonly value: string;
  readonly cursorPos: number;
}

export function applyErrorSuggestion(
  inputText: string,
  error: FilterError,
): AppliedErrorSuggestion | null {
  if (error.suggestion === null) return null;
  // The wavy underline marks only the wrong part; the suggestion replaces the
  // whole token it belongs to.
  const replaceStart = error.replaceStart;
  const replaceEnd = error.replaceEnd;
  const replacement = replaceSpan(
    inputText,
    replaceStart,
    replaceEnd,
    error.suggestion,
  );
  const start = Math.max(0, Math.min(replaceStart, inputText.length));
  const trailingOnly = /^\s*$/.test(inputText.slice(replaceEnd));
  // A fix stays editable: trailing whitespace after a corrected last token
  // would otherwise commit it straight into a chip before the user can type
  // the value part.
  const value = trailingOnly ? replacement.value.trimEnd() : replacement.value;
  const colon = error.suggestion.indexOf(":");
  const offset = colon >= 0 ? colon + 1 : error.suggestion.length;
  const cursorPos = Math.min(
    value.length,
    start + Math.max(0, Math.min(offset, error.suggestion.length)),
  );
  return { value, cursorPos };
}
