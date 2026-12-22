import { normalizeText } from "../../../utils/normalizeText";
import { didYouMean, maxEditDistance } from "../didyoumean";
import { FIELD_BY_ID } from "../fields";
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
import { MAX_SUGGESTIONS, SUGGESTION_KEYS } from "./constants";
import { correctionHighlight, matchHighlight } from "./highlights";

const NUMERIC_OPERATORS = [">=", ">", "<=", "<", "=", "!="] as const;
const DATE_OPERATORS = [">=", ">", "<=", "<", "="] as const;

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

export function emptyResult(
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

export function suggestionsForFieldValue(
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
