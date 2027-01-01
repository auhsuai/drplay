import { normalizeText } from "./normalizeText";

const WORD_CHAR = /[a-z0-9]/;
const WHITESPACE = /\s+/g;

export function normalizeSearchText(text: string): string {
  return normalizeText(text).replace(WHITESPACE, " ").trim();
}

export function compareSearchText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function tokenStartsWord(field: string, token: string): boolean {
  let index = field.indexOf(token);
  while (index !== -1) {
    const previous = index > 0 ? field[index - 1] : undefined;
    if (previous === undefined || !WORD_CHAR.test(previous)) return true;
    index = field.indexOf(token, index + 1);
  }
  return false;
}

// Lower rank is better: 0 = field starts with query, 1 = every query token
// starts a word, 2 = substring match.
function rankField(
  field: string,
  query: string,
  tokens: readonly string[],
): number | null {
  if (field.startsWith(query)) return 0;
  if (tokens.every((token) => tokenStartsWord(field, token))) return 1;
  if (field.includes(query) || tokens.every((token) => field.includes(token))) {
    return 2;
  }
  return null;
}

/**
 * Best title-field rank for a query using the shared accent/case/whitespace
 * normalization and token rules. Local cached search and online result
 * post-filtering both go through this so slug or description matches never
 * leak in and both paths agree on what counts as a title match.
 */
export function rankShowSearchFields(
  fields: readonly (string | undefined)[],
  query: string,
): number | null {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery === "") return null;
  const tokens = normalizedQuery.split(" ");
  let best: number | null = null;
  for (const rawField of fields) {
    const field = normalizeSearchText(rawField ?? "");
    if (field === "") continue;
    const rank = rankField(field, normalizedQuery, tokens);
    if (rank !== null && (best === null || rank < best)) best = rank;
  }
  return best;
}

export function matchesShowSearchFields(
  fields: readonly (string | undefined)[],
  query: string,
): boolean {
  return rankShowSearchFields(fields, query) !== null;
}
