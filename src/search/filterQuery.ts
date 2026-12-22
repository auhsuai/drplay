import { parseFilter } from "./filters";
import type {
  AppliedCondition,
  CompiledFilter,
  FilterLanguage,
  ParsedFilter,
} from "./filters";

/** Normalizes an i18n language tag (`vi-VN`, `en-US`) to a filter language. */
export function toFilterLanguage(
  language: string | null | undefined,
): FilterLanguage {
  return language !== null &&
    language !== undefined &&
    language.trim().toLowerCase().startsWith("vi")
    ? "vi"
    : "en";
}

/** Narrow shape so hooks can read i18n language even when a test stubs `t` only. */
export interface I18nLanguageSource {
  readonly i18n?: { readonly language?: string } | undefined;
}

export function filterLanguageFromI18n(
  source: I18nLanguageSource,
): FilterLanguage {
  return toFilterLanguage(source.i18n?.language);
}

type StructuredCondition = Exclude<AppliedCondition, { type: "text" }>;

export function isStructuredCondition(
  condition: AppliedCondition,
): condition is StructuredCondition {
  return condition.type !== "text";
}

export interface AnalyzedSearchQuery {
  readonly language: FilterLanguage;
  readonly parsed: ParsedFilter;
  /** Free-text tokens normalized by the P1 parser, joined for MiniSearch. */
  readonly freeText: string;
  readonly hasStructuredConditions: boolean;
  /** Compiled filter containing ONLY valid structured conditions. */
  readonly structuredFilter: CompiledFilter;
  readonly hasErrors: boolean;
  readonly isFreeTextOnly: boolean;
}

export function analyzeSearchQuery(
  query: string,
  language: FilterLanguage,
): AnalyzedSearchQuery {
  const parsed = parseFilter(query, { language });
  const structured: StructuredCondition[] = [];
  const texts: string[] = [];
  for (const condition of parsed.conditions) {
    if (condition.type === "text") texts.push(condition.text);
    else structured.push(condition);
  }
  const hasErrors = parsed.errors.length > 0;
  return {
    language,
    parsed,
    freeText: texts.join(" "),
    hasStructuredConditions: structured.length > 0,
    structuredFilter: {
      language,
      conditions: structured,
      errors: parsed.errors,
      input: query,
    },
    hasErrors,
    isFreeTextOnly: structured.length === 0 && !hasErrors,
  };
}

/** True when the query contains at least one valid structured filter condition. */
export function hasStructuredFilterConditions(
  query: string,
  language: FilterLanguage,
): boolean {
  return parseFilter(query, { language }).conditions.some(
    isStructuredCondition,
  );
}
