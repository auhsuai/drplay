import { SORT_COLLATOR } from "./naturalSortCollator";
import {
  SPORTS_SORT_KEY,
  safeLocalStorageGet,
  safeLocalStorageSet,
} from "./storageKeys";

export type SportsSortKey = "time" | "league" | "name";

export const SPORTS_SORT_DEFAULT: SportsSortKey = "time";
export const SPORTS_SORT_OPTIONS: readonly SportsSortKey[] = [
  "name",
  "league",
  "time",
];
export { SPORTS_SORT_KEY };

const SPORTS_SORT_CHANGED_EVENT = "drplay-sports-sort-changed";
const LOG_SOURCE = "sportsSort";

export function isSportsSortKey(value: unknown): value is SportsSortKey {
  return value === "name" || value === "league" || value === "time";
}

// Device-local preference (not account-scoped, not synced), independent from
// the Drive/Telegram sort key. Missing/corrupt values fall back to "time".
export function getSportsSort(): SportsSortKey {
  const saved = safeLocalStorageGet(
    SPORTS_SORT_KEY,
    "sports-sort-read",
    LOG_SOURCE,
  );
  return isSportsSortKey(saved) ? saved : SPORTS_SORT_DEFAULT;
}

export function setSportsSort(value: SportsSortKey): void {
  if (!isSportsSortKey(value)) return;
  safeLocalStorageSet(
    SPORTS_SORT_KEY,
    value,
    "sports-sort-write",
    LOG_SOURCE,
  );
  if (
    typeof window !== "undefined" &&
    typeof window.dispatchEvent === "function"
  ) {
    window.dispatchEvent(new Event(SPORTS_SORT_CHANGED_EVENT));
  }
}

export function subscribeSportsSort(listener: () => void): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Nothing was bound: no disposer work to do.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== SPORTS_SORT_KEY) return;
    listener();
  };
  window.addEventListener(SPORTS_SORT_CHANGED_EVENT, listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(SPORTS_SORT_CHANGED_EVENT, listener);
    window.removeEventListener("storage", handleStorage);
  };
}

export interface SportsSortEntity {
  id?: string | undefined;
  title: string;
  leagueName: string;
  kickoff: number;
}

function compareTitles(
  a: SportsSortEntity,
  b: SportsSortEntity,
  collator: Intl.Collator,
): number {
  const diff = collator.compare(a.title, b.title);
  if (diff !== 0) return diff;
  return a.title < b.title ? -1 : a.title > b.title ? 1 : 0;
}

function compareLeagues(
  a: SportsSortEntity,
  b: SportsSortEntity,
  collator: Intl.Collator,
): number {
  const diff = collator.compare(a.leagueName, b.leagueName);
  if (diff !== 0) return diff;
  return a.leagueName < b.leagueName
    ? -1
    : a.leagueName > b.leagueName
      ? 1
      : 0;
}

function compareKickoff(a: SportsSortEntity, b: SportsSortEntity): number {
  return a.kickoff - b.kickoff;
}

function compareId(a: SportsSortEntity, b: SportsSortEntity): number {
  if (a.id === undefined || b.id === undefined) return 0;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Sports list sort (root sports only):
 * - time: kickoff asc, tie league A-Z, then title
 * - league: league A-Z, kickoff asc within a league, then title
 * - name: title A-Z, tie kickoff asc, then league
 */
export function sortSportsFixtures<T extends SportsSortEntity>(
  rows: readonly T[],
  key: SportsSortKey,
  collator: Intl.Collator = SORT_COLLATOR,
): T[] {
  return [...rows].sort((a, b) => {
    let diff = 0;
    if (key === "name") {
      diff =
        compareTitles(a, b, collator) ||
        compareKickoff(a, b) ||
        compareLeagues(a, b, collator);
    } else if (key === "league") {
      diff =
        compareLeagues(a, b, collator) ||
        compareKickoff(a, b) ||
        compareTitles(a, b, collator);
    } else {
      diff =
        compareKickoff(a, b) ||
        compareLeagues(a, b, collator) ||
        compareTitles(a, b, collator);
    }
    return diff || compareId(a, b);
  });
}
