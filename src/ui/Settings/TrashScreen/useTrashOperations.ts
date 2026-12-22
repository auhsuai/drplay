import { useCallback, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import { restoreFile, permanentlyDeleteFile } from "../../../utils/driveApi";
import { showErrorToast, showSuccessToast } from "../../../utils/simpleToast";
import { captureError } from "../../../utils/errorLog";
import {
  removeIdsFromSelection,
  runBulkOperation,
  describeError,
  TRASH_MODULE,
} from "../trashBulkOps";
import type { TrashedItem } from "../useTrashedFiles";

// There is no native confirm() available: tauri-plugin-dialog 2.x overwrites
// window.confirm with an ASYNC shim that invokes "plugin:dialog|confirm", a
// command the Rust plugin no longer registers (confirm/ask are deprecated
// aliases of "message"), so every window.confirm() rejected unhandled and the
// action never ran. All destructive confirmations therefore go through the
// in-app ConfirmDialog, tracked here as one shared pending action.
type PendingConfirm =
  | { kind: "delete-item"; id: string }
  | { kind: "empty-trash" }
  | { kind: "bulk-delete" };

type TrashConfirmBodyKey =
  | "settings.trash_delete_confirm"
  | "settings.confirm_empty_trash"
  | "settings.confirm_bulk_delete";

// Set membership toggle shared by the per-row busy indicators and the
// selection set (add/remove one id without duplicating the Set dance).
const withMembership = (
  prev: Set<string>,
  id: string,
  on: boolean,
): Set<string> => {
  const next = new Set(prev);
  if (on) next.add(id);
  else next.delete(id);
  return next;
};

interface UseTrashOperationsOptions {
  token: string;
  items: TrashedItem[];
  setItems: Dispatch<SetStateAction<TrashedItem[]>>;
  visibleSelectedIds: Set<string>;
  setSelectedIds: Dispatch<SetStateAction<Set<string>>>;
  setSelectionAnchorId: Dispatch<SetStateAction<string | null>>;
  onClose: () => void;
}

export function useTrashOperations({
  token,
  items,
  setItems,
  visibleSelectedIds,
  setSelectedIds,
  setSelectionAnchorId,
  onClose,
}: UseTrashOperationsOptions) {
  const { t } = useTranslation();
  const [isEmptying, setIsEmptying] = useState(false);
  // A Set, not a single slot: two restores/deletes can be in flight at once,
  // and one completing must not clear the other's spinner/disabled state.
  const [restoringIds, setRestoringIds] = useState<Set<string>>(new Set());
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set());
  const markRestoring = (id: string, on: boolean) => {
    setRestoringIds((prev) => withMembership(prev, id, on));
  };
  const markDeleting = (id: string, on: boolean) => {
    setDeletingIds((prev) => withMembership(prev, id, on));
  };

  const [isBulkActioning, setIsBulkActioning] = useState(false);
  // One shared in-app confirmation for every destructive action (row delete,
  // empty trash, bulk delete). Row and bulk flows therefore can never stack
  // two dialogs on top of each other.
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(
    null,
  );
  // Synchronous re-entry latch: a rapid double click on the dialog's confirm
  // button must still run the action exactly once (state updates alone are
  // not visible to a second click in the same tick).
  const confirmInFlightRef = useRef(false);

  const handleRestore = async (id: string) => {
    markRestoring(id, true);
    try {
      await restoreFile(token, id);
      setItems((prev) => prev.filter((item) => item.id !== id));
      window.dispatchEvent(new CustomEvent("refresh-drive"));
    } catch (e) {
      void captureError({
        level: "error",
        source: TRASH_MODULE,
        message: `restore-failed: ${describeError(e)}`,
      });
      showErrorToast(t("settings.restore_error"));
    } finally {
      markRestoring(id, false);
    }
  };

  // Per-row permanent delete (new): confirm first, log + toast on failure,
  // prune the id from the selection so the bulk toolbar count stays accurate.
  const performDelete = async (id: string) => {
    markDeleting(id, true);
    try {
      await permanentlyDeleteFile(token, id);
      setItems((prev) => prev.filter((item) => item.id !== id));
      setSelectedIds((prev) => withMembership(prev, id, false));
      setSelectionAnchorId((prev) => (prev === id ? null : prev));
    } catch (e) {
      void captureError({
        level: "error",
        source: TRASH_MODULE,
        message: `delete-item-failed: ${describeError(e)}`,
      });
      showErrorToast(t("settings.trash_delete_error"));
    } finally {
      markDeleting(id, false);
    }
  };

  const handleDelete = (id: string) => {
    setPendingConfirm({ kind: "delete-item", id });
  };

  const performEmptyTrash = async () => {
    setIsEmptying(true);
    try {
      const ids = items.map((item) => item.id);
      const { succeededIds, failedCount } = await runBulkOperation(
        items.map((item) => () => permanentlyDeleteFile(token, item.id)),
        ids,
        "empty-trash-item-failed",
      );
      if (failedCount > 0) {
        setItems((prev) => prev.filter((item) => !succeededIds.has(item.id)));
        showErrorToast(
          t("settings.empty_trash_error_count", { count: failedCount }),
        );
      } else {
        setItems([]);
        showSuccessToast(t("settings.empty_trash_success"));
        onClose();
      }
    } catch (e) {
      void captureError({
        level: "error",
        source: TRASH_MODULE,
        message: `empty-trash-failed: ${describeError(e)}`,
      });
      showErrorToast(t("settings.empty_trash_error"));
    } finally {
      setIsEmptying(false);
    }
  };

  const handleEmptyTrash = () => {
    setPendingConfirm({ kind: "empty-trash" });
  };

  const handleBulkRestore = async () => {
    if (visibleSelectedIds.size === 0) return;
    setIsBulkActioning(true);
    try {
      const ids = Array.from(visibleSelectedIds);
      const { succeededIds, failedCount } = await runBulkOperation(
        ids.map((id) => () => restoreFile(token, id)),
        ids,
        "bulk-restore-item-failed",
      );
      setItems((prev) => prev.filter((item) => !succeededIds.has(item.id)));
      window.dispatchEvent(new CustomEvent("refresh-drive"));
      if (failedCount > 0) {
        showErrorToast(
          t("settings.bulk_restore_error_count", { count: failedCount }),
        );
        setSelectedIds((prev) => removeIdsFromSelection(prev, succeededIds));
      } else {
        setSelectedIds(new Set());
        setSelectionAnchorId(null);
      }
    } catch (e) {
      void captureError({
        level: "error",
        source: TRASH_MODULE,
        message: `bulk-restore-failed: ${describeError(e)}`,
      });
      showErrorToast(t("settings.restore_error"));
    } finally {
      setIsBulkActioning(false);
    }
  };

  const performBulkDelete = async () => {
    setIsBulkActioning(true);
    try {
      const ids = Array.from(visibleSelectedIds);
      const { succeededIds, failedCount } = await runBulkOperation(
        ids.map((id) => () => permanentlyDeleteFile(token, id)),
        ids,
        "bulk-delete-item-failed",
      );
      setItems((prev) => prev.filter((item) => !succeededIds.has(item.id)));
      if (failedCount > 0) {
        showErrorToast(
          t("settings.bulk_delete_error_count", { count: failedCount }),
        );
        setSelectedIds((prev) => removeIdsFromSelection(prev, succeededIds));
      } else {
        setSelectedIds(new Set());
        setSelectionAnchorId(null);
      }
    } catch (e) {
      void captureError({
        level: "error",
        source: TRASH_MODULE,
        message: `bulk-delete-failed: ${describeError(e)}`,
      });
      showErrorToast(t("settings.empty_trash_error"));
    } finally {
      setIsBulkActioning(false);
    }
  };

  const handleBulkDelete = () => {
    if (visibleSelectedIds.size === 0 || isBulkActioning) return;
    setPendingConfirm({ kind: "bulk-delete" });
  };

  // The single confirm entry point for the shared dialog: runs the pending
  // action exactly once (a synchronous latch invalidates the click before any
  // state update lands, so a double click cannot re-fire), then closes the
  // dialog once the operation settles.
  const handleConfirmAction = () => {
    if (pendingConfirm === null || confirmInFlightRef.current) return;
    confirmInFlightRef.current = true;
    const action = pendingConfirm;
    void (async () => {
      try {
        if (action.kind === "delete-item") {
          await performDelete(action.id);
        } else if (action.kind === "empty-trash") {
          await performEmptyTrash();
        } else {
          await performBulkDelete();
        }
      } finally {
        confirmInFlightRef.current = false;
        setPendingConfirm(null);
      }
    })();
  };

  const handleCancelConfirm = useCallback(() => {
    if (confirmInFlightRef.current) return;
    setPendingConfirm(null);
  }, []);

  // Busy state for the confirmation dialog: mirrors the guard the action
  // itself uses, so the confirm button shows a spinner and neither it nor
  // Cancel/Escape/X can fire while the request is in flight.
  const isConfirmOperating =
    pendingConfirm !== null &&
    (pendingConfirm.kind === "delete-item"
      ? deletingIds.has(pendingConfirm.id)
      : pendingConfirm.kind === "empty-trash"
        ? isEmptying
        : isBulkActioning);

  // Copy for the shared confirmation dialog: the body stays the exact key the
  // old window.confirm call received; the title names the action being taken.
  const confirmBodyKey: TrashConfirmBodyKey =
    pendingConfirm === null
      ? "settings.trash_delete_confirm"
      : pendingConfirm.kind === "delete-item"
        ? "settings.trash_delete_confirm"
        : pendingConfirm.kind === "empty-trash"
          ? "settings.confirm_empty_trash"
          : "settings.confirm_bulk_delete";
  const confirmDialogTitle =
    pendingConfirm === null
      ? ""
      : pendingConfirm.kind === "delete-item"
        ? t("settings.trash_delete_item")
        : pendingConfirm.kind === "empty-trash"
          ? t("settings.empty_trash")
          : t("settings.trash_delete_selected");
  const confirmLabel = t("common.delete");

  return {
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
  };
}
