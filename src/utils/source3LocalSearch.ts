import type { Source3ShowRow } from "../db/types";
import type { Source3ShowSummary } from "./source3Api";
import { normalizeText } from "./normalizeText";

const WORD_CHAR = /[a-z0-9]/;
const WHITESPACE = /\s+/g;

function normalizeSearchText(text: string): string {
  return normalizeText(text).replace(WHITESPACE, " ").trim();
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

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function toSummary(row: Source3ShowRow): Source3ShowSummary {
  return {
    slug: row.slug,
    title: row.title,
    ...(row.originTitle !== undefined ? { originTitle: row.originTitle } : {}),
    ...(row.year !== undefined ? { year: row.year } : {}),
    ...(row.episodeBadge !== undefined ? { episodeBadge: row.episodeBadge } : {}),
    ...(row.langBadge !== undefined ? { langBadge: row.langBadge } : {}),
    ...(row.hasCover !== undefined ? { hasCover: row.hasCover } : {}),
    ...(row.coverPath !== undefined ? { coverPath: row.coverPath } : {}),
  };
}

interface RankedShow {
  row: Source3ShowRow;
  rank: number;
  title: string;
  slug: string;
}

/**
 * Accent/case/whitespace-insensitive search over cached source3 show rows.
 * StartsWith beats word-prefix beats substring, then title/slug break ties.
 */
export function searchSource3ShowsLocal(
  rows: readonly Source3ShowRow[],
  query: string,
): Source3ShowSummary[] {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery === "") return [];
  const tokens = normalizedQuery.split(" ");
  const ranked: RankedShow[] = [];
  for (const row of rows) {
    const fields = [row.title, row.originTitle ?? "", row.slug]
      .map(normalizeSearchText)
      .filter((field) => field !== "");
    let best: number | null = null;
    for (const field of fields) {
      const rank = rankField(field, normalizedQuery, tokens);
      if (rank !== null && (best === null || rank < best)) best = rank;
    }
    if (best === null) continue;
    ranked.push({
      row,
      rank: best,
      title: normalizeSearchText(row.title),
      slug: normalizeSearchText(row.slug),
    });
  }
  ranked.sort(
    (a, b) =>
      a.rank - b.rank ||
      compareText(a.title, b.title) ||
      compareText(a.slug, b.slug),
  );
  return ranked.map((entry) => toSummary(entry.row));
}
