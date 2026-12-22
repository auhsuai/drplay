import { didYouMean, maxEditDistance } from "../didyoumean";
import { FIELD_DEFS, preferredAlias } from "../fields";
import type {
  FilterLanguage,
  FilterSuggestion,
  SuggestionResult,
} from "../types";
import { SUGGESTION_KEYS } from "./constants";
import { correctionHighlight, matchHighlight } from "./highlights";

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

export function suggestionsForMissingField(
  valuePartial: string,
  language: FilterLanguage,
  replaceStart: number,
  replaceEnd: number,
): SuggestionResult {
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
    replaceStart,
    replaceEnd,
    cursorPosAfter: replaceStart + (suggestions[0]?.text.length ?? 0),
  };
}
