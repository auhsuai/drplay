import { useMemo, useState } from "react";
import { applySelectionClick } from "../../../utils/selectionRange";
import type { SelectionClickModifiers } from "../../../utils/selectionRange";
import type { TrashedItem } from "../useTrashedFiles";

interface UseTrashSelectionOptions {
  sortedItems: TrashedItem[];
  visibleIdSet: Set<string>;
}

export function useTrashSelection({
  sortedItems,
  visibleIdSet,
}: UseTrashSelectionOptions) {
  // Selection states — the row checkboxes are always visible, so there is no
  // separate "selection mode" to enter/leave.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // Anchor of the last plain / Ctrl checkbox click: the fixed end of every
  // Shift range. It lives next to `selectedIds` so a reset clears both.
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(
    null,
  );
  const visibleSelectedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const id of selectedIds) {
      if (visibleIdSet.has(id)) ids.add(id);
    }
    return ids;
  }, [selectedIds, visibleIdSet]);
  const allSelected =
    sortedItems.length > 0 &&
    sortedItems.every((item) => visibleSelectedIds.has(item.id));
  const someSelected = visibleSelectedIds.size > 0 && !allSelected;

  const toggleItem = (id: string, modifiers: SelectionClickModifiers = {}) => {
    // Display order for the range: the rows as sorted/rendered right now.
    const orderedIds = sortedItems.map((item) => item.id);
    if (modifiers.shiftKey === true) {
      // Shift / Ctrl+Shift own the range math (range-replace / range-add).
      const result = applySelectionClick({
        orderedIds,
        selected: selectedIds,
        anchorId: selectionAnchorId,
        clickedId: id,
        modifiers,
      });
      if (result.action === "noop") return;
      setSelectedIds(result.selected);
      setSelectionAnchorId(result.anchorId);
      return;
    }
    // A plain or Ctrl checkbox click keeps the existing additive toggle and
    // simply becomes the anchor for the next Shift range.
    setSelectedIds((prev) => {
      const newSet = new Set(prev);
      if (newSet.has(id)) newSet.delete(id);
      else newSet.add(id);
      return newSet;
    });
    setSelectionAnchorId(id);
  };

  const toggleAll = () => {
    if (allSelected) {
      setSelectedIds(new Set());
      setSelectionAnchorId(null);
      return;
    }
    setSelectedIds(new Set(sortedItems.map((item) => item.id)));
    // Select-all anchors the FIRST displayed row so a following Shift+click
    // extends from the top of the visible list.
    setSelectionAnchorId(sortedItems[0]?.id ?? null);
  };

  return {
    selectedIds,
    setSelectedIds,
    selectionAnchorId,
    setSelectionAnchorId,
    visibleSelectedIds,
    allSelected,
    someSelected,
    toggleItem,
    toggleAll,
  };
}
