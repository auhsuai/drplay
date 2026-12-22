import { normalizeText } from "../../../utils/normalizeText";
import {
  FIELD_BY_ID,
  FIELD_DEFS,
  FILTER_OPERATORS,
  preferredAlias,
  lookupFieldAlias,
  lookupOperatorAlias,
} from "../fields";
import {
  canonicalBooleanValue,
  canonicalQualityValue,
  canonicalResolutionValue,
  canonicalScopeValue,
  canonicalSourceValue,
  canonicalTypeValue,
  isUnknownValue,
  knownValueCandidates,
  parseResolutionValue,
  unknownValueLabel,
} from "../values";
import { didYouMean, maxEditDistance } from "../didyoumean";
import { replaceSpan } from "../chips";
import { tokenizeFilterInput } from "../parser";
import type {
  AvailableValue,
  AvailableValuesMap,
  FieldValueKind,
  FilterFieldId,
  FilterLanguage,
  FilterSuggestion,
  SuggestionHighlight,
  SuggestionOptions,
  SuggestionResult,
} from "../types";

/** Short local list: fits on screen without a scrollbar (~8-10 rows). */
export const MAX_SUGGESTIONS = 10;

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

function matchHighlight(
  text: string,
  start: number,
  length: number,
): SuggestionHighlight | undefined {
  if (length <= 0 || text.length === 0) return undefined;
  const safeStart = Math.max(0, Math.min(start, text.length - 1));
  const end = Math.min(text.length, safeStart + length);
  return end > safeStart ? { start: safeStart, end } : undefined;
}

