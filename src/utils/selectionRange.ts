// Shared selection math for every multi-select surface (drive explorer, playlist,
// queue, trash). Windows File Explorer semantics: plain click = single select,
// Ctrl = toggle one id, Shift = inclusive range from the anchor, Ctrl+Shift =
// add that range to the current selection.
//
// Pure on purpose: no React, no storage, no "selection mode" knowledge — only
// ids plus the order they are currently displayed in (already sorted / filtered
// / paginated by the caller).

export type SelectionClickModifiers = {
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
};

export type SelectionClickAction =
  "single" | "toggle" | "range-add" | "range-replace" | "noop";

export type SelectionClickResult = {
  selected: Set<string>;
  anchorId: string | null;
  action: SelectionClickAction;
};

export type SelectionClickParams = {
  /** Ids in the order currently displayed (already sorted / filtered / paginated). */
  orderedIds: readonly string[];
  selected: ReadonlySet<string>;
  /** Id the last plain / Ctrl click landed on; the fixed end of a Shift range. */
  anchorId: string | null;
  clickedId: string;
  modifiers: SelectionClickModifiers;
};

/**
 * Resolves one selection click into the next selection state.
 *
 * Rules:
 * - plain click → only the clicked id is selected and it becomes the anchor;
 * - Ctrl (or Cmd) → toggles the clicked id and moves the anchor to it;
 * - Shift → replaces the selection with the inclusive range [anchor..clicked],
 *   the anchor stays put; without a usable anchor it degrades to a plain click;
 * - Ctrl+Shift → union of the current selection and that range, anchor stays;
 *   without a usable anchor only the clicked id is added;
 * - an id outside `orderedIds` (or an empty list) is a noop returning a copy.
 *
 * The incoming set is never mutated; the returned set is always a new one.
 */
export function applySelectionClick(
  params: SelectionClickParams,
): SelectionClickResult {
  const { orderedIds, selected, anchorId, clickedId, modifiers } = params;
  // Cmd on macOS is the platform's Ctrl for multi-select purposes.
  const withCtrl = modifiers.ctrlKey === true || modifiers.metaKey === true;
  const withShift = modifiers.shiftKey === true;

  const clickedIndex = orderedIds.indexOf(clickedId);
  if (clickedIndex === -1) {
    return { selected: new Set(selected), anchorId, action: "noop" };
  }

  if (!withShift) {
    if (!withCtrl) {
      return {
        selected: new Set([clickedId]),
        anchorId: clickedId,
        action: "single",
      };
    }

    const toggled = new Set(selected);
    if (toggled.has(clickedId)) toggled.delete(clickedId);
    else toggled.add(clickedId);
    return { selected: toggled, anchorId: clickedId, action: "toggle" };
  }

  // A missing or stale anchor (e.g. the item was filtered away) cannot start a
  // range, so the click degrades to the non-Shift behaviour.
  const anchorIndex = anchorId === null ? -1 : orderedIds.indexOf(anchorId);
  if (anchorIndex === -1) {
    if (!withCtrl) {
      return {
        selected: new Set([clickedId]),
        anchorId: clickedId,
        action: "single",
      };
    }

    const added = new Set(selected);
    added.add(clickedId);
    return { selected: added, anchorId: clickedId, action: "range-add" };
  }

  const range = orderedIds.slice(
    Math.min(anchorIndex, clickedIndex),
    Math.max(anchorIndex, clickedIndex) + 1,
  );

  if (withCtrl) {
    const union = new Set(selected);
    for (const id of range) union.add(id);
    return { selected: union, anchorId, action: "range-add" };
  }

  return { selected: new Set(range), anchorId, action: "range-replace" };
}
