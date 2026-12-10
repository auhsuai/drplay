import { compareNatural } from "../utils/naturalSortCollator";

// Single source of truth for how a hit list is ordered (B3). The search
// engine hosts MiniSearch in a worker, but Drive results are merged on the
// main thread; both must order identically, so both feed this module instead
// of each carrying its own comparator.
//
// Rules (unchanged from the engine's inline `sortResults`):
// - Folders first in EVERY field and EVERY direction.
// - `relevance`: stable partition only — the incoming order (MiniSearch's
//   byScore ranking, or Drive's own relevance) is preserved inside each group
//   and `dir` is ignored.
// - `name`: the shared natural collator (numeric, case/diacritic-insensitive).
// - `modifiedTime`/`size`: invalid/missing values pin to the BOTTOM in both
//   directions; `dir` only flips the delta between two valid values.
// - Never mutates the input array; always returns a fresh one.

// Sort spec for hit lists; default (undefined) = relevance.
export interface SearchSortSpec {
  field: "relevance" | "name" | "modifiedTime" | "size";
  dir: "asc" | "desc";
}

// The minimum a hit must expose to be sorted. `size`/`modifiedTime` accept an
// explicit `undefined` because callers build the object field by field
// (exactOptionalPropertyTypes).
export interface SortableHitFields {
  isFolder: boolean;
  name: string;
  size?: number | undefined;
  modifiedTime?: string | undefined;
}

/** True when `value` is a string that parses to a finite timestamp. */
export function isFiniteDateString(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed);
}

// Size is sortable only when it is a real, finite, non-negative number. Zero
// IS valid (an empty file); NaN/±Infinity/negatives are not.
export function validSize(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

export function sortByFields<T>(
  items: readonly T[],
  fieldsOf: (item: T) => SortableHitFields,
  sort: SearchSortSpec,
): T[] {
  // One fieldsOf() read per item: a field sort otherwise re-reads the stored
  // fields on every comparison, and the engine's reader is an index lookup.
  // Keyed by the item itself, so duplicate references share one entry.
  const fieldsCache = new Map<T, SortableHitFields>();
  const fieldsOfCached = (item: T): SortableHitFields => {
    const cached = fieldsCache.get(item);
    if (cached !== undefined) return cached;
    const fields = fieldsOf(item);
    fieldsCache.set(item, fields);
    return fields;
  };

  // Local const so the narrowing survives into the comparator closure.
  const field = sort.field;
  if (field === "relevance") {
    // Stable partition: no re-sort, so the incoming ranking inside each group
    // is exactly the caller's, and equal scores never wobble.
    const folders: T[] = [];
    const files: T[] = [];
    for (const item of items) {
      if (fieldsOfCached(item).isFolder) folders.push(item);
      else files.push(item);
    }
    return [...folders, ...files];
  }

  const dirFactor = sort.dir === "desc" ? -1 : 1;
  // Array.prototype.sort is stable, so equal keys keep their incoming order.
  return [...items].sort((a, b) => {
    const aFields = fieldsOfCached(a);
    const bFields = fieldsOfCached(b);
    // Folders first in EVERY direction.
    if (aFields.isFolder !== bFields.isFolder) return aFields.isFolder ? -1 : 1;
    switch (field) {
      case "name":
        return compareNatural(aFields.name, bFields.name) * dirFactor;
      case "modifiedTime": {
        // Invalid/missing dates pin to the bottom in BOTH directions; the
        // direction multiplies only the delta between two valid dates.
        const aValid = isFiniteDateString(aFields.modifiedTime);
        const bValid = isFiniteDateString(bFields.modifiedTime);
        if (!aValid && !bValid) return 0;
        if (!aValid) return 1;
        if (!bValid) return -1;
        const aTime = new Date(aFields.modifiedTime as string).getTime();
        const bTime = new Date(bFields.modifiedTime as string).getTime();
        return (aTime - bTime) * dirFactor;
      }
      case "size": {
        // Missing rows, NaN, ±Infinity and negatives are all "invalid" — they
        // pin to the bottom in BOTH directions instead of corrupting the
        // comparator with a NaN delta.
        const aSize = validSize(aFields.size);
        const bSize = validSize(bFields.size);
        if (aSize === null && bSize === null) return 0;
        if (aSize === null) return 1;
        if (bSize === null) return -1;
        return (aSize - bSize) * dirFactor;
      }
    }
  });
}
