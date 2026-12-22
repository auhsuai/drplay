import { normalizeText } from "../../../utils/normalizeText";
import { didYouMean, maxEditDistance } from "../didyoumean";
import { getLanguageAliases } from "../fields";
import type { FilterLanguage } from "../types";

export function aliasCandidatesForDidYouMean(
  language: FilterLanguage,
): { readonly alias: string; readonly order: number }[] {
  const aliases = getLanguageAliases(language);
  const list: { alias: string; order: number }[] = [];
  let order = 0;
  for (const entry of aliases.operatorAliasesList) {
    list.push({ alias: entry.alias, order: order++ });
  }
  for (const entry of aliases.fieldAliasesList) {
    list.push({ alias: entry.alias, order: order++ });
  }
  return list;
}

export function didYouMeanAlias(
  prefix: string,
  language: FilterLanguage,
): string | null {
  const lower = prefix.toLowerCase();
  const matches = didYouMean(
    lower,
    aliasCandidatesForDidYouMean(language).map((c) => ({
      value: c.alias,
      label: c.alias,
      order: c.order,
    })),
    maxEditDistance(lower.length),
  );
  return matches[0]?.label ?? null;
}

export function diacriticAliasBase(
  prefix: string,
  language: FilterLanguage,
): string | null {
  const aliases = getLanguageAliases(language);
  const normalized = normalizeText(prefix.toLowerCase());
  if (normalized === prefix.toLowerCase()) return null;
  if (
    aliases.fields.has(normalized) ||
    aliases.operators.has(normalized) ||
    aliases.values.has(normalized)
  ) {
    return normalized;
  }
  return null;
}

export function nearestFieldAlias(
  raw: string,
  language: FilterLanguage,
): string | null {
  const aliases = getLanguageAliases(language);
  const matches = didYouMean(
    raw,
    aliases.fieldAliasesList.map((entry, order) => ({
      value: entry.alias,
      label: entry.alias,
      order,
    })),
    maxEditDistance(raw.length),
  );
  return matches[0]?.label ?? null;
}
