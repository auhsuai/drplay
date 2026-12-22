import { useState, useEffect, useRef, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useDisplayFilteredItems } from "../../../hooks/useDisplayFilteredItems";
import {
  isSelectAllShortcut,
  isTextEntryTarget,
} from "../../../utils/selectionShortcuts";
import { DEBUG_EVENTS, onDebugEvent } from "../../debug/debugEvents";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ModalPortal } from "../../components/ModalPortal";
import { TrashItemsContent } from "../Trash/TrashItemsContent";
import { TrashActionBar } from "../Trash/TrashActionBar";
import { useTrashedFiles } from "../useTrashedFiles";
import {
  sortTrashedItems,
  DEFAULT_TRASH_SORT_DIRECTION,
} from "../sortTrashedItems";
import type { TrashSortKey, TrashSortDirection } from "../sortTrashedItems";
import { toDisplayDriveItems } from "./trashItemMapping";
import { TrashDialogHeader } from "./TrashDialogHeader";
import { useTrashSelection } from "./useTrashSelection";
import { useTrashOperations } from "./useTrashOperations";

interface TrashScreenProps {
  token: string;
  onClose: () => void;
}

export function TrashScreen({ token, onClose }: TrashScreenProps) {
  const { t } = useTranslation();
  const { items, setItems, isLoading, setIsLoading } = useTrashedFiles(token);
  const displayDriveItems = useMemo(() => toDisplayDriveItems(items), [items]);
  const { items: filteredDisplayItems } = useDisplayFilteredItems(
    displayDriveItems,
    "",
  );
  const visibleIdSet = useMemo(
    () => new Set(filteredDisplayItems.map((item) => item.id)),
    [filteredDisplayItems],
  );
  const visibleItems = useMemo(
    () => items.filter((item) => visibleIdSet.has(item.id)),
    [items, visibleIdSet],
  );
  // Sort state lives here (the screen owns all list behavior); the header and
  // rows are presentational. Restores/deletes prune ids and never touch these
  // values, so a bulk operation cannot reset the user's chosen sorting.
  // Default: Date added to Trash, newest first (task spec §3.1).
  const [sortKey, setSortKey] = useState<TrashSortKey>("deletedAt");
  const [sortDirection, setSortDirection] = useState<TrashSortDirection>(
    DEFAULT_TRASH_SORT_DIRECTION.deletedAt,
  );

  // Copy-on-sort (sortTrashedItems never mutates the hook's state array).
  // Folders stay grouped first inside the comparator. The rendered row order
  // is also the order every Shift range walks and Ctrl+A selects, so it is
  // derived before the keyboard and selection handlers. The display filter
  // runs first so hidden rows are neither counted nor selectable.
  const sortedItems = sortTrashedItems(visibleItems, sortKey, sortDirection);
  const {
    setSelectedIds,
    setSelectionAnchorId,
    visibleSelectedIds,
    allSelected,
    someSelected,
    toggleItem,
    toggleAll,
  } = useTrashSelection({ sortedItems, visibleIdSet });
  const {
    isEmptying,
    restoringIds,
    deletingIds,
    isBulkActioning,
    pendingConfirm,
    handleRestore,
    handleDelete,
    handleEmptyTrash,
    handleBulkRestore,
    handleBulkDelete,
    handleConfirmAction,
    handleCancelConfirm,
    isConfirmOperating,
    confirmBodyKey,
    confirmDialogTitle,
    confirmLabel,
  } = useTrashOperations({
    token,
    items,
    setItems,
    visibleSelectedIds,
    setSelectedIds,
    setSelectionAnchorId,
    onClose,
  });

  const closeButtonRef = useRef<HTMLButtonElement>(null);

  // APG dialog-modal (P2-05-6): initial focus moves into the dialog (the Close
  // button is the first control) and the invoker is remembered so focus returns
  // on close/unmount. Combined in one effect on purpose: the invoker snapshot
  // must be taken BEFORE focus moves into the dialog (the two-effect mirror of
  // BulkDeleteConfirmModal would snapshot the Close button instead).
  useEffect(() => {
    const invoker =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    closeButtonRef.current?.focus();
    return () => {
      if (
        invoker &&
        invoker !== document.body &&
        invoker !== document.documentElement &&
        invoker.isConnected
      ) {
        invoker.focus();
      }
    };
  }, []);

  // Keyboard shortcuts owned by the modal. Window CAPTURE + stopPropagation
  // mirror BulkDeleteConfirmModal: a modal owns the key, layers behind stay
  // inert.
  // - Ctrl/Cmd+A selects every row of the current sorted list (idempotent:
  //   it never clears an already-complete selection) and anchors the first
  //   displayed row. Text-entry targets are left to the browser. While the
  //   confirmation dialog is open or a bulk/empty action is running the event
  //   is still consumed (no leak to surfaces behind) but selection is
  //   untouched; an empty list is a no-op.
  // - Escape closes the dialog (same guard as the X and backdrop), ignored
  //   while ConfirmDialog owns the key on the same window capture target and
  //   while a destructive action is in flight. Cleanup on unmount.
  // Latest state lives in a ref so the listener binds once for the screen's
  // lifetime instead of re-subscribing on every sort/selection render.
  const keydownStateRef = useRef({
    sortedItems,
    pendingConfirm,
    isBulkActioning,
    isEmptying,
    onClose,
  });
  useEffect(() => {
    keydownStateRef.current = {
      sortedItems,
      pendingConfirm,
      isBulkActioning,
      isEmptying,
      onClose,
    };
  });
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isSelectAllShortcut(e)) {
        if (isTextEntryTarget(document.activeElement)) return;
        e.preventDefault();
        e.stopPropagation();
        const state = keydownStateRef.current;
        if (
          state.pendingConfirm !== null ||
          state.isBulkActioning ||
          state.isEmptying ||
          state.sortedItems.length === 0
        ) {
          return;
        }
        setSelectedIds(new Set(state.sortedItems.map((item) => item.id)));
        setSelectionAnchorId(state.sortedItems[0]?.id ?? null);
        return;
      }
      if (e.key !== "Escape") return;
      const state = keydownStateRef.current;
      if (state.pendingConfirm !== null) return;
      e.stopPropagation();
      if (!state.isBulkActioning && !state.isEmptying) state.onClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [setSelectedIds, setSelectionAnchorId]);

  // DEV-only debug trigger (Ctrl+Shift+D panel → "Empty states"): forces the
  // trash empty state by clearing items and dropping the loading flag so the
  // skeleton leaves immediately. onDebugEvent no-ops in production builds;
  // the listener never runs there.
  useEffect(() => {
    return onDebugEvent(DEBUG_EVENTS.TRASH_EMPTY, () => {
      setItems([]);
      setIsLoading(false);
    });
    // setState functions are useState setters (stable identities), so this
    // still subscribes exactly once.
  }, [setItems, setIsLoading]);

  // DEV-only debug trigger (Ctrl+Shift+D panel → "Loading / MainContent"):
  // forces the trash skeleton. isLoading is checked BEFORE items in the
  // render branch, so the loaded list is simply hidden again; the next fetch
  // (token change / reopen) leaves the skeleton as usual. onDebugEvent no-ops
  // in production builds; the listener never runs there.
  useEffect(() => {
    return onDebugEvent(DEBUG_EVENTS.SKELETON, (detail) => {
      if (detail.target === "trash") {
        setIsLoading(true);
      }
    });
    // setIsLoading is a useState setter (stable identity), so this still
    // subscribes exactly once.
  }, [setIsLoading]);

  // Selecting a new column applies its default direction; clicking the active
  // column toggles direction (Google Drive header behavior).
  const handleSortChange = (key: TrashSortKey) => {
    if (key === sortKey) {
      setSortDirection((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDirection(DEFAULT_TRASH_SORT_DIRECTION[key]);
    }
  };

  return (
    <>
      <ModalPortal>
        <div
          className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
          role="presentation"
          onClick={(e) => {
            // Only close when the backdrop itself (not the dialog) is clicked.
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="trash-title"
            className="bg-white dark:bg-[#121212] w-full max-w-2xl h-[70vh] rounded-2xl shadow-2xl flex flex-col overflow-hidden"
          >
            <TrashDialogHeader
              closeButtonRef={closeButtonRef}
              onClose={onClose}
            />

            {/* List */}
            <TrashItemsContent
              items={sortedItems}
              isLoading={isLoading}
              selectedIds={visibleSelectedIds}
              restoringIds={restoringIds}
              deletingIds={deletingIds}
              allSelected={allSelected}
              someSelected={someSelected}
              sortKey={sortKey}
              sortDirection={sortDirection}
              onSortChange={handleSortChange}
              onToggleItem={toggleItem}
              onToggleAll={toggleAll}
              onRestore={handleRestore}
              onDelete={handleDelete}
            />

            {/* Footer */}
            <TrashActionBar
              selectedCount={visibleSelectedIds.size}
              itemCount={sortedItems.length}
              hasAnyItems={items.length > 0}
              isBulkActioning={isBulkActioning}
              isEmptying={isEmptying}
              onBulkRestore={handleBulkRestore}
              onBulkDelete={handleBulkDelete}
              onEmptyTrash={handleEmptyTrash}
              onClose={onClose}
            />
          </div>
        </div>
      </ModalPortal>

      {/* In-app confirmation for every destructive action: window.confirm is
          dead in the packaged app (see useTrashOperations). The message text is
          the same t() key that window.confirm used to receive. */}
      <ConfirmDialog
        isOpen={pendingConfirm !== null}
        title={confirmDialogTitle}
        body={pendingConfirm === null ? "" : t(confirmBodyKey)}
        confirmLabel={confirmLabel}
        cancelLabel={t("common.cancel")}
        onClose={handleCancelConfirm}
        onConfirm={handleConfirmAction}
        isOperating={isConfirmOperating}
      />
    </>
  );
}
