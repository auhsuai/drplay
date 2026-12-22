import { normalizeText } from "../../utils/normalizeText";
import {
  FIELD_BY_ID,
  FIELD_DEFS,
  FILTER_OPERATORS,
  preferredAlias,
  lookupFieldAlias,
  lookupOperatorAlias,
} from "./fields";
import {
  canonicalBooleanValue,
  canonicalQualityValue,
  canonicalResolutionValue,
  canonicalScopeValue,
  canonicalSourceValue,
  canonicalTypeValue,
  knownValueCandidates,
  parseResolutionValue,
} from "./values";
import { didYouMean, maxEditDistance } from "./didyoumean";
import { replaceSpan } from "./chips";
import { tokenizeFilterInput } from "./parser";
import type {
  AvailableValue,
  FilterFieldId,
  FilterLanguage,
  FilterSuggestion,
  SuggestionOptions,
  SuggestionResult,
} from "./types";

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

const SUGGESTION_KEYS = {
  field: "filters.suggestions.field",
  operator: "filters.suggestions.operator",
  value: "filters.suggestions.value",
  correction: "filters.suggestions.correction",
} as const;

const OPERATOR_ORDER = [
  "contain",
  "notContain",
  "missing",
  "after",
  "before",
] as const;

const NUMERIC_OPERATORS = [">=", ">", "<=", "<", "=", "!="] as const;
const DATE_OPERATORS = [">=", ">", "<=", "<", "="] as const;

function preferredOperatorAlias(
  operator: (typeof OPERATOR_ORDER)[number],
  language: FilterLanguage,
): string {
  return preferredAlias(FILTER_OPERATORS[operator], language);
}

interface PrefixEntry {
  readonly alias: string;
  readonly colonText: string;
  readonly kind: "field" | "operator";
  readonly order: number;
}

function prefixEntries(language: FilterLanguage): PrefixEntry[] {
  const entries: PrefixEntry[] = [];
  let order = 0;
  for (const def of FIELD_DEFS) {
    const alias = preferredAlias(def.aliases, language);
    entries.push({
      alias,
      colonText: `${alias}:`,
      kind: "field",
      order: order++,
    });
  }
  for (const op of OPERATOR_ORDER) {
    const alias = preferredOperatorAlias(op, language);
    entries.push({
      alias,
      colonText: `${alias}:`,
      kind: "operator",
      order: order++,
    });
  }
  return entries;
}

