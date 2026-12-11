import type { SearchSort } from "../../../hooks/useDriveSearch";

// Search sort string mapping (Phase B2). Two-way adapter between the
// FileListHeader sort-string contract and the search sort model — one source
// of truth is the pin comment in useDriveSearch.ts:11-15:
//   "relevance" ↔ {relevance}; "name" ↔ {name, asc}; "name desc" ↔ {name,
//   desc}; "modifiedTime" ↔ {modifiedTime, asc}; "modifiedTime desc" ↔
//   {modifiedTime, desc}; "size" ↔ {size, asc}; "size desc" ↔ {size, desc}.
// The listing sortOption and the search sort NEVER cross (B2-3): while a
// search is active the header sorts through searchSort only.
export type SearchSortString =
  | "relevance"
  | "name"
  | "name desc"
  | "modifiedTime"
  | "modifiedTime desc"
  | "size"
  | "size desc";

export function searchSortToString(sort: SearchSort): SearchSortString {
  return sort.field === "relevance"
    ? "relevance"
    : sort.dir === "desc"
      ? `${sort.field} desc`
      : sort.field;
}

export function searchSortFromString(option: string): SearchSort {
  if (option === "name") return { field: "name", dir: "asc" };
  if (option === "modifiedTime") return { field: "modifiedTime", dir: "asc" };
  if (option === "size") return { field: "size", dir: "asc" };
  if (option === "name desc") return { field: "name", dir: "desc" };
  if (option === "modifiedTime desc")
    return { field: "modifiedTime", dir: "desc" };
  if (option === "size desc") return { field: "size", dir: "desc" };
  return { field: "relevance", dir: "desc" };
}
