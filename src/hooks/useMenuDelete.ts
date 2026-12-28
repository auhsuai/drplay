import { useRef, useState } from "react";
import { deleteFile } from "../utils/driveApi";
import { db } from "../db/db";
import { stopPlaybackIfTrack } from "../utils/stopPlayback";
import { removeTracksByDriveIds } from "../store/queueOps";
import { showErrorToast } from "../utils/simpleToast";
import { captureError } from "../utils/errorLog";
import { getActiveAccountId } from "../utils/activeAccount";
import { isHhpandaSyntheticId } from "../utils/hhpandaRoot";
import type { DriveItem } from "../types";
import type { TFunction } from "i18next";

export function useMenuDelete(t: TFunction) {
  const [isDeleting, setIsDeleting] = useState(false);
  // Race guard (2nd layer behind the disabled Confirm button): a double-click
  // fires twice in the same tick, before React re-renders — the isDeleting
  // state read below is still stale false for the second click. The ref
  // check-and-set closes that window (same pattern as useMenuDownload's
  // isDownloadingRef).
  const isDeletingRef = useRef(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteDriveItem, setDeleteDriveItem] = useState<DriveItem | null>(
    null,
  );

  const handleDelete = async (
    token: string | null | undefined,
    setIsOpen: (o: boolean) => void,
    onClose?: () => void,
    onRemoveItem?: (id: string) => void,
    onRefresh?: () => void,
  ) => {
    if (!deleteDriveItem || !token) return;
    if (isHhpandaSyntheticId(deleteDriveItem.id)) return;
    if (isDeletingRef.current || isDeleting) return;
    isDeletingRef.current = true;
    setIsDeleting(true);
    try {
      await deleteFile(token, deleteDriveItem.id);
      // If the deleted file is the track currently playing, stop it right
      // away — never keep playing audio that no longer exists. Only after a
      // successful Drive delete (a failed delete falls to catch, no stop).
      stopPlaybackIfTrack(deleteDriveItem.id);
      // Evict the deleted item from both queue layers + persisted queueKv —
      // the file itself, or (folder delete) every entry that came from it.
      // Runs after stopPlaybackIfTrack on purpose: the deleted current track
      // is already cleared from the store, so its entry goes too.
      removeTracksByDriveIds([deleteDriveItem.id]);
      // Compound PK (schema v10): [userEmail, id].
      await db.files.delete([getActiveAccountId(), deleteDriveItem.id]);
      setShowDeleteConfirm(false);
      setIsOpen(false);
      onClose?.();
      if (onRemoveItem) onRemoveItem(deleteDriveItem.id);
      else if (onRefresh) onRefresh();
    } catch (e: unknown) {
      void captureError({
        level: "error",
        source: "useMenuDelete",
        message: `Failed to delete item: ${e instanceof Error ? e.message : String(e)}`,
      });
      showErrorToast(t("drive.delete_error"));
    } finally {
      isDeletingRef.current = false;
      setIsDeleting(false);
    }
  };

  const openDeleteConfirm = (item: DriveItem) => {
    setDeleteDriveItem(item);
    setShowDeleteConfirm(true);
  };

  return {
    isDeleting,
    showDeleteConfirm,
    setShowDeleteConfirm,
    deleteDriveItem,
    handleDelete,
    openDeleteConfirm,
  };
}
