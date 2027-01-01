import type { HhpandaShowRow } from "../db/db";
import type { HhpandaShowSummary } from "./hhpandaApi";
import {
  compareSearchText,
  normalizeSearchText,
  rankShowSearchFields,
} from "./webShowSearchMatch";

function toSummary(row: HhpandaShowRow): HhpandaShowSummary {
  return {
    slug: row.slug,
    title: row.title,
    ...(row.hasCover !== undefined ? { hasCover: row.hasCover } : {}),
    ...(row.enName !== undefined ? { enName: row.enName } : {}),
    ...(row.modified !== undefined ? { modified: row.modified } : {}),
    ...(row.coverPath !== undefined ? { coverPath: row.coverPath } : {}),
  };
}

interface RankedShow {
  row: HhpandaShowRow;
  rank: number;
  title: string;
  slug: string;
}

/**
 * Accent/case/whitespace-insensitive search over the cached HHPanda show
 * rows. Pure and deterministic: startsWith beats word-prefix beats substring,
 * then title/slug break ties so identical caches always render the same order.
 * Only title and enName are matched (slug is an opaque id, not a movie name).
 */
export function searchHhpandaShowsLocal(
  rows: readonly HhpandaShowRow[],
  query: string,
): HhpandaShowSummary[] {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery === "") return [];
  const ranked: RankedShow[] = [];
  for (const row of rows) {
    const best = rankShowSearchFields([row.title, row.enName], normalizedQuery);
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