/** Highlight the chars that differ between what was typed and the fix. */
function correctionHighlight(
  typedLower: string,
  targetText: string,
): SuggestionHighlight | undefined {
  const targetLower = targetText.toLowerCase();
  const maxPrefix = Math.min(typedLower.length, targetLower.length);
  let prefix = 0;
  while (prefix < maxPrefix && typedLower[prefix] === targetLower[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < typedLower.length - prefix &&
    suffix < targetLower.length - prefix &&
    typedLower[typedLower.length - 1 - suffix] ===
      targetLower[targetLower.length - 1 - suffix]
  ) {
    suffix++;
  }
  const start = prefix;
  const end = Math.max(start + 1, targetText.length - suffix);
  return (
    matchHighlight(targetText, start, end - start) ??
    matchHighlight(targetText, 0, targetText.length)
  );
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

function canonicalAvailableValue(
  field: FilterFieldId,
  raw: string,
  language: FilterLanguage,
): string | null {
  if (isUnknownValue(raw, language)) return "unknown";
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
  readonly valueLower: string;
  readonly labelLower: string;
  readonly normValue: string;
  readonly normAliases: readonly string[];
  readonly count?: number | undefined;
  readonly order: number;
}

function isValueFieldKind(kind: FieldValueKind): boolean {
  return (
    kind === "enum" ||
    kind === "extension" ||
    kind === "boolean" ||
    kind === "capability" ||
    kind === "resolution" ||
    kind === "text"
  );
}

function prepareValueEntry(
  value: string,
  label: string,
  order: number,
  count?: number,
): ValueEntry {
  const normValue = normalizeText(value);
  const labelNorm = normalizeText(label);
  const normAliases =
    labelNorm !== "" && labelNorm !== normValue
      ? [normValue, labelNorm]
      : [normValue];
  return {
    value,
    label,
    valueLower: value.toLowerCase(),
    labelLower: label.toLowerCase(),
    normValue,
    normAliases,
    order,
    ...(count !== undefined ? { count } : {}),
  };
}

const knownValueEntryCache = new Map<string, readonly ValueEntry[]>();

function knownValueEntries(
  field: FilterFieldId,
  language: FilterLanguage,
): readonly ValueEntry[] {
  const key = `${language}:${field}`;
  const cached = knownValueEntryCache.get(key);
  if (cached !== undefined) return cached;
  const def = FIELD_BY_ID[field];
  const entries: ValueEntry[] = [];
  if (isValueFieldKind(def.kind) && def.kind !== "text") {
    const seen = new Set<string>();
    let order = 0;
    for (const candidate of knownValueCandidates(field, language)) {
      const lower = candidate.value.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      entries.push(
        prepareValueEntry(
          candidate.value,
          candidate.value === "unknown"
            ? unknownValueLabel(language)
            : candidate.label,
          order++,
        ),
      );
    }
  }
  knownValueEntryCache.set(key, entries);
  return entries;
}

const availableValueEntryCache = new WeakMap<
  AvailableValuesMap,
  Map<string, readonly ValueEntry[]>
>();

function valueCandidates(
  field: FilterFieldId,
  language: FilterLanguage,
  availableValues: AvailableValuesMap | undefined,
  available: readonly AvailableValue[] | undefined,
): readonly ValueEntry[] {
  if (!isValueFieldKind(FIELD_BY_ID[field].kind)) return [];
  if (available === undefined || available.length === 0) {
    return knownValueEntries(field, language);
  }
  if (availableValues === undefined) {
    return knownValueEntries(field, language);
  }
  const cacheKey = `${language}:${field}`;
  let perSnapshot = availableValueEntryCache.get(availableValues);
  if (perSnapshot === undefined) {
    perSnapshot = new Map();
    availableValueEntryCache.set(availableValues, perSnapshot);
  }
  const cached = perSnapshot.get(cacheKey);
  if (cached !== undefined) return cached;

  const map = new Map<string, ValueEntry>();
  for (const entry of knownValueEntries(field, language)) {
    map.set(entry.valueLower, entry);
  }
  let order = map.size;
  for (const item of available) {
    const canonical = canonicalAvailableValue(field, item.value, language);
    if (canonical === null) continue;
    const key = canonical.toLowerCase();
    const existing = map.get(key);
    const label =
      canonical === "unknown"
        ? unknownValueLabel(language)
        : (item.label ?? existing?.label ?? canonical);
    if (existing !== undefined) {
      const count = item.count ?? existing.count;
      map.set(
        key,
        prepareValueEntry(existing.value, label, existing.order, count),
      );
    } else {
      map.set(key, prepareValueEntry(canonical, label, order++, item.count));
    }
  }
  const entries = [...map.values()];
  perSnapshot.set(cacheKey, entries);
  return entries;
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
  const suggestions: FilterSuggestion[] = matches.map((op, order) => {
    const highlight = matchHighlight(op, 0, upper.length);
    return {
      kind: "operator",
      text: op,
      label: op,
      i18nKey: SUGGESTION_KEYS.operator,
      ...(highlight !== undefined ? { highlight } : {}),
      order,
    };
  });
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

function unknownNumericSuggestion(
  field: FilterFieldId,
  partial: string,
  language: FilterLanguage,
  availableValues: SuggestionOptions["availableValues"],
  order: number,
): FilterSuggestion[] {
  const entry = availableValues?.[field]?.find(
    (candidate) => candidate.value === "unknown",
  );
  if (entry === undefined || (entry.count ?? 1) <= 0) return [];
  const label = unknownValueLabel(language);
  const rawPartial = partial.trim();
  const exactRaw = rawPartial.toLowerCase();
  let highlight: SuggestionHighlight | undefined;
  if (rawPartial !== "") {
    const normPartial = normalizePrefixForValue(rawPartial);
    const labelNorm = normalizeText(label);
    const valueNorm = normalizeText("unknown");
    if (!labelNorm.includes(normPartial) && !valueNorm.includes(normPartial)) {
      return [];
    }
    const displayLower = label.toLowerCase();
    const exactIndex = displayLower.indexOf(exactRaw);
    const start =
      exactIndex >= 0
        ? exactIndex
        : Math.min(
            Math.max(labelNorm.indexOf(normPartial), 0),
            Math.max(0, label.length - 1),
          );
    highlight = matchHighlight(label, start, rawPartial.length);
  }
  return [
    {
      kind: "value",
      text: "unknown",
      label,
      i18nKey: SUGGESTION_KEYS.value,
      order,
      ...(highlight !== undefined ? { highlight } : {}),
      ...(entry.count !== undefined ? { count: entry.count } : {}),
    },
  ];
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
    const ops = operatorSuggestions(field, partial, segmentStart, replaceEnd);
    const unknown = unknownNumericSuggestion(
      field,
      partial,
      language,
      availableValues,
      ops.suggestions.length,
    );
    const suggestions = [...ops.suggestions, ...unknown];
    return {
      suggestions,
      replaceStart: segmentStart,
      replaceEnd,
      cursorPosAfter: segmentStart + (suggestions[0]?.text.length ?? 0),
    };
  }
  {
    const candidates = valueCandidates(
      field,
      language,
      availableValues,
      availableValues?.[field],
    );
    const rawPartial = partial.trim();
    const normPartial = normalizePrefixForValue(rawPartial);
    const exactRaw = rawPartial.toLowerCase();
    const matched: {
      readonly entry: ValueEntry;
      readonly isPrefix: boolean;
      readonly normIndex: number;
    }[] = [];
    for (const entry of candidates) {
      if (normPartial === "") {
        matched.push({ entry, isPrefix: true, normIndex: 0 });
        continue;
      }
      let isPrefix = false;
      let normIndex = -1;
      for (const alias of entry.normAliases) {
        if (alias.startsWith(normPartial)) {
          isPrefix = true;
          normIndex = 0;
          break;
        }
        const index = alias.indexOf(normPartial);
        if (index >= 0 && (normIndex < 0 || index < normIndex)) {
          normIndex = index;
        }
      }
      if (isPrefix) {
        matched.push({ entry, isPrefix: true, normIndex: 0 });
      } else if (normIndex >= 0) {
        matched.push({ entry, isPrefix: false, normIndex });
      }
    }
    matched.sort((a, b) => {
      const aExact =
        a.entry.valueLower === exactRaw || a.entry.labelLower === exactRaw
          ? 0
          : 1;
      const bExact =
        b.entry.valueLower === exactRaw || b.entry.labelLower === exactRaw
          ? 0
          : 1;
      if (aExact !== bExact) return aExact - bExact;
      if (a.isPrefix !== b.isPrefix) return a.isPrefix ? -1 : 1;
      const aHasCount = a.entry.count !== undefined ? 0 : 1;
      const bHasCount = b.entry.count !== undefined ? 0 : 1;
      if (aHasCount !== bHasCount) return aHasCount - bHasCount;
      if ((a.entry.count ?? 0) !== (b.entry.count ?? 0)) {
        return (b.entry.count ?? 0) - (a.entry.count ?? 0);
      }
      if (a.entry.count !== undefined || b.entry.count !== undefined) {
        return a.entry.label.localeCompare(b.entry.label);
      }
      return a.entry.order - b.entry.order;
    });
    const suggestions: FilterSuggestion[] = matched
      .slice(0, MAX_SUGGESTIONS)
      .map(({ entry, isPrefix, normIndex }, index) => {
        let highlight: SuggestionHighlight | undefined;
        if (rawPartial !== "") {
          const exactIndex = entry.labelLower.indexOf(exactRaw);
          const start = isPrefix
            ? 0
            : exactIndex >= 0
              ? exactIndex
              : Math.min(normIndex, Math.max(0, entry.label.length - 1));
          highlight = matchHighlight(entry.label, start, rawPartial.length);
        }
        return {
          kind: "value",
          text: entry.value,
          label: entry.label,
          i18nKey: SUGGESTION_KEYS.value,
          order: index,
          ...(highlight !== undefined ? { highlight } : {}),
          ...(entry.count !== undefined ? { count: entry.count } : {}),
        };
      });
    if (matched.length === 0 && rawPartial !== "") {
      const corrections = didYouMean(
        rawPartial,
        candidates.map((candidate) => ({
          value: candidate.value,
          label: candidate.value,
          order: candidate.order,
        })),
        maxEditDistance(rawPartial.length),
      );
      for (const correction of corrections) {
        const highlight = correctionHighlight(
          exactRaw,
          correction.value.toLowerCase(),
        );
        suggestions.push({
          kind: "correction",
          text: correction.value,
          label: correction.value,
          i18nKey: SUGGESTION_KEYS.correction,
          ...(highlight !== undefined ? { highlight } : {}),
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
      replaceStart: fieldStart,
      replaceEnd: colonGlobal + 1,
      cursorPosAfter: fieldStart + (suggestions[0]?.text.length ?? 0),
    };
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
