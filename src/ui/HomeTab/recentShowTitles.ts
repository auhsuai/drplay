import { useEffect, useState } from "react";
import { db } from "../../db/db";
import { getActiveAccountId } from "../../utils/activeAccount";
import { captureError } from "../../utils/errorLog";
import { isSource3Track } from "../../utils/source3Root";
import type { RecentItem } from "./recentView";

const LOG_SOURCE = "home-recent-source3-titles";
const EMPTY_TITLES: ReadonlyMap<string, string> = new Map();

function collectMissingShowIds(items: readonly RecentItem[]): string[] {
  const ids = new Set<string>();
  for (const item of items) {
    if (!isSource3Track(item)) continue;
    if ((item.showTitle?.trim() ?? "") !== "") continue;
    const showId = item.source3?.showId.trim() ?? "";
    if (showId !== "") ids.add(showId);
  }
  return [...ids];
}

/**
 * Resolve Rophim show titles for older recent rows that were persisted before
 * Track.showTitle existed. One bulk Dexie read per listing; on failure the
 * rows fall back to the source label alone (logged, never thrown).
 */
export async function loadRecentSource3ShowTitles(
  items: readonly RecentItem[],
): Promise<ReadonlyMap<string, string>> {
  const showIds = collectMissingShowIds(items);
  if (showIds.length === 0) return EMPTY_TITLES;
  try {
    const accountId = getActiveAccountId();
    const rows = await db.source3Shows.bulkGet(
      showIds.map((showId): [string, string] => [accountId, showId]),
    );
    const titles = new Map<string, string>();
    rows.forEach((row, index) => {
      const showId = showIds[index];
      const title = row?.title.trim() ?? "";
      if (showId !== undefined && title !== "") titles.set(showId, title);
    });
    return titles;
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `recent-source3-show-titles-failed: ${
        err instanceof Error ? `${err.name}: ${err.message}` : typeof err
      }`,
    });
    return EMPTY_TITLES;
  }
}

export function useRecentSource3ShowTitles(
  items: readonly RecentItem[],
): ReadonlyMap<string, string> {
  const [titles, setTitles] =
    useState<ReadonlyMap<string, string>>(EMPTY_TITLES);
  useEffect(() => {
    let cancelled = false;
    void loadRecentSource3ShowTitles(items).then((next) => {
      if (!cancelled) setTitles(next);
    });
    return () => {
      cancelled = true;
    };
  }, [items]);
  return titles;
}
