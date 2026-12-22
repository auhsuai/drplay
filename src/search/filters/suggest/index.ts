import {
  FIELD_DEFS,
  preferredAlias,
  lookupFieldAlias,
  lookupOperatorAlias,
} from "../fields";
import { didYouMean, maxEditDistance } from "../didyoumean";
import { replaceSpan } from "../chips";
import { tokenizeFilterInput } from "../parser";
import type {
  FilterLanguage,
  FilterSuggestion,
  SuggestionOptions,
  SuggestionResult,
} from "../types";
import { MAX_SUGGESTIONS, SUGGESTION_KEYS } from "./constants";
import {
  fieldSuggestionsForPrefix,
  unknownPrefixSuggestions,
} from "./fieldPrefixSuggestions";
import { correctionHighlight, matchHighlight } from "./highlights";
import { emptyResult, suggestionsForFieldValue } from "./valueSuggestions";

export { MAX_SUGGESTIONS };

export function applySuggestion(
  input: string,
  result: SuggestionResult,
  suggestion: FilterSuggestion,
): { readonly value: string; readonly cursorPos: number } {
  return replaceSpan(
    input,
    result.replaceStart,
    result.replaceEnd,
    suggestion.text,
  );
}

function lastSeparatorIndex(text: string): number {
  let quote: string | null = null;
  let last = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote !== null) {
      if (ch === "\\" && i + 1 < text.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "|" || ch === ",") last = i;
  }
  return last;
}

const missingFieldEntryCache = new Map<
  FilterLanguage,
  readonly { readonly alias: string; readonly order: number }[]
>();

function missingFieldEntries(
  language: FilterLanguage,
): readonly { readonly alias: string; readonly order: number }[] {
  const cached = missingFieldEntryCache.get(language);
  if (cached !== undefined) return cached;
  const entries = FIELD_DEFS.map((def, order) => ({
    alias: preferredAlias(def.aliases, language),
    order,
  }));
  missingFieldEntryCache.set(language, entries);
  return entries;
}

function computeSuggestions(
  input: string,
  cursorPos: number,
  options: SuggestionOptions,
): SuggestionResult {
  const language = options.language;
  const cursor = Math.max(0, Math.min(cursorPos, input.length));
  const tokens = tokenizeFilterInput(input);
  const token = tokens.find((t) => cursor >= t.start && cursor <= t.end);
  if (token === undefined) {
    return emptyResult(cursor, cursor);
  }
  if (token.raw.startsWith('"')) {
    return emptyResult(token.start, token.end);
  }

  const negLength = token.raw.startsWith("-") ? 1 : 0;
  const body = token.raw.slice(negLength);
  const colon = body.indexOf(":");
  if (colon < 0) {
    const typed = input.slice(token.start, cursor);
    if (/\s/.test(typed)) return emptyResult(token.start, token.end);
    return fieldSuggestionsForPrefix(typed, language, token.start, token.end);
  }

  const prefixRaw = body.slice(0, colon);
  const prefixLower = prefixRaw.toLowerCase();
  const fieldStart = token.start + negLength;
  const colonGlobal = fieldStart + colon;
  const valueStart = colonGlobal + 1;
  const field = lookupFieldAlias(prefixLower, language);
  const operator = lookupOperatorAlias(prefixLower, language);

  if (field === null && operator === null) {
    return unknownPrefixSuggestions(
      prefixLower,
      language,
      fieldStart,
      colonGlobal + 1,
    );
  }

  if (operator === "missing") {
    const valuePartial = input.slice(valueStart, Math.min(cursor, token.end));
    const entries = missingFieldEntries(language);
    const partialLower = valuePartial.trim().toLowerCase();
    const seen = new Set<string>();
    const suggestions: FilterSuggestion[] = [];
    const sorted = [...entries].sort((a, b) => {
      const aExact = a.alias === partialLower ? 0 : 1;
      const bExact = b.alias === partialLower ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      return a.order - b.order;
    });
    for (const entry of sorted) {
      if (!entry.alias.startsWith(partialLower)) continue;
      if (seen.has(entry.alias)) continue;
      seen.add(entry.alias);
      const highlight = matchHighlight(entry.alias, 0, partialLower.length);
      suggestions.push({
        kind: "value",
        text: entry.alias,
        label: entry.alias,
        i18nKey: SUGGESTION_KEYS.value,
        ...(highlight !== undefined ? { highlight } : {}),
        order: entry.order,
      });
    }
    if (partialLower !== "") {
      const corrections = didYouMean(
        partialLower,
        entries.map((entry) => ({
          value: entry.alias,
          label: entry.alias,
          order: entry.order,
        })),
        maxEditDistance(partialLower.length),
      );
      for (const correction of corrections) {
        if (seen.has(correction.label)) continue;
        seen.add(correction.label);
        const highlight = correctionHighlight(
          partialLower,
          correction.label.toLowerCase(),
        );
        suggestions.push({
          kind: "correction",
          text: correction.label,
          label: correction.label,
          i18nKey: SUGGESTION_KEYS.correction,
          ...(highlight !== undefined ? { highlight } : {}),
          order: correction.order,
        });
      }
    }
    return {
      suggestions,
      replaceStart: valueStart,
      replaceEnd: token.end,
      cursorPosAfter: valueStart + (suggestions[0]?.text.length ?? 0),
    };
  }

  if (operator !== null) {
    return emptyResult(valueStart, token.end);
  }

  if (field === null) return emptyResult(valueStart, token.end);
  const valueBeforeCursor = input.slice(
    valueStart,
    Math.min(cursor, token.end),
  );
  const sep = lastSeparatorIndex(valueBeforeCursor);
  const segmentStart = valueStart + sep + 1;
  const partial = input.slice(segmentStart, Math.min(cursor, token.end));
  return suggestionsForFieldValue(
    field,
    partial,
    language,
    options.availableValues,
    segmentStart,
    token.end,
  );
}

export function getSuggestions(
  input: string,
  cursorPos: number,
  options: SuggestionOptions,
): SuggestionResult {
  const result = computeSuggestions(input, cursorPos, options);
  if (result.suggestions.length <= MAX_SUGGESTIONS) return result;
  return {
    ...result,
    suggestions: result.suggestions.slice(0, MAX_SUGGESTIONS),
  };
}
