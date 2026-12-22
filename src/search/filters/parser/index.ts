import { normalizeText } from "../../../utils/normalizeText";
import {
  FIELD_BY_ID,
  lookupFieldAlias,
  lookupOperatorAlias,
  isDateField,
} from "../fields";
import { boxesForDateComparison, parseSingleFullDate } from "../dates";
import { consolidateConditions } from "../consolidate";
import { tokenPrefixSpan, tokenValueSpan, type ErrorMarkSpan } from "../errors";
import { parseNumericConstraint, parseRecentAgeConstraint } from "../numeric";
import { quoteCanonicalValue } from "../values";
import {
  diacriticAliasBase,
  didYouMeanAlias,
  nearestFieldAlias,
} from "./aliases";
import {
  looksLikeDateText,
  parseDateValueInternal,
  parseRecentDateValue,
} from "./dates";
import { parseFieldValue } from "./fieldValues";
import {
  dateErrorMark,
  emptyOutcome,
  makeCondition,
  tokenError,
  type TokenParseOutcome,
} from "./outcome";
import {
  endsWithWhitespace,
  escapeQuoted,
  mergeUnitTokens,
  splitFieldValue,
  splitLeadingNegation,
  stripWrappingQuotes,
  tokenizeFilterInput,
} from "./tokenizer";
import type {
  AppliedCondition,
  ContainCondition,
  FieldConstraint,
  FilterError,
  FilterFieldId,
  FilterLanguage,
  MissingCondition,
  ParsedFilter,
  ParseOptions,
  RawToken,
  SourceSpan,
} from "../types";

function parseAfterBefore(
  operator: "after" | "before",
  valueRaw: string,
  tokenNegated: boolean,
  source: SourceSpan,
  aliasUsed: string,
  language: FilterLanguage,
): TokenParseOutcome {
  const trimmed = valueRaw.trim();
  if (trimmed === "") {
    return {
      conditions: [],
      errors: [tokenError("MISSING_VALUE", source, null)],
      chainedField: null,
    };
  }
  const valueMark = tokenValueSpan(source.raw, source.start);
  let targetField: FilterFieldId = "modified";
  let dateText = trimmed;
  const colon = trimmed.indexOf(":");
  if (colon > 0) {
    const fieldPrefix = trimmed.slice(0, colon);
    const looked = lookupFieldAlias(fieldPrefix, language);
    if (looked === null || !isDateField(looked)) {
      const nearest = didYouMeanAlias(fieldPrefix, language);
      const suggestion =
        nearest !== null && isDateFieldSafe(nearest, language)
          ? `${aliasUsed}:${nearest}:${trimmed.slice(colon + 1)}`
          : null;
      const valueStart = source.end - trimmed.length;
      return {
        conditions: [],
        errors: [
          tokenError("INVALID_VALUE", source, suggestion, undefined, {
            start: valueStart,
            end: valueStart + colon,
          }),
        ],
        chainedField: null,
      };
    }
    targetField = looked;
    dateText = trimmed.slice(colon + 1).trim();
  }
  const stripped = stripWrappingQuotes(dateText).text;
  const parsed = parseSingleFullDate(stripped);
  if (!parsed.ok) {
    let suggestion: string | null = null;
    if (parsed.suggestion !== null) {
      const suggestionDate = parseSingleFullDate(parsed.suggestion);
      if (suggestionDate.ok) {
        suggestion =
          targetField === "modified"
            ? `${aliasUsed}:${suggestionDate.iso}`
            : `${aliasUsed}:${targetField}:${suggestionDate.iso}`;
      }
    }
    return {
      conditions: [],
      errors: [
        tokenError(
          parsed.code,
          source,
          suggestion,
          undefined,
          dateErrorMark(source, trimmed, parsed.part),
        ),
      ],
      chainedField: null,
    };
  }
  const op = operator === "after" ? ">=" : "<=";
  const boxesResult = boxesForDateComparison(op, parsed.iso);
  if (!boxesResult.ok) {
    return {
      conditions: [],
      errors: [tokenError("INVALID_DATE", source, null, undefined, valueMark)],
      chainedField: null,
    };
  }
  const constraint: FieldConstraint = {
    type: "date",
    boxes: boxesResult.boxes,
  };
  const canonicalValue = `${op}${parsed.iso}`;
  return {
    conditions: [
      makeCondition(
        targetField,
        constraint,
        tokenNegated,
        canonicalValue,
        source,
      ),
    ],
    errors: [],
    chainedField: targetField,
  };
}

function isDateFieldSafe(alias: string, language: FilterLanguage): boolean {
  const field = lookupFieldAlias(alias, language);
  return field !== null && isDateField(field);
}

