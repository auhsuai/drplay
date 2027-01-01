import type { StpShowRow } from "../db/db";
import type { StpShowSummary } from "./sieutamphimApi";
import {
  compareSearchText,
  normalizeSearchText,
  rankShowSearchFields,
} from "./webShowSearchMatch";

function toSummary(row: StpShowRow): StpShowSummary {
  return {
    slug: row.slug,
    title: row.title,
    ...(row.hasCover !== undefined ? { hasCover: row.hasCover } : {}),
    ...(row.lastmod !== undefined ? { lastmod: row.lastmod } : {}),
    ...(row.coverPath !== undefined ? { coverPath: row.coverPath } : {}),
  };
}

interface RankedShow {
  row: StpShowRow;
  rank: number;
  title: string;
  slug: string;
}

/**
 * Accent/case/whitespace-insensitive search over the cached SieuTamPhim show
 * rows. Pure and deterministic: startsWith beats word-prefix beats substring,
 * then title/slug break ties so identical caches always render the same order.
 * Only title is matched (slug is an opaque id, not a movie name).
 */
export function searchStpShowsLocal(
  rows: readonly StpShowRow[],
  query: string,
): StpShowSummary[] {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery === "") return [];
  const ranked: RankedShow[] = [];
  for (const row of rows) {
    const best = rankShowSearchFields([row.title], normalizedQuery);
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
