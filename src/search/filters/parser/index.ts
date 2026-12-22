import { consolidateConditions } from "../consolidate";
import { tokenError } from "./outcome";
import {
  isChainToken,
  parseChainedToken,
  parseConditionToken,
  parseFreeTextToken,
} from "./tokens";
import {
  endsWithWhitespace,
  mergeUnitTokens,
  splitFieldValue,
  splitLeadingNegation,
  tokenizeFilterInput,
} from "./tokenizer";
import type {
  AppliedCondition,
  FilterError,
  FilterFieldId,
  FilterLanguage,
  ParsedFilter,
  ParseOptions,
  RawToken,
} from "../types";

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