function parseConditionToken(
  token: RawToken,
  negated: boolean,
  body: string,
  language: FilterLanguage,
): TokenParseOutcome {
  const split = splitFieldValue(body);
  if (split === null) {
    return parseFreeTextToken(token, body, language);
  }
  const { prefix, value } = split;
  const source: SourceSpan = {
    raw: token.raw,
    start: token.start,
    end: token.end,
  };
  const lower = prefix.toLowerCase();
  const field = lookupFieldAlias(lower, language);
  const operator = lookupOperatorAlias(lower, language);

  const prefixMark = tokenPrefixSpan(token.raw, token.start);
  if (field === null && operator === null) {
    const diacriticBase = diacriticAliasBase(prefix, language);
    if (diacriticBase !== null) {
      const corrected = `${diacriticBase}:${value}`;
      return {
        conditions: [],
        errors: [
          tokenError(
            "DIACRITICS_NOT_ALLOWED",
            source,
            negated ? `-${corrected}` : corrected,
            undefined,
            prefixMark,
          ),
        ],
        chainedField: null,
      };
    }
    const nearest = didYouMeanAlias(prefix, language);
    const suggestion =
      nearest === null ? null : `${negated ? "-" : ""}${nearest}:${value}`;
    return {
      conditions: [],
      errors: [
        tokenError("UNKNOWN_FIELD", source, suggestion, undefined, prefixMark),
      ],
      chainedField: null,
    };
  }

  if (operator !== null) {
    if (operator === "contain" || operator === "notContain") {
      const parsedValue = stripWrappingQuotes(value);
      if (parsedValue.text === "") {
        return {
          conditions: [],
          errors: [tokenError("MISSING_VALUE", source, null)],
          chainedField: null,
        };
      }
      const text = normalizeText(parsedValue.text);
      if (text === "") {
        return {
          conditions: [],
          errors: [
            tokenError(
              "INVALID_VALUE",
              source,
              null,
              undefined,
              tokenValueSpan(token.raw, token.start),
            ),
          ],
          chainedField: null,
        };
      }
      const isNegated = (operator === "notContain") !== negated;
      const canonical = `${isNegated ? "-contain" : "contain"}:${quoteCanonicalValue(text)}`;
      const condition: ContainCondition = {
        type: "contain",
        text,
        negated: isNegated,
        canonical,
        source,
      };
      return { conditions: [condition], errors: [], chainedField: null };
    }
    if (operator === "missing") {
      const targetText = stripWrappingQuotes(value).text.trim();
      if (targetText === "") {
        return {
          conditions: [],
          errors: [tokenError("MISSING_VALUE", source, null)],
          chainedField: null,
        };
      }
      const target = lookupFieldAlias(targetText, language);
      if (target === null) {
        const nearest =
          diacriticAliasBase(targetText, language) ??
          nearestFieldAlias(targetText, language);
        const suggestion =
          nearest === null ? null : `${negated ? "-" : ""}missing:${nearest}`;
        const valueStart = source.end - value.length;
        const targetIndex = value.indexOf(targetText);
        const targetMark: ErrorMarkSpan = {
          start:
            targetIndex >= 0
              ? valueStart + targetIndex
              : source.end - targetText.length,
          end:
            targetIndex >= 0
              ? valueStart + targetIndex + targetText.length
              : source.end,
        };
        return {
          conditions: [],
          errors: [
            tokenError(
              targetText.includes(":") || targetText.includes("|")
                ? "INVALID_VALUE"
                : "UNKNOWN_FIELD",
              source,
              suggestion,
              undefined,
              targetMark,
            ),
          ],
          chainedField: null,
        };
      }
      const canonical = `${negated ? "-" : ""}missing:${target}`;
      const condition: MissingCondition = {
        type: "missing",
        field: target,
        negated,
        canonical,
        source,
      };
      return { conditions: [condition], errors: [], chainedField: null };
    }
    const opName = operator === "after" ? "after" : "before";
    return parseAfterBefore(opName, value, negated, source, lower, language);
  }

  if (field !== null) {
    return parseFieldValue(field, value, negated, source, lower, language);
  }
  return emptyOutcome();
}

