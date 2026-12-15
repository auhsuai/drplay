// Shared pin priority groups for Drive listings and search results.
//
// Order: pinned folder > folder > pinned file > file. Folder-first is encoded
// in the rank, so both sorters can compare this rank as the PRIMARY key and
// keep their existing comparator untouched inside a group.
export const EMPTY_PINNED_IDS: ReadonlySet<string> = new Set<string>();

export const PIN_GROUP = {
  PINNED_FOLDER: 0,
  FOLDER: 1,
  PINNED_FILE: 2,
  FILE: 3,
} as const;

export type PinGroupRank = (typeof PIN_GROUP)[keyof typeof PIN_GROUP];

export function pinGroupRank(
  item: { id: string; isFolder: boolean },
  pinnedIds: ReadonlySet<string>,
): PinGroupRank {
  const pinned = pinnedIds.has(item.id);
  if (item.isFolder) {
    return pinned ? PIN_GROUP.PINNED_FOLDER : PIN_GROUP.FOLDER;
  }
  return pinned ? PIN_GROUP.PINNED_FILE : PIN_GROUP.FILE;
}
