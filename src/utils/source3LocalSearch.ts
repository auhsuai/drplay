import type { Source3ShowRow } from "../db/types";
import type { Source3ShowSummary } from "./source3Api";
import {
  compareSearchText,
  normalizeSearchText,
  rankShowSearchFields,
} from "./webShowSearchMatch";

function toSummary(row: Source3ShowRow): Source3ShowSummary {
  return {
    slug: row.slug,
    title: row.title,
    ...(row.originTitle !== undefined ? { originTitle: row.originTitle } : {}),
    ...(row.year !== undefined ? { year: row.year } : {}),
    ...(row.episodeBadge !== undefined
      ? { episodeBadge: row.episodeBadge }
      : {}),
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
 * Only title and originTitle are matched (slug is an opaque id, not a movie
 * name).
 */
export function searchSource3ShowsLocal(
  rows: readonly Source3ShowRow[],
  query: string,
): Source3ShowSummary[] {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery === "") return [];
  const ranked: RankedShow[] = [];
  for (const row of rows) {
    const best = rankShowSearchFields(
      [row.title, row.originTitle],
      normalizedQuery,
    );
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
      compareSearchText(a.title, b.title) ||
      compareSearchText(a.slug, b.slug),
  );
  return ranked.map((entry) => toSummary(entry.row));
}