function parseFreeTextToken(
  token: RawToken,
  body: string,
  language: FilterLanguage,
): TokenParseOutcome {
  void language;
  const stripped = stripWrappingQuotes(body);
  const normalized = normalizeText(stripped.text);
  if (normalized === "") {
    return {
      conditions: [],
      errors: [
        tokenError(
          "INVALID_VALUE",
          {
            raw: token.raw,
            start: token.start,
            end: token.end,
          },
          null,
        ),
      ],
      chainedField: null,
    };
  }
  const source: SourceSpan = {
    raw: token.raw,
    start: token.start,
    end: token.end,
  };
  const needsQuotes = /[\s|,":-]/.test(normalized);
  const canonical = needsQuotes ? `"${escapeQuoted(normalized)}"` : normalized;
  return {
    conditions: [
      {
        type: "text",
        text: normalized,
        quoted: stripped.quoted,
        canonical,
        source,
      },
    ],
    errors: [],
    chainedField: null,
  };
}

function parseChainedToken(
  token: RawToken,
  negated: boolean,
  body: string,
  field: FilterFieldId,
  language: FilterLanguage,
): TokenParseOutcome {
  const source: SourceSpan = {
    raw: token.raw,
    start: token.start,
    end: token.end,
  };
  const def = FIELD_BY_ID[field];
  if (def.kind === "date") {
    return parseDateValueInternal(
      field,
      body,
      negated,
      source,
      field,
      language,
    );
  }
  if (def.kind === "recent") {
    if (looksLikeDateText(body)) {
      return parseRecentDateValue(
        field,
        body,
        negated,
        source,
        field,
        language,
      );
    }
    const parsed = parseRecentAgeConstraint(body);
    if (!parsed.ok) {
      return {
        conditions: [],
        errors: [tokenError(parsed.code, source, parsed.suggestion, field)],
        chainedField: null,
      };
    }
    return {
      conditions: [
        makeCondition(
          field,
          { type: "recentAge", intervals: parsed.intervals },
          negated,
          parsed.canonicalValue,
          source,
        ),
      ],
      errors: [],
      chainedField: field,
    };
  }
  if (def.kind === "number" || def.kind === "duration") {
    const parsed = parseNumericConstraint(field, body);
    if (!parsed.ok) {
      return {
        conditions: [],
        errors: [tokenError(parsed.code, source, parsed.suggestion, field)],
        chainedField: null,
      };
    }
    return {
      conditions: [
        makeCondition(
          field,
          { type: "numeric", intervals: parsed.intervals },
          negated,
          parsed.canonicalValue,
          source,
        ),
      ],
      errors: [],
      chainedField: field,
    };
  }
  return {
    conditions: [],
    errors: [tokenError("INVALID_VALUE", source, null, field)],
    chainedField: null,
  };
}

function isChainToken(body: string): boolean {
  return /^(<=|>=|!=|=|<|>)/.test(body);
}

/** True for tokens that start/continue a filter condition (never plain text). */
export function isFilterConditionToken(token: RawToken): boolean {
  if (token.quoted || token.raw.startsWith('"')) return false;
  const { body } = splitLeadingNegation(token.raw);
  if (isChainToken(body)) return true;
  return splitFieldValue(body) !== null;
}

/**
 * Counts condition tokens (field/operator/chained comparator) in an input.
 * Used to block starting a NEW field while an unresolved error exists without
 * blocking free text or edits to the existing token.
 */
export function countFilterConditionTokens(input: string): number {
  return tokenizeFilterInput(input).filter(isFilterConditionToken).length;
}

export function parseTokens(
  input: string,
  tokens: readonly RawToken[],
  language: FilterLanguage,
): { conditions: AppliedCondition[]; errors: FilterError[] } {
  void input;
  const conditions: AppliedCondition[] = [];
  const errors: FilterError[] = [];
  let chainedField: FilterFieldId | null = null;

  for (const token of tokens) {
    const split = splitLeadingNegation(token.raw);
    const { negated, body } = split;

    if (isChainToken(body) && !body.startsWith('"')) {
      if (chainedField === null) {
        errors.push(
          tokenError(
            "MISSING_FIELD",
            {
              raw: token.raw,
              start: token.start,
              end: token.end,
            },
            null,
          ),
        );
        continue;
      }
      const outcome = parseChainedToken(
        token,
        negated,
        body,
        chainedField,
        language,
      );
      conditions.push(...outcome.conditions);
      errors.push(...outcome.errors);
      chainedField = outcome.chainedField;
      continue;
    }

    // Free-text quoted token never enters condition parsing.
    if (token.raw.startsWith('"')) {
      const outcome = parseFreeTextToken(token, token.raw, language);
      conditions.push(...outcome.conditions);
      errors.push(...outcome.errors);
      chainedField = null;
      continue;
    }

    const hasColon = body.indexOf(":") > 0;
    if (!hasColon) {
      const outcome = parseFreeTextToken(token, token.raw, language);
      conditions.push(...outcome.conditions);
      errors.push(...outcome.errors);
      chainedField = null;
      continue;
    }

    const outcome = parseConditionToken(token, negated, body, language);
    conditions.push(...outcome.conditions);
    errors.push(...outcome.errors);
    chainedField = outcome.chainedField;
  }

  // Unclosed quote check.
  for (const token of tokens) {
    const quotes = (token.raw.match(/(?<!\\)"/g) ?? []).length;
    if (quotes % 2 === 1) {
      errors.push(
        tokenError(
          "UNSUPPORTED_SYNTAX",
          {
            raw: token.raw,
            start: token.start,
            end: token.end,
          },
          null,
        ),
      );
    }
  }
  return { conditions, errors };
}

export function parseFilter(
  input: string,
  options: ParseOptions,
): ParsedFilter {
  const language = options.language;
  const tokens = mergeUnitTokens(input, tokenizeFilterInput(input), language);
  const parsed = parseTokens(input, tokens, language);
  const consolidated = consolidateConditions(parsed.conditions, parsed.errors);
  const last = tokens[tokens.length - 1];
  const incompleteToken =
    last !== undefined && !endsWithWhitespace(input) ? last : null;
  return {
    input,
    language,
    conditions: consolidated.conditions,
    errors: consolidated.errors,
    incompleteToken,
  };
}

export {
  endsWithWhitespace,
  mergeUnitTokens,
  tokenizeFilterInput,
} from "./tokenizer";
