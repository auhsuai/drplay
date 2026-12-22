import { didYouMean, maxEditDistance } from "../didyoumean";
import { FIELD_DEFS, FILTER_OPERATORS, preferredAlias } from "../fields";
import type {
  FilterLanguage,
  FilterSuggestion,
  SuggestionResult,
} from "../types";
import { SUGGESTION_KEYS } from "./constants";
import { correctionHighlight, matchHighlight } from "./highlights";

const OPERATOR_ORDER = [
  "contain",
  "notContain",
  "missing",
  "after",
  "before",
] as const;

function preferredOperatorAlias(
  operator: (typeof OPERATOR_ORDER)[number],
  language: FilterLanguage,
): string {
  return preferredAlias(FILTER_OPERATORS[operator], language);
}

interface PrefixEntry {
  readonly alias: string;
  readonly aliasLower: string;
  readonly colonText: string;
  readonly kind: "field" | "operator";
  readonly order: number;
}

const prefixEntryCache = new Map<FilterLanguage, readonly PrefixEntry[]>();

function prefixEntries(language: FilterLanguage): readonly PrefixEntry[] {
  const cached = prefixEntryCache.get(language);
  if (cached !== undefined) return cached;
  const entries: PrefixEntry[] = [];
  let order = 0;
  for (const def of FIELD_DEFS) {
    const alias = preferredAlias(def.aliases, language);
    entries.push({
      alias,
      aliasLower: alias.toLowerCase(),
      colonText: `${alias}:`,
      kind: "field",
      order: order++,
    });
  }
  for (const op of OPERATOR_ORDER) {
    const alias = preferredOperatorAlias(op, language);
    entries.push({
      alias,
      aliasLower: alias.toLowerCase(),
      colonText: `${alias}:`,
      kind: "operator",
      order: order++,
    });
  }
  prefixEntryCache.set(language, entries);
  return entries;
}

export function fieldSuggestionsForPrefix(
  prefixRaw: string,
  language: FilterLanguage,
  replaceStart: number,
  replaceEnd: number,
): SuggestionResult {
  const prefix = prefixRaw.toLowerCase();
  const entries = prefixEntries(language);
  const prefixMatches = entries.filter((e) =>
    prefix === "" ? false : e.aliasLower.startsWith(prefix),
  );
  prefixMatches.sort((a, b) => {
    const aExact = a.aliasLower === prefix ? 0 : 1;
    const bExact = b.aliasLower === prefix ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;
    return a.order - b.order;
  });
  const suggestions: FilterSuggestion[] = [];
  const seen = new Set<string>();
  for (const match of prefixMatches) {
    if (seen.has(match.colonText)) continue;
    seen.add(match.colonText);
    const highlight = matchHighlight(
      match.colonText,
      0,
      Math.min(prefix.length, match.colonText.length),
    );
    suggestions.push({
      kind: match.kind,
      text: match.colonText,
      label: match.alias,
      i18nKey:
        match.kind === "field"
          ? SUGGESTION_KEYS.field
          : SUGGESTION_KEYS.operator,
      ...(highlight !== undefined ? { highlight } : {}),
      order: match.order,
    });
  }
  if (prefix !== "") {
    const corrections = didYouMean(
      prefix,
      entries.map((e) => ({
        value: e,
        label: e.aliasLower,
        order: e.order,
      })),
      maxEditDistance(prefix.length),
    );
    for (const correction of corrections) {
      if (seen.has(correction.value.colonText)) continue;
      seen.add(correction.value.colonText);
      const highlight = correctionHighlight(
        prefix,
        correction.value.aliasLower,
      );
      suggestions.push({
        kind: "correction",
        text: correction.value.colonText,
        label: correction.value.alias,
        i18nKey: SUGGESTION_KEYS.correction,
        ...(highlight !== undefined ? { highlight } : {}),
        order: correction.value.order,
      });
    }
  }
  return {
    suggestions,
    replaceStart,
    replaceEnd,
    cursorPosAfter: replaceStart + (suggestions[0]?.text.length ?? 0),
  };
}

export function unknownPrefixSuggestions(
  prefixLower: string,
  language: FilterLanguage,
  replaceStart: number,
  replaceEnd: number,
): SuggestionResult {
  const entries = prefixEntries(language);
  const corrections = didYouMean(
    prefixLower,
    entries.map((e) => ({
      value: e,
      label: e.aliasLower,
      order: e.order,
    })),
    maxEditDistance(prefixLower.length),
  );
  const suggestions: FilterSuggestion[] = corrections.map((correction) => {
    const highlight = correctionHighlight(
      prefixLower,
      correction.value.aliasLower,
    );
    return {
      kind: "correction",
      text: correction.value.colonText,
      label: correction.value.alias,
      i18nKey: SUGGESTION_KEYS.correction,
      ...(highlight !== undefined ? { highlight } : {}),
      order: correction.value.order,
    };
  });
  return {
    suggestions,
    replaceStart,
    replaceEnd,
    cursorPosAfter: replaceStart + (suggestions[0]?.text.length ?? 0),
  };
}
