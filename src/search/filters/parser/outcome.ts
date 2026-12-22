import { FIELD_BY_ID } from "../fields";
import { makeError, tokenValueSpan, type ErrorMarkSpan } from "../errors";
import { splitValueAlternatives, stripQuotes } from "../numeric";
import {
  canonicalBooleanValue,
  crossFieldSuggestion,
  isUnknownValue,
} from "../values";
import { stripWrappingQuotes } from "./tokenizer";
import type {
  AppliedCondition,
  BooleanFilterValue,
  FieldConstraint,
  FilterError,
  FilterErrorCode,
  FilterFieldId,
  FilterLanguage,
  NormalizedCondition,
  SourceSpan,
} from "../types";

/**
 * Builds an error whose wavy underline covers only `mark` (defaults to the
 * whole token) while `suggestion` still replaces the whole token span.
 */
export function tokenError(
  code: FilterErrorCode,
  source: SourceSpan,
  suggestion: string | null,
  field?: FilterFieldId,
  mark?: ErrorMarkSpan,
): FilterError {
  const span = mark ?? { start: source.start, end: source.end };
  return makeError(
    code,
    source.raw,
    span.start,
    span.end,
    suggestion,
    field,
    source.start,
    source.end,
  );
}

/** Marks the offending date component inside the (already trimmed) value. */
export function dateErrorMark(
  source: SourceSpan,
  trimmed: string,
  part: string | null,
): ErrorMarkSpan {
  const valueStart = source.end - trimmed.length;
  if (part !== null && part !== "") {
    const index = trimmed.indexOf(part);
    if (index >= 0) {
      return {
        start: valueStart + index,
        end: valueStart + index + part.length,
      };
    }
  }
  return { start: valueStart, end: source.end };
}

export interface TokenParseOutcome {
  readonly conditions: readonly AppliedCondition[];
  readonly errors: readonly FilterError[];
  /** Field that can absorb a following chained comparator token. */
  readonly chainedField: FilterFieldId | null;
}

export function emptyOutcome(): TokenParseOutcome {
  return { conditions: [], errors: [], chainedField: null };
}

export function makeCondition(
  field: FilterFieldId,
  constraint: FieldConstraint,
  negated: boolean,
  canonicalValue: string,
  source: SourceSpan,
): NormalizedCondition {
  const def = FIELD_BY_ID[field];
  const canonical = `${negated ? "-" : ""}${field}:${canonicalValue}`;
  return {
    type: "field",
    field,
    kind: def.kind,
    constraint,
    negated,
    canonical,
    source,
  };
}

export function parseBooleanList(
  rawValue: string,
  language: FilterLanguage,
): { values: BooleanFilterValue[]; canonical: string } | null {
  const alternatives = splitValueAlternatives(rawValue);
  if (alternatives.length === 0 || alternatives.some((a) => a === ""))
    return null;
  const values: BooleanFilterValue[] = [];
  for (const alt of alternatives) {
    const parsed = canonicalBooleanValue(
      stripQuotes(alt).toLowerCase(),
      language,
    );
    if (parsed === null) return null;
    if (!values.includes(parsed)) values.push(parsed);
  }
  return { values, canonical: values.join("|") };
}

export function parsedPlausible(value: string): boolean {
  return /^[a-z0-9_-]+$/i.test(value);
}

export function isSingleUnknownToken(
  valueRaw: string,
  language: FilterLanguage,
): boolean {
  const stripped = stripWrappingQuotes(valueRaw);
  if (stripped.quoted) return false;
  return isUnknownValue(stripped.text, language);
}

export function invalidValueOutcome(
  field: FilterFieldId,
  rawValue: string,
  source: SourceSpan,
  language: FilterLanguage,
  suggestionOverride?: string | null,
): TokenParseOutcome {
  const firstAlt = splitValueAlternatives(rawValue)[0] ?? rawValue;
  const suggestion =
    suggestionOverride !== undefined
      ? suggestionOverride
      : crossFieldSuggestion(field, stripQuotes(firstAlt), language);
  return {
    conditions: [],
    errors: [
      tokenError(
        "INVALID_VALUE",
        source,
        suggestion,
        field,
        tokenValueSpan(source.raw, source.start),
      ),
    ],
    chainedField: null,
  };
}
