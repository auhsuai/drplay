// Display-only parent/child grouping for ranked search results. This module
// never sorts: it takes the already-ranked list, keeps the original top-level
// group rank, and moves a folder's ranked descendants directly under it so the
// UI can draw a tree. Files stay flat at their ranked position.

export interface GroupableSearchResult {
  id: string;
  isFolder?: boolean | undefined;
  parentId?: string | undefined;
}

export interface SearchResultTreeInfo {
  /** 0 = top-level; 1 = direct child of a result folder; 2 = grandchild; ... */
  depth: number;
  /** True when this row is attached under a folder from the same result set. */
  hasParent: boolean;
  /** True when this row has at least one child rendered below it. */
  hasChildren: boolean;
  /** True for the last child among its siblings. */
  isLastChild: boolean;
}

export interface GroupedSearchResult<T> extends SearchResultTreeInfo {
  item: T;
}

type MaybeIndex = number | null;

/**
 * Group ranked results into a flat, depth-first display list.
 *
 * - Parent matching is by folder id (trimmed parentId), never by display name.
 * - Only folders can be parents or children; files always stay top-level.
 * - A folder whose parent is absent, blank, itself, or part of a parent cycle is
 *   shown normally as a top-level row.
 * - A parent's children keep their original ranking order; each top-level group
 *   stays at its highest-ranked top-level member's position.
 */
export function groupSearchResults<T extends GroupableSearchResult>(
  items: readonly T[],
  isFolder: (item: T) => boolean = (item) => item.isFolder === true,
): GroupedSearchResult<T>[] {
  const count = items.length;
  if (count === 0) return [];

  const folderById = new Map<string, number>();
  for (let index = 0; index < count; index += 1) {
    const item = items[index];
    if (item === undefined || !isFolder(item) || item.id === "") continue;
    if (!folderById.has(item.id)) folderById.set(item.id, index);
  }

  const rawParent: MaybeIndex[] = new Array<MaybeIndex>(count).fill(null);
  for (let index = 0; index < count; index += 1) {
    const item = items[index];
    if (item === undefined || !isFolder(item)) continue;
    const parentId = item.parentId?.trim() ?? "";
    if (parentId === "" || parentId === item.id) continue;
    const parentIndex = folderById.get(parentId);
    if (parentIndex === undefined || parentIndex === index) continue;
    rawParent[index] = parentIndex;
  }

  // Mark every node that participates in a parent cycle. Those edges are
  // dropped so cycle members become normal top-level rows; a non-cyclic child
  // of a cycle member can still hang under that now-top-level member.
  const visitState = new Uint8Array(count);
  const inCycle = new Uint8Array(count);
  for (let start = 0; start < count; start += 1) {
    if (visitState[start] !== 0) continue;
    const path: number[] = [];
    let current: MaybeIndex = start;
    while (current !== null && visitState[current] === 0) {
      visitState[current] = 1;
      path.push(current);
      current = rawParent[current] ?? null;
    }
    if (current !== null && visitState[current] === 1) {
      const cycleStart = path.indexOf(current);
      if (cycleStart >= 0) {
        for (let i = cycleStart; i < path.length; i += 1) {
          const node = path[i];
          if (node !== undefined) inCycle[node] = 1;
        }
      }
    }
    for (const node of path) visitState[node] = 2;
  }

  const childrenByParent = new Map<number, number[]>();
  const topLevel: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const candidate = rawParent[index] ?? null;
    if (candidate !== null && inCycle[index] === 0) {
      const siblings = childrenByParent.get(candidate);
      if (siblings === undefined) childrenByParent.set(candidate, [index]);
      else siblings.push(index);
    } else {
      topLevel.push(index);
    }
  }

  const grouped: GroupedSearchResult<T>[] = [];
  const emitted = new Uint8Array(count);
  const emit = (index: number, depth: number, isLastChild: boolean): void => {
    const item = items[index];
    if (item === undefined || emitted[index] !== 0) return;
    emitted[index] = 1;
    const children = childrenByParent.get(index) ?? [];
    grouped.push({
      item,
      depth,
      hasParent: depth > 0,
      hasChildren: children.length > 0,
      isLastChild,
    });
    for (let childPos = 0; childPos < children.length; childPos += 1) {
      const child = children[childPos];
      if (child === undefined) continue;
      emit(child, depth + 1, childPos === children.length - 1);
    }
  };

  for (const root of topLevel) emit(root, 0, false);
  return grouped;
}

/**
 * Split already-grouped rows into pages without cutting a top-level group
 * across pages. A group larger than `pageSize` stays whole on its own page.
 */
export function paginateGroupedResults<T>(
  entries: readonly GroupedSearchResult<T>[],
  pageSize: number,
): GroupedSearchResult<T>[][] {
  if (entries.length === 0) return [];
  const limit =
    Number.isFinite(pageSize) && pageSize >= 1 ? Math.trunc(pageSize) : 1;
  const pages: GroupedSearchResult<T>[][] = [];
  let page: GroupedSearchResult<T>[] = [];
  let index = 0;
  while (index < entries.length) {
    let end = index + 1;
    while (end < entries.length && (entries[end]?.depth ?? 0) > 0) end += 1;
    const groupSize = end - index;
    if (page.length > 0 && page.length + groupSize > limit) {
      pages.push(page);
      page = [];
    }
    page.push(...entries.slice(index, end));
    index = end;
  }
  if (page.length > 0) pages.push(page);
  return pages;
}