function fieldSuggestionsForPrefix(
  prefixRaw: string,
  language: FilterLanguage,
  replaceStart: number,
  replaceEnd: number,
): SuggestionResult {
  const prefix = prefixRaw.toLowerCase();
  const entries = prefixEntries(language);
  const prefixMatches = entries.filter((e) =>
    prefix === "" ? false : e.alias.startsWith(prefix),
  );
  prefixMatches.sort((a, b) => {
    const aExact = a.alias === prefix ? 0 : 1;
    const bExact = b.alias === prefix ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;
    return a.order - b.order;
  });
  const suggestions: FilterSuggestion[] = [];
  const seen = new Set<string>();
  for (const match of prefixMatches) {
    if (seen.has(match.colonText)) continue;
    seen.add(match.colonText);
    suggestions.push({
      kind: match.kind,
      text: match.colonText,
      label: match.alias,
      i18nKey:
        match.kind === "field"
          ? SUGGESTION_KEYS.field
          : SUGGESTION_KEYS.operator,
      order: match.order,
    });
  }
  if (prefix !== "") {
    const corrections = didYouMean(
      prefix,
      entries.map((e) => ({
        value: e,
        label: e.alias,
        order: e.order,
      })),
      maxEditDistance(prefix.length),
    );
    for (const correction of corrections) {
      if (seen.has(correction.value.colonText)) continue;
      seen.add(correction.value.colonText);
      suggestions.push({
        kind: "correction",
        text: correction.value.colonText,
        label: correction.value.alias,
        i18nKey: SUGGESTION_KEYS.correction,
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

function canonicalAvailableValue(
  field: FilterFieldId,
  raw: string,
  language: FilterLanguage,
): string | null {
  switch (field) {
    case "type":
      return canonicalTypeValue(raw, language);
    case "source":
      return canonicalSourceValue(raw, language);
    case "scope":
      return canonicalScopeValue(raw, language);
    case "quality":
      return canonicalQualityValue(raw, language);
    case "resolution": {
      const spec = parseResolutionValue(raw);
      return spec === null ? null : canonicalResolutionValue(spec);
    }
    case "watched":
    case "cover":
    case "lyrics":
    case "subtitle":
    case "duplicate":
      return canonicalBooleanValue(raw, language);
    default:
      return raw.trim() === "" ? null : raw.trim();
  }
}

interface ValueEntry {
  readonly value: string;
  readonly label: string;
  readonly count?: number | undefined;
  readonly order: number;
}

function valueCandidates(
  field: FilterFieldId,
  language: FilterLanguage,
  available: readonly AvailableValue[] | undefined,
): ValueEntry[] {
  const def = FIELD_BY_ID[field];
  const map = new Map<string, ValueEntry>();
  let order = 0;
  const isValueField =
    def.kind === "enum" ||
    def.kind === "extension" ||
    def.kind === "boolean" ||
    def.kind === "capability" ||
    def.kind === "resolution" ||
    def.kind === "text";
  if (!isValueField) return [];
  if (def.kind !== "text") {
    for (const candidate of knownValueCandidates(field, language)) {
      const key = candidate.value.toLowerCase();
      if (map.has(key)) continue;
      map.set(key, {
        value: candidate.value,
        label: candidate.label,
        order: order++,
      });
    }
  }
  if (available !== undefined) {
    for (const item of available) {
      const canonical = canonicalAvailableValue(field, item.value, language);
      if (canonical === null) continue;
      const key = canonical.toLowerCase();
      const existing = map.get(key);
      if (existing !== undefined) {
        const merged: ValueEntry = {
          value: existing.value,
          label: item.label ?? existing.label,
          order: existing.order,
          ...(item.count !== undefined
            ? { count: item.count }
            : existing.count !== undefined
              ? { count: existing.count }
              : {}),
        };
        map.set(key, merged);
      } else {
        map.set(key, {
          value: canonical,
          label: item.label ?? canonical,
          order: order++,
          ...(item.count !== undefined ? { count: item.count } : {}),
        });
      }
    }
  }
  return [...map.values()];
}

function operatorSuggestions(
  field: FilterFieldId,
  partial: string,
  valueSegmentStart: number,
  replaceEnd: number,
): SuggestionResult {
  const def = FIELD_BY_ID[field];
  const operators: readonly string[] =
    def.kind === "date" ? DATE_OPERATORS : NUMERIC_OPERATORS;
  const upper = partial.trim();
  const matches = operators.filter((op) => op.startsWith(upper));
  const suggestions: FilterSuggestion[] = matches.map((op, order) => ({
    kind: "operator",
    text: op,
    label: op,
    i18nKey: SUGGESTION_KEYS.operator,
    order,
  }));
  return {
    suggestions,
    replaceStart: valueSegmentStart,
    replaceEnd,
    cursorPosAfter: valueSegmentStart + (suggestions[0]?.text.length ?? 0),
  };
}

function emptyResult(
  replaceStart: number,
  replaceEnd: number,
): SuggestionResult {
  return {
    suggestions: [],
    replaceStart,
    replaceEnd,
    cursorPosAfter: replaceStart,
  };
}

function normalizePrefixForValue(raw: string): string {
  return normalizeText(raw.trim());
}

function suggestionsForFieldValue(
  field: FilterFieldId,
  partial: string,
  language: FilterLanguage,
  availableValues: SuggestionOptions["availableValues"],
  segmentStart: number,
  replaceEnd: number,
): SuggestionResult {
  const def = FIELD_BY_ID[field];
  if (partial.startsWith('"')) return emptyResult(segmentStart, replaceEnd);
  if (
    def.kind === "number" ||
    def.kind === "duration" ||
    def.kind === "date" ||
    def.kind === "recent"
  ) {
    return operatorSuggestions(field, partial, segmentStart, replaceEnd);
  }
  {
    const candidates = valueCandidates(
      field,
      language,
      availableValues?.[field],
    );
    const normPartial = normalizePrefixForValue(partial);
    const exactRaw = partial.trim().toLowerCase();
    const matched = candidates.filter((candidate) =>
      normalizePrefixForValue(candidate.value).startsWith(normPartial),
    );
    matched.sort((a, b) => {
      const aExact = a.value.toLowerCase() === exactRaw ? 0 : 1;
      const bExact = b.value.toLowerCase() === exactRaw ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      const aHasCount = a.count !== undefined ? 0 : 1;
      const bHasCount = b.count !== undefined ? 0 : 1;
      if (aHasCount !== bHasCount) return aHasCount - bHasCount;
      if ((a.count ?? 0) !== (b.count ?? 0))
        return (b.count ?? 0) - (a.count ?? 0);
      if (a.count !== undefined || b.count !== undefined) {
        return a.label.localeCompare(b.label);
      }
      return a.order - b.order;
    });
    const suggestions: FilterSuggestion[] = matched.map((candidate, index) => ({
      kind: "value",
      text: candidate.value,
      label: candidate.label,
      i18nKey: SUGGESTION_KEYS.value,
      order: index,
      ...(candidate.count !== undefined ? { count: candidate.count } : {}),
    }));
    if (suggestions.length === 0 && partial.trim() !== "") {
      const corrections = didYouMean(
        partial.trim(),
        candidates.map((candidate) => ({
          value: candidate.value,
          label: candidate.value,
          order: candidate.order,
        })),
        maxEditDistance(partial.trim().length),
      );
      for (const correction of corrections) {
        suggestions.push({
          kind: "correction",
          text: correction.value,
          label: correction.value,
          i18nKey: SUGGESTION_KEYS.correction,
          order: correction.order,
        });
      }
    }
    return {
      suggestions,
      replaceStart: segmentStart,
      replaceEnd,
      cursorPosAfter: segmentStart + (suggestions[0]?.text.length ?? 0),
    };
  }
  return emptyResult(segmentStart, replaceEnd);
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

export function getSuggestions(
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
    const entries = prefixEntries(language);
    const corrections = didYouMean(
      prefixLower,
      entries.map((e) => ({ value: e, label: e.alias, order: e.order })),
      maxEditDistance(prefixLower.length),
    );
    const suggestions: FilterSuggestion[] = corrections.map((correction) => ({
      kind: "correction",
      text: correction.value.colonText,
      label: correction.value.alias,
      i18nKey: SUGGESTION_KEYS.correction,
      order: correction.value.order,
    }));
    return {
      suggestions,
      replaceStart: fieldStart,
      replaceEnd: colonGlobal + 1,
      cursorPosAfter: fieldStart + (suggestions[0]?.text.length ?? 0),
    };
  }

  if (operator === "missing") {
    const valuePartial = input.slice(valueStart, Math.min(cursor, token.end));
    const entries = FIELD_DEFS.map((def, order) => ({
      alias: preferredAlias(def.aliases, language),
      order,
    }));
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
      suggestions.push({
        kind: "value",
        text: entry.alias,
        label: entry.alias,
        i18nKey: SUGGESTION_KEYS.value,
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
        suggestions.push({
          kind: "correction",
          text: correction.label,
          label: correction.label,
          i18nKey: SUGGESTION_KEYS.correction,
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
